import type { ReasoningEffort } from "../shared/contracts/reasoningEffort.js";
import express, { type Request, type Response } from "express";
import axios from "axios";
import { randomUUID } from "node:crypto";
import { verifyApiKey } from "../middleware/auth.js";
import { validateToolCatalog } from "../middleware/toolValidation.js";
import apiKeyManager from "../services/apiKeyManager.js";
import settingsManager from "../services/settingsManager.js";
import keyStateManager, { ACTIONABLE_CODES } from "../services/keyStateManager.js";
import rateLimiter from "../middleware/rateLimiter.js";
import {
  logRequestStart,
  logRequestEnd,
  logError,
  markFirstToken,
  normalizeBillingTokens,
} from "../utils/logging.js";
import {
  MODEL_REGISTRY,
  resolveTextModel,
  getEndpointForConcreteModel,
  getFullUrl,
  estimateTokens,
  estimateTokensFromLength,
  applyGenerationPolicy,
  applyBodyParamPolicy,
  resolveKeyHealth,
  resolveRetryAttempts,
  getClientIp,
} from "../utils/helpers.js";
import {
  createBoundedText,
  createToolByteBudget,
  guardCarryBuffer,
} from "../utils/streamLimits.js";
import { getAdapter, getExtraHeaders } from "../utils/adapters/index.js";
import { applyQueryKeyAuth, upstreamAuthHeaders } from "../utils/endpointPolicies.js";
import { proxyAgentsFor } from "../utils/proxyAgents.js";
import { UPSTREAM_TIMEOUT_MS, startSseHeartbeat } from "../utils/requestRouting.js";
import { repairTruncatedJson } from "../utils/jsonRepair.js";
import { openAIResponseToAnthropic } from "../utils/responseFormats.js";
import {
  attemptedKeyHashes,
  classifyUpstreamFailure,
  createRoutingState,
  effectiveUpstreamStatus,
  markStreamOutputStarted,
  nextTarget,
  recordRoutingAttempt,
  routingMetadata,
  summarizeRoutingAttempts,
} from "../utils/autoRouting.js";
import {
  buildUpstreamErrorContext,
  getUpstreamErrorMessage,
  readUpstreamErrorBody,
} from "../utils/upstreamErrors.js";
import {
  anthropicErrorEnvelope as anthropicErrorEnvelopeShared,
  anthropicErrorType as anthropicErrorTypeShared,
  applyRetryAfter,
  resetStreamHeaders,
} from "../utils/clientErrors.js";


type DynamicRecord = Record<string, any>;
type StreamWithDestroy = NodeJS.ReadableStream & { destroy?: (error?: Error) => void };
type CancelablePromise<T = void> = Promise<T> & { cancel?: (error?: Error) => void };
type RoutingAttemptRunner = (state: any, endpoint: any, keyAttempt?: number) => Promise<any>;
type Usage = { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: Record<string, number> };


const router = express.Router();

// --- Anthropic ↔ OpenAI conversion helpers ---

function anthropicToOpenAIMessages(anthropicReq: any) {
  const messages: any[] = [];

  if (anthropicReq.system) {
    if (typeof anthropicReq.system === "string") {
      messages.push({ role: "system", content: anthropicReq.system });
    } else if (Array.isArray(anthropicReq.system)) {
      const text = anthropicReq.system
        .map((b: any) => b.text || "")
        .filter(Boolean)
        .join("\n");
      if (text) messages.push({ role: "system", content: text });
    }
  }

  for (const msg of anthropicReq.messages || []) {
    const role = msg.role === "assistant" ? "assistant" : "user";
    let content = msg.content;

    if (typeof content === "string") {
      messages.push({ role, content });
      continue;
    }

    if (Array.isArray(content)) {
      const openaiBlocks = [];
      const toolCalls = [];
      const toolResultMessages = [];

      for (const block of content) {
        if (block.type === "text") {
          openaiBlocks.push({ type: "text", text: block.text });
        } else if (block.type === "image") {
          const src = block.source;
          if (src?.type === "base64") {
            openaiBlocks.push({
              type: "image_url",
              image_url: { url: `data:${src.media_type};base64,${src.data}` },
            });
          }
        } else if (block.type === "tool_use") {
          toolCalls.push({
            id: block.id,
            type: "function",
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input ?? {}),
            },
          });
        } else if (block.type === "tool_result") {
          toolResultMessages.push({
            role: "tool",
            tool_call_id: block.tool_use_id,
            content: toolResultText(block.content),
          });
        } else if (block.type === "thinking" || block.type === "redacted_thinking") {
          // Clients replay prior-turn thinking blocks in the history. OpenAI
          // chat content parts have no equivalent and strict upstreams reject
          // the unknown variant, so they are dropped rather than forwarded.
          continue;
        } else {
          openaiBlocks.push(block);
        }
      }

      // Emit the assistant/user message, attaching any tool_calls it produced.
      // Skip it entirely when the turn carried only tool_result blocks —
      // those become their own role:"tool" messages below.
      if (toolCalls.length > 0) {
        messages.push({
          role,
          content: openaiBlocks.length > 0 ? openaiBlocks : null,
          tool_calls: toolCalls,
        });
      } else if (openaiBlocks.length > 0 || toolResultMessages.length === 0) {
        messages.push({ role, content: openaiBlocks });
      }

      // tool_result blocks become their own role:"tool" messages.
      for (const trm of toolResultMessages) {
        messages.push(trm);
      }
      continue;
    }

    messages.push({ role, content: content || "" });
  }

  return messages;
}

function anthropicToolsToOpenAI(tools: any) {
  if (!tools || !Array.isArray(tools)) return undefined;
  return tools.map((t: any) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description || "",
      parameters: t.input_schema || {},
    },
  }));
}

function anthropicToolChoiceToOpenAI(choice: any) {
  if (!choice) return undefined;
  if (choice.type === "auto" || choice.type === "none") return choice.type;
  if (choice.type === "any") return "required";
  if (choice.type === "tool" && choice.name) {
    return { type: "function", function: { name: choice.name } };
  }
  return undefined;
}

// Anthropic tool_result content may be a string or an array of blocks.
// OpenAI's role:"tool" message expects a plain string.
function toolResultText(content: any) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b: any) => {
        if (typeof b === "string") return b;
        if (b?.type === "text") return b.text || "";
        return JSON.stringify(b);
      })
      .filter(Boolean)
      .join("\n");
  }
  if (content == null) return "";
  return JSON.stringify(content);
}

// --- Anthropic SSE stream writer ---

function writeAnthropicEvent(res: any, event: any, data: any) {
  if (res.writableEnded) return;
  // The converted path routes every event through here, so this is also where
  // its first client-visible byte is timed.
  const state = (res as any).__routingState;
  if (state) {
    markStreamOutputStarted(state);
    markFirstToken(state.requestId);
  }
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * Close out a truncated Anthropic SSE stream so a strict client (Claude Code)
 * is not stranded mid tool-call.
 *
 * When the upstream dies mid-response — the timeout expires between bytes and
 * axios aborts, or the upstream closes a stream that never sent a terminal
 * event — the client has already received `message_start` plus partial blocks.
 * Anthropic framing has no way to resume: without content_block_stop for every
 * open block, a message_delta, and message_stop, the client's parser sits with
 * a tool_use block whose argument JSON it also never finished receiving. That
 * malformed tool call poisons every later request in the session, because tool
 * calls must be replayable verbatim into the next request's history.
 *
 * The stream consumer supplies any open block indices plus a callback that
 * emits them; this writes the terminal message_delta/message_stop pair. The
 * events go through `writeAnthropicEvent` only when frames have not yet been
 * written — for recovery they always have been, or there is nothing to rescue.
 */
function emitStreamRescue(
  res: any,
  onCloseBlocks: (res: any) => void,
  outputTokenCount: number,
) {
  if (res.writableEnded) return;
  onCloseBlocks(res);
  // The route-level error handler reads this flag to skip appending an error
  // event after the terminal message_stop.
  (res as any).__streamRescued = true;
  writeAnthropicEvent(res, "message_delta", {
    type: "message_delta",
    // A null stop_reason tells the client the message was cut short upstream
    // rather than ending naturally; Anthropic uses the same signal when it
    // truncates a stream.
    delta: { stop_reason: null, stop_sequence: null },
    usage: { output_tokens: outputTokenCount },
  });
  writeAnthropicEvent(res, "message_stop", { type: "message_stop" });
}

// --- Error persistence ---

function persistUpstreamError({
  requestId,
  modelName,
  endpointInfo,
  requestHeaders,
  upstreamUrl,
  error,
  statusCode,
  responseBody,
  autoModel,
  targetModel,
  routingAttempts,
}: any) {
  const context = (buildUpstreamErrorContext as any)({
    modelName,
    endpointInfo,
    requestHeaders,
    upstreamUrl,
    error,
    statusCode,
    responseBody,
    autoModel,
    targetModel,
    routingAttempts,
  });
  return logError(
    requestId,
    error?.name || "Error",
    error?.message || "Unknown error",
    error?.stack || "",
    context,
  );
}

const clone = (value: any): any => structuredClone(value);
const statusOf = (error: any): any => error?.response?.status ?? error?.statusCode ?? null;

function autoExhausted(lastError: any, state: any) {
  const unavailable = state.attempts.length === 0 || state.attempts.every(
    (attempt: any) => attempt.outcome === "target_unavailable" || attempt.outcome === "key_exhausted",
  );
  const error = new Error(
    unavailable
      ? `Automatic model '${state.requestedModel}' has no available targets.`
      : lastError?.message || "All automatic routing targets failed.",
  );
  error.name = unavailable ? "AutoTargetsUnavailableError" : "AutoTargetsExhaustedError";
  error.code = unavailable ? "auto_targets_unavailable" : "auto_targets_exhausted";
  error.statusCode = unavailable ? 503 : statusOf(lastError) || 502;
  error.responseBody = lastError?.responseBody;
  error.attemptContext = lastError?.attemptContext;
  error.routingState = state;
  return error;
}

function withAttemptContext(error: Error, endpointInfo: any, headers: DynamicRecord = {}, fullUrl: string | null = null, responseBody?: any): Error {
  Object.defineProperty(error, "attemptContext", {
    value: {
      endpointInfo,
      requestHeaders: headers,
      upstreamUrl: fullUrl,
      responseBody: error.responseBody ?? responseBody ?? null,
      upstreamStatus: statusOf(error),
    },
    configurable: true,
  });
  return error;
}

async function executeMessagesRouting(requestId: string, requestedModel: string, runAttempt: RoutingAttemptRunner): Promise<any> {
  const state = createRoutingState({
    requestId,
    requestedModel,
    registry: MODEL_REGISTRY,
    globalCeiling: settingsManager.get("autoModelMaxTargetAttempts"),
  });
  const maxKeyAttempts = 1 + Math.max(
    0,
    parseInt(String(settingsManager.get("keyHopAttempts")), 10) || 0,
  );
  let lastError = null;

  for (let target = nextTarget(state); target; target = nextTarget(state)) {
    let fallbackTarget = false;
    let endpointKey = null;
    // One rotation start per target: the hops below continue round-robin from it
    // instead of drawing a new random position each time.
    let rotationOffset: number | undefined;
    for (let keyAttempt = 1; keyAttempt <= maxKeyAttempts; keyAttempt++) {
      const excluded = endpointKey
        ? attemptedKeyHashes(state, endpointKey)
        : new Set<string>();
      const endpointInfo = await getEndpointForConcreteModel(target, {
        excludeHashes: excluded,
        rotationOffset,
      });
      if (!endpointInfo) {
        const error = new Error(
          state.autoModel
            ? `Target model '${target}' of automatic model '${state.requestedModel}' is currently unavailable (no endpoint or usable key).`
            : `Model '${target}' is currently unavailable: no endpoint or usable key is configured for it.`,
        );
        error.name = "EndpointResolutionError";
        error.statusCode = state.autoModel ? 503 : 404;
        if (!state.autoModel) throw error;
        lastError = error;
        const decision = classifyUpstreamFailure({ statusCode: 503 });
        recordRoutingAttempt(state, {
          targetModel: target,
          keyAttempt,
          outcome: "target_unavailable",
          retryReason: decision.reason,
          statusCode: 503,
        });
        fallbackTarget = true;
        break;
      }
      endpointKey = endpointInfo.endpointKey;
      rotationOffset = endpointInfo.rotationOffset ?? rotationOffset;
      const tried = attemptedKeyHashes(state, endpointKey) ?? new Set<string>();

      if (endpointInfo.tokenExhausted || !endpointInfo.token) {
        lastError = withAttemptContext(
          await keyStateManager.buildExhaustionError(String(endpointKey)),
          endpointInfo,
        );
        const decision = classifyUpstreamFailure({ keyExhausted: true });
        recordRoutingAttempt(state, {
          targetModel: target,
          endpointKey,
          endpointName: endpointInfo.endpointName,
          keyAttempt,
          outcome: "key_exhausted",
          retryReason: decision.reason,
          statusCode: 404,
        });
        fallbackTarget = true;
        break;
      }

      // Same-key retries for transient failures (5xx, timeout, network), before
      // this key is written off and the request hops or falls back.
      const maxRetries = resolveRetryAttempts(endpointInfo.retryAttempts);
      let decision: any = null;
      for (let retryAttempt = 0; retryAttempt <= maxRetries; retryAttempt++) {
        try {
          const result = await runAttempt(state, endpointInfo, keyAttempt);
          recordRoutingAttempt(state, {
            targetModel: target,
            endpointKey,
            endpointName: endpointInfo.endpointName,
            tokenHash: endpointInfo.tokenHash,
            keyAttempt,
            retryAttempt,
            outcome: "success",
          });
          if (result && typeof result === "object") {
            Object.defineProperty(result, "routingState", {
              value: state,
              enumerable: false,
            });
          }
          return result;
        } catch (error: any) {
          if (error.clientAbort) throw error;
          lastError = error;
          const statusCode = effectiveUpstreamStatus(statusOf(error), error);
          decision = classifyUpstreamFailure({
            statusCode,
            error,
            streamOutputStarted: state.streamOutputStarted,
          });
          const retrying = decision.retrySame && retryAttempt < maxRetries;
          recordRoutingAttempt(state, {
            targetModel: target,
            endpointKey,
            endpointName: endpointInfo.endpointName,
            tokenHash: endpointInfo.tokenHash,
            keyAttempt,
            retryAttempt,
            outcome: retrying ? "retry" : "failure",
            retryReason: decision.reason,
            statusCode,
          });
          if (endpointInfo.token && ACTIONABLE_CODES.has(Number(statusCode))) {
            await keyStateManager.recordFailure(
              endpointKey,
              endpointInfo.token,
              Number(statusCode),
              { sideline: resolveKeyHealth(endpointInfo.keyHealth) },
            );
          }
          if (!retrying) break;
        }
      }
      if (endpointInfo.tokenHash) tried.add(endpointInfo.tokenHash);
      if (decision.retryKey && keyAttempt < maxKeyAttempts) continue;
      fallbackTarget = decision.fallbackTarget;
      break;
    }
    if (!fallbackTarget) throw lastError;
  }

  if (state.autoModel) throw autoExhausted(lastError, state);
  if (lastError) {
    lastError.routingState = state;
    throw lastError;
  }
  const error = new Error(`Model '${requestedModel}' not found.`);
  error.statusCode = 404;
  error.name = "ModelNotFoundError";
  error.code = "model_not_found";
  throw error;
}

function successfulRoutingMetadata(
  state: any,
  endpointInfo = null,
  execution = {},
) {
  const metadata = routingMetadata(state, endpointInfo, execution);
  metadata.routing_attempt_count += 1;
  return metadata;
}

// Re-exported under local names for the route's error paths; kept identical to
// the OpenAI-route helpers in utils/clientErrors.ts so the two protocols stay
// in lockstep.
const anthropicErrorType = anthropicErrorTypeShared;
const anthropicErrorEnvelope = anthropicErrorEnvelopeShared;

// Claude Code's auto-mode safety review rides along on ordinary
// /v1/messages requests: the client adds an `anthropic-beta` value (plus a
// `safeguards` body field) and reads the verdict from the same response.
// Those headers only mean something to a native Anthropic upstream, which is
// where they are forwarded. They are passed verbatim rather than
// allowlisted because the valid set changes with client releases.
function forwardableAnthropicHeaders(
  reqHeaders: Record<string, unknown> | undefined,
): DynamicRecord {
  const forwarded: DynamicRecord = {};
  for (const [name, value] of Object.entries(reqHeaders || {})) {
    if (!name.startsWith("anthropic-") || typeof value !== "string") continue;
    forwarded[name] = value;
  }
  return forwarded;
}

// --- Route: POST /v1/messages ---

router.post("/v1/messages", verifyApiKey, validateToolCatalog("anthropic"), async (req: any, res: any) => {
  const apiKey = req.apiKey;
  const anthropicReq = clone(req.body);
  const { modelName, effort } = resolveTextModel(anthropicReq.model);
  anthropicReq.model = modelName;
  const isStreaming = anthropicReq.stream === true;
  const requestId = randomUUID();

  // Convert Anthropic messages to OpenAI format for token estimation
  const openaiMessages = anthropicToOpenAIMessages(anthropicReq);
  const contextTokens = estimateTokens(openaiMessages);

  try {
    await apiKeyManager.checkForGeneration(apiKey, rateLimiter, contextTokens);
  } catch (error: any) {
    applyRetryAfter(res, error);
    return res
      .status(error.statusCode || 500)
      .json({
        type: "error",
        error: {
          type: anthropicErrorType(error.statusCode || 500),
          message: error.message,
        },
      });
  }

  // Validate model
  const modelInfo = MODEL_REGISTRY[modelName];
  if (!modelInfo) {
    return res.status(404).json({
      type: "error",
      error: { type: "not_found_error", message: `Model '${modelName}' not found.` },
    });
  }
  // Embedding models answer on /v1/embeddings only: their endpoints expose no
  // completions surface, so serving one here would post a messages body at a
  // URL that cannot answer it.
  if (modelInfo.modality === "embedding") {
    return res.status(400).json({
      type: "error",
      error: {
        type: "invalid_request_error",
        message: `Model '${modelName}' is an embedding model. Use POST /v1/embeddings instead.`,
      },
    });
  }
  if (modelInfo.modality === "image") {
    return res.status(400).json({
      type: "error",
      error: {
        type: "invalid_request_error",
        message: `Model '${modelName}' is an image model. Use POST /v1/images instead.`,
      },
    });
  }

  // Log request start
  const requestParams = {
    temperature: anthropicReq.temperature,
    max_tokens: anthropicReq.max_tokens,
    streaming: isStreaming,
  };
  await logRequestStart(
    requestId,
    modelName,
    requestParams,
    openaiMessages,
    apiKey,
    {
      client_ip: getClientIp(req),
      protocol: "anthropic-messages",
      method: req.method,
      path: req.path,
      streaming: isStreaming,
    },
  );

  try {
    if (isStreaming) {
      await streamMessages(req, res, requestId, anthropicReq, modelName, apiKey, openaiMessages, effort);
    } else {
      const clientHeaders = forwardableAnthropicHeaders(req.headers);
      const responseData = await makeMessagesRequest(requestId, anthropicReq, modelName, apiKey, openaiMessages, effort, clientHeaders);
      res.json(responseData);
    }
  } catch (error: any) {
    const state = error.routingState || null;
    const context = error.attemptContext || {};
    await logRequestEnd(
      requestId,
      false,
      0,
      0,
      error.message,
      "",
      null,
      0,
      0,
      null,
      routingMetadata(state, context.endpointInfo, {
        upstreamUrl: context.upstreamUrl,
        upstreamStatus: context.upstreamStatus ?? statusOf(error),
        proxyStatus: error.clientAbort ? null : statusOf(error) || 500,
      }),
    );
    const statusCode = statusOf(error) || 500;
    if (!error.clientAbort) {
      await persistUpstreamError({
        requestId,
        modelName,
        endpointInfo: context.endpointInfo,
        requestHeaders: context.requestHeaders,
        upstreamUrl: context.upstreamUrl,
        error,
        statusCode,
        responseBody: context.responseBody,
        autoModel: state?.autoModel,
        targetModel: state?.currentTargetModel,
        routingAttempts: summarizeRoutingAttempts(state),
      });
      console.error(
        `MESSAGES [ID: ${requestId}]: ${error?.name || "Error"}: ${error?.message || String(error)}`,
      );
    }

    if (error.clientAbort) {
      if (!res.writableEnded) try { res.end(); } catch (_) {}
    } else if (isStreaming && (res as any).__streamRescued) {
      // The stream consumer already closed the truncated SSE sequence with a
      // terminal message_stop; an error event after that is out-of-protocol
      // framing. The failure is recorded in logs and key health above.
      if (!res.writableEnded) res.end();
    } else if (isStreaming && res.headersSent && !res.writableEnded) {
      writeAnthropicEvent(res, "error", anthropicErrorEnvelope(error, statusCode));
      res.end();
    } else if (!res.headersSent) {
      // A streaming request pre-set its SSE headers before routing; if routing
      // failed before the first byte, res.json() would emit a JSON body still
      // labelled text/event-stream — unreadable by every client. Reset the
      // framing headers so the JSON error below is parseable.
      resetStreamHeaders(res);
      applyRetryAfter(res, error);
      res.status(statusCode).json(anthropicErrorEnvelope(error, statusCode));
    } else if (!res.writableEnded) {
      res.end();
    }
  }
});

// --- Non-streaming request ---

async function makeMessagesRequest(requestId: string, anthropicReq: DynamicRecord, modelName: string, apiKey: string, openaiMessages: any[], effort: ReasoningEffort | undefined, clientHeaders: DynamicRecord = {}): Promise<any> {
  return executeMessagesRouting(requestId, modelName, (state: any, endpointInfo: any) =>
    makeMessagesAttempt(
      requestId,
      anthropicReq,
      modelName,
      apiKey,
      openaiMessages,
      endpointInfo,
      state,
      effort,
      clientHeaders,
    ),
  );
}

async function makeMessagesAttempt(
  requestId: string,
  baseAnthropicReq: DynamicRecord,
  modelName: string,
  apiKey: string,
  baseOpenaiMessages: any[],
  endpointOverride: any,
  routingState: any,
  effort: ReasoningEffort | undefined,
  clientHeaders: DynamicRecord = {},
) {
  const anthropicReq = clone(baseAnthropicReq);
  const openaiMessages = clone(baseOpenaiMessages);
  if (endpointOverride?.generationDefaults) {
    applyGenerationPolicy(anthropicReq, endpointOverride.generationDefaults);
  }
  let endpointInfo = null;
  let fullUrl = null;
  let requestUrl = null;
  let responseStatus = null;
  let data = null;
  let headers: DynamicRecord = {};
  let upstreamResponseBody = null;

  try {
    let response = null;
    let apiFormat = null;

    // Smart key selection with single-request retry across usable keys.
    // Only 400/401/402/429 trigger a hop; any other status/error is terminal.
    const triedHashes = new Set<string>();
    const maxAttempts = endpointOverride
      ? 1
      : 1 + Math.max(0, parseInt(String(settingsManager.get("keyHopAttempts")), 10) || 0);

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      endpointInfo = endpointOverride || await getEndpointForConcreteModel(modelName, { excludeHashes: triedHashes });
      if (!endpointInfo) {
        const error = new Error(`Model '${modelName}' is currently unavailable: no endpoint or usable key is configured for it.`);
        error.name = "EndpointResolutionError";
        error.statusCode = 404;
        throw error;
      }
      if (endpointInfo.tokenExhausted || !endpointInfo.token) {
        throw await keyStateManager.buildExhaustionError(endpointInfo.endpointKey);
      }

      const {
        url: backendUrl,
        token: backendToken,
        actualModel,
        customHeaders,
        endpointKey,
        tokenHash,
      } = endpointInfo;
      apiFormat = endpointInfo.apiFormat;

      if (apiFormat === "anthropic") {
        // Backend is native Anthropic — forward the request mostly as-is
        fullUrl = getFullUrl(backendUrl, apiFormat, actualModel, false, endpointInfo.appendApiSuffix);
        data = {
          ...anthropicReq,
          model: actualModel,
          stream: false,
        };
        delete data.stream;

        const extraHeaders = getExtraHeaders(apiFormat, {});
        headers = {
          ...clientHeaders,
          ...customHeaders,
          ...extraHeaders,
          ...upstreamAuthHeaders(apiFormat, backendToken),
          "Content-Type": "application/json",
        };
      } else {
        // Backend is OpenAI/Gemini — convert Anthropic → OpenAI, then use adapters
        const adapter = getAdapter(apiFormat);
        fullUrl = getFullUrl(backendUrl, apiFormat, actualModel, false, endpointInfo.appendApiSuffix);

        const openaiReq: DynamicRecord = {
          model: actualModel,
          messages: openaiMessages,
          max_tokens: anthropicReq.max_tokens,
          temperature: anthropicReq.temperature,
          top_p: anthropicReq.top_p,
          tools: anthropicToolsToOpenAI(anthropicReq.tools),
          tool_choice: anthropicToolChoiceToOpenAI(anthropicReq.tool_choice),
          stop: anthropicReq.stop_sequences,
          stream: false,
        };
        Object.keys(openaiReq).forEach((k: any) => {
          if (openaiReq[k] === undefined || openaiReq[k] === null) delete openaiReq[k];
        });

        data = adapter.transformRequest(openaiReq, actualModel, {});

        const extraHeaders = getExtraHeaders(apiFormat, {});
        headers = {
          ...customHeaders,
          ...extraHeaders,
          ...upstreamAuthHeaders(apiFormat, backendToken),
          "Content-Type": "application/json",
        };
      }

      if (effort) data.reasoning_effort = effort;
      applyBodyParamPolicy(data, endpointInfo.bodyParams);
      requestUrl = applyQueryKeyAuth(fullUrl as string, apiFormat, backendToken);

      const proxy = proxyAgentsFor(endpointInfo.proxyId);
      const resp = await axios({
        method: "post",
        url: requestUrl,
        headers,
        data,
        timeout: UPSTREAM_TIMEOUT_MS,
        validateStatus: () => true,
        ...(proxy ? { httpAgent: proxy.httpAgent, httpsAgent: proxy.httpsAgent } : {}),
      });

      responseStatus = resp.status;
      if (resp.status >= 200 && resp.status < 300) {
        await keyStateManager.recordSuccess(endpointKey, backendToken);
        response = resp;
        upstreamResponseBody = resp.data;
        break;
      }

      upstreamResponseBody = resp.data;
      const error = new Error(`Error ${resp.status}: ${getUpstreamErrorMessage(resp.data)}`);
      error.name = "UpstreamHttpError";
      error.statusCode = resp.status;
      error.responseBody = resp.data;
      throw error;
    }

    if (!response) {
      throw await keyStateManager.buildExhaustionError(endpointInfo?.endpointKey);
    }

    const rawData = response.data;
    let anthropicResponse;
    let contentText = "";
    let usage: Usage = {};

    if (apiFormat === "anthropic") {
      // Already in Anthropic format
      anthropicResponse = rawData;
      contentText = (rawData.content || [])
        .filter((b: any) => b.type === "text")
        .map((b: any) => b.text)
        .join("");
      usage = {
        prompt_tokens: rawData.usage?.input_tokens || 0,
        completion_tokens: rawData.usage?.output_tokens || 0,
        prompt_tokens_details: {
          cache_creation_input_tokens:
            rawData.usage?.cache_creation_input_tokens || 0,
          cached_tokens: rawData.usage?.cache_read_input_tokens || 0,
        },
      };
    } else {
      // Convert OpenAI response → Anthropic format
      const adapter = getAdapter(apiFormat);
      const parsed = adapter.parseResponseData(rawData);
      contentText = parsed.content || "";
      usage = parsed.usage || {};
      anthropicResponse = openAIResponseToAnthropic(parsed.response || rawData, modelName, requestId);
    }

    if (anthropicResponse && typeof anthropicResponse === "object") {
      anthropicResponse.model = modelName;
    }

    const inputTokens = usage.prompt_tokens ?? estimateTokens(openaiMessages);
    const outputTokens = usage.completion_tokens ?? estimateTokens(contentText);
    const cacheWriteTokens = usage.prompt_tokens_details?.cache_creation_input_tokens
      ?? usage.prompt_tokens_details?.cache_write_tokens ?? 0;
    const cacheReadTokens = usage.prompt_tokens_details?.cached_tokens
      ?? usage.prompt_tokens_details?.cache_read_tokens ?? 0;

    const billingTokens = normalizeBillingTokens({
      inputTokens,
      outputTokens,
      cacheWriteTokens,
      cacheReadTokens,
      inputIncludesCache: apiFormat !== "anthropic",
    });
    await logRequestEnd(
      requestId,
      true,
      billingTokens.inputTokens,
      billingTokens.outputTokens,
      null,
      contentText,
      apiKey,
      billingTokens.cacheWriteTokens,
      billingTokens.cacheReadTokens,
      String(billingTokens.tokenAccountingVersion),
      successfulRoutingMetadata(routingState, endpointInfo, {
        upstreamUrl: requestUrl,
        upstreamStatus: responseStatus,
        proxyStatus: 200,
      }),
    );

    return anthropicResponse;
  } catch (error: any) {
    const responseBody = await readUpstreamErrorBody(
      error.responseBody ?? error.response?.data ?? upstreamResponseBody,
    );
    throw withAttemptContext(error, endpointInfo, headers, fullUrl, responseBody);
  }
}

// --- Streaming request ---

async function streamMessages(req: Request, res: Response, requestId: string, anthropicReq: DynamicRecord, modelName: string, apiKey: string, openaiMessages: any[], effort?: ReasoningEffort): Promise<any> {
  const clientHeaders = forwardableAnthropicHeaders(req.headers);
  const abortController = new AbortController();
  let activeStream: StreamWithDestroy | null = null;
  let cancelActiveAttempt: ((error?: Error) => void) | null = null;
  let clientAborted = false;
  const abortClient = () => {
    if (clientAborted || res.writableEnded) return;
    clientAborted = true;
    const error = new Error("Client aborted stream");
    error.clientAbort = true;
    cancelActiveAttempt?.(error);
    abortController.abort();
    activeStream?.destroy?.(error);
  };
  req.once("aborted", abortClient);
  res.once("close", abortClient);
  try {
    return await executeMessagesRouting(requestId, modelName, (state: any, endpointInfo: any) =>
      streamMessagesAttempt(
        res,
        requestId,
        anthropicReq,
        modelName,
        apiKey,
        openaiMessages,
        state,
        endpointInfo,
        effort,
        clientHeaders,
        abortController,
        () => clientAborted,
        (stream: any) => { activeStream = stream; },
        (cancel: any) => { cancelActiveAttempt = cancel; },
      ),
    );
  } finally {
    cancelActiveAttempt = null;
    activeStream = null;
    req.off("aborted", abortClient);
    res.off("close", abortClient);
  }
}

async function streamMessagesAttempt(
  res: Response,
  requestId: string,
  baseAnthropicReq: DynamicRecord,
  modelName: string,
  apiKey: string,
  baseOpenaiMessages: any[],
  routingState: any,
  endpointOverride: any,
  effort: ReasoningEffort | undefined,
  clientHeaders: DynamicRecord,
  abortController: AbortController,
  isClientAborted: () => boolean,
  setActiveStream: (stream: any) => void,
  setAttemptCancel: (cancel: ((error?: Error) => void) | undefined) => void,
) {
  const anthropicReq = clone(baseAnthropicReq);
  const openaiMessages = clone(baseOpenaiMessages);
  if (endpointOverride?.generationDefaults) {
    applyGenerationPolicy(anthropicReq, endpointOverride.generationDefaults);
  }
  let endpointInfo = null;
  let fullUrl = null;
  let requestUrl = null;
  let headers: DynamicRecord = {};

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");

  try {
    let response = null;
    let apiFormat = null;

    // Smart key selection with single-request retry across usable keys.
    // Only 400/401/402/429 trigger a hop; any other status/error is terminal.
    const triedHashes = new Set<string>();
    const maxAttempts = endpointOverride
      ? 1
      : 1 + Math.max(0, parseInt(String(settingsManager.get("keyHopAttempts")), 10) || 0);

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      endpointInfo = endpointOverride || await getEndpointForConcreteModel(modelName, { excludeHashes: triedHashes });
      if (!endpointInfo) {
        const error = new Error(`Model '${modelName}' is currently unavailable: no endpoint or usable key is configured for it.`);
        error.name = "EndpointResolutionError";
        error.statusCode = 404;
        throw error;
      }
      if (endpointInfo.tokenExhausted || !endpointInfo.token) {
        throw await keyStateManager.buildExhaustionError(endpointInfo.endpointKey);
      }

      const {
        url: backendUrl,
        token: backendToken,
        actualModel,
        customHeaders,
        endpointKey,
        tokenHash,
      } = endpointInfo;
      apiFormat = endpointInfo.apiFormat;

      let data;

      if (apiFormat === "anthropic") {
        // Native Anthropic backend — forward as-is with stream: true
        fullUrl = getFullUrl(backendUrl, apiFormat, actualModel, false, endpointInfo.appendApiSuffix);
        data = {
          ...anthropicReq,
          model: actualModel,
          stream: true,
        };

        const extraHeaders = getExtraHeaders(apiFormat, {});
        headers = {
          ...clientHeaders,
          ...customHeaders,
          ...extraHeaders,
          ...upstreamAuthHeaders(apiFormat, backendToken),
          "Content-Type": "application/json",
        };
      } else {
        // Non-Anthropic backend — convert to OpenAI format, stream, then re-wrap as Anthropic SSE
        const adapter = getAdapter(apiFormat);
        fullUrl = getFullUrl(backendUrl, apiFormat, actualModel, true, endpointInfo.appendApiSuffix);

        const openaiReq: DynamicRecord = {
          model: actualModel,
          messages: openaiMessages,
          max_tokens: anthropicReq.max_tokens,
          temperature: anthropicReq.temperature,
          top_p: anthropicReq.top_p,
          tools: anthropicToolsToOpenAI(anthropicReq.tools),
          tool_choice: anthropicToolChoiceToOpenAI(anthropicReq.tool_choice),
          stop: anthropicReq.stop_sequences,
          stream: true,
        };
        Object.keys(openaiReq).forEach((k: any) => {
          if (openaiReq[k] === undefined || openaiReq[k] === null) delete openaiReq[k];
        });

        data = adapter.transformStreamRequest(openaiReq, actualModel, {});

        const extraHeaders = getExtraHeaders(apiFormat, {});
        headers = {
          ...customHeaders,
          ...extraHeaders,
          ...upstreamAuthHeaders(apiFormat, backendToken),
          "Content-Type": "application/json",
        };
      }

      if (effort) data.reasoning_effort = effort;
      applyBodyParamPolicy(data, endpointInfo.bodyParams);
      requestUrl = applyQueryKeyAuth(fullUrl as string, apiFormat, backendToken, "alt=sse&");

      const proxy = proxyAgentsFor(endpointInfo.proxyId);
      const resp = await axios({
        method: "post",
        url: requestUrl,
        headers,
        data,
        responseType: "stream",
        timeout: UPSTREAM_TIMEOUT_MS,
        validateStatus: () => true,
        signal: abortController.signal,
        ...(proxy ? { httpAgent: proxy.httpAgent, httpsAgent: proxy.httpsAgent } : {}),
      });
      setActiveStream(resp.data);

      if (resp.status >= 200 && resp.status < 300) {
        response = resp;
        break;
      }

      // The outer routing executor owns key retry and target fallback.
      const responseBody = await readUpstreamErrorBody(resp.data);
      resp.data?.destroy?.();
      const error = new Error(`Error ${resp.status}: ${getUpstreamErrorMessage(responseBody)}`);
      error.name = "UpstreamHttpError";
      error.statusCode = resp.status;
      error.responseBody = responseBody;
      throw error;
    }

    if (!response) {
      throw await keyStateManager.buildExhaustionError(endpointInfo?.endpointKey);
    }

    // The upstream 2xx commits this response to SSE framing; heartbeats hold
    // the client and intermediary connection open while the model thinks.
    const stopHeartbeat = startSseHeartbeat(res);
    try {
    const consume = apiFormat === "anthropic"
      ? streamAnthropicPassthrough
      : streamOpenAIToAnthropic;
    const execution = {
      endpointInfo,
      upstreamUrl: requestUrl,
      upstreamStatus: response.status,
      proxyStatus: 200,
    };
    const args = apiFormat === "anthropic"
      ? [res, response.data, requestId, modelName, apiKey, openaiMessages, routingState, execution]
      : [res, response.data, requestId, modelName, apiKey, openaiMessages, apiFormat, routingState, execution];
    const streamPromise = (consume as any)(...args) as CancelablePromise;
    setAttemptCancel(streamPromise.cancel);
    await streamPromise;
    setAttemptCancel(undefined);
    setActiveStream(null);
    await keyStateManager.recordSuccess(endpointInfo.endpointKey, endpointInfo.token);
    return { streamed: true };
    } finally {
      stopHeartbeat();
    }
  } catch (error: any) {
    if (isClientAborted()) error.clientAbort = true;
    const responseBody = await readUpstreamErrorBody(
      error.responseBody ?? error.response?.data,
    );
    throw withAttemptContext(error, endpointInfo, headers, fullUrl, responseBody);
  }
}

// Pass through Anthropic SSE events, tracking content for logging.
function streamAnthropicPassthrough(
  res: Response,
  stream: StreamWithDestroy,
  requestId: string,
  modelName: string,
  apiKey: string,
  openaiMessages: any[],
  routingState: any,
  execution: any,
): CancelablePromise {
  let cancel: ((error?: Error) => void) | undefined;
  const promise: CancelablePromise = new Promise<void>((resolve: any, reject: any) => {
    let settled = false;
    let buffer = "";
    const accumulated = createBoundedText();
    let usage: any = null;
    // Client framing state for truncation rescue: which blocks the client saw
    // opened but not closed, and whether the stream was already terminated.
    let clientSawMessageStart = false;
    let clientSawMessageStop = false;
    const openBlockIndices = new Set<number>();
    const trackClientEvent = (data: any) => {
      if (data.type === "message_start") clientSawMessageStart = true;
      else if (data.type === "message_stop") clientSawMessageStop = true;
      else if (data.type === "content_block_start") openBlockIndices.add(data.index);
      else if (data.type === "content_block_stop") openBlockIndices.delete(data.index);
    };
    const rescue = () => {
      if (!clientSawMessageStart || clientSawMessageStop) return;
      if (res.writableEnded || res.destroyed) return;
      emitStreamRescue(res, (res: any) => {
        for (const index of [...openBlockIndices].sort((a, b) => a - b)) {
          writeAnthropicEvent(res, "content_block_stop", {
            type: "content_block_stop",
            index,
          });
        }
      }, usage?.output_tokens ?? estimateTokensFromLength(accumulated.totalLength));
    };
    const cleanup = () => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
      stream.off("close", onClose);
    };
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (error) rescue();
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    cancel = (error: any) => settle(error);
    const onData = (chunk: any) => {
      if (settled) return;
      buffer += chunk.toString();
      // Native Anthropic events are delimited by a blank line; an upstream
      // that never sends one must not grow this buffer without limit.
      try { guardCarryBuffer(buffer); }
      catch (error: any) { buffer = ""; settle(error); stream.destroy?.(); return; }
      const records = buffer.split("\n\n");
      buffer = records.pop() || "";
      for (const record of records) {
        if (settled) return;
        let eventName = null;
        let payload = null;
        for (const line of record.split("\n")) {
          if (line.startsWith("event: ")) eventName = line.slice(7).trim();
          if (line.startsWith("data: ")) payload = line.slice(6).trim();
        }
        if (!payload) continue;
        let data;
        try { data = JSON.parse(payload); } catch { continue; }
        if (!data || typeof data !== "object") continue;
        trackClientEvent(data);
        if (data.type === "error") {
          const error = new Error(data.error?.message || "Upstream stream failed");
          error.name = "UpstreamStreamError";
          error.statusCode = {
            invalid_request_error: 400,
            authentication_error: 401,
            billing_error: 402,
            permission_error: 403,
            not_found_error: 404,
            rate_limit_error: 429,
            overloaded_error: 529,
          }[String(data.error?.type ?? "")] || 500;
          error.responseBody = data;
          settle(error);
          stream.destroy?.();
          return;
        }
        if (data.type === "message_start" && data.message) {
          data.message = { ...data.message, model: modelName };
          usage = { ...(usage || {}), ...(data.message.usage || {}) };
        } else if (data.type === "message_delta" && data.usage) {
          usage = { ...(usage || {}), ...data.usage };
        } else if (data.type === "content_block_delta" && data.delta?.type === "text_delta") {
          accumulated.append(data.delta.text || "");
        }
        if (!res.writableEnded) {
          markStreamOutputStarted(routingState);
          markFirstToken(requestId);
          writeAnthropicEvent(res, eventName || data.type, data);
        }
      }
    };
    const onEnd = () => {
      if (settled) return;
      // An upstream stream may emit close immediately after end. Mark this
      // request complete before an asynchronous log write can yield so that
      // close is not mistaken for a failed stream.
      settle();
      const billingTokens = normalizeBillingTokens({
        inputTokens: usage?.input_tokens ?? estimateTokens(openaiMessages),
        outputTokens: usage?.output_tokens ?? estimateTokensFromLength(accumulated.totalLength),
        cacheWriteTokens: usage?.cache_creation_input_tokens ?? 0,
        cacheReadTokens: usage?.cache_read_input_tokens ?? 0,
        inputIncludesCache: false,
      });
      void (async () => {
        try {
          await logRequestEnd(requestId, true, billingTokens.inputTokens, billingTokens.outputTokens, null, accumulated.text, apiKey, billingTokens.cacheWriteTokens, billingTokens.cacheReadTokens, String(billingTokens.tokenAccountingVersion), successfulRoutingMetadata(routingState, execution.endpointInfo, execution));
        } catch (error) {
          console.error("Failed to log completed message stream:", error);
        } finally {
          if (!res.writableEnded) res.end();
        }
      })();
    };
    const onError = (error: any) => settle(error);
    const onClose = () => {
      if (!settled) settle(new Error("Upstream stream closed before completion"));
    };
    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onError);
    stream.once("close", onClose);
  });
  promise.cancel = (error: any) => cancel?.(error);
  return promise;
}

// Convert an OpenAI-style SSE stream into Anthropic SSE events
function streamOpenAIToAnthropic(
  res: Response,
  stream: StreamWithDestroy,
  requestId: string,
  modelName: string,
  apiKey: string,
  openaiMessages: any[],
  apiFormat: any,
  routingState: any,
  execution: any,
): CancelablePromise {
  let cancel: ((error?: Error) => void) | undefined;
  const promise: CancelablePromise = new Promise<void>((resolve: any, reject: any) => {
  let settled = false;
  (res as any).__routingState = routingState;
  const adapter = getAdapter(apiFormat);
  let buffer = "";
  const accumulatedContent = createBoundedText();
  const accumulatedReasoning = createBoundedText();
  // Tool arguments must be retained in full to emit valid tool events, so an
  // oversized buffer fails the stream rather than truncating silently.
  const toolBudget = createToolByteBudget();
  let streamUsage: any = null;
  let sentMessageStart = false;
  let terminated = false;
  let nextBlockIndex = 0;
  let thinkingBlockOpen = false;
  let thinkingBlockIndex = -1;
  let textBlockOpen = false;
  let textBlockIndex = -1;
  const toolFragments = new Map(); // OpenAI index -> { id, name, fragments[] }
  const toolOrder: any[] = [];
  let lastToolIndex: any = null;
  const msgId = `msg_${requestId.replace(/-/g, "").slice(0, 20)}`;

  const streamCtx = {
    requestId,
    modelName,
    streamId: `chatcmpl-${requestId}`,
    streamCreated: Math.floor(Date.now() / 1000),
  };

  function ensureMessageStart() {
    if (sentMessageStart) return;
    sentMessageStart = true;
    writeAnthropicEvent(res, "message_start", {
      type: "message_start",
      message: {
        id: msgId,
        type: "message",
        role: "assistant",
        model: modelName,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }

  function closeThinkingBlock() {
    if (!thinkingBlockOpen) return;
    writeAnthropicEvent(res, "content_block_stop", {
      type: "content_block_stop",
      index: thinkingBlockIndex,
    });
    thinkingBlockOpen = false;
    thinkingBlockIndex = -1;
  }

  function ensureThinkingBlockStart() {
    if (thinkingBlockOpen) return;
    thinkingBlockIndex = nextBlockIndex++;
    thinkingBlockOpen = true;
    writeAnthropicEvent(res, "content_block_start", {
      type: "content_block_start",
      index: thinkingBlockIndex,
      content_block: { type: "thinking", thinking: "" },
    });
  }

  // Open a text content block on demand. Only used for text deltas so a
  // tool_use block is never masked by an empty text block.
  function ensureTextBlockStart() {
    if (textBlockOpen) return;
    closeThinkingBlock();
    textBlockIndex = nextBlockIndex++;
    textBlockOpen = true;
    writeAnthropicEvent(res, "content_block_start", {
      type: "content_block_start",
      index: textBlockIndex,
      content_block: { type: "text", text: "" },
    });
  }

  function closeTextBlock() {
    if (!textBlockOpen) return;
    writeAnthropicEvent(res, "content_block_stop", {
      type: "content_block_stop",
      index: textBlockIndex,
    });
    textBlockOpen = false;
    textBlockIndex = -1;
  }

  function flushToolBlocks() {
    closeThinkingBlock();
    closeTextBlock();
    for (const toolIndex of toolOrder) {
      const tool = toolFragments.get(toolIndex);
      if (!tool?.id) continue;
      const index = nextBlockIndex++;
      writeAnthropicEvent(res, "content_block_start", {
        type: "content_block_start",
        index,
        content_block: {
          type: "tool_use",
          id: tool.id,
          name: tool.name || "",
          input: {},
        },
      });
      for (const fragment of tool.fragments) {
        writeAnthropicEvent(res, "content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: fragment },
        });
      }
      writeAnthropicEvent(res, "content_block_stop", {
        type: "content_block_stop",
        index,
      });
    }
    toolFragments.clear();
    toolOrder.length = 0;
    lastToolIndex = null;
    toolBudget.reset();
  }

  function closeOpenBlocks() {
    closeThinkingBlock();
    closeTextBlock();
    flushToolBlocks();
  }

  // Emit the terminal message_delta + message_stop exactly once.
  function emitTerminal(finishReason: any) {
    if (terminated) return;
    terminated = true;
    closeOpenBlocks();
    const stopReason = finishReason === "length" ? "max_tokens"
      : finishReason === "tool_calls" ? "tool_use"
      : "end_turn";
    writeAnthropicEvent(res, "message_delta", {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: {
        output_tokens: streamUsage?.completion_tokens ??
          (estimateTokensFromLength(accumulatedContent.totalLength) +
            estimateTokensFromLength(accumulatedReasoning.totalLength)),
      },
    });
    writeAnthropicEvent(res, "message_stop", { type: "message_stop" });
  }

  // Truncation rescue for the converted path: close every block the client
  // saw opened, completing a tool call cut mid-argument-JSON with a repair
  // tail delta so the accumulated input parses, then terminate the message.
  const rescueConverted = () => {
    if (terminated || !sentMessageStart) return;
    if (res.writableEnded || res.destroyed) return;
    terminated = true; // claim the terminal pair emitTerminal guards on
    closeThinkingBlock();
    closeTextBlock();
    let antiRecursion = false;
    emitStreamRescue(res, (res: any) => {
      if (antiRecursion) return;
      antiRecursion = true;
      for (const toolIndex of toolOrder) {
        const tool = toolFragments.get(toolIndex);
        if (!tool?.id) continue;
        const index = nextBlockIndex++;
        writeAnthropicEvent(res, "content_block_start", {
          type: "content_block_start",
          index,
          content_block: {
            type: "tool_use",
            id: tool.id,
            name: tool.name || "",
            input: {},
          },
        });
        const joined = tool.fragments.join("");
        for (const fragment of tool.fragments) {
          writeAnthropicEvent(res, "content_block_delta", {
            type: "content_block_delta",
            index,
            delta: { type: "input_json_delta", partial_json: fragment },
          });
        }
        // The fragments the client holds were cut mid-JSON. A repair that
        // only appends closers completes them minimally; if the prefix
        // cannot be salvaged the client keeps the truncated input, but the
        // block itself still closes so the message terminates cleanly.
        const repaired = repairTruncatedJson(joined);
        if (repaired && repaired.length > joined.length) {
          writeAnthropicEvent(res, "content_block_delta", {
            type: "content_block_delta",
            index,
            delta: { type: "input_json_delta", partial_json: repaired.slice(joined.length) },
          });
        }
        writeAnthropicEvent(res, "content_block_stop", {
          type: "content_block_stop",
          index,
        });
      }
    },
      streamUsage?.completion_tokens ??
        (estimateTokensFromLength(accumulatedContent.totalLength) +
          estimateTokensFromLength(accumulatedReasoning.totalLength)));
  };

  const cleanup = () => {
    stream.off("data", onData);
    stream.off("end", onEnd);
    stream.off("error", onError);
    stream.off("close", onClose);
    delete (res as any).__routingState;
  };
  const settle = (error?: Error) => {
    if (settled) return;
    if (error) rescueConverted();
    settled = true;
    cleanup();
    if (error) reject(error);
    else resolve();
  };
  cancel = (error: any) => settle(error);

  const onData = (chunk: any) => {
    if (settled) return;
    buffer += chunk.toString();
    // Guard before splitting so a buffer holding complete lines is never rejected.
    try { guardCarryBuffer(buffer); }
    catch (error: any) { buffer = ""; settle(error); stream.destroy?.(); return; }
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const line of lines) {
      const trimmed = line.trim();

      if (trimmed.startsWith("event: ")) continue;

      if (!trimmed.startsWith("data: ")) continue;
      const payload = trimmed.slice(6).trim();

      if (adapter.isStreamEnd(payload)) {
        // [DONE] — terminal events are guarded so they fire only once
        // even if a finish_reason chunk already emitted them.
        emitTerminal("stop");
        return;
      }

      let chunkData;
      try { chunkData = JSON.parse(payload); } catch { continue; }
      if (!chunkData || typeof chunkData !== "object") continue;

      try {
        const parsed = adapter.parseStreamChunk(chunkData, streamCtx);
        if (!parsed) continue;

        ensureMessageStart();

        if (
          parsed.deltaReasoning &&
          !textBlockOpen &&
          toolFragments.size === 0
        ) {
          // Anthropic content blocks cannot overlap. Reasoning normally
          // precedes answer text; if an upstream emits more reasoning after a
          // later block has opened, do not open another thinking block.
          ensureThinkingBlockStart();
          accumulatedReasoning.append(parsed.deltaReasoning);
          writeAnthropicEvent(res, "content_block_delta", {
            type: "content_block_delta",
            index: thinkingBlockIndex,
            delta: {
              type: "thinking_delta",
              thinking: parsed.deltaReasoning,
            },
          });
        }

        if (parsed.deltaContent) {
          ensureTextBlockStart();
          accumulatedContent.append(parsed.deltaContent);
          writeAnthropicEvent(res, "content_block_delta", {
            type: "content_block_delta",
            index: textBlockIndex,
            delta: { type: "text_delta", text: parsed.deltaContent },
          });
        }

        if (parsed.toolCalls) {
          closeThinkingBlock();
          closeTextBlock();
          for (const tc of parsed.toolCalls) {
            const tcIndex = tc.index ?? lastToolIndex ?? 0;
            let tool = toolFragments.get(tcIndex);
            if (!tool) {
              tool = { id: null, name: "", fragments: [] };
              toolFragments.set(tcIndex, tool);
              toolOrder.push(tcIndex);
            }
            if (tc.id) tool.id = tc.id;
            if (tc.function?.name) tool.name = tc.function.name;
            // Preserve arguments carried on the same chunk as the tool ID.
            if (tc.function?.arguments) {
              toolBudget.add(tc.function.arguments);
              tool.fragments.push(tc.function.arguments);
            }
            lastToolIndex = tcIndex;
          }
        }

        if (parsed.usage) {
          streamUsage = {
            ...(streamUsage || {}),
            ...parsed.usage,
            prompt_tokens_details: {
              ...(streamUsage?.prompt_tokens_details || {}),
              ...(parsed.usage.prompt_tokens_details || {}),
            },
          };
        }

        if (parsed.finishReason && parsed.finishReason !== "error") {
          emitTerminal(parsed.finishReason);
        }
      } catch (error: any) {
        if (settled) return;
        error.responseBody = error.responseBody ?? chunkData;
        settle(error);
        stream.destroy?.();
        return;
      }
    }
  };

  const onEnd = () => {
    if (settled) return;
    // An upstream stream may emit close immediately after end. Mark this
    // request complete before an asynchronous log write can yield so that
    // close is not mistaken for a failed stream.
    settle();
    const inputTokens = streamUsage?.prompt_tokens ?? estimateTokens(openaiMessages);
    const outputTokens = streamUsage?.completion_tokens ??
      (estimateTokensFromLength(accumulatedContent.totalLength) +
        estimateTokensFromLength(accumulatedReasoning.totalLength));
    const cacheWriteTokens = streamUsage?.prompt_tokens_details?.cache_creation_input_tokens
      ?? streamUsage?.prompt_tokens_details?.cache_write_tokens ?? 0;
    const cacheReadTokens = streamUsage?.prompt_tokens_details?.cached_tokens
      ?? streamUsage?.prompt_tokens_details?.cache_read_tokens ?? 0;
    const billingTokens = normalizeBillingTokens({
      inputTokens,
      outputTokens,
      cacheWriteTokens,
      cacheReadTokens,
      inputIncludesCache: apiFormat !== "anthropic",
    });

    void (async () => {
      try {
        await logRequestEnd(
          requestId,
          true,
          billingTokens.inputTokens,
          billingTokens.outputTokens,
          null,
          accumulatedContent.text,
          apiKey,
          billingTokens.cacheWriteTokens,
          billingTokens.cacheReadTokens,
          String(billingTokens.tokenAccountingVersion),
          successfulRoutingMetadata(routingState, execution.endpointInfo, execution),
        );
      } catch (error) {
        console.error("Failed to log completed message stream:", error);
      } finally {
        if (!res.writableEnded) {
          res.end();
        }
      }
    })();
  };
  const onError = (error: any) => settle(error);
  const onClose = () => {
    if (!settled) settle(new Error("Upstream stream closed before completion"));
  };
  stream.on("data", onData);
  stream.once("end", onEnd);
  stream.once("error", onError);
  stream.once("close", onClose);
  });
  promise.cancel = (error: any) => cancel?.(error);
  return promise;
}

export default router;

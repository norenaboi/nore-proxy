import logManager from "../services/logManager.js";
import apiKeyManager from "../services/apiKeyManager.js";
import realtimeStats from "../services/realtimeStats.js";
import { getModelPricing, maskKey } from "./helpers.js";
import { getSafeKeyMetadata } from "./keyIdentity.js";
import { calculateModelCost, normalizeModelPricing } from "./pricing.js";
import { sanitizeHeadersForLogging } from "./errorLogging.js";
import { sanitizeUpstreamUrl } from "./upstreamErrors.js";
import { recordUptimeSample } from "../services/uptime/index.js";
import type { ErrorLogContext } from "../types/log.js";

type RoutingMetadata = {
  upstream_url?: string | null;
  upstream_token?: string | null;
  [key: string]: unknown;
};

export { sanitizeHeadersForLogging } from "./errorLogging.js";
export { normalizeBillingTokens, TOKEN_ACCOUNTING_VERSION } from "./pricing.js";

// Cost calculation function based on model type
export function calculateCost(model: any, inputTokens: any, outputTokens: any, cacheWriteTokens: any, cacheReadTokens: any, tokenAccountingVersion = null, ) {
  return calculateModelCost(

    getModelPricing(model),
    inputTokens,
    outputTokens,
    cacheWriteTokens,
    cacheReadTokens,
    tokenAccountingVersion ?? undefined,
  );
}

// This analytics-only ID cannot collide with a base64url client-key HMAC.
const ADMIN_PLAYGROUND_METADATA = { api_key_id: "admin:playground", key_name: "Admin Playground" };

export async function logRequestStart(requestId: any, model: any, params: any, messages: any[] = [], apiKey: string | null = null, requestContext: Record<string, unknown> | null = null) {
  const requestInfo = {
    id: requestId,
    model,
    start_time: Date.now() / 1000,
    status: "active",
    params,
    messages: messages || [],
    api_key: apiKey,
    request_context:
      requestContext && typeof requestContext === "object"
        ? { ...(requestContext as Record<string, unknown>) }
        : null,
  };

  realtimeStats.activeRequests.set(requestId, requestInfo);

  const logEntry = {
    type: "request_start",
    timestamp: Date.now() / 1000,
    request_id: requestId,
    model,
    ...(requestContext?.source === "admin-playground" ? ADMIN_PLAYGROUND_METADATA : getSafeKeyMetadata(apiKey)),
  };

  await logManager.writeRequestLog(logEntry);
}

/**
 * Note that the first byte of a streaming response has reached the client.
 * Every streaming write path must call this: the uptime layer's responsiveness
 * metric is this instant, not stream completion. Repeat calls are no-ops.
 */
export function markFirstToken(requestId: string) {
  realtimeStats.markFirstToken(requestId);
}

export async function logRequestEnd(
  requestId: string,
  success: boolean,
  inputTokens: number = 0,
  outputTokens: number = 0,
  error: string | null = null,
  responseContent: string = "",
  apiKey: string | null = null,
  cacheWriteTokens: number = 0,
  cacheReadTokens: number = 0,
  tokenAccountingVersion: string | null = null,
  routingMetadata: RoutingMetadata | null = null,
) {
  if (!realtimeStats.activeRequests.has(requestId)) {
    return;
  }

  const req = realtimeStats.activeRequests.get(requestId);
  if (!req) return;

  const duration = Date.now() / 1000 - req.start_time;

  req.status = success ? "success" : "failed";
  req.duration = duration;
  req.input_tokens = inputTokens;
  req.output_tokens = outputTokens;
  req.cache_write_tokens = cacheWriteTokens;
  req.cache_read_tokens = cacheReadTokens;
  req.error = error;
  req.end_time = Date.now() / 1000;
  req.response_content = responseContent;

  // Console block
  const status = success ? "✓" : "✗";
  const durationStr = `${duration.toFixed(2)}s`;
  const lines = [
    "",
    `  ${status} ${req.model}  [${requestId.slice(0, 8)}]  ${durationStr}`,
    `  ├─ Tokens  in: ${inputTokens}  out: ${outputTokens}`,
  ];
  if (cacheWriteTokens > 0 || cacheReadTokens > 0) {
    lines.push(
      `  ├─ Cache   write: ${cacheWriteTokens}  read: ${cacheReadTokens}`,
    );
  }
  if (!success && error) {
    lines.push(`  ├─ Error   ${error}`);
  }
  lines.push("");
  console.log(lines.join("\n"));

  // Write to log file
  const resolvedKey = apiKey || req.api_key;
  const allowedRoutingMetadata: Record<string, unknown> = {};
  if (routingMetadata && typeof routingMetadata === "object") {
    const routing = routingMetadata as RoutingMetadata;
    for (const key of [
      "requested_model",
      "auto_model",
      "target_model",
      "upstream_model",
      "endpoint_key",
      "endpoint_name",
      "api_format",
      "upstream_status",
      "proxy_status",
      "routing_attempt_count",
      "routing_attempts",
    ]) {
      if (routing[key] !== undefined) {
        allowedRoutingMetadata[key] = routing[key];
      }
    }
    if (routing.upstream_url !== undefined) {
      allowedRoutingMetadata.upstream_url = sanitizeUpstreamUrl(
        routing.upstream_url ?? "",
      );
    }
    if (routing.upstream_token) {
      allowedRoutingMetadata.masked_upstream_key = maskKey(
        routing.upstream_token,
      );
    }
  }
  const pricing = normalizeModelPricing(getModelPricing(req.model));
  const costs = calculateModelCost(
    pricing,
    inputTokens,
    outputTokens,
    cacheWriteTokens,
    cacheReadTokens,
    undefined,
  );
  const billing = {
    accounting_version: tokenAccountingVersion,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_write_tokens: cacheWriteTokens,
    cache_read_tokens: cacheReadTokens,
    pricing_per_million: pricing,
    costs: {
      input: costs.inputCost,
      output: costs.outputCost,
      cache_write: costs.cacheWriteCost,
      cache_read: costs.cacheReadCost,
      total: costs.totalCost,
    },
  };
  const logEntry = {
    type: "request_end",
    timestamp: Date.now() / 1000,
    request_id: requestId,
    model: req.model,
    status: success ? "success" : "failed",
    duration,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_write_tokens: cacheWriteTokens,
    cache_read_tokens: cacheReadTokens,
    ...(tokenAccountingVersion !== null
      ? { token_accounting_version: tokenAccountingVersion }
      : {}),
    request_context: req.request_context
      ? { ...req.request_context, params: req.params || null }
      : { params: req.params || null },
    billing,
    ...allowedRoutingMetadata,
    error,
    ...(req.request_context?.source === "admin-playground" ? ADMIN_PLAYGROUND_METADATA : {
      key_name: await apiKeyManager.getKeyName(typeof resolvedKey === "string" ? resolvedKey : ""),
      ...getSafeKeyMetadata(typeof resolvedKey === "string" ? resolvedKey : null),
    }),
  };
  await logManager.writeRequestLog(logEntry);

  realtimeStats.activeRequests.delete(requestId);

  // Hand the outcome to the uptime layer last, once request logging has
  // finished. The call is synchronous, in-memory, and cannot throw, so nothing
  // above it depends on the uptime layer being healthy.
  //
  // A stream stamps `first_token_time` when its first byte reaches the client,
  // which splits the wall-clock duration into the wait for the first token and
  // the generation that followed. Non-streaming requests have no first-token
  // instant to measure, so they report latency only.
  const latencyMs = duration * 1000;
  const ttftMs = typeof req.first_token_time === "number"
    ? Math.max(0, (req.first_token_time - req.start_time) * 1000)
    : null;
  recordUptimeSample({
    model: typeof req.model === "string" ? req.model : "",
    endpoint: typeof allowedRoutingMetadata.endpoint_name === "string"
      ? allowedRoutingMetadata.endpoint_name
      : null,
    success,
    latencyMs,
    ttftMs,
    outputTokens,
    generationMs: ttftMs === null ? null : Math.max(0, latencyMs - ttftMs),
  });
}

export async function logError(
  requestId: string,
  errorType: string,
  errorMessage: string,
  stackTrace: string = "",
  context: ErrorLogContext = {},
) {
  if (stackTrace) console.error(`[${requestId}] ${errorType}:`, stackTrace);

  const errorData = {
    timestamp: context.timestamp || new Date().toISOString(),
    requestId,
    model: context.model ?? null,
    upstreamModel: context.upstreamModel ?? null,
    endpointKey: context.endpointKey ?? null,
    endpointName: context.endpointName ?? null,
    apiFormat: context.apiFormat ?? null,
    maskedApiKey: context.maskedApiKey ?? null,
    autoModel: context.autoModel ?? null,
    targetModel: context.targetModel ?? null,
    routingAttempts: context.routingAttempts ?? null,
    statusCode: context.statusCode ?? null,
    errorType,
    errorCode: context.errorCode ?? null,
    errorMessage,
    requestHeaders: sanitizeHeadersForLogging(context.requestHeaders),
    upstreamUrl: context.upstreamUrl ?? null,
    responseBody: context.responseBody ?? null,
    stackTrace: stackTrace || null,
  };

  return logManager.writeErrorLog(errorData);
}

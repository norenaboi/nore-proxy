import { postPlayground, type PlaygroundAuth } from "./transport.js";
import { extractApiErrorMessage } from "./request.js";

export class EmbeddingError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function generateEmbedding(key: PlaygroundAuth, model: string, input: string, signal: AbortSignal) {
  const response = await postPlayground(key, "embeddings", { model, input }, signal);
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { /* Non-JSON errors use the HTTP status. */ }
  if (!response.ok) throw new EmbeddingError(extractApiErrorMessage(body, response.status), response.status);
  const vector: unknown = body?.data?.[0]?.embedding;
  if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)) {
    throw new Error("The model did not return a numeric embedding.");
  }
  const tokens: unknown = body?.usage?.total_tokens;
  return {
    dimensions: vector.length,
    preview: (vector.slice(0, 8) as number[]).map((value) => Number(value.toPrecision(5))),
    tokens: typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : null,
  };
}

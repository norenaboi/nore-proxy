import assert from "node:assert/strict";
import test from "node:test";
import { EmbeddingError, generateEmbedding } from "../frontend/src/lib/playground/embeddings.ts";

test("embedding requests send only model and text with the client key and keep a bounded preview", async (t) => {
  const signal = new AbortController().signal;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "/v1/embeddings");
    assert.equal(options.method, "POST");
    assert.equal(options.signal, signal);
    assert.equal(options.credentials, "omit");
    assert.equal(options.headers.Authorization, "Bearer test-key");
    assert.deepEqual(JSON.parse(options.body), { model: "test-model", input: "test input" });
    return Response.json({ data: [{ embedding: Array(12).fill(0.123456789) }], usage: { total_tokens: 2 } });
  });
  assert.deepEqual(await generateEmbedding("test-key", "test-model", "test input", signal), {
    dimensions: 12, tokens: 2, preview: Array(8).fill(0.12346),
  });
});

test("embedding errors preserve status and reject unreadable or malformed vectors", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ error: { message: "Invalid key" } }, { status: 401 }));
  const request = () => generateEmbedding("test-key", "test-model", "text", new AbortController().signal);
  await assert.rejects(request, (e) => e instanceof EmbeddingError && e.status === 401 && e.message === "Invalid key");
  for (const response of [new Response("not JSON"), Response.json({ data: [] }), Response.json({ data: [{ embedding: [1, "2"] }] })]) {
    fetch.mock.mockImplementation(async () => response);
    await assert.rejects(request, /numeric embedding/);
  }
});

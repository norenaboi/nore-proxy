import assert from "node:assert/strict";
import test from "node:test";
import { adminSession } from "../frontend/src/lib/playground/transport.ts";
import { streamChatCompletion } from "../frontend/src/lib/playground/stream.ts";
import { generateImages } from "../frontend/src/lib/playground/images.ts";
import { generateEmbedding } from "../frontend/src/lib/playground/embeddings.ts";

const signal = new AbortController().signal;
for (const [resource, send] of [
  ["chat/completions", auth => streamChatCompletion(auth, { model: "model", stream: true }, signal, {})],
  ["images", auth => generateImages(auth, "model", "prompt", signal)],
  ["embeddings", auth => generateEmbedding(auth, "model", "input", signal)],
]) {
  test(`${resource} uses session auth only for admin and distinguishes expired sessions from upstream 401s`, async t => {
    const location = { href: "/admin/playground" };
    globalThis.window = { location };
    t.after(() => { delete globalThis.window; });
    let status = 401;
    let headers = {};
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ error: { message: "denied" } }, { status, headers }));
    await assert.rejects(() => send(adminSession), /denied/);
    const [url, init] = fetch.mock.calls[0].arguments;
    assert.equal(url, `/api/admin/playground/${resource}`);
    assert.equal(init.credentials, "same-origin");
    assert.equal(new Headers(init.headers).has("Authorization"), false);
    assert.equal(location.href, "/admin/playground");
    headers = { "X-Admin-Session-Expired": "1" };
    status = 403;
    await assert.rejects(() => send(adminSession), /denied/);
    assert.equal(location.href, "/admin/playground");
    status = 401;
    await assert.rejects(() => send("test-key"), /denied/);
    const [publicUrl, publicInit] = fetch.mock.calls[2].arguments;
    assert.equal(publicUrl, `/v1/${resource}`);
    assert.equal(new Headers(publicInit.headers).get("Authorization"), "Bearer test-key");
    assert.equal(location.href, "/admin/playground");
    await assert.rejects(() => send(adminSession), /denied/);
    assert.equal(location.href, "/login");
  });
}

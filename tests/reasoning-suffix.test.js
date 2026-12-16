import "./isolated-config.js";
import os from "node:os";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import express from "express";

const scratchDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "nore-reasoning-suffix-"));
process.env.DATABASE_URL = "";
for (const name of ["LOG", "API_KEY", "KEY_STATE", "SESSION", "UPTIME"]) {
  process.env[`${name}_DB_PATH`] = path.join(scratchDirectory, `${name}.db`);
}

async function listen(app) {
  const server = await new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
    server.once("error", reject);
  });
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
}

const endpoints = {};
const models = {};
const seen = [];
const mock = express();
mock.use(express.json());
mock.post("/v1/chat/completions", (req, res) => {
  const { model, reasoning_effort } = req.body;
  seen.push([model, reasoning_effort]);
  if (model.startsWith("unavailable-")) return res.status(429).json({ error: { message: "busy" } });
  res.json({ id: "mock", model, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
});
const upstream = await listen(mock);
function concrete(id, backend, bodyParams) {
  const version = `v${Object.keys(endpoints).length + 1}`;
  endpoints[version] = { name: version, url: upstream.url, tokens: [`mock-${version}`], apiFormat: "openai", bodyParams };
  models[id] = { backend, version, pricing: { input: 0, output: 0 } };
}
concrete("minimax-m4", "base-backend");
concrete("minimax-m4:high", "exact-backend");
concrete("policy", "policy-backend", { add: { reasoning_effort: "low" } });
const protocols = { chat: "/v1/chat/completions", messages: "/v1/messages" };
for (const protocol of Object.keys(protocols)) {
  const first = `first-${protocol}`;
  concrete(first, `unavailable-${protocol}`, { add: { reasoning_effort: "medium" } });
  models[`auto-${protocol}`] = { type: "auto", targets: [first, "minimax-m4"], targetSelection: "sticky" };
}
fs.writeFileSync(process.env.ENDPOINTS_PATH, JSON.stringify(endpoints));
fs.writeFileSync(process.env.MODELS_PATH, JSON.stringify({ models }));

const { default: keys } = await import("../services/apiKeyManager.js");
const { default: keyState } = await import("../services/keyStateManager.js");
const { default: logs } = await import("../services/logManager.js");
const { default: Config } = await import("../config/index.js");
const { loadModelsFromFile } = await import("../utils/helpers.js");
const { default: chat } = await import("../routes/chat.js");
const { default: messages } = await import("../routes/messages.js");
await Promise.all([keys.initialize(), keyState.initialize(), logs.initialize()]);
Config.loadEndpoints();
loadModelsFromFile();
const key = "sk-" + "R".repeat(48);
await keys.addKey(key, "Suffix test", 100, 100);
const proxy = await listen(express().use(express.json(), chat, messages));
test.after(async () => {
  await Promise.all([proxy.close(), upstream.close()]);
  await Promise.all([keys.close(), keyState.close(), logs.close()]);
  fs.rmSync(scratchDirectory, { recursive: true, force: true });
});

for (const [protocol, route] of Object.entries(protocols)) {
  async function check(model, expected, status = 200, extra = {}) {
    const start = seen.length;
    const response = await fetch(proxy.url + route, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], max_tokens: 64, ...extra }),
    });
    const body = await response.json();
    assert.equal(response.status, status, `${model}: ${JSON.stringify(body)}`);
    assert.deepEqual(seen.slice(start), expected, model);
    return body;
  }
  test(`${protocol}: reasoning suffix selects the base backend and sends its effort`, async () => {
    for (const effort of ["none", "minimal", "low", "medium", "xhigh"]) {
      await check(`minimax-m4:${effort}`, [["base-backend", effort]], 200, { reasoning_effort: "high" });
    }
  });
  test(`${protocol}: exact suffixed IDs take precedence without injecting effort`, async () => {
    await check("minimax-m4:high", [["exact-backend", undefined]]);
  });
  test(`${protocol}: endpoint policy wins but does not change the effort on fallback`, async () => {
    await check("policy:high", [["policy-backend", "low"]]);
    await check(`auto-${protocol}:high`, [[`unavailable-${protocol}`, "medium"], ["base-backend", "high"]]);
  });
  test(`${protocol}: unknown suffix and unknown base do not reach upstream`, async () => {
    for (const model of ["minimax-m4:unknown", "absent:high"]) {
      const body = await check(model, [], 404);
      assert.ok(body.error.message.includes(model));
    }
  });
}

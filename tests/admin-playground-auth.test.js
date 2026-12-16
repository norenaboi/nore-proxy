import './isolated-config.js';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';

// Config loads dotenv relative to cwd. Keep both dotenv and the DB singletons
// away from deployment data, even when this suite inherits DATABASE_URL.
const scratchDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'playground-auth-'));
for (const name of ['MODELS', 'ENDPOINTS', 'SETTINGS', 'PROXIES']) {
  process.env[`${name}_PATH`] = path.join(scratchDirectory, `${name}.json`);
}
const cwd = process.cwd();
process.chdir(scratchDirectory);
process.env.DATABASE_URL = '';
process.env.MASTER_KEY = 'fixture-master-key';
process.env.ANALYTICS_SECRET = 'fixture-analytics-secret';
for (const name of ['LOG', 'API_KEY', 'KEY_STATE', 'SESSION', 'UPTIME']) {
  process.env[`${name}_DB_PATH`] = path.join(scratchDirectory, `${name}.db`);
}
const upstream = express();
const calls = [];
upstream.use(express.json(), (req, _res, next) => { calls.push([req.path, req.body.model]); next(); });
upstream.post('/v1/chat/completions', (req, res) => {
  if (!req.body.stream) return res.json({ choices: [{ message: { role: 'assistant', content: 'fixture answer' } }] });
  res.type('text/event-stream').end('data: {"choices":[{"index":0,"delta":{"content":"fixture chunk"},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
});
upstream.post('/v1/images', (_req, res) => res.json({ data: [{ b64_json: 'Zml4dHVyZQ==' }] }));
upstream.post('/v1/embeddings', (_req, res) => res.json({ data: [{ object: 'embedding', index: 0, embedding: [0.25] }], usage: { prompt_tokens: 1, total_tokens: 1 } }));
fs.writeFileSync(process.env.MODELS_PATH, JSON.stringify({ models: {
  chat: { backend: 'fixture-chat', version: 'v2', hidden: true },
  image: { backend: 'fixture-image', version: 'v3', hidden: true },
  visible: { backend: 'visible', version: 'v1' },
  hidden: { backend: 'hidden', version: 'v1', hidden: true },
  disabled: { backend: 'disabled', version: 'v1', disabled: true },
} }));

const { loadModelsFromFile } = await import('../utils/helpers.js');
const sessions = await import('../services/sessionManager.js');
const { default: keys } = await import('../services/apiKeyManager.js');
const app = express();
app.use(express.json(), (req, _res, next) => {
  req.cookies = Object.fromEntries((req.headers.cookie || '').split('; ').map(pair => pair.split('=')));
  next();
});
for (const route of ['pages', 'admin', 'models', 'chat', 'images', 'embeddings']) {
  app.use((await import(`../routes/${route}.js`)).default);
}
const { default: logs } = await import('../services/logManager.js');
const { default: keyStates } = await import('../services/keyStateManager.js');
let server, upstreamServer, origin, cookie;
const clientKey = 'fixture-client-key';
test.before(async () => {
  const { default: Config } = await import('../config/index.js');
  upstreamServer = upstream.listen(0, '127.0.0.1');
  await once(upstreamServer, 'listening');
  const url = `http://127.0.0.1:${upstreamServer.address().port}`;
  fs.writeFileSync(process.env.ENDPOINTS_PATH, JSON.stringify(Object.fromEntries(
    ['openai-embeddings', 'openai', 'openai-images'].map((apiFormat, i) =>
      [`v${i + 1}`, { name: apiFormat, url, tokens: ['fixture'], apiFormat }]),
  )));
  Config.loadEndpoints();
  await logs.initialize();
  await keyStates.initialize();
  loadModelsFromFile();
  await sessions.initializeSessionManager();
  cookie = `adminSession=${await sessions.createSession()}`;
  await keys.initialize();
  await keys.addKey(clientKey, 'fixture client');
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  if (upstreamServer?.listening) await new Promise(resolve => upstreamServer.close(resolve));
  await logs.close();
  await keyStates.close();
  await keys.close();
  await sessions.closeSessionManager();
  process.chdir(cwd);
  fs.rmSync(scratchDirectory, { recursive: true, force: true });
});

test('anonymous admin playground navigation redirects to sign-in', async () => {
  const response = await fetch(`${origin}/admin/playground`, { redirect: 'manual' });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/login');
});

test('only the authenticated admin catalog includes hidden and disabled models', async () => {
  assert.equal((await fetch(`${origin}/api/models`)).status, 401);
  const admin = await fetch(`${origin}/api/models`, { headers: { cookie } });
  assert.equal(admin.status, 200);
  assert.deepEqual((await admin.json()).models.map(({ name, hidden, disabled }) => [name, hidden, disabled]).sort(), [
    ['chat', true, false], ['disabled', false, true], ['hidden', true, false], ['image', true, false], ['visible', false, false],
  ]);
  const publicList = await fetch(`${origin}/v1/models`);
  assert.equal(publicList.status, 200);
  assert.deepEqual((await publicList.json()).data.map(model => model.id), ['visible']);
});

test('public inference refuses admin sessions; a client key reaches request validation', async () => {
  const post = (route, headers) => fetch(`${origin}/v1/${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ model: 'missing' }),
  });
  for (const route of ['chat/completions', 'images', 'embeddings']) {
    assert.equal((await post(route, { cookie })).status, 401, route);
  }
  const response = await post('embeddings', { authorization: `Bearer ${clientKey}` });
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error.code, 'model_not_found');
});

const payloads = {
  'chat/completions': { model: 'chat', messages: [{ role: 'user', content: 'test' }] },
  images: { model: 'image', prompt: 'test' },
  embeddings: { model: 'hidden', input: 'test' },
};
function playground(route, headers, body = payloads[route]) {
  return fetch(`${origin}/api/admin/playground/${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...headers }, body: JSON.stringify(body),
  });
}

test('private inference refuses unauthenticated and cross-origin posts before routing', async () => {
  const count = calls.length;
  for (const route of Object.keys(payloads)) {
    assert.equal((await playground(route, { origin })).status, 401, route);
    assert.equal((await playground(route, { origin, authorization: `Bearer ${clientKey}` })).status, 401, route);
    assert.equal((await playground(route, { cookie, origin: 'https://other.example' })).status, 403, route);
  }
  assert.equal(calls.length, count);
});

test('same-origin admin sessions run hidden models, including streaming chat, without charging client keys', async () => {
  const before = await keys.getKeyMap();
  const start = calls.length;
  const headers = { origin, cookie };
  const chat = await playground('chat/completions', headers);
  assert.equal(chat.status, 200);
  assert.equal((await chat.json()).choices[0].message.content, 'fixture answer');
  const stream = await playground('chat/completions', headers, { ...payloads['chat/completions'], stream: true });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
  const events = (await stream.text()).split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim());
  assert.equal(events.pop(), '[DONE]');
  assert.ok(events.some(event => JSON.parse(event).choices?.[0]?.delta?.content === 'fixture chunk'));
  const image = await playground('images', headers);
  assert.equal(image.status, 200);
  assert.equal((await image.json()).data[0].b64_json, 'Zml4dHVyZQ==');
  const embedding = await playground('embeddings', headers);
  assert.equal(embedding.status, 200);
  assert.deepEqual((await embedding.json()).data[0].embedding, [0.25]);
  assert.deepEqual(calls.slice(start), [
    ['/v1/chat/completions', 'fixture-chat'], ['/v1/chat/completions', 'fixture-chat'],
    ['/v1/images', 'fixture-image'], ['/v1/embeddings', 'hidden'],
  ]);
  assert.deepEqual(await keys.getKeyMap(), before);
  const { default: Database } = await import('better-sqlite3');
  const audit = new Database(process.env.LOG_DB_PATH, { readonly: true });
  try {
    const rows = audit.prepare("SELECT api_key_id, key_name, data FROM request_logs WHERE type = 'request_end'").all();
    assert.equal(rows.length, 4);
    for (const row of rows) {
      assert.equal(row.api_key_id, 'admin:playground');
      assert.equal(row.key_name, 'Admin Playground');
      assert.equal(JSON.parse(row.data).request_context.source, 'admin-playground');
    }
  } finally {
    audit.close();
  }
});

# Nore Proxy

A unified LLM API gateway with OpenAI- and Anthropic-compatible client APIs, multi-provider upstream routing, and an admin interface.

## Features

- **Unified API gateway**: use OpenAI-compatible `/v1/chat/completions` or Anthropic-compatible `/v1/messages`, including Claude Code support.
- **Embedding passthrough**: OpenAI-compatible `/v1/embeddings` for any provider that speaks the general embeddings syntax (OpenRouter, DashScope compatible-mode, Voyage, Jina, Together, Mistral, Ollama), with Gemini's `embedContent` translated to and from the same shape.
- **Image generation**: OpenAI-compatible `/v1/images` and `/v1/images/generations` backed by OpenAI Images, OpenAI Images Generations, and Gemini Interactions adapters, with Google's Interactions surface translated to and from the same shape.
- **Multi-provider support**: API formats grouped into three categories — text (OpenAI, Anthropic, Gemini, OpenAI Responses, OpenAI Codex), image (OpenAI Images, OpenAI Images Generations, Gemini Interactions), and embedding (OpenAI Embeddings, Gemini Embeddings). An endpoint's format decides what every model behind it is.
- **Flexible model routing**: map public model names to specific backends or automatic target groups with fallback across models and providers.
- **Reliable key rotation**: distribute requests across API keys with sticky or round-robin selection, retry transient failures, and automatically skip unhealthy or rate-limited keys.
- **Outbound proxies**: route an endpoint's upstream traffic through an HTTP, SOCKS4, or SOCKS5 proxy, with credentials stored masked and applied to requests, model tests, and model fetches alike.
- **Normalized responses**: preserve streaming, reasoning, thinking, and generated-image content across supported formats.
- **Live management**: configure endpoints, models, proxies, headers, API formats, and runtime settings without restarting the server.
- **Request controls**: set per-endpoint generation policies and per-key request, token, and context limits.
- **Usage and cost tracking**: monitor requests, tokens, cache usage, and costs by user and model. Key holders sign in at `/login` to review their own usage and full request history.
- **Model uptime**: a public status page and admin dashboard scoring availability and time-to-first-token from real relay traffic.
- **Chat playground**: a public page for trying models directly, with saved conversations, file and image attachments, and generated images.
- **Admin dashboard**: manage configuration, test model connectivity, inspect request history and upstream errors, and view live logs.

## Quick Start

### Prerequisites
Node.js 18+ and npm

### Bare metal

1. Clone the repository
```bash
git clone https://github.com/norenaboi/nore-proxy.git
cd nore-proxy
```

2. Configure environment variables
```bash
cp .env.example .env
```

3. Install dependencies:
```bash
npm install
```

4. Run the server:
```bash
npm start
```

Once the server is running, open:

- Public UI: `http://localhost:8741`
- Sign in: `http://localhost:8741/login`
- Account: `http://localhost:8741/account`
- Models: `http://localhost:8741/models`
- Status: `http://localhost:8741/status`
- Public playground (client API key): `http://localhost:8741/playground`
- Admin playground (admin sign-in, no client API key): `http://localhost:8741/admin/playground`. Includes hidden models.

For development, use `npm run dev` for automatic restarts and `npm run typecheck` to run the TypeScript compiler without emitting files.

### Docker (Recommended)

1. Clone the repository:
```bash
git clone https://github.com/norenaboi/nore-proxy.git
cd nore-proxy
```

2. Configure environment variables
```bash
cp .env.example .env
```

3. Deploy:
```bash
docker compose up -d --build
```

When PostgreSQL is selected, nore-proxy connects to the configured server and runs its schema migrations before accepting traffic. Ensure the database exists and that the configured user can create and alter tables and indexes.

Compose uses bridge networking. Services running directly on the Docker host must use `host.docker.internal` instead of `localhost` in `DATABASE_URL` or `endpoints.json` (for example, `postgresql://user:password@host.docker.internal:5432/nore_proxy`). Internet-hosted database names work normally.

## Configuration

Environment variables configure server-level behavior that cannot be changed at runtime.

| Variable | Description | Default |
|----------|-------------|---------|
| `PORT` | Server port | 8741 |
| `MASTER_KEY` | Admin authentication key (min 16 chars) | required, no default |
| `ADMIN_MAX_ATTEMPTS` | Admin login attempts per minute per IP | 5 |
| `SESSION_TTL_HOURS` | Admin session lifetime | 24 |
| `CORS_ORIGIN` | Allowed CORS origin(s) | `*` |
| `DATABASE_URL` | Optional PostgreSQL URL. Only `postgres://` or `postgresql://` selects PostgreSQL; blank/unset uses SQLite. | unset |
| `LOG_DB_PATH` | SQLite request/error log and analytics database | `./logs/logs.db` |
| `API_KEY_DB_PATH` | SQLite client API-key database | `./logs/api_keys.db` |
| `KEY_STATE_DB_PATH` | SQLite upstream key-state database | `./logs/key_states.db` |
| `SESSION_DB_PATH` | SQLite admin-session database | `./logs/sessions.db` |
| `UPTIME_DB_PATH` | SQLite model-uptime database | `./logs/uptime.db` |
| `ANALYTICS_SECRET` | Salt for the non-secret per-key analytics identity. Changing it splits existing per-key history. | `MASTER_KEY` |

The server will not start if `MASTER_KEY` is missing or shorter than 16 characters.

## API Reference

### Admin Endpoints

All admin endpoints require authentication.

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/logs` | GET | View recent logs |
| `/api/keys` | GET | Get all API keys |
| `/api/keys` | POST | Add new API key |
| `/api/keys` | PUT | Update existing key |
| `/api/keys` | DELETE | Delete key |
| `/api/models` | GET | Get all models |
| `/api/models` | POST | Add new model |
| `/api/models` | PUT | Update existing model |
| `/api/models` | DELETE | Delete model |
| `/api/models/visibility` | PATCH | Toggle public discovery visibility |
| `/api/models/toggle` | PATCH | Enable/disable a model |
| `/api/models/test` | POST | Silent model connectivity test |
| `/api/model-usage` | GET | Get model usage statistics |
| `/api/model-stats` | GET | Cached per-model request and cost stats |
| `/api/endpoints` | GET | Get all endpoints |
| `/api/endpoints` | POST | Add new endpoint |
| `/api/endpoints` | PUT | Update existing endpoint |
| `/api/endpoints` | DELETE | Delete endpoint |
| `/api/endpoint-stats` | GET | Cached per-endpoint request and cost stats |
| `/api/endpoints/:version/models` | GET | Fetch an endpoint's upstream model list |
| `/api/proxies` | GET | Get all outbound proxies, passwords masked |
| `/api/proxies` | POST | Add new proxy |
| `/api/proxies` | PUT | Update existing proxy |
| `/api/proxies` | DELETE | Delete a proxy no endpoint references |
| `/api/uptime` | GET | Model availability and latency buckets |
| `/api/uptime/status` | GET | Uptime layer diagnostics |
| `/api/settings` | GET | Get all settings |
| `/api/settings` | PUT | Update settings |
| `/api/reload` | POST | Reload/Update configuration |
| `/api/logs/stream` | GET | SSE endpoint for live logs |
| `/api/logs/clear` | POST | Clear request logs |
| `/api/requests/filters` | GET | Get request-history filter options |
| `/api/requests` | GET | List and filter paginated request history |
| `/api/requests/:id` | GET | Inspect request routing, token, and cost details |
| `/api/errors/filters` | GET | Get upstream-error filter options |
| `/api/errors` | GET | List upstream error logs |
| `/api/errors/:id` | GET | Get error log details |
| `/api/errors` | DELETE | Clear error logs |
| `/api/endpoints/:version/keys` | GET | Get per-key health and stats |
| `/api/endpoints/:version/keys/reset` | POST | Re-enable a sidelined key |
| `/api/endpoints/:version/keys/reset-stats` | POST | Reset per-key usage and failure statistics |
| `/api/endpoints/:version/keys/disable` | POST | Manually disable a key |
| `/api/users` | GET | Get all users' usage stats |
| `/api/users/:keyId` | GET | Get individual user details |
| `/admin/logout` | POST | End the administrator session |

### Account Endpoints

`/login` accepts either a client API key or the master key. A client key opens
`/account`; the master key opens the admin panel. The submitted key is hashed and
matched against stored key hashes, and only that hash is kept — in memory, for
the life of the session — so no raw key is ever persisted. Sessions therefore do
not survive a server restart.

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/login` | POST | Exchange a key for a session; answers with the path to open |
| `/api/account/logout` | POST | End the account session |
| `/api/account/summary` | GET | The signed-in key's usage over 24h, 7d, 30d, and all time |
| `/api/account/requests` | GET | The signed-in key's paginated request history |

### Public Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/health` | GET | Health check |
| `/v1/models` | GET | View models |
| `/v1/chat/completions` | POST | OpenAI-format chat completions |
| `/v1/messages` | POST | Anthropic-format messages, Claude Code compatible |
| `/v1/images`, `/v1/images/generations` | POST | OpenAI-format image generation |
| `/v1/embeddings` | POST | OpenAI-format embeddings |
| `/api/summary` | GET | Summary of statistics |
| `/api/public-uptime` | GET | Status-page availability for publicly listed models |

## Architecture

### Tech Stack

- **Frontend:** Svelte 5 + TypeScript, bundled with Vite as three multi-page documents (public, admin, login)
- **Backend:** Node.js + Express + TypeScript (ESM, executed with `tsx`)
- **Storage:** Better-SQLite3 by default, with optional PostgreSQL
- **Testing:** A global `npm test` health check built on the Node.js Test Runner
- **Deployment:** Multi-stage Docker build with compiled frontend assets

## License
MIT License - see LICENSE file for details

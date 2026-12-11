# openBrain

openBrain is a sovereign, local-first personal memory system: a private PostgreSQL/pgvector knowledge store plus a Model Context Protocol (MCP) and REST server. It is designed for one owner's personal AI memory, not as a multi-user SaaS product.

The current implementation is a pair of custom Home Assistant OS (HAOS) add-ons:

- **OpenBrain Database** `1.2.0` — PostgreSQL 16 + pgvector, schema migrations, and backup hook.
- **OpenBrain MCP Server** `1.4.0` — Deno/TypeScript server exposing MCP tools, a JSON REST API, a small ingress dashboard, optional Telegram capture, and background embedding/backfill workers.

The design is two-node: a HAOS machine stores the brain and serves MCP/REST, while a separate inference machine runs local models behind a LiteLLM gateway. The server is based on ideas from Nate B. Jones' OB1 project, with substantial local modifications documented in the changelogs and source.

## Capabilities

Implemented now:

- **Thought capture** through MCP, REST, Home Assistant automations, or an optional Telegram bot.
- **Markdown-aware document chunking** with heading breadcrumbs used for embedding context.
- **Deduplicating upserts** using SHA-256 content fingerprints; repeated captures update rather than duplicate.
- **Local metadata extraction** for people, topics, dates, action items, and note type.
- **Offline-tolerant capture**: if LiteLLM is unreachable, thoughts are stored without embeddings and a background worker embeds them later.
- **Hybrid semantic + keyword search** over thoughts and wiki pages using Reciprocal Rank Fusion in SQL, with type/person/topic/source/date filters.
- **`recall`**: a one-call retrieval bundle intended for small local models.
- **Compiled wiki layer**: page index, page CRUD, bounded automatic consolidation from recent thoughts, provenance tracking, and structural audits.
- **Supersession workflow**: outdated-fact scans only propose replacements; a person must accept a proposal before an older thought is hidden from default search.
- **Retrieval evaluation set** with hit@5, hit@10, and MRR comparisons across runs.
- **Full and lite MCP profiles**: `/mcp` exposes 23 tools; `/mcp?profile=lite` exposes seven simpler tools.
- **JSON REST API** under `/api/*` for non-MCP clients, with an OpenAPI 3.1 description at `/openapi.json`.
- **v1.4.0 cockpit APIs**: direct thought reads, a compact graph projection without content bodies, and scoped Markdown document-mirror ingest/delete endpoints used by webTerminal.
- **Home Assistant integration**: ingress dashboard, `/stats.json`, `/capture`, `/jobs/consolidate`, watchdog health endpoint, and database backup hook.
- **Markdown export** of thoughts and wiki pages to the HA `/share` folder via the `export_brain` MCP tool.

## Limitations and non-goals

- **Single-owner security model.** One shared access key authorizes every MCP/REST operation, including read, write, delete, export, and ingestion. There are no users, roles, scopes, or per-client audit identities beyond a caller-supplied source string.
- **Plain HTTP on the LAN.** The MCP/API port is not TLS-terminated by the add-on. Run it only on a trusted LAN or behind a properly secured VPN/reverse proxy/tunnel. Never raw-port-forward it to the Internet. Prefer the `x-brain-key` header because keys in query strings can leak through logs and shell history.
- **Connected models can read private memory.** The server enforces local-only LiteLLM aliases for its own embedding/metadata/consolidation calls, but it cannot control what an external client does with memories after retrieval. Do not connect cloud-model sessions unless you intentionally accept that disclosure.
- **Personal data is stored in plaintext application records.** Protection depends on host access control, HAOS add-on isolation, backups, and network exposure; there is no application-level encryption at rest.
- **Schema is fixed to 768-dimensional embeddings.** Only same-dimension embedding-model swaps are drop-in; changing dimension requires a database migration and re-embedding plan.
- **Model choices are deliberately constrained.** `embed_model` must currently be the LiteLLM alias `embedding`; chat/metadata models must be local-only `knowledge_local_*` or `tooling_local_*` tier aliases. Direct model names and direct Ollama URLs are rejected at startup.
- **Local-model synthesis is imperfect.** Consolidation and conflict detection can make mistakes. Conflict handling is intentionally propose-only; search changes should be measured with the eval tools rather than assumed to help.
- **The REST surface does not mirror every MCP tool.** In particular, `update_thought` and `export_brain` are MCP-only in the current implementation. The REST API does cover capture, search/recall, reads, deletes, wiki CRUD, maintenance, conflicts, evals, graph, and document ingestion.
- **Telegram support is text-only in the integrated add-on.** Voice, photo, and document handling described in older root-level instructions is not implemented by `openbrain-mcp/src/telegram.ts`. Telegram is also an external cloud transport even though capture processing is local.
- **Document mirroring is API-driven, not a file watcher.** webTerminal or another caller must invoke the ingest/delete endpoints when source files change.
- **No automated test suite exists.** `deno task check` is the only built-in static verification task; live verification requires Docker, Postgres, and usually a LiteLLM endpoint.
- **Availability is environment-dependent.** If the inference machine is asleep or unreachable, capture still stores data but semantic search degrades to keyword-only until backfill completes.

## Repository layout

| Path | Purpose |
|---|---|
| `openbrain-postgres/` | PostgreSQL/pgvector HAOS add-on, frozen baseline schema, migrations, backup hook |
| `openbrain-mcp/` | Deno/TypeScript MCP/REST server HAOS add-on |
| `repository.yaml` | HAOS add-on repository metadata |
| `.github/workflows/builder.yml` | Optional manual workflow for prebuilding add-on images; not currently required |
| `openbrain-mcp/dev/` | Synthetic dev corpus and seeding helper; never use against the real brain |
| `nvidia-nim-sync/` | Ancillary Node-A/LiteLLM operator utility, not part of the HAOS runtime |
| `CONNECTING.md`, `userInstructions.md`, `docs/` | Historical/operator notes; treat as secondary to this README, the add-on `DOCS.md` files, and the current source |

## Setup

### Requirements

- Home Assistant OS with the Community Add-on Store flow available for custom repositories.
- Docker/HAOS ability to build local add-on images (the default path). Architectures declared by both add-ons are `amd64` and `aarch64`.
- A reachable LiteLLM gateway serving local models through the expected aliases:
  - `embedding` for 768-dimensional embeddings.
  - `knowledge_local_high` (or another allowed local tier) for consolidation.
  - Optionally `tooling_local_*` or a lower `knowledge_local_*` alias for fast metadata extraction.
- Strong, non-default values for the database password and MCP access key.

### Install on HAOS

1. In Home Assistant, add this repository as a custom add-on repository:
   `https://github.com/rustytek/haOpenBrain`
2. Install **OpenBrain Database** first.
   - Set a strong `db_password`; keep or record `db_name` and `db_user`.
   - Start it and check the log for successful migration lines.
   - PostgreSQL port 5432 is intentionally not exposed to the LAN.
3. Install **OpenBrain MCP Server**.
   - Set `mcp_access_key` to a strong unique secret.
   - Set `litellm_url` to the LiteLLM gateway and `litellm_api_key` if the gateway requires one.
   - Keep `embed_model: embedding` and `chat_model: knowledge_local_high` unless you deliberately choose another allowed local alias.
   - Set database name/user/password to match the database add-on.
   - Leave `postgres_host` empty for Supervisor auto-discovery unless the logs tell you discovery failed.
4. Start the MCP server. Version 1.4.0 requires database add-on 1.2.0 / migration `003_search_supersession_provenance_eval.sql` and waits for that schema at startup.
5. Verify the watchdog endpoint from a machine on the LAN:

   ```bash
   curl http://<haos-host>:8000/health
   ```

   Expected shape: `{"status":"ok","version":"1.4.0"}`.

Detailed operator configuration and Home Assistant automation examples are in `openbrain-mcp/DOCS.md` and `openbrain-postgres/DOCS.md`.

## Usage

### MCP clients

Use endpoint `http://<haos-host>:8000/mcp` with header `x-brain-key: <mcp_access_key>`. For small local models, use `http://<haos-host>:8000/mcp?profile=lite`.

Full-profile tools include capture, search/recall, recent/stats, update/delete, wiki CRUD, consolidation/audit, conflict review, supersession, eval management, and export.

### REST clients

Authenticate every `/api/*` call with `x-brain-key`. Examples:

```bash
curl -X POST "http://<haos-host>:8000/api/thoughts" \
  -H "x-brain-key: $OPENBRAIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"content":"A concise note worth remembering.","source":"manual"}'

curl -H "x-brain-key: $OPENBRAIN_KEY" \
  "http://<haos-host>:8000/api/search?q=project+status&limit=10"
```

Useful endpoints include:

- `POST /api/thoughts`, `GET /api/thoughts/{id}`, `DELETE /api/thoughts/{id}`
- `GET /api/search`, `GET /api/recall`, `GET /api/recent`, `GET /api/stats`
- `GET/PUT/DELETE /api/wiki/{name}`, `GET /api/wiki`, `POST /api/consolidate`, `GET /api/audit`
- conflict, eval, supersession, graph, and document-ingest endpoints described by `/openapi.json`

`/openapi.json` describes the API shape without requiring authentication; calling the API itself still requires the access key.

### Home Assistant operation

- Click **OpenBrain** in the HA sidebar for the read-only ingress dashboard.
- Use `POST /capture` for simple HA automation captures and `POST /jobs/consolidate` for nightly consolidation plus conflict scanning.
- The database add-on writes a logical `pg_dump` to `/data/backup/openbrain.sql` before HA backups.
- `export_brain` writes Markdown under `/share/openbrain/export`; treat exports as highly sensitive personal data.

## Development and verification

There is no build step for the TypeScript server beyond Deno dependency caching, and there is no automated test suite.

Run the static typecheck:

```bash
cd openbrain-mcp
deno task check
```

For a local dev database, build the actual add-on image so the baseline schema **and migrations** are applied:

```bash
docker build -t openbrain-postgres-dev ./openbrain-postgres
docker run --rm --name openbrain-dev-db \
  -e POSTGRES_PASSWORD=dev \
  -e POSTGRES_DB=openbrain \
  -e POSTGRES_USER=openbrain \
  -p 5432:5432 \
  openbrain-postgres-dev
```

Then run the server locally:

```bash
cd openbrain-mcp
MCP_ACCESS_KEY=dev \
LITELLM_URL=http://localhost:4000 \
POSTGRES_HOST=localhost \
POSTGRES_DB=openbrain \
POSTGRES_USER=openbrain \
POSTGRES_PASSWORD=dev \
deno task start
```

LiteLLM does not need to be reachable for the server to boot; embeddings and metadata extraction will simply remain pending or fail over to backfill behavior. Do not test against the production brain. `openbrain-mcp/dev/synthetic.json` is an invented corpus and `dev/seed.ts` can load it into a disposable dev instance:

```bash
cd openbrain-mcp
deno run --allow-net --allow-read --allow-write dev/seed.ts http://127.0.0.1:8000 dev
```

Before changing search behavior, create or use eval cases and compare `run_eval` before and after. Schema changes require a new numbered migration; never edit the frozen baseline `init.sql` for an upgrade.

# AGENTS.md — openBrain

This is the authoritative project and agent-instruction file for this repository. `CLAUDE.md` is only a compatibility pointer. Read this file before changing code, schema, add-on config, or documentation.

## Project overview

**openBrain** is a sovereign, local-first personal memory system: a private PostgreSQL/pgvector knowledge store plus a Deno/TypeScript MCP and REST server. It is designed for one owner's personal AI memory, not as a multi-user SaaS product.

The implementation is two custom HAOS add-ons in this repository:

| Add-on | Current version | Purpose |
|---|---:|---|
| `openbrain-postgres/` | `1.2.0` | PostgreSQL 16 + pgvector, schema migrations, backup hook; database port intentionally not exposed to the LAN |
| `openbrain-mcp/` | `1.4.0` | MCP server, REST API, ingress dashboard, Telegram capture bot, embedding/backfill workers |

`repository.yaml` makes the repository a Home Assistant OS add-on repository at `https://github.com/rustytek/haOpenBrain`. The design was originally inspired by Nate B. Jones' OB1 project, but the current source and changelogs are authoritative; `openBrainDesign.md` is a historical blueprint, not a description of every implemented detail.

## Architecture and data flow

### Two-node deployment

- **Node B — storage and serving (HAOS):** runs the database and MCP add-ons. The add-ons communicate over the HAOS internal network. Only the MCP/API port (`8000/tcp`) is exposed to the LAN; PostgreSQL is internal-only.
- **Node A — inference gateway:** runs local model runtimes behind LiteLLM. OpenBrain must call LiteLLM only, never Ollama/MLX/etc. directly, and must address models only by approved local tier aliases.

HAOS add-ons are single-container `config.yaml` + `Dockerfile` packages, not docker-compose services. The optional GitHub workflow can prebuild images manually, but neither add-on currently declares a prebuilt `image:`; HAOS builds locally by default.

### Model routing rules (hard requirement)

`assertLiteLLMOnly()` in `openbrain-mcp/src/config.ts` runs at startup and refuses misconfiguration:

- `embed_model` must be the LiteLLM alias `embedding` (dimension-locked to the 768-dimensional embedding model behind that alias).
- `chat_model` and `meta_model` must match `knowledge_local_{high,med,low}` or `tooling_local_{high,med,low}`.
- A LiteLLM URL pointing at Ollama's direct port is rejected.
- Direct concrete model names are rejected even if they happen to resolve, because aliases let Node A swap underlying models without editing this add-on.

Do not weaken this guard. The brain's content must not be sent to a cloud model by server-side inference paths.

### Capture and embedding flow

1. `capture_thought` / REST `/api/thoughts` / HA `/capture` / Telegram text capture call `captureThought()` in `src/brain.ts`.
2. `src/chunk.ts` splits larger Markdown at H1-H3 and paragraph boundaries, re-merging up to about 1800 characters and carrying a heading breadcrumb for embedding only.
3. `src/llm.ts` batches chunk embeddings through LiteLLM and extracts metadata through the configured metadata model. All LiteLLM calls have timeouts.
4. A SHA-256 fingerprint deduplicates content. Ordinary captures use normalized content only; document mirrors namespace the fingerprint by document path so repeated boilerplate in different files does not collapse them.
5. Rows are upserted through SQL `upsert_thought()`. If LiteLLM is unavailable, the row is still stored with `embedding NULL` and/or `pending_metadata`.
6. `src/backfill.ts` runs every 60 seconds in batches of 16, embedding pending/out-of-model-stamp thoughts and wiki pages and re-extracting pending metadata when LiteLLM returns.

Embeddings sent to the model are capped at 6000 characters in `llm.ts`. The database vector type is fixed at `vector(768)`.

### Search and recall flow

- `search()` embeds the query when possible and calls SQL `brain_search()`.
- `brain_search()` performs Reciprocal Rank Fusion over pgvector cosine rank and PostgreSQL full-text rank, across both thoughts and wiki pages, with optional type/person/topic/source/date filters.
- If query embedding fails, the NULL vector path intentionally degrades to keyword-only search rather than failing.
- Superseded thoughts are excluded unless `include_superseded` is set.
- `recall` performs one search and formats a compact dated bundle of up to two wiki pages and six notes; it does not call an LLM.
- There is currently no cross-encoder/reranking stage; `brain.ts` marks where one would go.

### Wiki, consolidation, and provenance

- `wiki_pages` are compiled synthesis pages with slugs, one-line summaries, markdown bodies, `kind`, embeddings, and `sources` (thought UUIDs). `sources` deliberately has no foreign key so deleted source thoughts remain visible to audits as missing provenance.
- `consolidate_brain` / `POST /api/consolidate` / `POST /jobs/consolidate` reads up to 200 non-superseded thoughts since the watermark, picks at most 8 mentioned people/topics, and uses the local chat model to create/update pages. At most 30 thoughts are supplied per page.
- `brain_audit` reports orphan pages, broken wikilinks, stale pages, uncovered frequent topics, pages built from superseded/deleted sources, pending conflicts, last eval score, and pending backfill.

### Supersession and conflict scanning

- Supersession keeps the old row but hides it from default search. `superseded_by` references the replacement `ON DELETE SET NULL`, so deleting the replacement makes the older thought current again.
- The conflict scanner compares recent thoughts with close older thoughts and asks the local model whether the newer one replaces the older.
- It is **propose-only by design**: rows go into `thought_conflicts`; only explicit human acceptance through `resolve_conflict` calls `supersedeThought()`. Never add automatic acceptance. On the synthetic corpus the local judge found genuine replacements but also produced wrong proposals.

### v1.4.0 document mirror and graph APIs

`src/graphrest.ts` adds cockpit-oriented REST endpoints:

- `GET /api/thoughts/{id}` — direct read of one thought with metadata and supersession state.
- `GET /api/graph` — compact node/edge projection over wiki pages and current thoughts. It returns ids, titles, kinds, categories, dates, degrees, provenance edges, and wikilink edges, deliberately not content bodies.
- `POST /api/ingest/document` — ingest or replace one Markdown document mirror keyed by metadata `source` + `document_path`; stale chunks for that same document are deleted after replacement chunks have been written.
- `POST /api/ingest/document/delete` — delete that scoped mirror after the source file disappears.

Document identity is metadata-only; no migration was required. These endpoints are not a filesystem watcher — webTerminal or another caller must invoke them.

## Repository layout

| Path | Purpose |
|---|---|
| `openbrain-postgres/config.yaml` | HAOS add-on manifest, currently version `1.2.0` |
| `openbrain-postgres/Dockerfile` | `pgvector/pgvector:pg16` image with init/migration/backup scripts |
| `openbrain-postgres/init.sql` | Frozen v1 baseline; runs only on a brand-new PGDATA |
| `openbrain-postgres/migrations/` | Numbered additive schema migrations `001` through `003` |
| `openbrain-postgres/run.sh` | Reads options, syncs password on existing DBs, applies migrations, starts Postgres |
| `openbrain-postgres/apply_migrations.sh` | Idempotent migration runner tracked in `schema_migrations` |
| `openbrain-postgres/backup_pre.sh` | `pg_dump` to `/data/backup/openbrain.sql` before HA backups |
| `openbrain-mcp/config.yaml` | HAOS add-on manifest, currently version `1.4.0` |
| `openbrain-mcp/src/config.ts` | Env parsing, `VERSION`, `REQUIRED_MIGRATION`, model allowlist, key comparison |
| `openbrain-mcp/src/index.ts` | Hono app, MCP transports, auth, health/stats/capture/jobs/dashboard routes, startup order |
| `openbrain-mcp/src/rest.ts` | Core `/api/*` REST surface and OpenAPI 3.1 spec |
| `openbrain-mcp/src/graphrest.ts` | Direct thought read, compact graph, document-mirror ingestion/deletion |
| `openbrain-mcp/src/tools.ts` | Full and lite MCP tool registration |
| `openbrain-mcp/src/brain.ts` | Capture/search/recall/supersession/stats shared core |
| `openbrain-mcp/src/wiki.ts` | Wiki CRUD, consolidation, provenance, audit |
| `openbrain-mcp/src/conflicts.ts` | Outdated-fact scan/review/resolve logic |
| `openbrain-mcp/src/evals.ts` | Retrieval eval cases and runs |
| `openbrain-mcp/src/backfill.ts` | Embedding/metadata/page backfill worker |
| `openbrain-mcp/src/telegram.ts` | Integrated fail-closed Telegram text bot |
| `openbrain-mcp/src/llm.ts`, `chunk.ts`, `db.ts`, `ui.ts` | LiteLLM client, chunker, Postgres pool/state/logging, ingress dashboard |
| `openbrain-mcp/dev/` | Synthetic corpus and seeding helper for disposable dev databases only |
| `.github/workflows/builder.yml` | Manual optional add-on image build workflow |
| `nvidia-nim-sync/` | Ancillary LiteLLM operator utility for NVIDIA NIM catalogue sync; not part of the HAOS brain runtime |
| `openBrainDesign.md`, `userInstructions.md`, `CONNECTING.md`, `docs/` | Historical/operator documentation; verify against source before trusting |

## Database schema and migrations

`init.sql` is the frozen v1 baseline. **Never edit `init.sql` for a schema change.** Add a numbered file in `openbrain-postgres/migrations/`; fresh installs converge through `02-migrations.sh`, while existing databases migrate during `run.sh` startup. Migration failures are logged loudly but Postgres still starts so it remains diagnosable.

Current migration chain:

1. `001_embedding_model_hnsw_rrf.sql` — `embedding_model`, HNSW vector index, pending-row index, `upsert_thought` v2, `hybrid_search()` RRF.
2. `002_wiki_ops_state.sql` — `wiki_pages`, append-only `ops_log`, durable KV `app_state`.
3. `003_search_supersession_provenance_eval.sql` — supersession columns, content/metadata-only `updated_at` trigger, wiki embeddings/provenance, `thought_conflicts`, `eval_cases`/`eval_runs`, unified filtered `brain_search()`.

Important tables and fields:

- `thoughts`: UUID `id`, `content`, nullable `embedding vector(768)`, `embedding_model`, JSONB `metadata`, unique `content_fingerprint`, `created_at`, `updated_at`, `superseded_by`, `superseded_at`, `superseded_note`.
- Thought metadata conventionally includes `people`, `action_items`, `dates_mentioned`, `topics`, `type` (`observation|task|idea|reference|person_note`), `source`, `embed_context`, `doc_fingerprint`, `pending_metadata`; document mirrors add `document_path`, `document_title`, `document_modified_at`, `ingested_at`.
- `wiki_pages`: slug `name`, `title`, `summary`, `content`, `kind` (`concept|entity|summary|synthesis|overview`), nullable embedding/model, `sources` UUID array.
- `thought_conflicts`: pending/dismissed/accepted/rejected pairwise judgements.
- `eval_cases` / `eval_runs`: retrieval test questions and hit@5, hit@10, MRR history.
- `ops_log`: append-only operation provenance. Logging failure must not break the operation.
- `app_state`: durable KV such as Telegram offset and consolidation/conflict watermarks.
- `schema_migrations`: applied migration names.

`REQUIRED_MIGRATION` in `openbrain-mcp/src/config.ts` is currently `003_search_supersession_provenance_eval.sql`. The MCP server waits up to about five minutes for it, then exits so the Supervisor restarts it. Bump this constant when a server release requires a newer migration.

## MCP and HTTP surfaces

### MCP tools

Full profile `/mcp` currently exposes 23 tools:

- Retrieval/capture: `recall`, `capture_thought`, `search_thoughts`, `browse_recent`, `brain_stats`
- Thought maintenance: `update_thought`, `delete_thought`, `supersede_thought`, `restore_thought`
- Wiki: `get_index`, `read_page`, `write_page`, `delete_page`, `consolidate_brain`, `brain_audit`
- Conflict review: `find_conflicts`, `review_conflicts`, `resolve_conflict`
- Evals: `add_eval_case`, `list_eval_cases`, `delete_eval_case`, `run_eval`
- Export: `export_brain`

Lite profile `/mcp?profile=lite` exposes exactly seven tools: `recall`, `capture_thought`, `read_page`, `write_page`, `review_conflicts`, `resolve_conflict`, `add_eval_case`.

`src/index.ts` creates a new `StreamableHTTPTransport` per request and injects an `Accept: application/json, text/event-stream` header when clients omit it; both behaviors are deliberate compatibility requirements.

### HTTP routes

Authentication for `/mcp`, `/api/*`, `/stats.json`, `/capture`, and `/jobs/consolidate` is the shared `mcp_access_key`, supplied as `x-brain-key` preferably or `?key=` as a fallback. Keys are compared by digest rather than raw secret comparison. `/health` is intentionally unauthenticated for the Supervisor watchdog. `/openapi.json` is an unauthenticated description of the API shape; it does not authorize calls. `/` is only served to the HA ingress proxy and returns 404 on the ordinary LAN port.

Core REST coverage includes capture, direct read, delete, search, recall, recent, stats, wiki CRUD, consolidate, audit, conflict scan/list/resolve, eval CRUD/run, supersede/restore, graph, and document ingest/delete. It does **not** currently expose REST equivalents of MCP `update_thought` or `export_brain`, despite older broad claims that REST mirrors every tool.

Separate Home Assistant routes:

- `POST /capture` — simple automation capture, source defaults to `ha`.
- `POST /jobs/consolidate` — consolidation plus conflict scan.
- `GET /stats.json` — REST-sensor-friendly stats payload.

## Build, run, deployment, and verification commands

### Static verification

```bash
cd openbrain-mcp
deno task check
```

There is no automated test suite, lint task, or CI test workflow. Treat typecheck plus careful live/dev verification as the current standard.

### Local disposable development database

Use the real add-on image so both the baseline and migrations are applied:

```bash
docker build -t openbrain-postgres-dev ./openbrain-postgres
docker run --rm --name openbrain-dev-db \
  -e POSTGRES_PASSWORD=dev \
  -e POSTGRES_DB=openbrain \
  -e POSTGRES_USER=openbrain \
  -p 5432:5432 \
  openbrain-postgres-dev
```

Do **not** use the older pattern of mounting only `init.sql` into a stock pgvector container for a full server test: that produces a v1 schema without the migrations the current server waits for.

### Local MCP server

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

LiteLLM does not have to be reachable for the server to boot; capture becomes pending and semantic search degrades until backfill succeeds. Use a real LiteLLM URL when testing embedding/model behavior.

### Synthetic dev corpus

`openbrain-mcp/dev/synthetic.json` is invented test data. `dev/seed.ts` loads it over REST and creates eval cases:

```bash
cd openbrain-mcp
deno run --allow-net --allow-read --allow-write dev/seed.ts http://127.0.0.1:8000 dev
```

Never point this at the production brain. `dev/.ids.json` is generated/ignored and must not be committed.

### HAOS deployment/update discipline

Required on every user-visible add-on change:

1. Bump `version:` in the affected add-on's `config.yaml`; HAOS only offers updates when it changes.
2. Keep `VERSION` in `openbrain-mcp/src/config.ts` synchronized with the MCP add-on version.
3. Add a `CHANGELOG.md` entry in the affected add-on.
4. Add a numbered migration for schema changes; never edit `init.sql` for upgrades.
5. Bump `REQUIRED_MIGRATION` when the MCP server depends on new schema.
6. Do not casually upgrade the PostgreSQL base-image major version; persistent PGDATA requires a planned upgrade path.

Install database add-on 1.2.0 before/with MCP server 1.3.0+ because migration 003 is required. The MCP server currently waits for migration 003 at startup.

### Verification checklist for changes

- Run `deno task check` for TypeScript changes.
- Verify migration SQL in a disposable database, including fresh-init and upgrade paths when possible.
- Check add-on logs for migration success, Postgres discovery, LiteLLM model list, and startup fatal/warning lines.
- `curl http://<host>:8000/health` for process health; use an authorized `/api/stats` call for database connectivity.
- Before/after search changes, run `run_eval` on relevant cases. Do not rely on impressions alone.

## Project conventions and constraints

- **Privacy-first local inference:** do not route brain content to cloud providers through server-side embedding, metadata, consolidation, or conflict-judging paths. Do not add cloud aliases to the allowlist without explicit owner direction.
- **Cloud-agent development rule:** do not develop against or inspect the real personal brain from a cloud-model session. Use a disposable dev database and synthetic notes. Never copy real memory contents into prompts, tests, docs, logs, commits, issues, or eval fixtures.
- **No direct model runtime calls:** all inference goes through LiteLLM tier aliases.
- **No automatic memory hiding:** conflict scanning remains propose-only; human review is mandatory.
- **Measure retrieval changes:** use eval cases before/after changing search, chunking, prefixes, models, or ranking.
- **Do not expose PostgreSQL:** `openbrain-postgres/config.yaml` intentionally has no LAN `ports` entry. Keep it that way unless the owner explicitly requests a threat-model change.
- **Do not expose the MCP/API server raw to the Internet.** It is plaintext HTTP with one shared key. Any tunnel/VPN/reverse-proxy exposure is an operational decision outside this repo and must preserve authentication/TLS.
- **Prefer header auth.** Query-string keys are supported for compatibility but are easier to leak.
- **Do not log memory bodies.** Telegram and app logging intentionally avoid message contents. Preserve that property.
- **Deno Postgres gotcha:** `float8`/`numeric` values can arrive as strings; wrap in `Number()` before arithmetic or returning numeric JSON.
- **Add-on host discovery:** `openbrain-mcp/run.sh` derives the custom-repository slug prefix from `/addons/self/info` before querying the database add-on IP. Do not hard-code a bare slug; custom repo installs get prefixed slugs.
- **Document mirrors are scoped:** ingest/delete must only affect rows matching both `source` and `document_path`; never let them delete ordinary captures.
- **Secrets:** never commit access keys, database passwords, LiteLLM keys, Telegram tokens, exports, backups, personal memory dumps, or `.ids.json`. The HAOS default values are placeholders and must be changed operationally.
- **Do not commit or push as part of routine edits unless the user explicitly asks.** Git operations are managed centrally in this workspace.

## Operational, privacy, and security notes

- The database contains highly personal memory data. Treat every database dump, export, eval case, search result, and page body as sensitive even when individual facts look mundane.
- The MCP/API port is exposed on the LAN by design for local clients. There is one shared key, no per-user identity, no roles/scopes, no TLS in the add-on, and no application-level encryption at rest.
- Anyone or anything given the key can read, write, delete, export, and ingest memories. Rotate it if exposure is suspected.
- The server-side local-only alias guard does not prevent a connected client from copying retrieved memories to a cloud provider. Client choice is part of the privacy boundary.
- Traffic between the MCP add-on and LiteLLM is plain HTTP in the normal deployment. Keep it on trusted local infrastructure or secure it externally.
- PostgreSQL backup output `/data/backup/openbrain.sql` and Markdown exports under `/share/openbrain/export` are sensitive plaintext artifacts.
- `openbrain-postgres/config.yaml` currently declares `db_password` as plain `str`, not a masked `password` schema type. Be careful with screenshots, backups, and config sharing; changing that is a separate code/config fix, not a documentation edit.
- Telegram is optional and fail-closed: the bot starts only with both a token and a non-empty numeric user-ID allowlist. It uses outbound long polling, private text chats only, silent drops for strangers, backlog age filtering, rate limiting, and no message-body logs. It ignores non-text messages. Despite local processing, Telegram transport itself is an external cloud service.
- Older root docs describing voice/photo/document Telegram handling refer to a separate historical Python bot pattern, not the integrated Deno bot currently shipping in the add-on.
- `nvidia-nim-sync/` registers cloud NVIDIA NIM models in LiteLLM for broader operator use. It is not used by the HAOS brain runtime and does not make those models valid for OpenBrain memory processing.

## Documentation drift warnings

This repository contains older point-in-time operator notes. Do not treat them as authoritative without checking source:

- `userInstructions.md` is largely v1.0-era: wrong repository URL, old six-tool list, stale install instructions, and a separate Python Telegram bot design that does not match the integrated text-only bot.
- `docs/nodeA-mac-setup.md` and `docs/nodeB-haos-setup.md` contain personal exact network details, stale versions/configuration, and old operational statements. Do not copy exact addresses or credentials-shaped examples into public-facing docs.
- `CONNECTING.md` is conceptually useful but has drifted: it predates v1.4.0 cockpit endpoints and incorrectly suggests direct model names remain acceptable. The startup allowlist in `src/config.ts` is authoritative.
- `openBrainDesign.md` is the original blueprint and even contains an obsolete note about using a community Postgres add-on; the implemented design uses two custom add-ons.

When updating those files is not in scope, do not repeat their stale claims in `README.md` or this file.

## Quick reference for common agent tasks

| Task | Start here |
|---|---|
| Change capture/search behavior | `openbrain-mcp/src/brain.ts`, `chunk.ts`, `llm.ts`; measure with `run_eval` |
| Change REST API | `openbrain-mcp/src/rest.ts` and `graphrest.ts`; update OpenAPI spec in the same file |
| Change MCP tools | `openbrain-mcp/src/tools.ts`; keep lite profile intentionally small |
| Change schema | new file in `openbrain-postgres/migrations/`; update changelogs/version/required migration as applicable |
| Change wiki consolidation/audit | `openbrain-mcp/src/wiki.ts` |
| Change conflict scanning | `openbrain-mcp/src/conflicts.ts`; preserve propose-only behavior |
| Change backfill | `openbrain-mcp/src/backfill.ts` |
| Change HAOS packaging | add-on `config.yaml`, `Dockerfile`, `run.sh`; follow versioning discipline |
| Verify implementation truth | source + add-on changelogs, not historical root notes |

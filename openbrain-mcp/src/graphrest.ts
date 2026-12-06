// Cockpit-oriented REST additions: direct thought reads, document mirror
// ingestion, and a compact graph projection. Kept separate so the core REST
// surface remains a direct mirror of the MCP tools.

import { Hono } from "hono";
import { captureThought } from "./brain.ts";
import { logOp, withConn } from "./db.ts";
import { slugify } from "./wiki.ts";

// deno-lint-ignore no-explicit-any
export function mountGraphRest(app: Hono<any>): void {
  app.get("/api/thoughts/:id", async (c) => {
    const id = c.req.param("id");
    const row = await withConn(async (conn) => {
      const r = await conn.queryObject<Record<string, unknown>>(
        `SELECT id, content, metadata, content_fingerprint, embedding_model, superseded_by,
                superseded_at, superseded_note, created_at, updated_at
         FROM thoughts WHERE id = $1::uuid`,
        [id],
      );
      return r.rows[0] ?? null;
    });
    if (!row) return c.json({ error: "not found" }, 404);
    return c.json(row);
  });

  // Document mirror ingestion used by webTerminal's cockpit sync. Replacement
  // is scoped to source+document_path. It never touches ordinary captures.
  app.post("/api/ingest/document", async (c) => {
    let body: { path?: string; content?: string; source?: string; title?: string; modified_at?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const path = body.path?.trim() ?? "";
    const content = body.content ?? "";
    const source = body.source?.trim() || "cockpit-ingest";
    if (!path || path.length > 500 || path.includes("\0")) return c.json({ error: "path is required" }, 400);
    if (!content.trim() || content.length > 400_000) return c.json({ error: "content must be 1..400000 characters" }, 400);
    if (!/^[a-z0-9][a-z0-9_-]{1,80}$/.test(source)) return c.json({ error: "invalid source" }, 400);

    const r = await captureThought(content, source, {
      document_path: path,
      document_title: body.title ?? path.split("/").pop() ?? path,
      document_modified_at: body.modified_at ?? null,
      ingested_at: new Date().toISOString(),
    });
    const removed = await withConn(async (conn) => {
      const del = await conn.queryObject<{ id: string }>(
        `DELETE FROM thoughts
         WHERE metadata->>'source' = $1 AND metadata->>'document_path' = $2
           AND NOT (id = ANY($3::uuid[])) RETURNING id`,
        [source, path, r.ids],
      );
      return del.rows.length;
    });
    await logOp("ingest-document", source, path, { chunks: r.chunks, removed });
    return c.json({ ids: r.ids, chunks: r.chunks, removed, pending_embedding: r.pendingEmbedding });
  });

  app.post("/api/ingest/document/delete", async (c) => {
    let body: { path?: string; source?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const path = body.path?.trim() ?? "";
    const source = body.source?.trim() || "cockpit-ingest";
    if (!path || path.length > 500 || path.includes("\0")) return c.json({ error: "path is required" }, 400);
    const ids = await withConn(async (conn) => {
      const r = await conn.queryObject<{ id: string }>(
        `DELETE FROM thoughts WHERE metadata->>'source' = $1 AND metadata->>'document_path' = $2 RETURNING id`,
        [source, path],
      );
      return r.rows.map((x) => x.id);
    });
    await logOp("ingest-delete", source, path, { chunks: ids.length });
    return c.json({ deleted: ids.length, ids });
  });

  // Compact graph projection. Ids/titles/kinds/categories/dates/edges only;
  // content is deliberately fetched one node at a time through the read APIs.
  app.get("/api/graph", async (c) => {
    const limit = Math.min(parseInt(c.req.query("limit") ?? "3000") || 3000, 5000);
    const kind = c.req.query("kind") ?? "all";
    const includeWiki = kind === "all" || kind === "wiki";
    const includeThoughts = kind === "all" || kind === "thoughts";

    const pages = includeWiki ? await withConn(async (conn) => {
      const r = await conn.queryObject<{
        name: string; title: string; kind: string; created_at: Date; updated_at: Date; sources: string[]; content: string;
      }>(`SELECT name, title, kind, created_at, updated_at, sources, content FROM wiki_pages ORDER BY updated_at DESC`);
      return r.rows;
    }) : [];
    const thoughts = includeThoughts ? await withConn(async (conn) => {
      const r = await conn.queryObject<{
        id: string; title: string; metadata: Record<string, unknown>; created_at: Date; updated_at: Date;
      }>(
        `SELECT id, left(split_part(content, E'\n', 1), 100) AS title, metadata, created_at, updated_at
         FROM thoughts WHERE superseded_at IS NULL ORDER BY updated_at DESC LIMIT $1`,
        [limit],
      );
      return r.rows;
    }) : [];

    type Node = { id: string; title: string; kind: string; category: string; updated_at: string; created_at: string; degree: number };
    const nodes: Node[] = [];
    const edges: { from: string; to: string; type: string }[] = [];
    const pageIds = new Set(pages.map((p) => `page:${p.name}`));
    const thoughtIds = new Set(thoughts.map((t) => `thought:${t.id}`));

    for (const p of pages) {
      nodes.push({
        id: `page:${p.name}`, title: p.title, kind: p.kind, category: "wiki",
        created_at: new Date(p.created_at).toISOString(), updated_at: new Date(p.updated_at).toISOString(), degree: 0,
      });
      for (const src of p.sources ?? []) {
        if (thoughtIds.has(`thought:${src}`)) edges.push({ from: `page:${p.name}`, to: `thought:${src}`, type: "compiled_from" });
      }
      const links = new Set<string>();
      for (const m of p.content.matchAll(/\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g)) links.add(slugify(m[1].trim()));
      for (const target of links) if (pageIds.has(`page:${target}`)) edges.push({ from: `page:${p.name}`, to: `page:${target}`, type: "wikilink" });
    }
    for (const t of thoughts) {
      const meta = t.metadata ?? {};
      const topics = Array.isArray(meta.topics) ? meta.topics : [];
      const category = String(meta.source ?? topics[0] ?? meta.type ?? "notes");
      nodes.push({
        id: `thought:${t.id}`, title: t.title || "Untitled note", kind: String(meta.type ?? "observation"), category,
        created_at: new Date(t.created_at).toISOString(), updated_at: new Date(t.updated_at).toISOString(), degree: 0,
      });
    }

    const degree = new Map<string, number>();
    for (const e of edges) {
      degree.set(e.from, (degree.get(e.from) ?? 0) + 1);
      degree.set(e.to, (degree.get(e.to) ?? 0) + 1);
    }
    for (const n of nodes) n.degree = degree.get(n.id) ?? 0;
    return c.json({ nodes: nodes.slice(0, limit), edges, generated_at: new Date().toISOString() });
  });
}

// relaton-api-js#180: read-only SPARQL 1.1 endpoint over a flavor's RDF
// snapshot (N-Triples of the Relaton ontology), evaluated by Oxigraph
// compiled to WebAssembly inside the Worker.
//
// Measured against the real dumps (2026-12-21): Oxigraph's WASM store
// takes ~0.5 KB per triple and N-Triples averages ~64 B/triple, so a
// flavor graph costs roughly 8x its N-Triples size in the WASM heap. A
// Workers isolate is capped at 128 MB (JS heap + WebAssembly together).
// The budget below is 4 MiB of N-Triples (~65k triples, ~33 MB WASM),
// leaving headroom for the isolate itself. Bigger flavors answer 413 and
// point at the RDF dumps for an external triple store.

import init, { Store } from "oxigraph/web.js";
import wasmModule from "oxigraph/web_bg.wasm";
import { manifestKeyOf, pointerOf, type SnapshotManifest } from "./export";
import type { Env } from "./env";

export const SPARQL_BUDGET_BYTES = 4 * 1024 * 1024;

const RESULTS_FORMATS = [
  ["application/sparql-results+json", "application/sparql-results+json"],
  ["application/sparql-results+xml", "application/sparql-results+xml"],
  ["text/csv", "text/csv"],
  ["text/tab-separated-values", "text/tab-separated-values"],
] as const;

const RDF_FORMATS = [
  ["application/n-triples", "application/n-triples"],
  ["text/turtle", "text/turtle"],
  ["application/rdf+xml", "application/rdf+xml"],
  ["application/ld+json", "application/ld+json"],
  ["application/n-quads", "application/n-quads"],
] as const;

let oxigraph: Promise<unknown> | null = null;

function ready(): Promise<unknown> {
  oxigraph ??= init({ module_or_path: wasmModule });
  return oxigraph;
}

// One store at a time per isolate: the 128 MB budget is shared by every
// concurrent request in the isolate and the WASM heap never shrinks.
let queue: Promise<unknown> = Promise.resolve();

function exclusive<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function negotiate(accept: string | null, supported: readonly (readonly [string, string])[]): string | null {
  if (!accept) return null;
  const choices = accept
    .split(",")
    .map((part) => {
      const [type, ...params] = part.trim().split(";");
      let q = 1;
      for (const param of params) {
        const [key, value] = param.trim().split("=");
        if (key === "q") q = Number(value);
      }
      return { type: (type ?? "").trim().toLowerCase(), q: Number.isNaN(q) ? 0 : q };
    })
    .filter((choice) => choice.q > 0)
    .sort((a, b) => b.q - a.q);
  for (const choice of choices) {
    if (choice.type === "*/*") return null;
    const hit = supported.find(([mediaType]) => mediaType === choice.type);
    if (hit) return hit[1];
  }
  return null;
}

function errorResponse(status: number, error: string, extra: Record<string, unknown> = {}): Response {
  return Response.json({ error, ...extra }, { status });
}

export async function handleSparql(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && !url.searchParams.has("query") && !url.searchParams.has("flavor")) {
    return Response.json({
      service: "relaton-dumps",
      endpoint: "read-only SPARQL 1.1 over a flavor's RDF snapshot (N-Triples of the Relaton ontology)",
      parameters: {
        flavor: "flavor id (e.g. jcgm); required — see /manifest.json",
        query: "SPARQL 1.1 query: ?query= on GET, or the request body with content-type application/sparql-query on POST (or form field query)",
      },
      limits: {
        rdf_bytes: Number(env.SPARQL_BUDGET_BYTES ?? SPARQL_BUDGET_BYTES),
        note: "the flavor graph is loaded into an in-isolate Oxigraph store; flavor snapshots above the budget answer 413 — use the RDF dumps with an external triple store",
      },
      read_only: true,
    });
  }
  if (request.method !== "GET" && request.method !== "POST") {
    return Response.json({ error: "read-only SPARQL endpoint: use GET or POST" }, { status: 405, headers: { allow: "GET, POST" } });
  }

  let query: string | null = null;
  let flavor: string | null = url.searchParams.get("flavor");
  if (request.method === "GET") {
    query = url.searchParams.get("query");
  } else {
    const contentType = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (contentType === "application/sparql-query") {
      query = await request.text();
    } else if (contentType === "application/x-www-form-urlencoded") {
      const form = new URLSearchParams(await request.text());
      query = form.get("query");
      flavor = form.get("flavor") ?? flavor;
    } else {
      return errorResponse(415, "post the query with content-type application/sparql-query or application/x-www-form-urlencoded");
    }
  }
  flavor = flavor?.trim() ?? "";
  query = query ?? "";
  if (!flavor) return errorResponse(400, "missing flavor: pass ?flavor=<id> (see /manifest.json)");
  if (!query.trim()) return errorResponse(400, "missing query");

  const generation = await pointerOf(env.BUCKET, flavor);
  if (!generation) return errorResponse(404, `no snapshot for flavor ${flavor}`);
  const manifestObj = await env.BUCKET.get(manifestKeyOf(flavor, generation));
  if (!manifestObj) return errorResponse(404, `no snapshot for flavor ${flavor}`);
  const manifest = (await manifestObj.json()) as SnapshotManifest;
  const rdf = manifest.rdf;
  if (!rdf || rdf.shards.length === 0) {
    return errorResponse(404, `flavor ${flavor} has no RDF snapshot in generation ${generation}`);
  }

  const budget = Number(env.SPARQL_BUDGET_BYTES ?? SPARQL_BUDGET_BYTES);
  if (rdf.bytes > budget) {
    return errorResponse(413, "flavor graph exceeds the SPARQL endpoint budget", {
      flavor,
      records: rdf.records,
      rdf_bytes: rdf.bytes,
      budget_bytes: budget,
      rdf_manifest_url: `${url.origin}/v1/${flavor}/manifest.json`,
      note: "the endpoint loads the flavor graph into an in-isolate Oxigraph store (measured ~0.5 KB per triple; a Workers isolate is capped at 128 MB). Download the N-Triples dumps and load them into an external triple store (Oxigraph, Fuseki, QLever) for this flavor.",
    });
  }

  const resultsFormat = negotiate(request.headers.get("accept"), RESULTS_FORMATS) ?? "application/sparql-results+json";
  const rdfFormat = negotiate(request.headers.get("accept"), RDF_FORMATS) ?? "application/n-triples";

  return exclusive(async () => {
    try {
      await ready();
      const store = new Store();
      for (const shard of rdf.shards) {
        const shardObj = await env.BUCKET.get(shard.key);
        if (!shardObj) return errorResponse(500, `RDF shard ${shard.key} is missing`);
        store.load(await shardObj.text(), { format: "application/n-triples" });
      }

      let body: string;
      let contentType: string;
      try {
        body = String(store.query(query, { results_format: resultsFormat }));
        contentType = resultsFormat;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!message.includes("Not supported RDF format media type")) throw err;
        // The query is a graph form (CONSTRUCT/DESCRIBE): it has no SPARQL
        // results serialization; run it again with the RDF media type.
        body = String(store.query(query, { results_format: rdfFormat }));
        contentType = rdfFormat;
      }
      return new Response(body, {
        headers: { "content-type": contentType, "cache-control": "no-store" },
      });
    } catch (err) {
      return errorResponse(400, "SPARQL query error", { detail: err instanceof Error ? err.message : String(err) });
    }
  });
}

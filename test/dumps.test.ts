import { beforeAll, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";

// relaton-dumps#1: versioned SHARDED NDJSON snapshots. The D1 schema
// mirrors the API dataset's tables this worker reads (documents_v2 for
// the records, documents_search for the flavor list).

const SCHEMA = `
CREATE TABLE documents_v2 (
  key TEXT PRIMARY KEY,
  flavor TEXT NOT NULL,
  file TEXT NOT NULL,
  data TEXT NOT NULL,
  indexed_at TEXT NOT NULL,
  UNIQUE (flavor, file)
);
CREATE TABLE documents_search (
  key TEXT PRIMARY KEY,
  flavor TEXT NOT NULL,
  docid TEXT NOT NULL,
  year INTEGER,
  norm TEXT,
  undated_norm TEXT,
  allparts_norm TEXT,
  publisher TEXT,
  number TEXT
);
CREATE INDEX idx_ds_flavor ON documents_search (flavor);
`;

const RECORD = (key: string, flavor: string, title: string) =>
  JSON.stringify({ key, flavor, docidentifier: [{ content: key, type: flavor.toUpperCase(), primary: true }], title: [{ content: title, type: "main" }] });

const { DB } = env as unknown as { DB: D1Database };

async function seed() {
  const base: [string, string, string][] = [
    ["RFC 1", "rfc", "Host Software"],
    ["RFC 8446", "rfc", "TLS 1.3"],
    ["RFC 9000", "rfc", "QUIC"],
  ];
  const rows = base.map(([key, flavor, title]) => [key, flavor, `${flavor}-${key}.yaml`, RECORD(key, flavor, title), "2026-11-28T00:00:00Z"] as [string, string, string, string, string]);
  for (const [key, flavor, file, data, at] of rows) {
    await DB.prepare("INSERT INTO documents_v2 (key, flavor, file, data, indexed_at) VALUES (?1, ?2, ?3, ?4, ?5)")
      .bind(key, flavor, file, data, at)
      .run();
    await DB.prepare("INSERT INTO documents_search (key, flavor, docid, norm) VALUES (?1, ?2, ?3, ?4)")
      .bind(key, flavor, key, key.toLowerCase())
      .run();
  }
}

beforeAll(async () => {
  for (const stmt of SCHEMA.split(";").map((s) => s.trim()).filter(Boolean)) {
    await DB.prepare(stmt).run();
  }
  await seed();
});

function auth(): Record<string, string> {
  return { authorization: "Bearer test-admin", "content-type": "application/json" };
}

describe("GET /healthz", () => {
  it("reports ok", async () => {
    const res = await SELF.fetch("https://data.relaton.org/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", service: "relaton-dumps" });
  });
});

describe("POST /admin/export/:flavor (sharded, cursor-resumable)", () => {
  it("requires the admin bearer token", async () => {
    const res = await SELF.fetch("https://data.relaton.org/admin/export/rfc", { method: "POST" });
    expect(res.status).toBe(403);
  });

  it("exports in bounded slices: cursor loop, per-shard checksums, manifest", async () => {
    // max_records=2 forces 3 records into 2 slices.
    const s1 = await SELF.fetch("https://data.relaton.org/admin/export/rfc", {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ max_records: 2 }),
    });
    if (s1.status !== 200) expect(`s1 ### ${s1.status} ${await s1.text()}`).toBe("");
    const first = (await s1.json()) as { done: boolean; next_cursor: string | null; records: number; shard: { key: string; sha256: string } | null; rdf_shard?: { key: string; records: number; sha256: string } | null };
    expect(first.done).toBe(false);
    expect(first.records).toBe(2);
    expect(first.next_cursor).toBeTruthy();
    expect(first.shard?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(first.rdf_shard?.records).toBe(2);
    expect(first.rdf_shard?.sha256).toMatch(/^[0-9a-f]{64}$/);

    const s2 = await SELF.fetch("https://data.relaton.org/admin/export/rfc", {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ cursor: first.next_cursor, max_records: 2 }),
    });
    if (s2.status !== 200) expect(`s2 ### ${s2.status} ${await s2.text()}`).toBe("");
    const second = (await s2.json()) as { done: boolean; records: number; manifest?: { records: number; shards: { records: number; sha256: string }[]; rdf?: { records: number; bytes: number; shards: { records: number; sha256: string }[] }; integrity: string; license: string; provenance: { source_repo: string; tool: string } } };
    expect(second.done).toBe(true);
    // The done response reports the manifest's total, not the slice's.
    expect(second.records).toBe(3);

    // The manifest composes the shards: per-shard integrity, provenance.
    expect(second.manifest).toBeTruthy();
    const manifest = second.manifest!;
    expect(manifest.integrity).toBe("per-shard");
    expect(manifest.license).toBe("CC-BY-4.0");
    expect(manifest.records).toBe(3);
    expect(manifest.shards).toHaveLength(2);
    expect(manifest.shards[0]!.records).toBe(2);
    expect(manifest.shards[1]!.records).toBe(1);
    expect(manifest.shards[0]!.sha256).toBe(first.shard!.sha256);
    expect(manifest.provenance.source_repo).toBe("https://github.com/relaton/relaton-data-rfc");
    expect(manifest.provenance.tool).toContain("relaton-dumps");

    // The same records as N-Triples of the Relaton ontology, one .nt shard
    // per NDJSON shard (relaton-api-js#180).
    expect(manifest.rdf).toBeTruthy();
    const rdf = manifest.rdf!;
    expect(rdf.records).toBe(3);
    expect(rdf.shards).toHaveLength(2);
    expect(rdf.shards[0]!.records).toBe(2);
    expect(rdf.shards[0]!.sha256).toBe(first.rdf_shard!.sha256);
    expect(rdf.shards[1]!.records).toBe(1);
    expect(rdf.bytes).toBeGreaterThan(0);
    expect(rdf.shards[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("serves shards immutable and resolves the flavor pointer", async () => {
    const man = await SELF.fetch("https://data.relaton.org/v1/rfc/manifest.json");
    expect(man.status).toBe(200);
    const manifest = (await man.json()) as { generation: string; shards: { key: string }[] };

    const latest = await SELF.fetch("https://data.relaton.org/v1/rfc/latest");
    expect(latest.status).toBe(200);
    const pointers = (await latest.json()) as { generation: string; shards: { url: string; sha256: string }[]; rdf_shards: { url: string; sha256: string; records: number }[] };
    expect(pointers.generation).toBe(manifest.generation);
    expect(pointers.shards).toHaveLength(2);
    expect(pointers.rdf_shards).toHaveLength(2);

    const shardUrl = new URL(pointers.shards[0]!.url);
    const shard = await SELF.fetch(`https://data.relaton.org${shardUrl.pathname}`);
    expect(shard.status).toBe(200);
    expect(shard.headers.get("cache-control")).toContain("immutable");
    expect(shard.headers.get("content-type")).toBe("application/x-ndjson");
    const lines = (await shard.text()).trim().split("\n");
    expect(lines.length).toBe(2);
    const first = JSON.parse(lines[0]!) as { key: string; record: { title: unknown[] } };
    expect(first.key).toBe("RFC 1");
    expect(first.record.title[0]).toMatchObject({ content: "Host Software" });

    // The RDF shard of the same records: N-Triples of the Relaton ontology.
    const rdfUrl = new URL(pointers.rdf_shards[0]!.url);
    const rdfShard = await SELF.fetch(`https://data.relaton.org${rdfUrl.pathname}`);
    expect(rdfShard.status).toBe(200);
    expect(rdfShard.headers.get("cache-control")).toContain("immutable");
    expect(rdfShard.headers.get("content-type")).toBe("application/n-triples");
    const nt = await rdfShard.text();
    expect(nt).toContain("<https://relaton.org/ontology#docidentifier>");
    expect(nt).toContain("<https://relaton.org/ontology#title>");
    expect(nt).toContain('"Host Software"');
    // Two records: both RFC keys appear as docidentifier content literals.
    expect(nt).toContain('"RFC 1"');
    expect(nt).toContain('"RFC 8446"');
  });

  it("skips regeneration of an unchanged generation", async () => {
    const res = await SELF.fetch("https://data.relaton.org/admin/export/rfc", {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { skipped: boolean; done: boolean };
    expect(body.skipped).toBe(true);
    expect(body.done).toBe(true);
  });

  it("rejects an empty flavor with a clear error", async () => {
    const res = await SELF.fetch("https://data.relaton.org/admin/export/nosuch", {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toContain("no records");
  });
});

describe("GET /manifest.json", () => {
  it("lists snapshots and pending flavors", async () => {
    const res = await SELF.fetch("https://data.relaton.org/manifest.json");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      license: string;
      snapshots: { flavor: string; shards: number; rdf_shards: number; manifest_url: string }[];
      pending: string[];
    };
    expect(body.license).toBe("CC-BY-4.0");
    expect(body.snapshots.map((s) => s.flavor)).toEqual(["rfc"]);
    expect(body.snapshots[0]!.shards).toBe(2);
    expect(body.snapshots[0]!.rdf_shards).toBe(2);
    expect(body.pending).toEqual([]);
    expect(body.snapshots[0]!.manifest_url).toContain("/v1/rfc/manifest.json");
  });
});

describe("SPARQL 1.1 endpoint (read-only, Oxigraph WASM over the RDF snapshot)", () => {
  const NS = "https://relaton.org/ontology#";
  const titlesQuery = `SELECT ?title WHERE { ?s <${NS}title> ?t . ?t <${NS}content> ?title } ORDER BY ?title`;
  const askQuery = "ASK { ?s ?p ?o }";
  const sparql = (flavor: string, query: string) =>
    `https://data.relaton.org/sparql?flavor=${encodeURIComponent(flavor)}&query=${encodeURIComponent(query)}`;

  it("describes itself at GET /sparql", async () => {
    const res = await SELF.fetch("https://data.relaton.org/sparql");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { endpoint: string; read_only: boolean; limits: { rdf_bytes: number } };
    expect(body.endpoint).toContain("SPARQL 1.1");
    expect(body.read_only).toBe(true);
    expect(body.limits.rdf_bytes).toBe(4096);
  });

  it("answers a SELECT query as SPARQL JSON via GET", async () => {
    const res = await SELF.fetch(sparql("rfc", titlesQuery));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/sparql-results+json");
    const body = (await res.json()) as { head: { vars: string[] }; results: { bindings: { title: { type: string; value: string } }[] } };
    expect(body.head.vars).toEqual(["title"]);
    expect(body.results.bindings.map((b) => b.title.value)).toEqual(["Host Software", "QUIC", "TLS 1.3"]);
  });

  it("accepts a POSTed application/sparql-query with ?flavor=", async () => {
    const res = await SELF.fetch("https://data.relaton.org/sparql?flavor=rfc", {
      method: "POST",
      headers: { "content-type": "application/sparql-query" },
      body: askQuery,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ head: {}, boolean: true });
  });

  it("accepts a form-encoded POST carrying query and flavor", async () => {
    const res = await SELF.fetch("https://data.relaton.org/sparql", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ flavor: "rfc", query: titlesQuery }).toString(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: { bindings: unknown[] } };
    expect(body.results.bindings).toHaveLength(3);
  });

  it("answers CONSTRUCT as N-Triples (and honours Accept for results formats)", async () => {
    const construct = "CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }";
    const res = await SELF.fetch(sparql("rfc", construct));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/n-triples");
    const nt = await res.text();
    expect(nt).toContain(`<${NS}title>`);
    expect(nt).toContain('"Host Software"');

    const csv = await SELF.fetch(sparql("rfc", titlesQuery), { headers: { accept: "text/csv" } });
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toBe("text/csv");
    expect(await csv.text()).toContain("Host Software");
  });

  it("returns 404 for a flavor without an RDF snapshot", async () => {
    const res = await SELF.fetch(sparql("nosuch", askQuery));
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toContain("no snapshot");
  });

  it("returns 400 for a malformed query and rejects SPARQL Update", async () => {
    const bad = await SELF.fetch(sparql("rfc", "SELECT ?x WHERE { ?x ?y"));
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toContain("SPARQL query error");

    const update = await SELF.fetch(sparql("rfc", `INSERT DATA { <${NS}x> <${NS}y> "z" }`));
    expect(update.status).toBe(400);
    expect(((await update.json()) as { error: string }).error).toContain("SPARQL query error");
  });

  it("returns 405 for non-GET/POST methods", async () => {
    const res = await SELF.fetch(sparql("rfc", titlesQuery), { method: "DELETE" });
    expect(res.status).toBe(405);
  });

  it("returns 413 when the flavor graph exceeds the isolate budget", async () => {
    const bigTitle = "x".repeat(5000);
    await DB.prepare("INSERT INTO documents_v2 (key, flavor, file, data, indexed_at) VALUES (?1, ?2, ?3, ?4, ?5)")
      .bind("BIG 1", "big", "big-1.yaml", RECORD("BIG 1", "big", bigTitle), "2026-12-01T00:00:00Z")
      .run();
    await DB.prepare("INSERT INTO documents_search (key, flavor, docid, norm) VALUES (?1, ?2, ?3, ?4)")
      .bind("BIG 1", "big", "BIG 1", "big 1")
      .run();
    const exp = await SELF.fetch("https://data.relaton.org/admin/export/big", {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({}),
    });
    expect(exp.status).toBe(200);
    const exported = (await exp.json()) as { done: boolean; manifest?: { rdf?: { bytes: number } } };
    expect(exported.done).toBe(true);
    expect(exported.manifest?.rdf?.bytes).toBeGreaterThan(4096);

    const res = await SELF.fetch(sparql("big", askQuery));
    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: string; rdf_bytes: number; budget_bytes: number; rdf_manifest_url: string };
    expect(body.error).toContain("budget");
    expect(body.budget_bytes).toBe(4096);
    expect(body.rdf_bytes).toBeGreaterThan(4096);
    expect(body.rdf_manifest_url).toContain("/v1/big/manifest.json");
  });
});

describe("auto-resume of an interrupted export (cursor-less call)", () => {
  it("resumes from the last shard's frontier instead of re-reading from the start", async () => {
    const keys = ["RSM 1", "RSM 2", "RSM 3", "RSM 4"];
    for (const k of keys) {
      await DB.prepare("INSERT INTO documents_v2 (key, flavor, file, data, indexed_at) VALUES (?1, ?2, ?3, ?4, ?5)")
        .bind(k, "rsm", `rsm-${k.toLowerCase().replace(/ /g, "-")}.yaml`, RECORD(k, "rsm", `Resume ${k}`), "2026-12-01T00:00:00Z")
        .run();
    }
    const s1 = await SELF.fetch("https://data.relaton.org/admin/export/rsm", {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ max_records: 2 }),
    });
    expect(s1.status).toBe(200);
    const first = (await s1.json()) as { done: boolean; records: number; next_cursor: string | null };
    expect(first.done).toBe(false);
    expect(first.records).toBe(2);
    expect(first.next_cursor).toBeTruthy();

    // A fresh cursor-less invocation — the export workflow's first call sends
    // cursor "" — resumes from the last shard's frontier, not from the start.
    const s2 = await SELF.fetch("https://data.relaton.org/admin/export/rsm", {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ cursor: "" }),
    });
    expect(s2.status).toBe(200);
    const second = (await s2.json()) as { done: boolean; records: number; manifest?: { records: number; shards: { records: number }[] } };
    expect(second.done).toBe(true);
    expect(second.records).toBe(4);
    expect(second.manifest?.records).toBe(4);
    expect(second.manifest?.shards).toHaveLength(2);
    expect(second.manifest?.shards[0]?.records).toBe(2);
    expect(second.manifest?.shards[1]?.records).toBe(2);

    const latest = await SELF.fetch("https://data.relaton.org/v1/rsm/latest");
    const pointers = (await latest.json()) as { shards: { url: string }[] };
    expect(pointers.shards).toHaveLength(2);
    const shard2 = await SELF.fetch(`https://data.relaton.org${new URL(pointers.shards[1]!.url).pathname}`);
    const rest = (await shard2.text()).trim().split("\n").map((l) => (JSON.parse(l) as { key: string }).key);
    expect(rest).toEqual(["RSM 3", "RSM 4"]);
  });
});

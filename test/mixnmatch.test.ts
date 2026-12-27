import { beforeAll, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { MIXNMATCH_HEADER_LINE, tsvDescription, tsvField, mixnMatchLine } from "../src/mixnmatch";

// relaton-api-js#321: Wikidata Mix'n'Match catalogue export. One TSV per
// flavor (id, name, description, url, flavor, docid, year, status) streamed
// from immutable, cursor-resumable shards — the walk reads documents_search,
// the query-side projection, never the full records.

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
  docid TEXT,
  title TEXT,
  year INTEGER,
  status TEXT,
  abstract TEXT,
  norm TEXT
);
CREATE INDEX idx_ds_flavor_key ON documents_search (flavor, key);
`;

const { DB } = env as unknown as { DB: D1Database };

const LONG_ABSTRACT = `Line one\nLine two\tcontinued ${"x".repeat(400)}`;

const ROWS: [
  key: string,
  flavor: string,
  docid: string,
  title: string | null,
  year: number | null,
  status: string | null,
  abstract: string | null,
][] = [
  ["RFC 1", "rfc", "RFC 1", "Host Software", 1969, "published", null],
  ["RFC 8446", "rfc", "RFC 8446", "TLS 1.3", 2018, "published", "The Transport Layer Security (TLS) Protocol Version 1.3"],
  ["RFC 9000", "rfc", "RFC 9000", "QUIC", 2021, "wip", LONG_ABSTRACT],
  ["RFC 9001", "rfc", "RFC 9001", null, null, null, null],
];

beforeAll(async () => {
  for (const stmt of SCHEMA.split(";").map((s) => s.trim()).filter(Boolean)) {
    await DB.prepare(stmt).run();
  }
  for (const [key, flavor, docid, title, year, status, abstract] of ROWS) {
    await DB.prepare("INSERT INTO documents_v2 (key, flavor, file, data, indexed_at) VALUES (?1, ?2, ?3, ?4, ?5)")
      .bind(key, flavor, `${flavor}-${key}.yaml`, JSON.stringify({ key, title }), "2026-12-20T00:00:00Z")
      .run();
    await DB.prepare(
      "INSERT INTO documents_search (key, flavor, docid, title, year, status, abstract, norm) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
    )
      .bind(key, flavor, docid, title, year, status, abstract, key.toLowerCase())
      .run();
  }
});

function auth(): Record<string, string> {
  return { authorization: "Bearer test-admin", "content-type": "application/json" };
}

const DEFAULT_API = "https://api.relaton.org";

describe("TSV row construction", () => {
  it("flattens whitespace and fills the Mix'n'Match columns in order", () => {
    const line = mixnMatchLine({
      key: "RFC 9000",
      flavor: "rfc",
      docid: "RFC 9000",
      title: "QUIC",
      year: 2021,
      status: "wip",
      abstract: "Line one\nLine two\tcontinued",
    });
    expect(line).toBe(
      `RFC 9000\tQUIC\tLine one Line two continued\t${DEFAULT_API}/v3/documents/RFC%209000\trfc\tRFC 9000\t2021\twip\n`,
    );
    expect(line.split("\t")).toHaveLength(8);
  });

  it("caps the description at the Mix'n'Match 255-character limit", () => {
    const description = tsvDescription(LONG_ABSTRACT);
    expect(description.length).toBeLessThanOrEqual(255);
    expect(description.endsWith("...")).toBe(true);
    expect(description).not.toContain("\t");
    expect(description).not.toContain("\n");
    expect(tsvField("  a \t b  ")).toBe("a b");
  });

  it("falls back to the docid for the name and leaves null cells empty", () => {
    const line = mixnMatchLine({
      key: "RFC 9001",
      flavor: "rfc",
      docid: "RFC 9001",
      title: null,
      year: null,
      status: null,
      abstract: null,
    });
    const cells = line.replace(/\n$/, "").split("\t");
    expect(cells[1]).toBe("RFC 9001");
    expect(cells[2]).toBe("");
    expect(cells[6]).toBe("");
    expect(cells[7]).toBe("");
  });
});

describe("POST /admin/mixnmatch/:flavor (sharded, cursor-resumable)", () => {
  it("requires the admin bearer token", async () => {
    const res = await SELF.fetch("https://data.relaton.org/admin/mixnmatch/rfc", { method: "POST" });
    expect(res.status).toBe(403);
  });

  it("walks bounded slices: cursor loop, per-shard checksums, manifest", async () => {
    // max_rows=3 forces 4 records into 2 slices.
    const s1 = await SELF.fetch("https://data.relaton.org/admin/mixnmatch/rfc", {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ max_rows: 3 }),
    });
    if (s1.status !== 200) expect(`s1 ### ${s1.status} ${await s1.text()}`).toBe("");
    const first = (await s1.json()) as {
      done: boolean;
      next_cursor: string | null;
      records: number;
      shard: { key: string; records: number; bytes: number; sha256: string } | null;
    };
    expect(first.done).toBe(false);
    expect(first.records).toBe(3);
    expect(first.next_cursor).toBe("RFC 9000");
    expect(first.shard?.key).toMatch(/^mixnmatch\/rfc\/[0-9a-f]{16}\/shard-0000\.tsv$/);
    expect(first.shard?.records).toBe(3);
    expect(first.shard?.sha256).toMatch(/^[0-9a-f]{64}$/);

    const s2 = await SELF.fetch("https://data.relaton.org/admin/mixnmatch/rfc", {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ cursor: first.next_cursor, max_rows: 3 }),
    });
    if (s2.status !== 200) expect(`s2 ### ${s2.status} ${await s2.text()}`).toBe("");
    const second = (await s2.json()) as {
      done: boolean;
      records: number;
      manifest?: {
        records: number;
        bytes: number;
        integrity: string;
        license: string;
        columns: string[];
        shards: { key: string; records: number; sha256: string }[];
        provenance: { source_repo: string; tool: string };
      };
    };
    expect(second.done).toBe(true);
    // The done response reports the manifest's total, not the slice's.
    expect(second.records).toBe(4);

    const manifest = second.manifest!;
    expect(manifest.integrity).toBe("per-shard");
    expect(manifest.license).toBe("CC-BY-4.0");
    expect(manifest.columns).toEqual(["id", "name", "description", "url", "flavor", "docid", "year", "status"]);
    expect(manifest.records).toBe(4);
    expect(manifest.shards).toHaveLength(2);
    expect(manifest.shards[0]!.records).toBe(3);
    expect(manifest.shards[1]!.records).toBe(1);
    expect(manifest.shards[0]!.sha256).toBe(first.shard!.sha256);
    expect(manifest.provenance.source_repo).toBe("https://github.com/relaton/relaton-data-rfc");
    expect(manifest.provenance.tool).toContain("relaton-dumps");
    expect(manifest.bytes).toBeGreaterThan(0);
  });

  it("skips regeneration of an unchanged generation", async () => {
    const res = await SELF.fetch("https://data.relaton.org/admin/mixnmatch/rfc", {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { skipped: boolean; done: boolean; records: number };
    expect(body.skipped).toBe(true);
    expect(body.done).toBe(true);
    expect(body.records).toBe(4);
  });

  it("rejects an empty flavor with a clear error", async () => {
    const res = await SELF.fetch("https://data.relaton.org/admin/mixnmatch/nosuch", {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toContain("no records");
  });
});

describe("GET /mixnmatch (the published catalogues)", () => {
  it("serves the flavor catalogue as a TSV: header, then every row key-ordered", async () => {
    const res = await SELF.fetch("https://data.relaton.org/mixnmatch/rfc.tsv");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/tab-separated-values");
    const text = await res.text();
    expect(text.endsWith("\n")).toBe(true);
    // Split on the trailing newline only: trimEnd would eat the null cells of
    // a row that ends in empty columns.
    const lines = text.slice(0, -1).split("\n");
    expect(`${lines[0]}\n`).toBe(MIXNMATCH_HEADER_LINE);
    expect(lines).toHaveLength(5);
    const rows = lines.slice(1).map((l) => l.split("\t"));
    expect(rows.map((r) => r[0])).toEqual(["RFC 1", "RFC 8446", "RFC 9000", "RFC 9001"]);

    const tls = rows[1]!;
    expect(tls).toEqual([
      "RFC 8446",
      "TLS 1.3",
      "The Transport Layer Security (TLS) Protocol Version 1.3",
      "https://api.relaton.org/v3/documents/RFC%208446",
      "rfc",
      "RFC 8446",
      "2018",
      "published",
    ]);

    // Whitespace-flattened and capped description; null cells empty.
    const quic = rows[2]!;
    expect(quic[2]!.length).toBeLessThanOrEqual(255);
    expect(quic[2]).not.toContain("\t");
    expect(rows[3]![1]).toBe("RFC 9001");

    // Every row is exactly 8 cells.
    for (const row of rows) expect(row).toHaveLength(8);
  });

  it("resolves the flavor pointer and serves its shards immutable", async () => {
    const man = await SELF.fetch("https://data.relaton.org/mixnmatch/rfc/manifest.json");
    expect(man.status).toBe(200);
    const manifest = (await man.json()) as { generation: string; records: number };

    const latest = await SELF.fetch("https://data.relaton.org/mixnmatch/rfc/latest");
    expect(latest.status).toBe(200);
    const pointers = (await latest.json()) as {
      generation: string;
      records: number;
      catalogue_url: string;
      shards: { url: string; sha256: string; records: number }[];
    };
    expect(pointers.generation).toBe(manifest.generation);
    expect(pointers.records).toBe(4);
    expect(pointers.catalogue_url).toContain("/mixnmatch/rfc.tsv");
    expect(pointers.shards).toHaveLength(2);

    const shardUrl = new URL(pointers.shards[0]!.url);
    const shard = await SELF.fetch(`https://data.relaton.org${shardUrl.pathname}`);
    expect(shard.status).toBe(200);
    expect(shard.headers.get("cache-control")).toContain("immutable");
    expect(shard.headers.get("content-type")).toContain("text/tab-separated-values");
    const lines = (await shard.text()).trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]!.split("\t")[0]).toBe("RFC 1");
  });

  it("serves the fleet manifest with stable catalogue URLs", async () => {
    const res = await SELF.fetch("https://data.relaton.org/mixnmatch");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      license: string;
      columns: string[];
      flavors: { flavor: string; records: number; shards: number; catalogue_url: string; manifest_url: string; latest_url: string }[];
    };
    expect(body.license).toBe("CC-BY-4.0");
    expect(body.columns).toEqual(["id", "name", "description", "url", "flavor", "docid", "year", "status"]);
    const rfc = body.flavors.find((f) => f.flavor === "rfc");
    expect(rfc?.records).toBe(4);
    expect(rfc?.shards).toBe(2);
    expect(rfc?.catalogue_url).toBe("https://data.relaton.org/mixnmatch/rfc.tsv");
    expect(rfc?.manifest_url).toBe("https://data.relaton.org/mixnmatch/rfc/manifest.json");
  });

  it("answers 404 for a flavor with no catalogue", async () => {
    const res = await SELF.fetch("https://data.relaton.org/mixnmatch/nosuch.tsv");
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toContain("no mix'n'match catalogue");
  });
});

describe("DELETE /admin/mixnmatch/:flavor", () => {
  it("drops a flavor's catalogue artifacts", async () => {
    const denied = await SELF.fetch("https://data.relaton.org/admin/mixnmatch/rfc", { method: "DELETE" });
    expect(denied.status).toBe(403);

    const res = await SELF.fetch("https://data.relaton.org/admin/mixnmatch/rfc", { method: "DELETE", headers: auth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { dropped: number };
    expect(body.dropped).toBeGreaterThan(0);

    const gone = await SELF.fetch("https://data.relaton.org/mixnmatch/rfc.tsv");
    expect(gone.status).toBe(404);
  });
});

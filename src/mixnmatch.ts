// relaton-api-js#321: Wikidata Mix'n'Match catalogue export.
//
// One TSV per flavor, streamed from immutable shards: every index key as a
// Mix'n'Match catalogue row (id, name, description, url, flavor, docid,
// year, status). Rows come from documents_search — the query-side projection
// built at ingest, one row per document — so the walk reads narrow rows, not
// the full records. Shards are bounded slices (cursor-resumable, like
// exportSlice) and the public route concatenates them on the fly: no flavor
// is ever loaded into a Worker's memory.
//
// The column names follow the Mix'n'Match import contract
// (meta.wikimedia.org/wiki/Mix'n'match/Import): the entry name must be the
// `name` column and the description is capped at 255 characters. `flavor`,
// `docid`, `year` and `status` are extra columns for downstream consumers.
import { generationOf, sha256Hex, TOOL, type Generation, type ShardInfo } from "./export";

export const MIXNMATCH_COLUMNS = [
  "id",
  "name",
  "description",
  "url",
  "flavor",
  "docid",
  "year",
  "status",
] as const;
export const MIXNMATCH_HEADER_LINE = `${MIXNMATCH_COLUMNS.join("\t")}\n`;
export const MIXNMATCH_MAX_DESCRIPTION = 255;
export const MIXNMATCH_FLEET_KEY = "mixnmatch/manifest.json";

const LICENSE = "CC-BY-4.0";
// documents_search rows are narrow (a few hundred bytes) compared with the
// full-record JSON the snapshot export walks, so a slice can carry more rows.
// Pacing is the D1 burst-window guard: 1000 rows (~0.3 MB) per second keeps
// a slice inside the 10-second budget (the first fleet walk at 500 ms/page
// still hit "D1 DB is overloaded").
const PAGE = 1000;
const SLICE_ROWS = 20_000;
const SLICE_BYTES = 4 * 1024 * 1024;
const PAGE_PACE_MS = 1000;

export interface MixnMatchRow {
  key: string;
  flavor: string;
  docid: string | null;
  title: string | null;
  year: number | null;
  status: string | null;
  abstract: string | null;
}

export interface MixnMatchManifest {
  flavor: string;
  generation: string;
  records: number;
  bytes: number;
  integrity: "per-shard";
  columns: readonly string[];
  shards: ShardInfo[];
  created: string;
  license: string;
  provenance: {
    source_repo: string;
    generation_inputs: { count: number; latest_indexed_at: string | null };
    export_date: string;
    tool: string;
  };
}

export interface MixnMatchFleetManifest {
  service: string;
  tool: string;
  license: string;
  columns: readonly string[];
  flavors: {
    flavor: string;
    generation: string;
    records: number;
    bytes: number;
    shards: number;
    created: string;
    license: string;
  }[];
}

export interface MixnMatchSliceResult {
  flavor: string;
  generation: string;
  shard: ShardInfo | null;
  next_cursor: string | null;
  records: number;
  done: boolean;
  skipped: boolean;
}

export function mixnmatchShardPrefix(flavor: string, generation: string): string {
  return `mixnmatch/${flavor}/${generation}/shard-`;
}

export function mixnmatchShardKey(flavor: string, generation: string, no: number): string {
  return `${mixnmatchShardPrefix(flavor, generation)}${String(no).padStart(4, "0")}.tsv`;
}

export function mixnmatchManifestKeyOf(flavor: string, generation: string): string {
  return `mixnmatch/${flavor}/${generation}/manifest.json`;
}

export function mixnmatchPointerKey(flavor: string): string {
  return `mixnmatch/${flavor}/latest.json`;
}

// TSV cells cannot carry tabs or newlines, and Mix'n'Match reads one entry
// per line: flatten whitespace runs.
export function tsvField(value: string | null | undefined): string {
  return (value ?? "").replace(/[\t\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

export function tsvDescription(abstract: string | null | undefined): string {
  const text = tsvField(abstract);
  if (text.length <= MIXNMATCH_MAX_DESCRIPTION) return text;
  return `${text.slice(0, MIXNMATCH_MAX_DESCRIPTION - 3).trimEnd()}...`;
}

export function apiDocumentUrl(key: string): string {
  return `https://api.relaton.org/v3/documents/${encodeURIComponent(key)}`;
}

export function mixnMatchLine(row: MixnMatchRow): string {
  const name = tsvField(row.title) || tsvField(row.docid) || tsvField(row.key);
  return (
    [
      tsvField(row.key),
      name,
      tsvDescription(row.abstract),
      apiDocumentUrl(row.key),
      tsvField(row.flavor),
      tsvField(row.docid),
      row.year == null ? "" : String(row.year),
      tsvField(row.status),
    ].join("\t") + "\n"
  );
}

export async function mixnMatchManifestOf(
  bucket: R2Bucket,
  flavor: string,
  generation: string,
): Promise<MixnMatchManifest | null> {
  const obj = await bucket.get(mixnmatchManifestKeyOf(flavor, generation));
  return obj ? ((await obj.json()) as MixnMatchManifest) : null;
}

export async function mixnMatchPointerOf(bucket: R2Bucket, flavor: string): Promise<string | null> {
  const obj = await bucket.get(mixnmatchPointerKey(flavor));
  if (!obj) return null;
  const pointer = (await obj.json()) as { generation?: string };
  return pointer.generation ?? null;
}

async function writeMixnMatchPointer(bucket: R2Bucket, flavor: string, generation: string): Promise<void> {
  await bucket.put(
    mixnmatchPointerKey(flavor),
    JSON.stringify({ flavor, generation }),
    { httpMetadata: { contentType: "application/json" } },
  );
}

// One bounded slice: read up to SLICE_ROWS documents_search rows from the
// cursor, PUT them as one TSV shard, answer the next cursor.
export async function mixnMatchSlice(
  db: D1Database,
  bucket: R2Bucket,
  flavor: string,
  opts: { cursor?: string | null; maxRows?: number },
): Promise<MixnMatchSliceResult> {
  const gen = await generationOf(db, flavor);
  if (gen.records === 0) throw new Error(`flavor ${flavor} has no records in the dataset`);

  const done = await mixnMatchManifestOf(bucket, flavor, gen.generation);
  if (done) {
    return {
      flavor,
      generation: gen.generation,
      shard: null,
      next_cursor: null,
      records: done.records,
      done: true,
      skipped: true,
    };
  }

  const existing = await bucket.list({ prefix: mixnmatchShardPrefix(flavor, gen.generation), include: ["customMetadata"] });
  const shardNo = existing.objects.length;
  // Resuming without a cursor (an interrupted walk, or the workflow's first
  // call sending cursor "") continues from the last shard's frontier.
  const autoCursor = shardNo > 0 ? existing.objects[shardNo - 1]!.customMetadata?.resume_cursor || null : null;
  let pageFrom: string | null = opts.cursor || autoCursor;
  const max = opts.maxRows ?? SLICE_ROWS;

  const lines: string[] = [];
  let records = 0;
  let sliceBytes = 0;
  let lastConsumed: string | null = opts.cursor ?? null;
  let exhausted = false;
  for (;;) {
    const stmt = pageFrom
      ? db
          .prepare(
            "SELECT key, flavor, docid, title, year, status, abstract FROM documents_search WHERE flavor = ?1 AND key > ?2 ORDER BY key LIMIT ?3",
          )
          .bind(flavor, pageFrom, PAGE)
      : db
          .prepare(
            "SELECT key, flavor, docid, title, year, status, abstract FROM documents_search WHERE flavor = ?1 ORDER BY key LIMIT ?2",
          )
          .bind(flavor, PAGE);
    const { results } = await stmt.all<MixnMatchRow>();
    if (!results || results.length === 0) {
      exhausted = true;
      break;
    }
    for (const row of results) {
      const line = mixnMatchLine(row);
      lines.push(line);
      records += 1;
      sliceBytes += line.length;
      lastConsumed = row.key;
      if (records >= max || sliceBytes >= SLICE_BYTES) break;
    }
    if (records >= max || sliceBytes >= SLICE_BYTES) break;
    pageFrom = results[results.length - 1]!.key;
    // D1 throttles bursts ("overloaded within a 10 second window"): pace the
    // page reads so slices stay inside it.
    await new Promise((r) => setTimeout(r, PAGE_PACE_MS));
  }

  if (records === 0) {
    // The cursor rolled past the final record: nothing to write, the caller
    // finalizes the (empty) walk.
    return {
      flavor,
      generation: gen.generation,
      shard: null,
      next_cursor: null,
      records: 0,
      done: true,
      skipped: false,
    };
  }

  const more = !exhausted;
  const key = mixnmatchShardKey(flavor, gen.generation, shardNo);
  const body = new TextEncoder().encode(lines.join(""));
  const sha = await sha256Hex(body);
  await bucket.put(key, body as BufferSource, {
    httpMetadata: { contentType: "text/tab-separated-values; charset=utf-8" },
    customMetadata: {
      flavor,
      generation: gen.generation,
      license: LICENSE,
      "export-tool": TOOL,
      records: String(records),
      sha256: sha,
      resume_cursor: more ? (lastConsumed ?? "") : "",
    },
  });

  return {
    flavor,
    generation: gen.generation,
    shard: { key, records, bytes: body.byteLength, sha256: sha },
    next_cursor: more ? lastConsumed : null,
    records,
    done: !more,
    skipped: false,
  };
}

// Finalize: compose the manifest from the shard metadata, move the flavor
// pointer, upsert the fleet manifest.
export async function finalizeMixnMatch(
  bucket: R2Bucket,
  flavor: string,
  gen: Generation,
): Promise<MixnMatchManifest> {
  const listed = await bucket.list({ prefix: mixnmatchShardPrefix(flavor, gen.generation), include: ["customMetadata"] });
  const shards: ShardInfo[] = [];
  let records = 0;
  let bytes = 0;
  for (const obj of listed.objects) {
    const shardRecords = Number(obj.customMetadata?.records ?? 0);
    const shaMd = obj.customMetadata?.sha256 ?? "";
    if (!shardRecords || !shaMd) throw new Error(`mixnmatch shard ${obj.key} lacks its checksum metadata`);
    shards.push({ key: obj.key, records: shardRecords, bytes: obj.size, sha256: shaMd });
    records += shardRecords;
    bytes += obj.size;
  }
  const manifest: MixnMatchManifest = {
    flavor,
    generation: gen.generation,
    records,
    bytes,
    integrity: "per-shard",
    columns: MIXNMATCH_COLUMNS,
    shards,
    created: new Date().toISOString().slice(0, 10),
    license: LICENSE,
    provenance: {
      source_repo: `https://github.com/relaton/relaton-data-${flavor}`,
      generation_inputs: { count: gen.records, latest_indexed_at: gen.latest },
      export_date: new Date().toISOString(),
      tool: TOOL,
    },
  };
  await bucket.put(mixnmatchManifestKeyOf(flavor, gen.generation), JSON.stringify(manifest, null, 2), {
    httpMetadata: { contentType: "application/json" },
  });
  await writeMixnMatchPointer(bucket, flavor, gen.generation);
  await upsertMixnMatchFleet(bucket, manifest);
  return manifest;
}

export async function upsertMixnMatchFleet(bucket: R2Bucket, manifest: MixnMatchManifest): Promise<void> {
  const existing = await bucket.get(MIXNMATCH_FLEET_KEY);
  const fleet: MixnMatchFleetManifest = existing
    ? ((await existing.json()) as MixnMatchFleetManifest)
    : { service: "relaton-dumps", tool: TOOL, license: LICENSE, columns: MIXNMATCH_COLUMNS, flavors: [] };
  const entry = {
    flavor: manifest.flavor,
    generation: manifest.generation,
    records: manifest.records,
    bytes: manifest.bytes,
    shards: manifest.shards.length,
    created: manifest.created,
    license: manifest.license,
  };
  fleet.flavors = [...fleet.flavors.filter((f) => f.flavor !== manifest.flavor), entry].sort((a, b) =>
    a.flavor.localeCompare(b.flavor),
  );
  await bucket.put(MIXNMATCH_FLEET_KEY, JSON.stringify(fleet, null, 2), {
    httpMetadata: { contentType: "application/json" },
  });
}

// The public catalogue: the header line followed by every shard's body,
// streamed shard by shard — a flavor is never buffered whole.
export function mixnMatchStream(bucket: R2Bucket, manifest: MixnMatchManifest): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        controller.enqueue(encoder.encode(MIXNMATCH_HEADER_LINE));
        for (const shard of manifest.shards) {
          const obj = await bucket.get(shard.key);
          if (!obj?.body) throw new Error(`missing mixnmatch shard ${shard.key}`);
          const reader = obj.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            controller.enqueue(value);
          }
        }
        controller.close();
      } catch (e) {
        controller.error(e);
      }
    },
  });
}

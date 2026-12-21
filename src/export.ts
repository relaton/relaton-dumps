// relaton-dumps#1: versioned, SHARDED NDJSON snapshots per flavor.
//
// A flavor above the D1 burst-window scale cannot export in one request
// (iso/200k records trips "overloaded within a 10 second window" even
// paced — proven 2026-11-28), so the export is cursor-resumable: each
// `POST /admin/export/{flavor}` invocation reads a bounded slice and
// writes ONE shard object (single PUT, own sha256), returning the next
// cursor; the zero-row invocation finalizes the manifest. The fleet
// workflow loops on next_cursor until done.
//
import { recordsToNTriples } from "./rdf";

// Immutability: a shard object is written once and never rewritten; a
// generation's manifest exists only after its last shard, so consumers
// can never see a partial generation as complete.
export interface Generation {
  flavor: string;
  generation: string;
  records: number;
  latest: string | null;
}

export interface ShardInfo {
  key: string;
  records: number;
  bytes: number;
  sha256: string;
}

export interface RdfDumpInfo {
  records: number;
  bytes: number;
  shards: ShardInfo[];
}

export interface SnapshotManifest {
  flavor: string;
  generation: string;
  records: number;
  bytes: number;
  integrity: "per-shard";
  shards: ShardInfo[];
  /** The same records as N-Triples of the generated Relaton ontology
   * (relaton-api-js#180); one `.nt` shard per NDJSON shard. */
  rdf?: RdfDumpInfo;
  created: string;
  license: string;
  provenance: {
    source_repo: string;
    generation_inputs: { count: number; latest_indexed_at: string | null };
    export_date: string;
    tool: string;
  };
}

export interface SliceResult {
  flavor: string;
  generation: string;
  shard: ShardInfo | null;
  rdf_shard?: ShardInfo | null;
  next_cursor: string | null;
  records: number;
  done: boolean;
  skipped: boolean;
  exhausted?: boolean;
}

const PAGE = 250;
const SLICE_RECORDS = 5_000;
// D1's burst window is byte-sensitive: itu's 6.7 KB/row records blew
// through a record-count cap alone (34 MB per slice). Cap bytes at the
// level iso's successful slices carried (~15 MB).
const SLICE_BYTES = 15 * 1024 * 1024;
const PAGE_PACE_MS = 500;
const LICENSE = "CC-BY-4.0";
export const TOOL = "relaton-dumps/0.2.0";

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function manifestKeyOf(flavor: string, generation: string): string {
  return `snapshots/${flavor}/${generation}/manifest.json`;
}

// The stable flavor → generation pointer the public routes resolve
// through; written at finalize.
export async function writePointer(bucket: R2Bucket, flavor: string, generation: string): Promise<void> {
  await bucket.put(
    `snapshots/${flavor}/latest.json`,
    JSON.stringify({ flavor, generation }),
    { httpMetadata: { contentType: "application/json" } },
  );
}

export async function pointerOf(bucket: R2Bucket, flavor: string): Promise<string | null> {
  const obj = await bucket.get(`snapshots/${flavor}/latest.json`);
  if (!obj) return null;
  const p = (await obj.json()) as { generation?: string };
  return p.generation ?? null;
}

function shardPrefix(flavor: string, generation: string): string {
  return `snapshots/${flavor}/${generation}/shard-`;
}

function shardKey(flavor: string, generation: string, no: number): string {
  return `${shardPrefix(flavor, generation)}${String(no).padStart(4, "0")}.jsonl`;
}

function rdfPrefix(flavor: string, generation: string): string {
  return `snapshots/${flavor}/${generation}/rdf/`;
}

function rdfShardKey(flavor: string, generation: string, no: number): string {
  return `${rdfPrefix(flavor, generation)}shard-${String(no).padStart(4, "0")}.nt`;
}

function exhaustedKey(flavor: string, generation: string): string {
  return `snapshots/${flavor}/${generation}/EXHAUSTED`;
}

// The generation id: sha256(count + latest indexed_at), 16 hex chars —
// stable for an unchanged dataset, different for any ingest wave.
export async function generationOf(db: D1Database, flavor: string): Promise<Generation> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n, MAX(indexed_at) AS latest FROM documents_v2 WHERE flavor = ?1")
    .bind(flavor)
    .first<{ n: number; latest: string | null }>();
  const inputs = { count: row?.n ?? 0, latest_indexed_at: row?.latest ?? null };
  const gen = await sha256Hex(new TextEncoder().encode(JSON.stringify(inputs)));
  return { flavor, generation: gen.slice(0, 16), records: inputs.count, latest: inputs.latest_indexed_at };
}

export async function manifestOf(bucket: R2Bucket, flavor: string, generation: string): Promise<SnapshotManifest | null> {
  const obj = await bucket.get(manifestKeyOf(flavor, generation));
  return obj ? ((await obj.json()) as SnapshotManifest) : null;
}

// One bounded slice of the flavor's export: read up to SLICE_RECORDS
// records from the cursor, PUT them as one shard, answer the next cursor.
export async function exportSlice(
  db: D1Database,
  bucket: R2Bucket,
  flavor: string,
  opts: { cursor?: string | null; maxRecords?: number },
): Promise<SliceResult> {
  const gen = await generationOf(db, flavor);
  if (gen.records === 0) throw new Error(`flavor ${flavor} has no records in the dataset`);

  const done_manifest = await manifestOf(bucket, flavor, gen.generation);
  if (done_manifest) {
    // The skip path upserts the fleet entry too: a walk over already-done
    // flavors bootstraps the root manifest for the public route.
    await upsertFleetManifest(bucket, done_manifest);
    return {
      flavor,
      generation: gen.generation,
      shard: null,
      next_cursor: null,
      records: done_manifest.records,
      done: true,
      skipped: true,
    };
  }

  const exhaustedObj = await bucket.get(exhaustedKey(flavor, gen.generation));
  if (exhaustedObj) {
    const manifest = await manifestOf(bucket, flavor, gen.generation);
    return {
      flavor,
      generation: gen.generation,
      shard: null,
      next_cursor: null,
      records: manifest?.records ?? 0,
      done: true,
      skipped: true,
    };
  }

  const existing = await bucket.list({
    prefix: shardPrefix(flavor, gen.generation),
    include: ["customMetadata"],
  });
  const shardNo = existing.objects.length;
  // A cursor-less invocation resumes from the LAST shard's frontier (its
  // customMetadata records where the previous slice stopped) — without
  // this, a fresh caller re-reads from the start and duplicates records
  // into new shards while undercounting the flavor.
  let autoCursor: string | null = null;
  if (!opts.cursor && shardNo > 0) {
    const last = existing.objects[shardNo - 1]!;
    autoCursor = last.customMetadata?.resume_cursor || null;
  }
  // The callers' "no cursor" is often the empty string (the export workflow's
  // first call sends cursor ""), which must fall through to the frontier too.
  let pageFrom: string | null = opts.cursor || autoCursor;
  const max = opts.maxRecords ?? SLICE_RECORDS;

  const lines: string[] = [];
  const rdfRecords: unknown[] = [];
  let records = 0;
  let sliceBytes = 0;
  // The resume point is the last record actually CONSUMED into the shard —
  // never the page's tail (a page reads up to 500 rows while the slice cap
  // may stop earlier; keying off the page tail skips records).
  let lastConsumed: string | null = opts.cursor ?? null;
  let exhausted = false;
  for (;;) {
    const stmt = pageFrom
      ? db.prepare("SELECT key, flavor, file, data, indexed_at FROM documents_v2 WHERE flavor = ?1 AND key > ?2 ORDER BY key LIMIT 500").bind(flavor, pageFrom)
      : db.prepare("SELECT key, flavor, file, data, indexed_at FROM documents_v2 WHERE flavor = ?1 ORDER BY key LIMIT 500").bind(flavor);
    const { results } = await stmt.all<{ key: string; flavor: string; file: string; data: string; indexed_at: string }>();
    if (!results || results.length === 0) {
      exhausted = true;
      break;
    }
    for (const r of results) {
      let record: unknown;
      try {
        record = JSON.parse(r.data);
      } catch {
        record = { key: r.key, unparseable: true };
      }
      const line = JSON.stringify({ key: r.key, flavor: r.flavor, file: r.file, indexed_at: r.indexed_at, record }) + "\n";
      lines.push(line);
      rdfRecords.push(record);
      records += 1;
      sliceBytes += line.length;
      lastConsumed = r.key;
      if (records >= max || sliceBytes >= SLICE_BYTES) break;
    }
    if (records >= max || sliceBytes >= SLICE_BYTES) break;
    pageFrom = results[results.length - 1]!.key;
    // D1 throttles bursts ("overloaded within a 10 second window") —
    // pace the page reads so slices stay inside the window. Heavy-record
    // flavors (ieee, itu) read megabytes per page: the pace is what keeps
    // them inside it.
    await new Promise((r) => setTimeout(r, PAGE_PACE_MS));
  }

  // The cursor rolled past the final record: nothing to write. An
  // auto-resume probe marks the frontier exhausted (a separate marker
  // object — never over a shard) so later cursor-less calls skip; a
  // caller-driven empty slice simply finalizes.
  if (records === 0) {
    if (!opts.cursor && shardNo > 0) {
      await bucket.put(exhaustedKey(flavor, gen.generation), "exhausted", {
        httpMetadata: { contentType: "text/plain" },
      });
    }
    return {
      flavor,
      generation: gen.generation,
      shard: null,
      next_cursor: null,
      records: 0,
      done: true,
      skipped: false,
      exhausted,
    };
  }

  // A slice is done only when the walk PROVED exhaustion (a page came
  // back empty) — stopping at the records or bytes cap means there is
  // more to read and the next slice must resume from lastConsumed.
  const more = !exhausted;
  const key = shardKey(flavor, gen.generation, shardNo);
  const body = new TextEncoder().encode(lines.join(""));
  const sha = await sha256Hex(body);
  await bucket.put(key, body as BufferSource, {
    httpMetadata: { contentType: "application/x-ndjson" },
    customMetadata: {
      flavor,
      generation: gen.generation,
      license: LICENSE,
      "export-tool": TOOL,
      records: String(records),
      sha256: sha,
      // Where the NEXT slice resumes (the frontier this shard ended at).
      exhausted: exhausted ? "true" : "false",
      resume_cursor: more ? (lastConsumed ?? "") : "",
    },
  });

  const rdfKey = rdfShardKey(flavor, gen.generation, shardNo);
  const rdfBody = new TextEncoder().encode(recordsToNTriples(rdfRecords));
  const rdfSha = await sha256Hex(rdfBody);
  await bucket.put(rdfKey, rdfBody as BufferSource, {
    httpMetadata: { contentType: "application/n-triples" },
    customMetadata: {
      flavor,
      generation: gen.generation,
      license: LICENSE,
      "export-tool": TOOL,
      records: String(records),
      sha256: rdfSha,
    },
  });

  return {
    flavor,
    generation: gen.generation,
    shard: { key, records, bytes: body.byteLength, sha256: sha },
    rdf_shard: { key: rdfKey, records, bytes: rdfBody.byteLength, sha256: rdfSha },
    next_cursor: more ? lastConsumed : null,
    records,
    done: !more,
    skipped: false,
  };
}

// Finalize: compose the manifest from the shards' custom metadata. Each
// shard verifies individually (integrity: per-shard); WebCrypto digests
// cannot resume across isolates, so there is deliberately no whole-file
// sha256.
export async function finalizeForGen(
  bucket: R2Bucket,
  flavor: string,
  gen: Generation,
  opts: { baseUrl: string },
): Promise<SnapshotManifest> {
  const listed = await bucket.list({ prefix: shardPrefix(flavor, gen.generation), include: ["customMetadata"] });
  const shards: ShardInfo[] = [];
  let records = 0;
  let bytes = 0;
  for (const obj of listed.objects) {
    const shardRecords = Number(obj.customMetadata?.records ?? 0);
    const shaMd = obj.customMetadata?.sha256 ?? "";
    if (!shardRecords || !shaMd) throw new Error(`shard ${obj.key} lacks its checksum metadata`);
    shards.push({ key: obj.key, records: shardRecords, bytes: obj.size, sha256: shaMd });
    records += shardRecords;
    bytes += obj.size;
  }
  const rdfListed = await bucket.list({ prefix: rdfPrefix(flavor, gen.generation), include: ["customMetadata"] });
  const rdfShards: ShardInfo[] = [];
  let rdfRecords = 0;
  let rdfBytes = 0;
  for (const obj of rdfListed.objects) {
    const shardRecords = Number(obj.customMetadata?.records ?? 0);
    const shaMd = obj.customMetadata?.sha256 ?? "";
    if (!shardRecords || !shaMd) throw new Error(`rdf shard ${obj.key} lacks its checksum metadata`);
    rdfShards.push({ key: obj.key, records: shardRecords, bytes: obj.size, sha256: shaMd });
    rdfRecords += shardRecords;
    rdfBytes += obj.size;
  }
  const manifest: SnapshotManifest = {
    flavor,
    generation: gen.generation,
    records,
    bytes,
    integrity: "per-shard",
    shards,
    ...(rdfShards.length > 0 ? { rdf: { records: rdfRecords, bytes: rdfBytes, shards: rdfShards } } : {}),
    created: new Date().toISOString().slice(0, 10),
    license: LICENSE,
    provenance: {
      source_repo: `https://github.com/relaton/relaton-data-${flavor}`,
      generation_inputs: { count: gen.records, latest_indexed_at: gen.latest },
      export_date: new Date().toISOString(),
      tool: TOOL,
    },
  };
  await bucket.put(manifestKeyOf(flavor, gen.generation), JSON.stringify(manifest, null, 2), {
    httpMetadata: { contentType: "application/json" },
  });
  await writePointer(bucket, flavor, gen.generation);
  await upsertFleetManifest(bucket, manifest);
  void opts;
  return manifest;
}

// The root fleet manifest: upserted at each finalize so GET /manifest.json
// reads ONE object (fanning out to every flavor's manifest per request
// exceeded the worker CPU budget once the census filled in).
export interface FleetManifest {
  service: string;
  tool: string;
  license: string;
  snapshots: {
    flavor: string;
    generation: string;
    records: number;
    bytes: number;
    shards: number;
    rdf_shards?: number;
    integrity: string;
    created: string;
    license: string;
  }[];
}

export async function upsertFleetManifest(bucket: R2Bucket, manifest: SnapshotManifest): Promise<void> {
  const existing = await bucket.get("manifest.json");
  const fleet: FleetManifest = existing
    ? ((await existing.json()) as FleetManifest)
    : { service: "relaton-dumps", tool: TOOL, license: LICENSE, snapshots: [] };
  const entry = {
    flavor: manifest.flavor,
    generation: manifest.generation,
    records: manifest.records,
    bytes: manifest.bytes,
    shards: manifest.shards.length,
    rdf_shards: manifest.rdf?.shards.length ?? 0,
    integrity: manifest.integrity,
    created: manifest.created,
    license: manifest.license,
  };
  fleet.snapshots = [...fleet.snapshots.filter((s) => s.flavor !== manifest.flavor), entry].sort((a, b) => a.flavor.localeCompare(b.flavor));
  await bucket.put("manifest.json", JSON.stringify(fleet, null, 2), {
    httpMetadata: { contentType: "application/json" },
  });
}

// The stable flavor → generation pointer the public routes resolve
// through; written at finalize.


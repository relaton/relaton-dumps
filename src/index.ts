import { exportSlice, finalizeForGen, generationOf, manifestKeyOf, pointerOf, TOOL, type SnapshotManifest } from "./export";
import { handleSparql } from "./sparql";
import {
  MIXNMATCH_COLUMNS,
  MIXNMATCH_FLEET_KEY,
  finalizeMixnMatch,
  mixnMatchManifestOf,
  mixnMatchPointerOf,
  mixnMatchSlice,
  mixnMatchStream,
  type MixnMatchFleetManifest,
  type MixnMatchManifest,
} from "./mixnmatch";
import {
  CATALOG_NAMESPACE,
  catalogTableRef,
  DEFAULT_CATALOG_URI,
  DEFAULT_WAREHOUSE,
  syncCatalogTable,
  tableNameOf,
  type BasinConfig,
} from "./catalog";
import type { Env } from "./env";

const SERVICE = "relaton-dumps";

function authorized(request: Request, env: Env): boolean {
  const token = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  return token !== "" && token === env.ADMIN_TOKEN;
}

function baseUrl(request: Request): string {
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}

function basinConfigOf(env: Env): BasinConfig {
  return {
    catalogUri: env.BASIN_CATALOG_URI ?? DEFAULT_CATALOG_URI,
    warehouse: env.BASIN_WAREHOUSE ?? DEFAULT_WAREHOUSE,
    token: env.BASIN_CATALOG_TOKEN,
  };
}

async function dropPrefix(bucket: R2Bucket, prefix: string): Promise<string[]> {
  const dropped: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const listing = await bucket.list({ prefix, cursor });
    for (const obj of listing.objects) {
      await bucket.delete(obj.key);
      dropped.push(obj.key);
    }
    if (!listing.truncated) break;
    cursor = listing.cursor;
  }
  return dropped;
}

async function latestMixnMatch(bucket: R2Bucket, flavor: string): Promise<MixnMatchManifest | null> {
  const generation = await mixnMatchPointerOf(bucket, flavor);
  if (!generation) return null;
  return mixnMatchManifestOf(bucket, flavor, generation);
}

export default {
  async fetch(request, env, _ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/healthz") {
      return Response.json({ status: "ok", service: SERVICE });
    }

    if (pathname === "/sparql") {
      return handleSparql(request, env);
    }

    // The flavor list from the indexed search table (DISTINCT on an
    // indexed column); the records themselves come from documents_v2.
    const flavorList = async (): Promise<string[]> => {
      const { results } = await env.DB.prepare("SELECT DISTINCT flavor FROM documents_search ORDER BY flavor").all<{ flavor: string }>();
      return (results ?? []).map((r) => r.flavor);
    };

    if (pathname === "/" || pathname === "/manifest.json") {
      const flavors = await flavorList();
      const entries = await Promise.all(
        flavors.map(async (f) => {
          const generation = await pointerOf(env.BUCKET, f);
          if (!generation) return null;
          const obj = await env.BUCKET.get(manifestKeyOf(f, generation));
          return obj ? ((await obj.json()) as SnapshotManifest) : null;
        }),
      );
      const snapshots = entries.filter((e): e is SnapshotManifest => e !== null);
      const basin = basinConfigOf(env);
      return Response.json({
        service: SERVICE,
        tool: TOOL,
        license: "CC-BY-4.0",
        flavors: flavors.length,
        basin: {
          catalog_uri: basin.catalogUri,
          warehouse: basin.warehouse,
          namespace: CATALOG_NAMESPACE,
        },
        snapshots: snapshots.map((m) => ({
          flavor: m.flavor,
          generation: m.generation,
          records: m.records,
          bytes: m.bytes,
          shards: m.shards.length,
          rdf_shards: m.rdf?.shards.length ?? 0,
          integrity: m.integrity,
          created: m.created,
          license: m.license,
          basin_table: `${CATALOG_NAMESPACE}.${tableNameOf(m.flavor)}`,
          manifest_url: `${baseUrl(request)}/v1/${m.flavor}/manifest.json`,
          latest_url: `${baseUrl(request)}/v1/${m.flavor}/latest`,
        })),
        pending: flavors.filter((f) => !snapshots.some((s) => s.flavor === f)),
      });
    }

    const flavorMatch = pathname.match(/^\/v1\/([a-z0-9_-]+)\/(latest|manifest\.json)$/);
    if (flavorMatch) {
      const [flavor, what] = [flavorMatch[1]!, flavorMatch[2]!];
      const generation = await pointerOf(env.BUCKET, flavor);
      if (!generation) return Response.json({ error: `no snapshot for ${flavor}` }, { status: 404 });
      const obj = await env.BUCKET.get(manifestKeyOf(flavor, generation));
      if (!obj) return Response.json({ error: `no snapshot for ${flavor}` }, { status: 404 });
      const manifest = (await obj.json()) as SnapshotManifest;
      if (what === "manifest.json") return Response.json(manifest);
      return Response.json({
        generation,
        manifest_url: `${baseUrl(request)}/snapshots/${flavor}/${generation}/manifest.json`,
        shards: manifest.shards.map((s) => ({
          url: `${baseUrl(request)}/${s.key}`,
          records: s.records,
          bytes: s.bytes,
          sha256: s.sha256,
        })),
        rdf_shards: (manifest.rdf?.shards ?? []).map((s) => ({
          url: `${baseUrl(request)}/${s.key}`,
          records: s.records,
          bytes: s.bytes,
          sha256: s.sha256,
        })),
        records: manifest.records,
      });
    }

    // Shard objects: single-PUT, immutable, per-shard checksums in the
    // manifest and the object metadata.
    const objectMatch = pathname.match(/^\/(snapshots\/[a-z0-9_-]+\/[0-9a-f]{16}\/(?:manifest\.json|shard-\d{4}\.jsonl|rdf\/shard-\d{4}\.nt))$/);
    if (objectMatch && request.method === "GET") {
      const obj = await env.BUCKET.get(objectMatch[1]!);
      if (!obj) return new Response("not found\n", { status: 404 });
      const key = objectMatch[1]!;
      const contentType = key.endsWith(".jsonl")
        ? "application/x-ndjson"
        : key.endsWith(".nt")
        ? "application/n-triples"
        : "application/json";
      return new Response(obj.body, {
        headers: {
          "content-type": contentType,
          // Snapshots are immutable: published generations cache forever.
          "cache-control": "public, max-age=31536000, immutable",
        },
      });
    }

    // --- Mix'n'match catalogues (relaton-api-js#321) -----------------------
    // A per-flavor TSV of every index key, streamed from immutable shards.
    if (pathname === "/mixnmatch" || pathname === "/mixnmatch/manifest.json") {
      const obj = await env.BUCKET.get(MIXNMATCH_FLEET_KEY);
      const fleet: MixnMatchFleetManifest = obj
        ? ((await obj.json()) as MixnMatchFleetManifest)
        : { service: SERVICE, tool: TOOL, license: "CC-BY-4.0", columns: MIXNMATCH_COLUMNS, flavors: [] };
      return Response.json({
        ...fleet,
        flavors: fleet.flavors.map((f) => ({
          ...f,
          catalogue_url: `${baseUrl(request)}/mixnmatch/${f.flavor}.tsv`,
          manifest_url: `${baseUrl(request)}/mixnmatch/${f.flavor}/manifest.json`,
          latest_url: `${baseUrl(request)}/mixnmatch/${f.flavor}/latest`,
        })),
      });
    }

    const mixnmatchCatalogue = pathname.match(/^\/mixnmatch\/([a-z0-9_-]+)\.tsv$/);
    if (mixnmatchCatalogue) {
      const flavor = mixnmatchCatalogue[1]!;
      const manifest = await latestMixnMatch(env.BUCKET, flavor);
      if (!manifest) return Response.json({ error: `no mix'n'match catalogue for ${flavor}` }, { status: 404 });
      return new Response(mixnMatchStream(env.BUCKET, manifest), {
        headers: {
          "content-type": "text/tab-separated-values; charset=utf-8",
          "content-disposition": `inline; filename="relaton-mixnmatch-${flavor}.tsv"`,
          // The URL follows the flavor pointer; the shards behind it are
          // immutable and cache forever.
          "cache-control": "public, max-age=300",
        },
      });
    }

    const mixnmatchFlavor = pathname.match(/^\/mixnmatch\/([a-z0-9_-]+)\/(manifest\.json|latest)$/);
    if (mixnmatchFlavor) {
      const [flavor, what] = [mixnmatchFlavor[1]!, mixnmatchFlavor[2]!];
      const manifest = await latestMixnMatch(env.BUCKET, flavor);
      if (!manifest) return Response.json({ error: `no mix'n'match catalogue for ${flavor}` }, { status: 404 });
      if (what === "manifest.json") return Response.json(manifest);
      return Response.json({
        generation: manifest.generation,
        records: manifest.records,
        columns: manifest.columns,
        catalogue_url: `${baseUrl(request)}/mixnmatch/${flavor}.tsv`,
        manifest_url: `${baseUrl(request)}/mixnmatch/${flavor}/manifest.json`,
        shards: manifest.shards.map((s) => ({
          url: `${baseUrl(request)}/${s.key}`,
          records: s.records,
          bytes: s.bytes,
          sha256: s.sha256,
        })),
      });
    }

    // Immutable objects of a published catalogue generation.
    const mixnmatchObject = pathname.match(/^\/(mixnmatch\/[a-z0-9_-]+\/[0-9a-f]{16}\/(?:manifest\.json|shard-\d{4}\.tsv))$/);
    if (mixnmatchObject && request.method === "GET") {
      const obj = await env.BUCKET.get(mixnmatchObject[1]!);
      if (!obj) return new Response("not found\n", { status: 404 });
      const key = mixnmatchObject[1]!;
      return new Response(obj.body, {
        headers: {
          "content-type": key.endsWith(".tsv")
            ? "text/tab-separated-values; charset=utf-8"
            : "application/json",
          "cache-control": "public, max-age=31536000, immutable",
        },
      });
    }

    const exportMatch = pathname.match(/^\/admin\/export\/([a-z0-9_-]+)$/);
    if (exportMatch && request.method === "POST") {
      if (!authorized(request, env)) return new Response("Forbidden\n", { status: 403 });
      const flavor = exportMatch[1]!;
      const body = await request.json<{ cursor?: string | null; max_records?: number }>().catch(() => ({}) as { cursor?: string | null; max_records?: number });
      try {
        const result = await exportSlice(env.DB, env.BUCKET, flavor, {
          cursor: body?.cursor ?? null,
          maxRecords: body?.max_records,
        });
        if (result.done && !result.skipped) {
          const gen = await generationOf(env.DB, flavor);
          const manifest = await finalizeForGen(env.BUCKET, flavor, gen, { baseUrl: baseUrl(request) });
          const manifestUrl = `${baseUrl(request)}/${manifestKeyOf(flavor, gen.generation)}`;
          const catalog = await syncCatalogTable(basinConfigOf(env), manifest, manifestUrl).catch((err) => ({
            flavor,
            table: tableNameOf(flavor),
            generation: gen.generation,
            action: "error",
            error: err instanceof Error ? err.message : String(err),
          }));
          return Response.json({ ...result, records: manifest.records, manifest, catalog });
        }
        return Response.json(result);
      } catch (e) {
        return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
      }
    }

    // Reset: drop a flavor's partial export artifacts (an interrupted
    // export resumes from its shards; a botched one resets cleanly).
    const resetMatch = pathname.match(/^\/admin\/export\/([a-z0-9_-]+)$/);
    if (resetMatch && request.method === "DELETE") {
      if (!authorized(request, env)) return new Response("Forbidden\n", { status: 403 });
      const dropped = await dropPrefix(env.BUCKET, `snapshots/${resetMatch[1]!}/`);
      return Response.json({ dropped: dropped.length, keys: dropped });
    }

    // Mix'n'match walk: one bounded TSV shard per call; the zero-row call
    // finalizes the catalogue and moves the flavor pointer (the same
    // cursor-resume and skip semantics as the snapshot export).
    const mixnmatchExport = pathname.match(/^\/admin\/mixnmatch\/([a-z0-9_-]+)$/);
    if (mixnmatchExport && request.method === "POST") {
      if (!authorized(request, env)) return new Response("Forbidden\n", { status: 403 });
      const flavor = mixnmatchExport[1]!;
      const body = await request.json<{ cursor?: string | null; max_rows?: number }>().catch(() => ({}) as { cursor?: string | null; max_rows?: number });
      try {
        const result = await mixnMatchSlice(env.DB, env.BUCKET, flavor, {
          cursor: body?.cursor ?? null,
          maxRows: body?.max_rows,
        });
        if (result.done && !result.skipped) {
          const gen = await generationOf(env.DB, flavor);
          const manifest = await finalizeMixnMatch(env.BUCKET, flavor, gen);
          return Response.json({ ...result, records: manifest.records, manifest });
        }
        return Response.json(result);
      } catch (e) {
        return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
      }
    }
    if (mixnmatchExport && request.method === "DELETE") {
      if (!authorized(request, env)) return new Response("Forbidden\n", { status: 403 });
      const dropped = await dropPrefix(env.BUCKET, `mixnmatch/${mixnmatchExport[1]!}/`);
      return Response.json({ dropped: dropped.length, keys: dropped });
    }

    const catalogMatch = pathname.match(/^\/admin\/catalog\/([a-z0-9_-]+)$/);
    if (catalogMatch && request.method === "POST") {
      if (!authorized(request, env)) return new Response("Forbidden\n", { status: 403 });
      const flavor = catalogMatch[1]!;
      const generation = await pointerOf(env.BUCKET, flavor);
      if (!generation) return Response.json({ error: `no snapshot for ${flavor}` }, { status: 404 });
      const obj = await env.BUCKET.get(manifestKeyOf(flavor, generation));
      if (!obj) return Response.json({ error: `no snapshot for ${flavor}` }, { status: 404 });
      const manifest = (await obj.json()) as SnapshotManifest;
      const manifestUrl = `${baseUrl(request)}/${manifestKeyOf(flavor, generation)}`;
      const basin = basinConfigOf(env);
      const sync = await syncCatalogTable(basin, manifest, manifestUrl);
      return Response.json({ ...sync, ref: catalogTableRef(basin, manifest, manifestUrl) });
    }

    const genMatch = pathname.match(/^\/admin\/generation\/([a-z0-9_-]+)$/);
    if (genMatch && request.method === "GET") {
      if (!authorized(request, env)) return new Response("Forbidden\n", { status: 403 });
      return Response.json(await generationOf(env.DB, genMatch[1]!));
    }

    return new Response("not found\n", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

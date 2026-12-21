import { exportSlice, finalizeForGen, generationOf, manifestKeyOf, pointerOf, TOOL, type SnapshotManifest } from "./export";
import { handleSparql } from "./sparql";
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
      const flavor = resetMatch[1]!;
      const dropped: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        const listing = await env.BUCKET.list({ prefix: `snapshots/${flavor}/`, cursor });
        for (const obj of listing.objects) {
          await env.BUCKET.delete(obj.key);
          dropped.push(obj.key);
        }
        if (!listing.truncated) break;
        cursor = listing.cursor;
      }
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

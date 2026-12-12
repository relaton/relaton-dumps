// Basin Catalog (Apache Iceberg REST) integration (relaton-dumps#2).
//
// Registers and refreshes one Iceberg table per flavor (`relaton_dumps.flavor_<id>`)
// with provenance carried as Iceberg table properties (source repo, generation
// sha, export date, record count, license, manifest URL). Registration is
// manifest-sha-gated: an unchanged generation skips without mutating the table.
import type { SnapshotManifest } from "./export";

export const DEFAULT_CATALOG_URI =
  "https://catalog.cloudflarestorage.com/aad374375919d0610131fc69b1ddfd80/relaton-dumps";
export const DEFAULT_WAREHOUSE = "aad374375919d0610131fc69b1ddfd80_relaton-dumps";
export const CATALOG_NAMESPACE = "relaton_dumps";

export interface BasinConfig {
  catalogUri: string;
  warehouse: string;
  token?: string;
}

export interface CatalogTableRef {
  catalog_uri: string;
  warehouse: string;
  namespace: string;
  table: string;
  properties: Record<string, string>;
}

export interface CatalogSyncResult {
  flavor: string;
  table: string;
  generation: string;
  action: "created" | "updated" | "skipped" | "unconfigured";
}

export function tableNameOf(flavor: string): string {
  return `flavor_${flavor.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
}

export function provenanceProperties(manifest: SnapshotManifest, manifestUrl: string): Record<string, string> {
  return {
    "relaton.flavor": manifest.flavor,
    "relaton.source_repo": manifest.provenance.source_repo,
    "relaton.generation": manifest.generation,
    "relaton.export_date": manifest.provenance.export_date,
    "relaton.records": String(manifest.records),
    "relaton.bytes": String(manifest.bytes),
    "relaton.shards": String(manifest.shards.length),
    "relaton.license": manifest.license,
    "relaton.tool": manifest.provenance.tool,
    "relaton.manifest_url": manifestUrl,
  };
}

export function catalogTableRef(
  config: BasinConfig,
  manifest: SnapshotManifest,
  manifestUrl: string,
): CatalogTableRef {
  return {
    catalog_uri: config.catalogUri,
    warehouse: config.warehouse,
    namespace: CATALOG_NAMESPACE,
    table: tableNameOf(manifest.flavor),
    properties: provenanceProperties(manifest, manifestUrl),
  };
}

const ICEBERG_SCHEMA = {
  type: "struct",
  "schema-id": 0,
  fields: [
    { id: 1, name: "key", required: true, type: "string" },
    { id: 2, name: "flavor", required: true, type: "string" },
    { id: 3, name: "file", required: true, type: "string" },
    { id: 4, name: "indexed_at", required: true, type: "string" },
    { id: 5, name: "record", required: true, type: "string" },
  ],
};

function authHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    accept: "application/json",
  };
}

// Syncs one flavor's Iceberg table metadata in Basin Catalog via the standard
// Iceberg REST Catalog API. Idempotent and manifest-sha-gated: skips when the
// catalog table's `relaton.generation` property already equals `manifest.generation`.
export async function syncCatalogTable(
  config: BasinConfig,
  manifest: SnapshotManifest,
  manifestUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<CatalogSyncResult> {
  const table = tableNameOf(manifest.flavor);
  if (!config.token) {
    return { flavor: manifest.flavor, table, generation: manifest.generation, action: "unconfigured" };
  }

  const base = config.catalogUri.replace(/\/$/, "");
  const headers = authHeaders(config.token);

  // 1. Discover catalog prefix from /v1/config.
  const cfgRes = await fetcher(`${base}/v1/config?warehouse=${encodeURIComponent(config.warehouse)}`, { headers });
  if (!cfgRes.ok) throw new Error(`Basin Catalog config failed (${cfgRes.status})`);
  const cfg = (await cfgRes.json()) as { overrides?: { prefix?: string }; defaults?: { prefix?: string } };
  const prefix = cfg.overrides?.prefix ?? cfg.defaults?.prefix ?? "";
  const nsBase = prefix ? `${base}/v1/${prefix}/namespaces` : `${base}/v1/namespaces`;

  // 2. Ensure namespace exists (409 = already exists).
  const nsRes = await fetcher(nsBase, {
    method: "POST",
    headers,
    body: JSON.stringify({
      namespace: [CATALOG_NAMESPACE],
      properties: { license: "CC-BY-4.0", project: "relaton" },
    }),
  });
  if (!nsRes.ok && nsRes.status !== 409) {
    throw new Error(`Basin Catalog namespace create failed (${nsRes.status})`);
  }

  const props = provenanceProperties(manifest, manifestUrl);
  const tableUrl = `${nsBase}/${CATALOG_NAMESPACE}/tables/${table}`;

  // 3. Probe existing table: skip if generation already matches.
  const getRes = await fetcher(tableUrl, { headers });
  if (getRes.ok) {
    const existing = (await getRes.json()) as { metadata?: { properties?: Record<string, string> } };
    if (existing.metadata?.properties?.["relaton.generation"] === manifest.generation) {
      return { flavor: manifest.flavor, table, generation: manifest.generation, action: "skipped" };
    }
    const updateRes = await fetcher(tableUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        requirements: [],
        updates: [{ action: "set-properties", updates: props }],
      }),
    });
    if (!updateRes.ok) throw new Error(`Basin Catalog table update failed (${updateRes.status})`);
    return { flavor: manifest.flavor, table, generation: manifest.generation, action: "updated" };
  }
  if (getRes.status !== 404) {
    throw new Error(`Basin Catalog table lookup failed (${getRes.status})`);
  }

  // 4. Create new Iceberg table with schema + provenance properties.
  const createRes = await fetcher(`${nsBase}/${CATALOG_NAMESPACE}/tables`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: table,
      schema: ICEBERG_SCHEMA,
      properties: props,
    }),
  });
  if (!createRes.ok) throw new Error(`Basin Catalog table create failed (${createRes.status})`);
  return { flavor: manifest.flavor, table, generation: manifest.generation, action: "created" };
}

import { describe, expect, it } from "vitest";
import {
  CATALOG_NAMESPACE,
  catalogTableRef,
  DEFAULT_CATALOG_URI,
  DEFAULT_WAREHOUSE,
  provenanceProperties,
  syncCatalogTable,
  tableNameOf,
  type BasinConfig,
} from "../src/catalog";
import type { SnapshotManifest } from "../src/export";

const MANIFEST: SnapshotManifest = {
  flavor: "iso",
  generation: "0123456789abcdef",
  records: 9247,
  bytes: 12_345_678,
  integrity: "per-shard",
  shards: [{ key: "snapshots/iso/0123456789abcdef/shard-0000.jsonl", records: 9247, bytes: 12_345_678, sha256: "abc" }],
  created: "2026-12-12T15:00:00Z",
  license: "CC-BY-4.0",
  provenance: {
    source_repo: "relaton/relaton-data-iso",
    generation_inputs: { count: 9247, latest_indexed_at: "2026-12-12T14:00:00Z" },
    export_date: "2026-12-12T15:00:00Z",
    tool: "relaton-dumps/0.2.0",
  },
};

const CONFIG: BasinConfig = {
  catalogUri: DEFAULT_CATALOG_URI,
  warehouse: DEFAULT_WAREHOUSE,
  token: "test-basin-token",
};

describe("Basin Catalog Iceberg integration (#2)", () => {
  it("maps flavor names and carries full provenance as table properties", () => {
    expect(tableNameOf("itu-t")).toBe("flavor_itu_t");
    const props = provenanceProperties(MANIFEST, "https://data.relaton.org/snapshots/iso/0123456789abcdef/manifest.json");
    expect(props["relaton.source_repo"]).toBe("relaton/relaton-data-iso");
    expect(props["relaton.generation"]).toBe("0123456789abcdef");
    expect(props["relaton.export_date"]).toBe("2026-12-12T15:00:00Z");
    expect(props["relaton.records"]).toBe("9247");
    expect(props["relaton.license"]).toBe("CC-BY-4.0");
    const ref = catalogTableRef(CONFIG, MANIFEST, "https://data.relaton.org/v1/iso/manifest.json");
    expect(ref.namespace).toBe(CATALOG_NAMESPACE);
    expect(ref.table).toBe("flavor_iso");
  });

  it("reports unconfigured without a token", async () => {
    const res = await syncCatalogTable({ catalogUri: DEFAULT_CATALOG_URI, warehouse: DEFAULT_WAREHOUSE }, MANIFEST, "https://data.relaton.org/v1/iso/manifest.json");
    expect(res.action).toBe("unconfigured");
  });

  it("creates a new Iceberg table with schema and provenance properties", async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });
      if (url.includes("/v1/config")) return Response.json({ overrides: { prefix: "relaton-dumps" } });
      if (method === "POST" && url.endsWith("/namespaces")) return Response.json({ namespace: ["relaton_dumps"] }, { status: 200 });
      if (method === "GET" && url.endsWith("/tables/flavor_iso")) return new Response("not found", { status: 404 });
      if (method === "POST" && url.endsWith("/tables")) return Response.json({ "metadata-location": "r2://..." }, { status: 200 });
      return new Response("unexpected", { status: 500 });
    };

    const res = await syncCatalogTable(CONFIG, MANIFEST, "https://data.relaton.org/v1/iso/manifest.json", fetcher);
    expect(res.action).toBe("created");
    const createCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/tables"));
    expect(createCall).toBeDefined();
    const payload = JSON.parse(createCall!.body!) as { name: string; properties: Record<string, string> };
    expect(payload.name).toBe("flavor_iso");
    expect(payload.properties["relaton.generation"]).toBe("0123456789abcdef");
  });

  it("skips idempotently when the table already matches the manifest generation", async () => {
    const fetcher: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url.includes("/v1/config")) return Response.json({ defaults: { prefix: "relaton-dumps" } });
      if (method === "POST" && url.endsWith("/namespaces")) return new Response("exists", { status: 409 });
      if (method === "GET" && url.endsWith("/tables/flavor_iso")) {
        return Response.json({ metadata: { properties: { "relaton.generation": "0123456789abcdef" } } });
      }
      return new Response("unexpected", { status: 500 });
    };

    const res = await syncCatalogTable(CONFIG, MANIFEST, "https://data.relaton.org/v1/iso/manifest.json", fetcher);
    expect(res.action).toBe("skipped");
  });

  it("updates properties when a new generation supersedes the cataloged one", async () => {
    const fetcher: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url.includes("/v1/config")) return Response.json({ defaults: { prefix: "relaton-dumps" } });
      if (method === "POST" && url.endsWith("/namespaces")) return new Response("exists", { status: 409 });
      if (method === "GET" && url.endsWith("/tables/flavor_iso")) {
        return Response.json({ metadata: { properties: { "relaton.generation": "old-generation-0" } } });
      }
      if (method === "POST" && url.endsWith("/tables/flavor_iso")) return Response.json({ "metadata-location": "r2://..." });
      return new Response("unexpected", { status: 500 });
    };

    const res = await syncCatalogTable(CONFIG, MANIFEST, "https://data.relaton.org/v1/iso/manifest.json", fetcher);
    expect(res.action).toBe("updated");
  });
});

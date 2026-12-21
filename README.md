# relaton-dumps

Relaton bulk data plane — versioned, open snapshots of the Relaton Index on
`data.relaton.org`.

Epic: relaton/relaton-api-js#175 (Week 2). Implementation charter lives in
this repo's issue tracker.

## What this service does

- **NDJSON snapshots** per flavor: full records, versioned URLs, immutable
- **Manifest + checksums** per snapshot (sha256 per file + dataset manifest)
- **Provenance metadata**: source repos, index generation sha, export date
- **CC-BY licensing statement** on the metadata

OpenCitations-style full dumps: researchers, model trainers, and mirror
operators consume bulk instead of hammering the API.

## RDF dumps (N-Triples)

Every snapshot also carries its records as **N-Triples** of the Relaton
ontology (relaton/relaton-api-js#180), one `.nt` shard per NDJSON shard:

```
snapshots/{flavor}/{generation}/rdf/shard-{NNNN}.nt
```

- The vocabulary and JSON-LD context are generated from the LML models in
  relaton/relaton-models: `relaton/schema/relaton-ontology.ttl` and
  `relaton/schema/relaton-context.jsonld` (namespace
  `https://relaton.org/ontology#`, `class` → `rdf:type`, every other key →
  an ontology property, numbers/booleans typed XSD literals).
- `v1/{flavor}/manifest.json` lists the RDF shards under `rdf` (record
  count, bytes, per-shard sha256); `v1/{flavor}/latest` lists them under
  `rdf_shards` with fetch URLs; the root `/manifest.json` reports
  `rdf_shards` per snapshot.
- Shards are served with `content-type: application/n-triples` and the same
  immutable cache policy as the JSONL shards. They are a derived view of
  the JSONL snapshot — the JSONL shards remain the canonical dump.

## SQL over the dumps (Basin Catalog + Basin SQL)

Basin Catalog is active on the `relaton-dumps` R2 bucket:

- **Catalog URI:** `https://catalog.cloudflarestorage.com/aad374375919d0610131fc69b1ddfd80/relaton-dumps`
- **Warehouse:** `aad374375919d0610131fc69b1ddfd80_relaton-dumps`
- **Namespace:** `relaton_dumps` (tables `flavor_<id>`, provenance carried as Iceberg table properties: `relaton.source_repo`, `relaton.generation`, `relaton.export_date`, `relaton.records`, `relaton.license`, `relaton.manifest_url`)

Query directly with Basin SQL:

```sh
npx wrangler basin sql query "aad374375919d0610131fc69b1ddfd80_relaton-dumps" \
  "SELECT key, record FROM relaton_dumps.flavor_iso LIMIT 10"
```

Worked examples (the #175 Phase-0 queries). Shard paths follow
`snapshots/{flavor}/{generation}/shard-*.jsonl`; the generation per
flavor comes from `v1/{flavor}/manifest.json`:

```sql
-- All records of one flavor, latest generation:
SELECT key, record
FROM relaton_dumps.flavor_iso
WHERE record:docidentifier[0]:content LIKE 'ISO 9001%';

-- Relation-type counts per flavor (records carry typed relations):
SELECT r.type AS relation_type, COUNT(*) AS edges
FROM relaton_dumps.flavor_iso,
     UNNEST(record:relation) AS r
GROUP BY relation_type
ORDER BY edges DESC;

-- Records whose titles mention AI governance (the topical-map query):
SELECT key, record:title[0]:content AS title
FROM relaton_dumps.flavor_iso
WHERE LOWER(record:title[0]:content) LIKE '%artificial intelligence%'
  AND record:type = 'standard';
```

Table registration is manifest-sha-gated via `POST /admin/catalog/{flavor}`
(and automatically invoked on snapshot finalization when `BASIN_CATALOG_TOKEN`
is configured), never mutating a published generation.

## Cloudflare deployment

- Worker: `data-relaton-org` (`wrangler.jsonc`)
- R2 bucket: `relaton-dumps` (`wrangler r2 bucket create relaton-dumps` once)
- Route: `data.relaton.org` (custom domain, enable once zone confirmed)
- GitHub secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`
- Generation: export from the api-relaton-org D1 dataset, triggered on
  workflow_dispatch / schedule — budget-shaped, reads only

## Laws (binding)

- Snapshots are immutable and versioned: never mutate a published snapshot.
- No daily full-corpus D1 sync — exports are budgeted reads; regeneration is
  manifest-sha-gated.
- Wire shapes derive from relaton-models; no hand-rolled serialization.

## Development

```sh
npm install
npm run dev      # local workerd
npm test         # vitest
npm run deploy   # requires CF secrets
```

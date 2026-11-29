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

## SQL over the dumps (Basin / R2 SQL)

The NDJSON shards are queryable in place with Basin SQL (GA 2026-10-01,
the former R2 SQL) — register the bucket's files as an Iceberg table (or
query the NDJSON glob directly where supported) and the whole index
becomes SQL-for-analysts, complementing the API and the SPARQL plane.

Worked examples (the #175 Phase-0 queries). Shard paths follow
`snapshots/{flavor}/{generation}/shard-*.jsonl`; the generation per
flavor comes from `v1/{flavor}/manifest.json`:

```sql
-- All records of one flavor, latest generation (bind the shard set):
SELECT key, record
FROM iceberg.relaton_dumps.flavor_iso
WHERE record:docidentifier[0]:content LIKE 'ISO 9001%';

-- Relation-type counts per flavor (records carry typed relations):
SELECT r.type AS relation_type, COUNT(*) AS edges
FROM iceberg.relaton_dumps.flavor_all,
     UNNEST(record:relation) AS r
GROUP BY relation_type
ORDER BY edges DESC;

-- Records whose titles mention AI governance (the topical-map query):
SELECT key, record:title[0]:content AS title
FROM iceberg.relaton_dumps.flavor_all
WHERE LOWER(record:title[0]:content) LIKE '%artificial intelligence%'
  AND record:type = 'standard';
```

Iceberg registration + provenance-as-table-properties (source repos,
generation sha, export date) land with the Basin Catalog setup; the
NDJSON shape is the contract both paths read.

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

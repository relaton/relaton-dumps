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
- **Wikidata Mix'n'Match catalogues** per flavor (TSV), streamed from shards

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

## Wikidata Mix'n'Match catalogues (TSV)

Every flavor's index is also published as a
[Wikidata Mix'n'Match](https://mix-n-match.toolforge.org/) catalogue — one
TSV row per corpus key, streamed from immutable shards:

```
https://data.relaton.org/mixnmatch/{flavor}.tsv           # the catalogue (latest generation)
https://data.relaton.org/mixnmatch/{flavor}/latest        # generation + shard URLs
https://data.relaton.org/mixnmatch/{flavor}/manifest.json # rows, bytes, per-shard sha256
https://data.relaton.org/mixnmatch                        # fleet manifest (every flavor)
```

Columns (tab-separated, header row first):

| column | value |
|---|---|
| `id` | the corpus key — the Mix'n'Match entry ID |
| `name` | the main title (falls back to the docid) — Mix'n'Match's entry-name column |
| `description` | the abstract, whitespace-flattened, capped at 255 characters |
| `url` | the canonical API document URL, `https://api.relaton.org/v3/documents/{key}` |
| `flavor` | the data flavor (`iso`, `ietf`, `3gpp`, ...) |
| `docid` | the primary document identifier |
| `year` | published year (blank when none) |
| `status` | status stage (blank when none) |

`name`, `description` and `url` are the header names Mix'n'Match's importer
recognizes (any other header is ignored there); `flavor`, `docid`, `year`,
`status` are extra columns for downstream consumers.

Rows come from `documents_search` (the ingest-time query projection) in key
order, written as 20k-row / 4 MiB TSV shards under
`mixnmatch/{flavor}/{generation}/shard-NNNN.tsv`, the same generation id as
the flavor's JSONL/RDF snapshot. `GET /mixnmatch/{flavor}.tsv` concatenates
the header and the shards on the fly — no flavor is loaded into memory.
Rebuild with `gh workflow run mixnmatch.yml -f flavor=all` on the dumps
schedule: generations that did not change skip without reading, and a
per-flavor run takes one call per 20k rows.

### Importing into Mix'n'Match

1. Open [mix-n-match.toolforge.org](https://mix-n-match.toolforge.org/) →
   **Import**.
2. Create a new catalogue: give it a name (e.g. `Relaton ISO`), the Wikidata
   property whose values its matched items will carry (an external-identifier
   property for the standard), and as the **Source** the flavor's catalogue
   URL, `https://data.relaton.org/mixnmatch/iso.tsv`. Because the source is a
   URL, the catalogue can be re-scraped ("Reload") after each dumps refresh.
   Pick **tab**-separated, not comma.
3. The header check marks `id`, `name`, `description`, `url` as recognized
   (`flavor`, `docid`, `year`, `status` show as `?` and are ignored). Press
   **Test** (up to 1000 rows, no changes), then **Looks good, queue
   import/update**.
4. Matching: auto-match on `name` (titles), using the `docid` and `year`
   columns to disambiguate editions, and reconcile in the catalogue's
   matching view. The `id` column is the Relaton corpus key and `url` opens
   the API record the entry came from.

## SPARQL 1.1 endpoint (read-only)

`https://data.relaton.org/sparql` answers a read-only SPARQL 1.1 query over
the RDF snapshot of one flavor, evaluated by Oxigraph compiled to
WebAssembly inside the Worker.

```sh
# GET
curl -sG https://data.relaton.org/sparql \
  --data-urlencode 'flavor=jcgm' \
  --data-urlencode 'query=SELECT ?title WHERE { ?s <https://relaton.org/ontology#title> ?t . ?t <https://relaton.org/ontology#content> ?title } ORDER BY ?title'

# POST (application/sparql-query body)
curl -s -X POST 'https://data.relaton.org/sparql?flavor=jcgm' \
  -H 'content-type: application/sparql-query' \
  --data-binary 'ASK { ?s ?p ?o }'
```

- Selects/asks answer `application/sparql-results+json` by default
  (`application/sparql-results+xml`, `text/csv`,
  `text/tab-separated-values` via `Accept`); graph queries
  (CONSTRUCT/DESCRIBE) answer `application/n-triples` (`text/turtle`,
  `application/rdf+xml`, `application/ld+json` via `Accept`).
- Read-only: there is no SPARQL Update path; update queries are rejected.
- **Scale (measured 2026-12-21).** The flavor graph is loaded into an
  in-isolate Oxigraph store. Oxigraph's WASM store needs ~0.5 KB per
  triple (0.51 KB/triple measured over 574k triples) and N-Triples averages
  ~64 B per triple, so a graph costs ~8× its N-Triples size in WASM
  memory. A Workers isolate is capped at 128 MB (JS heap + WebAssembly
  together); the endpoint budgets 4 MiB of N-Triples (~65k triples, ~33 MB
  WASM). Larger flavor graphs answer **413** with the graph size and the
  RDF manifest URL — download the N-Triples dumps and load them into an
  external triple store (Oxigraph, Fuseki, QLever) for those. (Overridable
  through `SPARQL_BUDGET_BYTES`.)
- Requests are serialized per isolate: the 128 MB budget is shared across
  concurrent requests and the WASM heap never shrinks.
- The vocabulary is the generated Relaton ontology
  (`https://relaton.org/ontology#`).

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

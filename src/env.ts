export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  ADMIN_TOKEN?: string;
  BASIN_CATALOG_URI?: string;
  BASIN_WAREHOUSE?: string;
  BASIN_CATALOG_TOKEN?: string;
  /** Override the SPARQL endpoint's in-isolate graph budget (bytes of N-Triples). */
  SPARQL_BUDGET_BYTES?: string;
}

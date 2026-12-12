export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  ADMIN_TOKEN?: string;
  BASIN_CATALOG_URI?: string;
  BASIN_WAREHOUSE?: string;
  BASIN_CATALOG_TOKEN?: string;
}

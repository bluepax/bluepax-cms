-- Model matching of catalog lists (docs/spec/README.md chapter 4, "全文检索"; docs/adr/0039).
-- pg_trgm ships with PostgreSQL (contrib) and is a trusted extension since PostgreSQL 13: the
-- owner of the database can create it, no superuser is needed. A database whose provider does
-- not offer pg_trgm cannot run the catalog module.
CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
-- A model as it is compared: folded like the full-text search (case, accents, full-width
-- letters; bluepax_search_fold of the core migrations), without spaces and punctuation, so
-- `A-100`, `a 100` and `A100` are the same. IMMUTABLE for the generated column; changing it
-- later needs a migration that recomputes the column.
CREATE FUNCTION bluepax_model_key(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN regexp_replace(bluepax_search_fold(value), '[[:space:][:punct:]]+', '', 'g');
--> statement-breakpoint
ALTER TABLE "catalog_items" ADD COLUMN "model_key" text GENERATED ALWAYS AS (bluepax_model_key("model")) STORED;--> statement-breakpoint
CREATE INDEX "catalog_items_model_key_idx" ON "catalog_items" USING gin ("model_key" gin_trgm_ops);

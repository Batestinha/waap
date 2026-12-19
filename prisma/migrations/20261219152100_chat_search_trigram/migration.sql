CREATE INDEX CONCURRENTLY "WaMessageSearchDocument_searchText_trgm_idx"
ON "WaMessageSearchDocument" USING GIN ("searchText" gin_trgm_ops);

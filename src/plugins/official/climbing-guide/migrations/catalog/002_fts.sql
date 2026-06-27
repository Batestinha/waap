CREATE VIRTUAL TABLE IF NOT EXISTS crags_fts USING fts5(
  entity_id UNINDEXED,
  name,
  search_text
);

CREATE VIRTUAL TABLE IF NOT EXISTS sectors_fts USING fts5(
  entity_id UNINDEXED,
  name,
  search_text
);

CREATE VIRTUAL TABLE IF NOT EXISTS lines_fts USING fts5(
  entity_id UNINDEXED,
  name,
  search_text
);

CREATE VIRTUAL TABLE IF NOT EXISTS aliases_fts USING fts5(
  entity_kind UNINDEXED,
  entity_id UNINDEXED,
  alias,
  search_text
);

INSERT INTO crags_fts(rowid, entity_id, name, search_text)
  SELECT rowid, id, name, search_text FROM crags
  WHERE NOT EXISTS (SELECT 1 FROM crags_fts);

INSERT INTO sectors_fts(rowid, entity_id, name, search_text)
  SELECT rowid, id, name, search_text FROM sectors
  WHERE NOT EXISTS (SELECT 1 FROM sectors_fts);

INSERT INTO lines_fts(rowid, entity_id, name, search_text)
  SELECT rowid, id, name, search_text FROM lines
  WHERE NOT EXISTS (SELECT 1 FROM lines_fts);

INSERT INTO aliases_fts(rowid, entity_kind, entity_id, alias, search_text)
  SELECT rowid, entity_kind, entity_id, alias, search_text FROM aliases
  WHERE NOT EXISTS (SELECT 1 FROM aliases_fts);

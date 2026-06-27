CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  external_url TEXT,
  license TEXT,
  attribution TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(kind, name)
);

CREATE TABLE IF NOT EXISTS crags (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  country TEXT,
  region TEXT,
  latitude REAL,
  longitude REAL,
  approach TEXT,
  access_notes TEXT,
  source_id TEXT,
  external_id TEXT,
  search_text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(source_id) REFERENCES sources(id) ON DELETE SET NULL,
  UNIQUE(slug)
);

CREATE TABLE IF NOT EXISTS sectors (
  id TEXT PRIMARY KEY,
  crag_id TEXT NOT NULL,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  approach TEXT,
  notes TEXT,
  sort_order INTEGER,
  search_text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(crag_id) REFERENCES crags(id) ON DELETE CASCADE,
  UNIQUE(crag_id, slug)
);

CREATE TABLE IF NOT EXISTS lines (
  id TEXT PRIMARY KEY,
  sector_id TEXT NOT NULL,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  kind TEXT NOT NULL,
  grade TEXT,
  grade_system TEXT,
  height_m INTEGER,
  description TEXT,
  approach TEXT,
  first_ascent TEXT,
  protection TEXT,
  source_id TEXT,
  external_id TEXT,
  search_text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(sector_id) REFERENCES sectors(id) ON DELETE CASCADE,
  FOREIGN KEY(source_id) REFERENCES sources(id) ON DELETE SET NULL,
  UNIQUE(sector_id, slug)
);

CREATE TABLE IF NOT EXISTS aliases (
  id TEXT PRIMARY KEY,
  entity_kind TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  alias TEXT NOT NULL,
  search_text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(entity_kind, entity_id, alias)
);

CREATE TABLE IF NOT EXISTS import_runs (
  id TEXT PRIMARY KEY,
  source_id TEXT,
  origin TEXT NOT NULL,
  crag_count INTEGER NOT NULL,
  sector_count INTEGER NOT NULL,
  line_count INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY(source_id) REFERENCES sources(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS crags_search_idx ON crags(search_text);
CREATE INDEX IF NOT EXISTS crags_location_idx ON crags(latitude, longitude);
CREATE INDEX IF NOT EXISTS sectors_crag_idx ON sectors(crag_id);
CREATE INDEX IF NOT EXISTS sectors_search_idx ON sectors(search_text);
CREATE INDEX IF NOT EXISTS lines_sector_idx ON lines(sector_id);
CREATE INDEX IF NOT EXISTS lines_kind_grade_idx ON lines(kind, grade);
CREATE INDEX IF NOT EXISTS lines_search_idx ON lines(search_text);
CREATE INDEX IF NOT EXISTS aliases_search_idx ON aliases(search_text);

import { randomUUID } from 'node:crypto';
import type { PluginDatabase, PluginDatabaseRow } from '../../../platform/pluginRuntime/runtime/pluginDatabase';
import type {
  ClimbingImportCrag,
  ClimbingImportDocument,
  ClimbingImportLine,
  ClimbingImportSector
} from './importSchema';

export interface ImportCatalogResult {
  importRunId: string;
  crags: number;
  sectors: number;
  lines: number;
}

export interface CatalogStats {
  sources: number;
  crags: number;
  sectors: number;
  lines: number;
}

export interface SourceSummary {
  kind: string;
  name: string;
  license?: string | undefined;
  attribution?: string | undefined;
}

export interface CragSummary {
  id: string;
  name: string;
  country?: string | undefined;
  region?: string | undefined;
  latitude?: number | undefined;
  longitude?: number | undefined;
  approach?: string | undefined;
  accessNotes?: string | undefined;
  sourceName?: string | undefined;
  attribution?: string | undefined;
}

export interface LineSummary {
  id: string;
  name: string;
  kind: string;
  grade?: string | undefined;
  sectorName: string;
  cragName: string;
  description?: string | undefined;
  approach?: string | undefined;
  sourceName?: string | undefined;
  attribution?: string | undefined;
}

export function importCatalog(db: PluginDatabase, document: ClimbingImportDocument, origin: string): ImportCatalogResult {
  const now = new Date().toISOString();
  let cragCount = 0;
  let sectorCount = 0;
  let lineCount = 0;
  const sourceId = db.transaction(() => {
    const source = upsertSource(db, document, now);
    for (const crag of document.crags) {
      const cragId = upsertCrag(db, crag, source, now);
      cragCount += 1;
      for (const sector of crag.sectors) {
        const sectorId = upsertSector(db, sector, cragId, crag, now);
        sectorCount += 1;
        for (const line of sector.lines) {
          upsertLine(db, line, sectorId, sector, crag, source, now);
          lineCount += 1;
        }
      }
    }
    const importRunId = randomUUID();
    db.run(
      'INSERT INTO import_runs (id, source_id, origin, crag_count, sector_count, line_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      importRunId,
      source,
      origin,
      cragCount,
      sectorCount,
      lineCount,
      now
    );
    return { source, importRunId };
  });
  return {
    importRunId: sourceId.importRunId,
    crags: cragCount,
    sectors: sectorCount,
    lines: lineCount
  };
}

export function catalogStats(db: PluginDatabase): CatalogStats {
  return {
    sources: count(db, 'sources'),
    crags: count(db, 'crags'),
    sectors: count(db, 'sectors'),
    lines: count(db, 'lines')
  };
}

export function listSources(db: PluginDatabase): SourceSummary[] {
  return db.all<SourceRow>(
    'SELECT kind, name, license, attribution FROM sources ORDER BY updated_at DESC, name ASC LIMIT 20'
  ).map(cleanSource);
}

export function searchCrags(db: PluginDatabase, query: string, limit: number): CragSummary[] {
  const predicate = searchPredicate(query);
  if (!predicate) {
    return [];
  }
  return db.all<CragRow>(
    `SELECT c.id, c.name, c.country, c.region, c.latitude, c.longitude, c.approach,
            c.access_notes AS accessNotes, s.name AS sourceName, s.attribution AS attribution
       FROM crags c
       LEFT JOIN sources s ON s.id = c.source_id
      WHERE ${predicate.where}
      ORDER BY c.name ASC
      LIMIT ?`,
    ...predicate.params,
    limit
  ).map(cleanCrag);
}

export function findCrag(db: PluginDatabase, query: string): CragSummary | undefined {
  const slug = slugify(query);
  const exact = db.get<CragRow>(
    `SELECT c.id, c.name, c.country, c.region, c.latitude, c.longitude, c.approach,
            c.access_notes AS accessNotes, s.name AS sourceName, s.attribution AS attribution
       FROM crags c
       LEFT JOIN sources s ON s.id = c.source_id
      WHERE c.slug = ?
      LIMIT 1`,
    slug
  );
  if (exact) {
    return cleanCrag(exact);
  }
  return searchCrags(db, query, 1)[0];
}

export function searchLines(db: PluginDatabase, query: string, limit: number): LineSummary[] {
  const predicate = searchPredicate(query);
  if (!predicate) {
    return [];
  }
  return db.all<LineRow>(
    `SELECT l.id, l.name, l.kind, l.grade, l.description, l.approach,
            se.name AS sectorName, c.name AS cragName,
            src.name AS sourceName, src.attribution AS attribution
       FROM lines l
       JOIN sectors se ON se.id = l.sector_id
       JOIN crags c ON c.id = se.crag_id
       LEFT JOIN sources src ON src.id = l.source_id
      WHERE ${predicate.where.replaceAll('search_text', 'l.search_text')}
      ORDER BY c.name ASC, se.sort_order ASC, se.name ASC, l.name ASC
      LIMIT ?`,
    ...predicate.params,
    limit
  ).map(cleanLine);
}

export function findLine(db: PluginDatabase, query: string): LineSummary | undefined {
  const slug = slugify(query);
  const exact = db.get<LineRow>(
    `SELECT l.id, l.name, l.kind, l.grade, l.description, l.approach,
            se.name AS sectorName, c.name AS cragName,
            src.name AS sourceName, src.attribution AS attribution
       FROM lines l
       JOIN sectors se ON se.id = l.sector_id
       JOIN crags c ON c.id = se.crag_id
       LEFT JOIN sources src ON src.id = l.source_id
      WHERE l.slug = ?
      ORDER BY c.name ASC
      LIMIT 1`,
    slug
  );
  if (exact) {
    return cleanLine(exact);
  }
  return searchLines(db, query, 1)[0];
}

export function findApproach(db: PluginDatabase, query: string): { title: string; text: string; attribution?: string | undefined } | undefined {
  const crag = findCrag(db, query);
  if (crag?.approach) {
    return { title: crag.name, text: crag.approach, ...(crag.attribution ? { attribution: crag.attribution } : {}) };
  }
  const sector = findSectorApproach(db, query);
  if (sector) {
    return sector;
  }
  const line = findLine(db, query);
  if (line?.approach) {
    return { title: `${line.name} (${line.cragName} / ${line.sectorName})`, text: line.approach, ...(line.attribution ? { attribution: line.attribution } : {}) };
  }
  return undefined;
}

function upsertSource(db: PluginDatabase, document: ClimbingImportDocument, now: string): string {
  const source = document.source;
  const existing = db.get<{ id: string }>('SELECT id FROM sources WHERE kind = ? AND name = ?', source.kind, source.name);
  const id = existing?.id ?? randomUUID();
  if (existing) {
    db.run(
      'UPDATE sources SET external_url = ?, license = ?, attribution = ?, updated_at = ? WHERE id = ?',
      source.url ?? null,
      source.license ?? null,
      source.attribution ?? null,
      now,
      id
    );
    return id;
  }
  db.run(
    'INSERT INTO sources (id, kind, name, external_url, license, attribution, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    id,
    source.kind,
    source.name,
    source.url ?? null,
    source.license ?? null,
    source.attribution ?? null,
    now,
    now
  );
  return id;
}

function upsertCrag(db: PluginDatabase, crag: ClimbingImportCrag, sourceId: string, now: string): string {
  const slug = slugify(crag.name);
  const existing = db.get<{ id: string }>('SELECT id FROM crags WHERE slug = ?', slug);
  const id = existing?.id ?? randomUUID();
  const searchText = searchable([crag.name, crag.country, crag.region, crag.approach, crag.accessNotes]);
  if (existing) {
    db.run(
      `UPDATE crags
          SET name = ?, country = ?, region = ?, latitude = ?, longitude = ?, approach = ?,
              access_notes = ?, source_id = ?, external_id = ?, search_text = ?, updated_at = ?
        WHERE id = ?`,
      crag.name,
      crag.country ?? null,
      crag.region ?? null,
      crag.latitude ?? null,
      crag.longitude ?? null,
      crag.approach ?? null,
      crag.accessNotes ?? null,
      sourceId,
      crag.externalId ?? null,
      searchText,
      now,
      id
    );
    return id;
  }
  db.run(
    `INSERT INTO crags
      (id, name, slug, country, region, latitude, longitude, approach, access_notes, source_id, external_id, search_text, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    crag.name,
    slug,
    crag.country ?? null,
    crag.region ?? null,
    crag.latitude ?? null,
    crag.longitude ?? null,
    crag.approach ?? null,
    crag.accessNotes ?? null,
    sourceId,
    crag.externalId ?? null,
    searchText,
    now,
    now
  );
  return id;
}

function upsertSector(db: PluginDatabase, sector: ClimbingImportSector, cragId: string, crag: ClimbingImportCrag, now: string): string {
  const slug = slugify(sector.name);
  const existing = db.get<{ id: string }>('SELECT id FROM sectors WHERE crag_id = ? AND slug = ?', cragId, slug);
  const id = existing?.id ?? randomUUID();
  const searchText = searchable([sector.name, sector.approach, sector.notes, crag.name, crag.region]);
  if (existing) {
    db.run(
      'UPDATE sectors SET name = ?, approach = ?, notes = ?, sort_order = ?, search_text = ?, updated_at = ? WHERE id = ?',
      sector.name,
      sector.approach ?? null,
      sector.notes ?? null,
      sector.sortOrder ?? null,
      searchText,
      now,
      id
    );
    return id;
  }
  db.run(
    'INSERT INTO sectors (id, crag_id, name, slug, approach, notes, sort_order, search_text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id,
    cragId,
    sector.name,
    slug,
    sector.approach ?? null,
    sector.notes ?? null,
    sector.sortOrder ?? null,
    searchText,
    now,
    now
  );
  return id;
}

function upsertLine(
  db: PluginDatabase,
  line: ClimbingImportLine,
  sectorId: string,
  sector: ClimbingImportSector,
  crag: ClimbingImportCrag,
  sourceId: string,
  now: string
): string {
  const slug = slugify(line.name);
  const existing = db.get<{ id: string }>('SELECT id FROM lines WHERE sector_id = ? AND slug = ?', sectorId, slug);
  const id = existing?.id ?? randomUUID();
  const searchText = searchable([
    line.name,
    line.kind,
    line.grade,
    line.gradeSystem,
    line.description,
    line.approach,
    sector.name,
    crag.name,
    crag.region
  ]);
  if (existing) {
    db.run(
      `UPDATE lines
          SET name = ?, kind = ?, grade = ?, grade_system = ?, height_m = ?, description = ?,
              approach = ?, first_ascent = ?, protection = ?, source_id = ?, external_id = ?,
              search_text = ?, updated_at = ?
        WHERE id = ?`,
      line.name,
      line.kind,
      line.grade ?? null,
      line.gradeSystem ?? null,
      line.heightM ?? null,
      line.description ?? null,
      line.approach ?? null,
      line.firstAscent ?? null,
      line.protection ?? null,
      sourceId,
      line.externalId ?? null,
      searchText,
      now,
      id
    );
    return id;
  }
  db.run(
    `INSERT INTO lines
      (id, sector_id, name, slug, kind, grade, grade_system, height_m, description, approach,
       first_ascent, protection, source_id, external_id, search_text, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    sectorId,
    line.name,
    slug,
    line.kind,
    line.grade ?? null,
    line.gradeSystem ?? null,
    line.heightM ?? null,
    line.description ?? null,
    line.approach ?? null,
    line.firstAscent ?? null,
    line.protection ?? null,
    sourceId,
    line.externalId ?? null,
    searchText,
    now,
    now
  );
  return id;
}

function findSectorApproach(db: PluginDatabase, query: string): { title: string; text: string; attribution?: string | undefined } | undefined {
  const slug = slugify(query);
  const row = db.get<{ sectorName: string; cragName: string; approach?: string | undefined; attribution?: string | undefined }>(
    `SELECT se.name AS sectorName, c.name AS cragName, se.approach AS approach, src.attribution AS attribution
       FROM sectors se
       JOIN crags c ON c.id = se.crag_id
       LEFT JOIN sources src ON src.id = c.source_id
      WHERE se.slug = ? AND se.approach IS NOT NULL
      LIMIT 1`,
    slug
  );
  if (!row?.approach) {
    return undefined;
  }
  return {
    title: `${row.sectorName} (${row.cragName})`,
    text: row.approach,
    ...(row.attribution ? { attribution: row.attribution } : {})
  };
}

function count(db: PluginDatabase, table: string): number {
  const row = db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`);
  return Number(row?.count ?? 0);
}

function searchPredicate(query: string): { where: string; params: string[] } | undefined {
  const tokens = searchable([query]).split(' ').filter(Boolean).slice(0, 8);
  if (tokens.length === 0) {
    return undefined;
  }
  return {
    where: tokens.map(() => 'search_text LIKE ?').join(' AND '),
    params: tokens.map((token) => `%${token}%`)
  };
}

type SourceRow = PluginDatabaseRow & SourceSummary;

function cleanSource(row: SourceRow): SourceSummary {
  return {
    kind: row.kind,
    name: row.name,
    ...(row.license ? { license: row.license } : {}),
    ...(row.attribution ? { attribution: row.attribution } : {})
  };
}

type CragRow = Omit<CragSummary, 'accessNotes'> & {
  latitude?: number | null | undefined;
  longitude?: number | null | undefined;
  accessNotes?: string | null | undefined;
};

function cleanCrag(row: CragRow): CragSummary {
  return {
    id: row.id,
    name: row.name,
    ...(row.country ? { country: row.country } : {}),
    ...(row.region ? { region: row.region } : {}),
    ...(row.latitude !== null && row.latitude !== undefined ? { latitude: Number(row.latitude) } : {}),
    ...(row.longitude !== null && row.longitude !== undefined ? { longitude: Number(row.longitude) } : {}),
    ...(row.approach ? { approach: row.approach } : {}),
    ...(row.accessNotes ? { accessNotes: row.accessNotes } : {}),
    ...(row.sourceName ? { sourceName: row.sourceName } : {}),
    ...(row.attribution ? { attribution: row.attribution } : {})
  };
}

type LineRow = PluginDatabaseRow & LineSummary;

function cleanLine(row: LineRow): LineSummary {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    ...(row.grade ? { grade: row.grade } : {}),
    sectorName: row.sectorName,
    cragName: row.cragName,
    ...(row.description ? { description: row.description } : {}),
    ...(row.approach ? { approach: row.approach } : {}),
    ...(row.sourceName ? { sourceName: row.sourceName } : {}),
    ...(row.attribution ? { attribution: row.attribution } : {})
  };
}

function slugify(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    || 'entry';
}

function searchable(parts: Array<string | undefined>): string {
  return parts
    .filter((part): part is string => Boolean(part?.trim()))
    .join(' ')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

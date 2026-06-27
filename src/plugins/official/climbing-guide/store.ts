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

export interface NearbyCragSummary extends CragSummary {
  distanceKm: number;
}

export interface SectorSummary {
  id: string;
  name: string;
  cragName: string;
  approach?: string | undefined;
  notes?: string | undefined;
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

export type CatalogAliasKind = 'crag' | 'sector' | 'line';

export type AddAliasResult =
  | { kind: 'created'; entityKind: CatalogAliasKind; entityName: string; alias: string }
  | { kind: 'already-exists'; entityKind: CatalogAliasKind; entityName: string; alias: string }
  | { kind: 'not-found'; entityKind: CatalogAliasKind; query: string };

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
  const fts = ftsQuery(query);
  if (fts && tableExists(db, 'crags_fts')) {
    const matches = db.all<CragRow>(
      `SELECT c.id, c.name, c.country, c.region, c.latitude, c.longitude, c.approach,
              c.access_notes AS accessNotes, s.name AS sourceName, s.attribution AS attribution
         FROM crags_fts
         JOIN crags c ON c.id = crags_fts.entity_id
         LEFT JOIN sources s ON s.id = c.source_id
        WHERE crags_fts MATCH ?
        ORDER BY bm25(crags_fts), c.name ASC
        LIMIT ?`,
      fts,
      limit
    ).map(cleanCrag);
    return mergeById(matches, searchAliasCrags(db, query, limit), limit);
  }
  const predicate = searchPredicate(query);
  if (!predicate) {
    return searchAliasCrags(db, query, limit);
  }
  const matches = db.all<CragRow>(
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
  return mergeById(matches, searchAliasCrags(db, query, limit), limit);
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
  const aliasId = findAliasEntityId(db, 'crag', query);
  if (aliasId) {
    const alias = cragById(db, aliasId);
    if (alias) {
      return alias;
    }
  }
  return searchCrags(db, query, 1)[0];
}

export function nearbyCrags(db: PluginDatabase, latitude: number, longitude: number, radiusKm: number, limit: number): NearbyCragSummary[] {
  return db.all<CragRow>(
    `SELECT c.id, c.name, c.country, c.region, c.latitude, c.longitude, c.approach,
            c.access_notes AS accessNotes, s.name AS sourceName, s.attribution AS attribution
       FROM crags c
       LEFT JOIN sources s ON s.id = c.source_id
      WHERE c.latitude IS NOT NULL AND c.longitude IS NOT NULL`
  )
    .map(cleanCrag)
    .map((crag) => ({
      ...crag,
      distanceKm: distanceKm(latitude, longitude, crag.latitude ?? 0, crag.longitude ?? 0)
    }))
    .filter((crag) => crag.distanceKm <= radiusKm)
    .sort((left, right) => left.distanceKm - right.distanceKm || left.name.localeCompare(right.name))
    .slice(0, limit);
}

export function searchSectors(db: PluginDatabase, query: string, limit: number): SectorSummary[] {
  const fts = ftsQuery(query);
  if (fts && tableExists(db, 'sectors_fts')) {
    const matches = db.all<SectorRow>(
      `SELECT se.id, se.name, se.approach, se.notes, c.name AS cragName,
              src.name AS sourceName, src.attribution AS attribution
         FROM sectors_fts
         JOIN sectors se ON se.id = sectors_fts.entity_id
         JOIN crags c ON c.id = se.crag_id
         LEFT JOIN sources src ON src.id = c.source_id
        WHERE sectors_fts MATCH ?
        ORDER BY bm25(sectors_fts), c.name ASC, se.sort_order ASC, se.name ASC
        LIMIT ?`,
      fts,
      limit
    ).map(cleanSector);
    return mergeById(matches, searchAliasSectors(db, query, limit), limit);
  }
  const predicate = searchPredicate(query);
  if (!predicate) {
    return searchAliasSectors(db, query, limit);
  }
  const matches = db.all<SectorRow>(
    `SELECT se.id, se.name, se.approach, se.notes, c.name AS cragName,
            src.name AS sourceName, src.attribution AS attribution
       FROM sectors se
       JOIN crags c ON c.id = se.crag_id
       LEFT JOIN sources src ON src.id = c.source_id
      WHERE ${predicate.where.replaceAll('search_text', 'se.search_text')}
      ORDER BY c.name ASC, se.sort_order ASC, se.name ASC
      LIMIT ?`,
    ...predicate.params,
    limit
  ).map(cleanSector);
  return mergeById(matches, searchAliasSectors(db, query, limit), limit);
}

export function listSectors(db: PluginDatabase, cragQuery: string, limit: number): SectorSummary[] {
  const crag = findCrag(db, cragQuery);
  if (!crag) {
    return [];
  }
  return db.all<SectorRow>(
    `SELECT se.id, se.name, se.approach, se.notes, c.name AS cragName,
            src.name AS sourceName, src.attribution AS attribution
       FROM sectors se
       JOIN crags c ON c.id = se.crag_id
       LEFT JOIN sources src ON src.id = c.source_id
      WHERE se.crag_id = ?
      ORDER BY se.sort_order ASC, se.name ASC
      LIMIT ?`,
    crag.id,
    limit
  ).map(cleanSector);
}

export function findSector(db: PluginDatabase, query: string): SectorSummary | undefined {
  const scoped = parseScopedSectorQuery(query);
  if (scoped) {
    const crag = findCrag(db, scoped.crag);
    if (crag) {
      const row = db.get<SectorRow>(
        `SELECT se.id, se.name, se.approach, se.notes, c.name AS cragName,
                src.name AS sourceName, src.attribution AS attribution
           FROM sectors se
           JOIN crags c ON c.id = se.crag_id
           LEFT JOIN sources src ON src.id = c.source_id
          WHERE se.crag_id = ? AND se.slug = ?
          LIMIT 1`,
        crag.id,
        slugify(scoped.sector)
      );
      if (row) {
        return cleanSector(row);
      }
    }
  }

  const slug = slugify(query);
  const exact = db.get<SectorRow>(
    `SELECT se.id, se.name, se.approach, se.notes, c.name AS cragName,
            src.name AS sourceName, src.attribution AS attribution
       FROM sectors se
       JOIN crags c ON c.id = se.crag_id
       LEFT JOIN sources src ON src.id = c.source_id
      WHERE se.slug = ?
      ORDER BY c.name ASC
      LIMIT 1`,
    slug
  );
  if (exact) {
    return cleanSector(exact);
  }
  const aliasId = findAliasEntityId(db, 'sector', query);
  if (aliasId) {
    const alias = sectorById(db, aliasId);
    if (alias) {
      return alias;
    }
  }
  return searchSectors(db, query, 1)[0];
}

export function searchLines(db: PluginDatabase, query: string, limit: number): LineSummary[] {
  const fts = ftsQuery(query);
  if (fts && tableExists(db, 'lines_fts')) {
    const matches = db.all<LineRow>(
      `SELECT l.id, l.name, l.kind, l.grade, l.description, l.approach,
              se.name AS sectorName, c.name AS cragName,
              src.name AS sourceName, src.attribution AS attribution
         FROM lines_fts
         JOIN lines l ON l.id = lines_fts.entity_id
         JOIN sectors se ON se.id = l.sector_id
         JOIN crags c ON c.id = se.crag_id
         LEFT JOIN sources src ON src.id = l.source_id
        WHERE lines_fts MATCH ?
        ORDER BY bm25(lines_fts), c.name ASC, se.sort_order ASC, se.name ASC, l.name ASC
        LIMIT ?`,
      fts,
      limit
    ).map(cleanLine);
    return mergeById(matches, searchAliasLines(db, query, limit), limit);
  }
  const predicate = searchPredicate(query);
  if (!predicate) {
    return searchAliasLines(db, query, limit);
  }
  const matches = db.all<LineRow>(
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
  return mergeById(matches, searchAliasLines(db, query, limit), limit);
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
  const aliasId = findAliasEntityId(db, 'line', query);
  if (aliasId) {
    const alias = lineById(db, aliasId);
    if (alias) {
      return alias;
    }
  }
  return searchLines(db, query, 1)[0];
}

export function addAlias(db: PluginDatabase, entityKind: CatalogAliasKind, query: string, alias: string): AddAliasResult {
  const target = resolveAliasTarget(db, entityKind, query);
  if (!target) {
    return { kind: 'not-found', entityKind, query };
  }
  const cleanAlias = alias.trim();
  const searchText = searchable([cleanAlias]);
  const existing = db.get<{ id: string }>(
    'SELECT id FROM aliases WHERE entity_kind = ? AND entity_id = ? AND search_text = ? LIMIT 1',
    entityKind,
    target.id,
    searchText
  );
  if (existing) {
    return {
      kind: 'already-exists',
      entityKind,
      entityName: target.name,
      alias: cleanAlias
    };
  }

  const id = randomUUID();
  const now = new Date().toISOString();
  db.run(
    'INSERT INTO aliases (id, entity_kind, entity_id, alias, search_text, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    id,
    entityKind,
    target.id,
    cleanAlias,
    searchText,
    now
  );
  syncAliasFts(db, entityKind, target.id, cleanAlias, searchText);
  return {
    kind: 'created',
    entityKind,
    entityName: target.name,
    alias: cleanAlias
  };
}

export function findApproach(db: PluginDatabase, query: string): { title: string; text: string; attribution?: string | undefined } | undefined {
  const crag = findCrag(db, query);
  if (crag?.approach) {
    return { title: crag.name, text: crag.approach, ...(crag.attribution ? { attribution: crag.attribution } : {}) };
  }
  const sector = findSector(db, query);
  if (sector?.approach) {
    return {
      title: `${sector.name} (${sector.cragName})`,
      text: sector.approach,
      ...(sector.attribution ? { attribution: sector.attribution } : {})
    };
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
    syncFts(db, 'crags_fts', id, crag.name, searchText);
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
  syncFts(db, 'crags_fts', id, crag.name, searchText);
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
    syncFts(db, 'sectors_fts', id, sector.name, searchText);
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
  syncFts(db, 'sectors_fts', id, sector.name, searchText);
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
    syncFts(db, 'lines_fts', id, line.name, searchText);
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
  syncFts(db, 'lines_fts', id, line.name, searchText);
  return id;
}

function cragById(db: PluginDatabase, id: string): CragSummary | undefined {
  const row = db.get<CragRow>(
    `SELECT c.id, c.name, c.country, c.region, c.latitude, c.longitude, c.approach,
            c.access_notes AS accessNotes, s.name AS sourceName, s.attribution AS attribution
       FROM crags c
       LEFT JOIN sources s ON s.id = c.source_id
      WHERE c.id = ?
      LIMIT 1`,
    id
  );
  return row ? cleanCrag(row) : undefined;
}

function sectorById(db: PluginDatabase, id: string): SectorSummary | undefined {
  const row = db.get<SectorRow>(
    `SELECT se.id, se.name, se.approach, se.notes, c.name AS cragName,
            src.name AS sourceName, src.attribution AS attribution
       FROM sectors se
       JOIN crags c ON c.id = se.crag_id
       LEFT JOIN sources src ON src.id = c.source_id
      WHERE se.id = ?
      LIMIT 1`,
    id
  );
  return row ? cleanSector(row) : undefined;
}

function lineById(db: PluginDatabase, id: string): LineSummary | undefined {
  const row = db.get<LineRow>(
    `SELECT l.id, l.name, l.kind, l.grade, l.description, l.approach,
            se.name AS sectorName, c.name AS cragName,
            src.name AS sourceName, src.attribution AS attribution
       FROM lines l
       JOIN sectors se ON se.id = l.sector_id
       JOIN crags c ON c.id = se.crag_id
       LEFT JOIN sources src ON src.id = l.source_id
      WHERE l.id = ?
      LIMIT 1`,
    id
  );
  return row ? cleanLine(row) : undefined;
}

function searchAliasCrags(db: PluginDatabase, query: string, limit: number): CragSummary[] {
  const fts = ftsQuery(query);
  if (fts && tableExists(db, 'aliases_fts')) {
    return db.all<CragRow>(
      `SELECT c.id, c.name, c.country, c.region, c.latitude, c.longitude, c.approach,
              c.access_notes AS accessNotes, s.name AS sourceName, s.attribution AS attribution
         FROM aliases_fts
         JOIN crags c ON c.id = aliases_fts.entity_id
         LEFT JOIN sources s ON s.id = c.source_id
        WHERE aliases_fts.entity_kind = 'crag' AND aliases_fts MATCH ?
        ORDER BY bm25(aliases_fts), c.name ASC
        LIMIT ?`,
      fts,
      limit
    ).map(cleanCrag);
  }
  const predicate = searchPredicate(query);
  if (!predicate) {
    return [];
  }
  return db.all<CragRow>(
    `SELECT c.id, c.name, c.country, c.region, c.latitude, c.longitude, c.approach,
            c.access_notes AS accessNotes, s.name AS sourceName, s.attribution AS attribution
       FROM aliases a
       JOIN crags c ON c.id = a.entity_id
       LEFT JOIN sources s ON s.id = c.source_id
      WHERE a.entity_kind = 'crag' AND ${predicate.where.replaceAll('search_text', 'a.search_text')}
      ORDER BY c.name ASC
      LIMIT ?`,
    ...predicate.params,
    limit
  ).map(cleanCrag);
}

function searchAliasSectors(db: PluginDatabase, query: string, limit: number): SectorSummary[] {
  const fts = ftsQuery(query);
  if (fts && tableExists(db, 'aliases_fts')) {
    return db.all<SectorRow>(
      `SELECT se.id, se.name, se.approach, se.notes, c.name AS cragName,
              src.name AS sourceName, src.attribution AS attribution
         FROM aliases_fts
         JOIN sectors se ON se.id = aliases_fts.entity_id
         JOIN crags c ON c.id = se.crag_id
         LEFT JOIN sources src ON src.id = c.source_id
        WHERE aliases_fts.entity_kind = 'sector' AND aliases_fts MATCH ?
        ORDER BY bm25(aliases_fts), c.name ASC, se.sort_order ASC, se.name ASC
        LIMIT ?`,
      fts,
      limit
    ).map(cleanSector);
  }
  const predicate = searchPredicate(query);
  if (!predicate) {
    return [];
  }
  return db.all<SectorRow>(
    `SELECT se.id, se.name, se.approach, se.notes, c.name AS cragName,
            src.name AS sourceName, src.attribution AS attribution
       FROM aliases a
       JOIN sectors se ON se.id = a.entity_id
       JOIN crags c ON c.id = se.crag_id
       LEFT JOIN sources src ON src.id = c.source_id
      WHERE a.entity_kind = 'sector' AND ${predicate.where.replaceAll('search_text', 'a.search_text')}
      ORDER BY c.name ASC, se.sort_order ASC, se.name ASC
      LIMIT ?`,
    ...predicate.params,
    limit
  ).map(cleanSector);
}

function searchAliasLines(db: PluginDatabase, query: string, limit: number): LineSummary[] {
  const fts = ftsQuery(query);
  if (fts && tableExists(db, 'aliases_fts')) {
    return db.all<LineRow>(
      `SELECT l.id, l.name, l.kind, l.grade, l.description, l.approach,
              se.name AS sectorName, c.name AS cragName,
              src.name AS sourceName, src.attribution AS attribution
         FROM aliases_fts
         JOIN lines l ON l.id = aliases_fts.entity_id
         JOIN sectors se ON se.id = l.sector_id
         JOIN crags c ON c.id = se.crag_id
         LEFT JOIN sources src ON src.id = l.source_id
        WHERE aliases_fts.entity_kind = 'line' AND aliases_fts MATCH ?
        ORDER BY bm25(aliases_fts), c.name ASC, se.sort_order ASC, se.name ASC, l.name ASC
        LIMIT ?`,
      fts,
      limit
    ).map(cleanLine);
  }
  const predicate = searchPredicate(query);
  if (!predicate) {
    return [];
  }
  return db.all<LineRow>(
    `SELECT l.id, l.name, l.kind, l.grade, l.description, l.approach,
            se.name AS sectorName, c.name AS cragName,
            src.name AS sourceName, src.attribution AS attribution
       FROM aliases a
       JOIN lines l ON l.id = a.entity_id
       JOIN sectors se ON se.id = l.sector_id
       JOIN crags c ON c.id = se.crag_id
       LEFT JOIN sources src ON src.id = l.source_id
      WHERE a.entity_kind = 'line' AND ${predicate.where.replaceAll('search_text', 'a.search_text')}
      ORDER BY c.name ASC, se.sort_order ASC, se.name ASC, l.name ASC
      LIMIT ?`,
    ...predicate.params,
    limit
  ).map(cleanLine);
}

function findAliasEntityId(db: PluginDatabase, entityKind: CatalogAliasKind, query: string): string | undefined {
  const searchText = searchable([query]);
  if (!searchText) {
    return undefined;
  }
  const row = db.get<{ entityId: string }>(
    'SELECT entity_id AS entityId FROM aliases WHERE entity_kind = ? AND search_text = ? ORDER BY alias ASC LIMIT 1',
    entityKind,
    searchText
  );
  return row?.entityId;
}

function resolveAliasTarget(db: PluginDatabase, entityKind: CatalogAliasKind, query: string): { id: string; name: string } | undefined {
  if (entityKind === 'crag') {
    const crag = findCrag(db, query);
    return crag ? { id: crag.id, name: crag.name } : undefined;
  }
  if (entityKind === 'sector') {
    const sector = findSector(db, query);
    return sector ? { id: sector.id, name: `${sector.name} (${sector.cragName})` } : undefined;
  }
  const line = findLine(db, query);
  return line ? { id: line.id, name: `${line.name} (${line.cragName} / ${line.sectorName})` } : undefined;
}

function parseScopedSectorQuery(query: string): { crag: string; sector: string } | undefined {
  const separator = query.includes('/') ? '/' : query.includes('>') ? '>' : undefined;
  if (!separator) {
    return undefined;
  }
  const [crag, sector] = query.split(separator, 2).map((part) => part.trim());
  return crag && sector ? { crag, sector } : undefined;
}

function mergeById<T extends { id: string }>(primary: T[], secondary: T[], limit: number): T[] {
  const seen = new Set<string>();
  const merged: T[] = [];
  for (const entry of [...primary, ...secondary]) {
    if (seen.has(entry.id)) {
      continue;
    }
    seen.add(entry.id);
    merged.push(entry);
    if (merged.length >= limit) {
      break;
    }
  }
  return merged;
}

function distanceKm(fromLatitude: number, fromLongitude: number, toLatitude: number, toLongitude: number): number {
  const earthRadiusKm = 6371;
  const lat1 = toRadians(fromLatitude);
  const lat2 = toRadians(toLatitude);
  const deltaLat = toRadians(toLatitude - fromLatitude);
  const deltaLon = toRadians(toLongitude - fromLongitude);
  const a = Math.sin(deltaLat / 2) ** 2
    + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLon / 2) ** 2;
  return earthRadiusKm * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function toRadians(value: number): number {
  return value * Math.PI / 180;
}

function count(db: PluginDatabase, table: string): number {
  const row = db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`);
  return Number(row?.count ?? 0);
}

function tableExists(db: PluginDatabase, table: string): boolean {
  return Boolean(db.get('SELECT name FROM sqlite_master WHERE type = ? AND name = ?', 'table', table));
}

function syncFts(db: PluginDatabase, table: 'crags_fts' | 'sectors_fts' | 'lines_fts', entityId: string, name: string, searchText: string): void {
  if (!tableExists(db, table)) {
    return;
  }
  db.run(`DELETE FROM ${table} WHERE entity_id = ?`, entityId);
  db.run(`INSERT INTO ${table} (entity_id, name, search_text) VALUES (?, ?, ?)`, entityId, name, searchText);
}

function syncAliasFts(db: PluginDatabase, entityKind: CatalogAliasKind, entityId: string, alias: string, searchText: string): void {
  if (!tableExists(db, 'aliases_fts')) {
    return;
  }
  db.run(
    'INSERT INTO aliases_fts (entity_kind, entity_id, alias, search_text) VALUES (?, ?, ?, ?)',
    entityKind,
    entityId,
    alias,
    searchText
  );
}

function ftsQuery(query: string): string | undefined {
  const tokens = searchable([query])
    .split(' ')
    .map((token) => token.replace(/[^a-z0-9_-]+/g, ''))
    .filter(Boolean)
    .slice(0, 8);
  return tokens.length > 0 ? tokens.map((token) => `"${token}"*`).join(' ') : undefined;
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

type CragRow = PluginDatabaseRow & Omit<CragSummary, 'accessNotes'> & {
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

type SectorRow = PluginDatabaseRow & SectorSummary;

function cleanSector(row: SectorRow): SectorSummary {
  return {
    id: row.id,
    name: row.name,
    cragName: row.cragName,
    ...(row.approach ? { approach: row.approach } : {}),
    ...(row.notes ? { notes: row.notes } : {}),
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

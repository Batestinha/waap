import { z } from 'zod';

const optionalText = z.string().trim().min(1).max(5000).optional();
const coordinate = z.number().finite();

export const climbingImportSourceSchema = z.object({
  kind: z.enum(['manual', 'local-json', 'online-json', 'openbeta']).default('local-json'),
  name: z.string().trim().min(1).max(200).default('Local climbing catalog'),
  url: z.string().trim().url().optional(),
  license: optionalText,
  attribution: optionalText,
  externalId: optionalText
}).default({});

export const climbingImportLineSchema = z.object({
  name: z.string().trim().min(1).max(300),
  kind: z.enum(['route', 'boulder', 'sport', 'trad', 'mixed', 'ice', 'aid']).default('route'),
  grade: z.string().trim().min(1).max(80).optional(),
  gradeSystem: z.string().trim().min(1).max(80).optional(),
  heightM: z.number().int().positive().max(3000).optional(),
  description: optionalText,
  approach: optionalText,
  firstAscent: optionalText,
  protection: optionalText,
  externalId: optionalText
}).strict();

export const climbingImportSectorSchema = z.object({
  name: z.string().trim().min(1).max(300),
  approach: optionalText,
  notes: optionalText,
  sortOrder: z.number().int().optional(),
  lines: z.array(climbingImportLineSchema).default([])
}).strict();

export const climbingImportCragSchema = z.object({
  name: z.string().trim().min(1).max(300),
  country: optionalText,
  region: optionalText,
  latitude: coordinate.min(-90).max(90).optional(),
  longitude: coordinate.min(-180).max(180).optional(),
  approach: optionalText,
  accessNotes: optionalText,
  externalId: optionalText,
  sectors: z.array(climbingImportSectorSchema).default([])
}).strict();

export const climbingImportDocumentSchema = z.object({
  source: climbingImportSourceSchema,
  crags: z.array(climbingImportCragSchema).min(1).max(500)
}).strict();

export type ClimbingImportDocument = z.infer<typeof climbingImportDocumentSchema>;
export type ClimbingImportCrag = z.infer<typeof climbingImportCragSchema>;
export type ClimbingImportSector = z.infer<typeof climbingImportSectorSchema>;
export type ClimbingImportLine = z.infer<typeof climbingImportLineSchema>;

export function parseClimbingImportDocument(input: unknown): ClimbingImportDocument {
  return climbingImportDocumentSchema.parse(input);
}

import { createHash } from 'node:crypto';

export const TRANSPORT_TEXT_CHUNK_CHARACTER_LIMIT = 3500;
const TRANSPORT_IDEMPOTENCY_KEY_BYTE_LIMIT = 512;

export function splitTransportText(
  text: string,
  maxCharacters = TRANSPORT_TEXT_CHUNK_CHARACTER_LIMIT
): string[] {
  const limit = Math.max(1, Math.floor(maxCharacters));
  const characters = Array.from(text);
  if (characters.length <= limit) {
    return [text];
  }

  const chunks: string[] = [];
  let start = 0;
  while (start < characters.length) {
    const hardEnd = Math.min(start + limit, characters.length);
    const preferredEnd = chooseChunkEnd(characters, start, hardEnd, limit);
    let chunkEnd = preferredEnd;
    while (chunkEnd > start && isBoundaryWhitespace(characters[chunkEnd - 1])) {
      chunkEnd -= 1;
    }
    if (chunkEnd === start) {
      chunkEnd = hardEnd;
    }

    chunks.push(characters.slice(start, chunkEnd).join(''));
    start = Math.max(chunkEnd, preferredEnd);
    while (start < characters.length && isBoundaryWhitespace(characters[start])) {
      start += 1;
    }
  }

  return chunks.length > 0 ? chunks : [''];
}

/** Derives a bounded, stable key for one independently retried part of a logical send. */
export function transportIdempotencyKeyForPart(
  baseKey: string | undefined,
  part: string
): string | undefined {
  const normalized = baseKey?.trim();
  if (!normalized) {
    return undefined;
  }
  const candidate = `${normalized}:${part}`;
  if (Buffer.byteLength(candidate, 'utf8') <= TRANSPORT_IDEMPOTENCY_KEY_BYTE_LIMIT) {
    return candidate;
  }
  return `transport:${createHash('sha256').update(normalized).update('\0').update(part).digest('hex')}`;
}

function chooseChunkEnd(
  characters: string[],
  start: number,
  hardEnd: number,
  limit: number
): number {
  if (hardEnd >= characters.length) {
    return characters.length;
  }

  const softStart = start + Math.floor(limit * 0.6);
  for (let index = hardEnd; index > softStart; index -= 1) {
    if (characters[index - 2] === '\n' && characters[index - 1] === '\n') {
      return index;
    }
  }
  for (let index = hardEnd; index > softStart; index -= 1) {
    if (characters[index - 1] === '\n') {
      return index;
    }
  }
  for (let index = hardEnd; index > softStart; index -= 1) {
    if (isBoundaryWhitespace(characters[index - 1])) {
      return index;
    }
  }
  return hardEnd;
}

function isBoundaryWhitespace(value: string | undefined): boolean {
  return value !== undefined && /\s/u.test(value);
}

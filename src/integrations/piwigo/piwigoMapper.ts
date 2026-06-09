import type { PiwigoCategory } from './piwigoTypes';

export function mapPiwigoCategories(response: unknown): PiwigoCategory[] {
  const categories = extractResult(response)?.categories;
  if (!Array.isArray(categories)) {
    return [];
  }
  return categories.map((category) => ({
    id: String(category.id),
    name: String(category.name),
    uppercats: category.uppercats === undefined ? undefined : String(category.uppercats),
    globalRank: category.global_rank === undefined ? undefined : String(category.global_rank)
  }));
}

export function extractPiwigoImageId(response: unknown): string | null {
  const result = extractResult(response);
  const id = result?.image_id ?? result?.imageId ?? result?.id;
  return id === undefined || id === null ? null : String(id);
}

function extractResult(response: unknown): any {
  if (typeof response !== 'object' || response === null) {
    return null;
  }
  const shaped = response as { stat?: string; result?: unknown };
  if (shaped.stat && shaped.stat !== 'ok') {
    throw new Error(`Piwigo API returned stat=${shaped.stat}`);
  }
  return shaped.result ?? shaped;
}

import type { AssistantConfig } from '../../../platform/nlAssistant/config';

interface ShuffleCycle {
  signature: string;
  remaining: string[];
  last?: string;
}

const cycles = new Map<string, ShuffleCycle>();
const requestSelections = new Map<string, { signature: string; text: string }>();
const MAX_REMEMBERED_REQUESTS = 2048;

/** Select once per request, then visit every configured variant before repeating. */
export function selectAcknowledgementText(config: AssistantConfig, scopeId: string, messageId: string): string {
  const choices = [config.acknowledgement.text, ...config.acknowledgement.texts]
    .map((text) => text.trim()).filter(Boolean);
  if (!choices.length) return '';
  const unique = [...new Set(choices)];
  const signature = JSON.stringify(unique);
  const requestKey = JSON.stringify([scopeId, messageId]);
  const previous = requestSelections.get(requestKey);
  if (previous?.signature === signature) return previous.text;

  let cycle = cycles.get(scopeId);
  if (!cycle || cycle.signature !== signature) {
    cycle = { signature, remaining: [] };
    cycles.set(scopeId, cycle);
  }
  if (!cycle.remaining.length) {
    cycle.remaining = [...unique];
    for (let index = cycle.remaining.length - 1; index > 0; index -= 1) {
      const other = Math.floor(Math.random() * (index + 1));
      [cycle.remaining[index], cycle.remaining[other]] = [cycle.remaining[other]!, cycle.remaining[index]!];
    }
    if (cycle.remaining.length > 1 && cycle.remaining[cycle.remaining.length - 1] === cycle.last) {
      const replacement = cycle.remaining.findIndex((text) => text !== cycle!.last);
      [cycle.remaining[replacement], cycle.remaining[cycle.remaining.length - 1]] =
        [cycle.remaining[cycle.remaining.length - 1]!, cycle.remaining[replacement]!];
    }
  }
  const text = cycle.remaining.pop()!;
  cycle.last = text;
  requestSelections.delete(requestKey);
  requestSelections.set(requestKey, { signature, text });
  if (requestSelections.size > MAX_REMEMBERED_REQUESTS) {
    requestSelections.delete(requestSelections.keys().next().value!);
  }
  return text;
}

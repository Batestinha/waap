import { keepSourceWordingForChangedText, keepSourceWordingForIssues } from '../../i18n/configuredTextTranslation';
import { flattenValidationIssues } from '../validationIssues';

/**
 * 12-09: parse a plugin's settings so that an old translation never blocks a save whose source wording is valid.
 *
 * #348 keeps each language's last translation when its source changes, and a plugin that validates every language
 * (Event Manager) then refused the fix of a source text because the stale translation still used what the fix took
 * out (T&M: removing the choice "Viagem" while the English titles still compared with it). The translator only runs
 * after a save succeeds, so the save could never pass.
 *
 * When the parse is refused, translations named by the issues (paths ending with ['$text', locale]) take their
 * source wording and the parse runs again. A plugin that does not name the language gets one more try with every
 * changed text's other languages set to its source wording. Anything else is refused as before. The ids of the
 * fields given source wording are added to `pending`, so the queue translates them again.
 */
export function parseKeepingSourceWording<T>(input: {
  parse: (config: Record<string, unknown>) => T;
  config: Record<string, unknown>;
  namespace: string;
  /** The stored settings before this save, for plugins that do not name the failing language. */
  previous?: Record<string, unknown> | undefined;
  pending: string[];
}): T {
  let candidate = input.config;
  let untaggedTried = false;
  for (let round = 0; ; round++) {
    try {
      return input.parse(candidate);
    } catch (error) {
      const issues = round < 8 ? flattenValidationIssues(error) : undefined;
      if (!issues) throw error;
      const next = structuredClone(candidate);
      let ids = keepSourceWordingForIssues(next, input.namespace, issues.map(issue => issue.path));
      if (!ids.length && !untaggedTried && input.previous) {
        untaggedTried = true;
        ids = keepSourceWordingForChangedText(next, input.previous, input.namespace);
      }
      if (!ids.length) throw error;
      input.pending.push(...ids.filter(id => !input.pending.includes(id)));
      candidate = next;
    }
  }
}

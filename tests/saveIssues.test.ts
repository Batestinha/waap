import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { flattenValidationIssues, validationIssuesSummary } from '../src/platform/operatorConsole/validationIssues';
import { parseKeepingSourceWording } from '../src/platform/operatorConsole/controlCatalog/sourceWordingFallback';
import { deferChangedConfiguredText } from '../src/platform/i18n/configuredTextTranslation';
import { localizedTextIssuePath, resolveLocalizedTextTree } from '../packages/plugin-sdk/src/configured-text';

// 12-09, T&M: Event Manager 0.48.0 re-wrapped its own Zod error as ONE issue whose message is the JSON of the real
// issues, and the console showed it raw ("Not saved" with JSON inside JSON).
const inner = [
  { code: 'custom', message: '"Travel" is not a choice of "What type of event?" any more (choices: Boulder, Ropes, Hike).', path: ['eventProfiles', 0, 'poll', 'titleTemplate'] },
  { code: 'custom', message: '"Travel" is not a choice of "What type of event?" any more (choices: Boulder, Ropes, Hike).', path: ['eventProfiles', 0, 'group', 'titleTemplate'] }
];
const wrapped = () => {
  const outer = z.unknown().transform((_value, ctx) => { ctx.addIssue({ code: 'custom', message: JSON.stringify(inner, null, 2) }); return z.NEVER; });
  try { outer.parse({}); } catch (error) { return error; }
  throw new Error('expected a refusal');
};

describe('readable save issues', () => {
  it('unwraps a re-wrapped Zod error into issues with their own paths', () => {
    const issues = flattenValidationIssues(wrapped());
    expect(issues).toEqual(inner.map(({ path, message }) => ({ path, message })));
    expect(validationIssuesSummary(issues!)).toBe(`${inner[0]!.message} (and 1 more)`);
  });

  it('reads plain Zod errors, de-duplicates, and leaves other errors alone', () => {
    const schema = z.object({ a: z.number(), b: z.object({ c: z.string() }) });
    const error = (() => { try { schema.parse({ a: 'x', b: {} }); } catch (caught) { return caught; } })();
    expect(flattenValidationIssues(error)?.map((issue) => issue.path)).toEqual([['a'], ['b', 'c']]);
    expect(flattenValidationIssues(Object.assign(new Error('x'), { issues: [{ path: ['a'], message: 'm' }, { path: ['a'], message: 'm' }] }))).toEqual([{ path: ['a'], message: 'm' }]);
    expect(flattenValidationIssues(new Error('Plugin is not installed'))).toBeUndefined();
    expect(flattenValidationIssues(new Error('[1, 2]'))).toBeUndefined();
    expect(flattenValidationIssues(Object.assign(new Error('Keep this message'), { issues: ['not an issue'] }))).toBeUndefined();
  });
});

const namespace = 'official.event-manager';
const config = (en: string) => ({
  messages: { version: 1, namespace, defaultLocale: 'en', catalogs: { en: { [`${namespace}.x`]: 'X' }, 'pt-PT': { [`${namespace}.x`]: 'X' } } },
  eventProfiles: [{ id: 'topomareevents', poll: { titleTemplate: { $text: { 'pt-PT': "{style} em '{place}'", en }, defaultLocale: 'pt-PT' } } }]
});
const stale = "{style} {{#if style == \"Travel\"}}to{{else}}in{{/if}} '{place}'";
/** Validates every language like Event Manager; `tagged` says which language failed (Core API 0.3.75), else 0.48.0's wrap. */
function everyLanguage(tagged: boolean) {
  return (value: Record<string, unknown>) => {
    const failures = ['pt-PT', 'en'].filter((locale) => JSON.stringify(resolveLocalizedTextTree(value, locale)).includes('Travel'));
    if (!failures.length) return value;
    const path = ['eventProfiles', 0, 'poll', 'titleTemplate'];
    const issues = failures.map((locale) => ({ code: 'custom' as const, message: 'Travel is gone', path: tagged && locale !== 'pt-PT' ? localizedTextIssuePath(path, locale) : path }));
    throw tagged ? new z.ZodError(issues) : new z.ZodError([{ code: 'custom', message: JSON.stringify(issues), path: [] }]);
  };
}

describe('an old translation never blocks a fix of its source (12-09)', () => {
  it('stores the source wording in the language the plugin names, and queues it for translation', () => {
    const pending: string[] = [];
    const saved = parseKeepingSourceWording({ parse: everyLanguage(true), config: config(stale), namespace, pending }) as ReturnType<typeof config>;
    expect(saved.eventProfiles[0]!.poll.titleTemplate.$text).toEqual({ 'pt-PT': "{style} em '{place}'", en: "{style} em '{place}'" });
    expect(pending).toEqual([JSON.stringify(['eventProfiles', 'topomareevents', 'poll', 'titleTemplate'])]);
  });

  it('for a plugin that does not name the language, gives changed texts their source wording once', () => {
    const pending: string[] = [];
    const previous = config(stale);
    previous.eventProfiles[0]!.poll.titleTemplate.$text['pt-PT'] = "{style} {{#if style == \"Travel\"}}a{{else}}em{{/if}} '{place}'";
    const saved = parseKeepingSourceWording({ parse: everyLanguage(false), config: config(stale), namespace, previous, pending }) as ReturnType<typeof config>;
    expect(saved.eventProfiles[0]!.poll.titleTemplate.$text.en).toBe("{style} em '{place}'");
    expect(pending).toHaveLength(1);
  });

  it('survives the deferral that writes the old translation back, as the save path runs it', () => {
    const previous = config(stale);
    previous.eventProfiles[0]!.poll.titleTemplate.$text['pt-PT'] = "{style} {{#if style == \"Travel\"}}a{{else}}em{{/if}} '{place}'";
    const pending: string[] = [];
    const first = parseKeepingSourceWording({ parse: everyLanguage(true), config: config(stale), namespace, previous, pending }) as Record<string, unknown>;
    const deferred = deferChangedConfiguredText({ config: first, previous, namespace, scopeLocale: 'pt-PT' });
    expect(JSON.stringify(first)).toContain('Travel');
    const second = parseKeepingSourceWording({ parse: everyLanguage(true), config: first, namespace, previous, pending }) as ReturnType<typeof config>;
    expect(second.eventProfiles[0]!.poll.titleTemplate.$text.en).toBe("{style} em '{place}'");
    expect(new Set([...deferred, ...pending]).size).toBe(1);
  });

  it('still refuses source wording that is wrong', () => {
    const broken = config(stale);
    broken.eventProfiles[0]!.poll.titleTemplate.$text['pt-PT'] = "{{#if style == \"Travel\"}}a{{/if}}";
    expect(() => parseKeepingSourceWording({ parse: everyLanguage(true), config: broken, namespace, previous: config(stale), pending: [] })).toThrow();
    expect(() => parseKeepingSourceWording({ parse: everyLanguage(false), config: broken, namespace, previous: config(stale), pending: [] })).toThrow();
  });
});

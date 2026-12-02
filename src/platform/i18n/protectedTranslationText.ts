import { templateDirectiveEnd } from '../../../packages/plugin-sdk/src/templates';
import { SLASH_COMMAND_BODY, sourceTextHash } from './languagePackTranslation';

const literalPattern = new RegExp(String.raw`^(?:\{[A-Za-z][A-Za-z0-9_-]*\}|@\d{5,20}\b|https?:\/\/[^\s<>]+|${SLASH_COMMAND_BODY})`, 'iu');

/** Keep conditions (including JSON predicates), mentions, variables, URLs and
 * commands opaque. Translate prose separately inside each conditional branch. */
export function protectTemplateSyntax(source: string): { text: string; restore: (text: string) => string } {
  const literals: string[] = [];
  const directives: string[] = [];
  const prefix = `WABP_KEEP_${sourceTextHash(source).slice(0, 12)}_`;
  let text = '';
  for (let index = 0; index < source.length;) {
    const rest = source.slice(index);
    const directive = rest.startsWith('{{');
    const literal = directive ? source.slice(index, templateDirectiveEnd(source, index) + 2)
      : literalPattern.exec(rest)?.[0];
    if (literal) {
      const token = `{${prefix}${literals.length}}`;
      text += token; literals.push(literal);
      if (directive) directives.push(token);
      index += literal.length;
    } else { text += source[index]; index += 1; }
  }
  return { text, restore: translated => {
    const directiveOrder = [...translated.matchAll(new RegExp(`\\{${prefix}\\d+\\}`, 'gu'))].map(match => match[0]).filter(token => directives.includes(token));
    if (JSON.stringify(directiveOrder) !== JSON.stringify(directives)) throw new Error('Translation moved template conditions or mentions.');
    return translated.replace(new RegExp(`\\{${prefix}(\\d+)\\}`, 'gu'), (_match, index: string) => literals[Number(index)]!);
  } };
}

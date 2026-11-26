// Recognize short conversational markers at their point of use. Only the matched
// marker is counted. Names, topics and the surrounding sentence stay in the archive.
const uses = {
  greeting: /^(?:(?:bom dia|boa tarde|boa noite|boas|olá|hey|hi|hello|hiya|good morning)(?:[, ]+ *(?:malta|pessoal|a tod[oa]s|folks|everyone|all))?|malta|pessoal)(?![\p{L}\p{M}\p{N}])/iu,
  agreement: /^(?:bora(?: lá)?|vamos a isso|pode ser|por mim (?:sim|tudo bem)|parece[- ]me bem|está combinado|combinad[oa]|alinho|feito|fixe|porreiro|ya|yep|sounds good|count me in|nice one)(?=$|[\s,.!?…])/iu,
  thanks: /^(?:(?:muito )?(?:obrigad[oa]|brigad[oa])(?:[, ]+ *(?:malta|pessoal))?|valeu|thanks(?: folks)?|thank you|cheers)(?![\p{L}\p{M}\p{N}])/iu,
  farewell: /(?:^|[.!?,]\s*)(até amanhã|até já|até logo|até breve|abraço|see you(?: there)?|take care)[.!… ]*$/iu,
  laughter: /(?:^|\s)((?:ah){2,}a?|(?:ha){2,}h?|(?:he){2,}h?|lol)[.!… ]*$/iu
} as const;
type Use = keyof typeof uses;
export interface GroupExpression { use: Use; wording: string }
const entries = Object.entries(uses) as Array<[Use, RegExp]>;

export function conversationExpressions(prose: string): string[] {
  if (!prose || /^[!/>@“"«\x60]/u.test(prose)) return [];
  const keys: string[] = [];
  for (const [use, pattern] of entries) {
    const hit = pattern.exec(prose);
    const wording = (hit?.[1] ?? hit?.[0])?.toLowerCase().replace(/[, ]+/gu, ' ').trim();
    if (wording && wording.length <= 32) keys.push(['expression', use, wording].join('|'));
  }
  return keys;
}

export function groupExpression(key: string): GroupExpression | undefined {
  const [prefix, use, wording, ...extra] = key.split('|');
  if (prefix !== 'expression' || !use || !Object.hasOwn(uses, use) || !wording || extra.length || wording.length > 32) return;
  // Revalidate even stored practice keys before sending a phrase to the provider.
  if (conversationExpressions(wording).includes(key)) return { use: use as Use, wording };
}

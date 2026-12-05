import { createHash } from 'node:crypto';
import type { PracticeSummary } from './personality';

const styles = {
  dry: 'Dry humour', sarcasm: 'Sarcasm', absurdity: 'Absurdity', wordplay: 'Wordplay', teasing: 'Playful teasing'
} as const;
const timing = {
  comeback: 'A short comeback in a playful exchange', mishap: 'A short quip after a minor mishap',
  callback: 'A brief callback to an inside joke', concise: 'Letting a punchline stand without explaining it'
} as const;
const topics = {
  loss: 'grief and loss', health: 'illness and injuries', safety: 'safety and emergencies',
  distress: 'personal distress', logistics: 'practical arrangements', mistakes: 'someone’s mistakes',
  serious: 'requests for a serious answer'
} as const;
const topicCues: Record<keyof typeof topics, RegExp> = {
  loss: /\b(?:grief|funeral|bereavement|condolences|luto|falec\w*|pesames)\b/u,
  health: /\b(?:illness|injur\w*|hospital\w*|surgery|doenca|lesoes|lesao|cirurgia|magoou|ferid[oa]s?)\b/u,
  safety: /\b(?:emergenc\w*|rescue|resgate|seguranca|safety|acidente|accident|perigo|danger)\b/u,
  distress: /\b(?:distress|panic|panico|ansiedade|anxiety|deprimid[oa]|in crisis|em crise)\b/u,
  logistics: /\b(?:horarios?|schedule|inscric\w*|registration|booking|reservas?|ponto de encontro|meeting point)\b/u,
  mistakes: /\b(?:mistakes?|failed attempts?|erros?|enganos?|falhas?)\b/u,
  serious: /\b(?:seriously|serious answer|resposta seria|a serio|assunto serio)\b/u
};
type Style = keyof typeof styles;
const styleCues: Record<Style, RegExp> = {
  dry: /\b(?:humou?r seco|dry (?:humou?r|wit)|deadpan|so que nao era preciso tanto|apenas um pequeno pormenor|apenas um pequeno detalhe|uma (?:ligeira|pequena) inconveniencia|tirando (?:isso|esse pormenor),? (?:tudo|correu) (?:bem|otimo)|just a (?:minor|small) (?:detail|inconvenience)|could have gone worse|podia ter corrido pior|nada de especial,? (?:so|apenas))\b/u,
  sarcasm: /(?:\/s\b|#sarcasm[o]?\b|\b(?:so que nao|como e obvio,? so que|sim,? claro,? (?:ate parece|porque)|era mesmo (?:isso|o que) que (?:faltava|precisavamos)|adoro quando .{1,45}(?:avaria|chove|falha)|yeah,? right|just what (?:we|i) needed|o que poderia correr mal|what could possibly go wrong|(?:belo|adoro (?:esse|o)) sarcasmo|nice sarcasm)\b)/u,
  absurdity: /\b(?:humou?r absurd[oa]|absurdist|e eu sou o pai natal|and i'm (?:the queen|a talking)|quando (?:as vacas|os porcos) voarem|when pigs fly|(?:o|a|the) (?:corda|rope|colchao|crash pad) (?:pediu|pede|quer|requested|needs) (?:ferias|a holiday|terapia|therapy)|(?:so falta|daqui a pouco|next thing you know).{0,60}(?:paga[rn]? renda|pay(?:ing)? rent|pedir ferias|asks? for a holiday)|(?:em caso de duvida|in case of doubt).{0,35}(?:pinguim|penguin|dinossauro|dinosaur))\b/u,
  wordplay: /\b(?:pun intended|pardon the pun|dad joke|trocadilho (?:intencional|propositado)|(?:belo|bom|grande|que) trocadilho|nice pun|trocadilhos? a parte|o que (?:diz|disse) .{2,40} (?:ao?|à) |what did .{2,40} say to )/u,
  teasing: /\b(?:estou (?:so )?a (?:meter.me contigo|brincar contigo)|(?:es|tu es) (?:mesmo )?uma peca|so (?:na|a) brinca(?:deira)?|nao leves a mal,? (?:campeao|craque)|just (?:teasing|messing with you)|only teasing|tou (?:so )?na brinca|estou (?:so )?a picar.te|so a (?:provocar|picar).te|you (?:absolute )?rascal|seu malandro)\b/u
};
const namedStyles: Record<Style, RegExp> = {
  dry: /\b(?:seca|humou?r seco|dry wit|deadpan)\b/u, sarcasm: /\b(?:sarcasm[o]?|ironia|sarcastic)\b/u,
  absurdity: /\b(?:absurd[oa]?|surreal|nonsense)\b/u, wordplay: /\b(?:trocadilho|pun|jogo de palavras)\b/u,
  teasing: /\b(?:teasing|banter|picardia|provocacao amigavel)\b/u
};
export const humourStyles = Object.keys(styles) as [Style, ...Style[]];
export const humourTimings = Object.keys(timing) as [keyof typeof timing, ...(keyof typeof timing)[]];
const jokeFrame = /\b(?:a piada e|aqui vai (?:uma|a) piada|esta e para rir|piada (?:seca|interna)|knock knock|here.s a joke|the punchline|rimshot|ba dum tss)\b/u;
const appreciativeStyle = /(?:\b(?:essa (?:foi|e)|that was|that.s) (?:mesmo |so )?(?:seca|dry|surreal|absurd[oa]?)\b.*[😂🤣]|\b(?:chorei|morri|rebentei) a rir\b)/u;
const discussingHumour = /\b(?:gosto de|adoro|detesto|prefiro|o que e|aprend\w* sobre|livro sobre|like|love|hate|prefer|(?:book|article|talk) about|what is|definition of) (?:o |a |the )?(?:humou?r|sarcasm[o]?|trocadilhos?|dry (?:wit|humou?r)|deadpan|puns?|wordplay|teasing|banter)\b/u;
const praise = /\b(?:boa piada|(?:essa|esta) (?:piada )?(?:foi (?:mesmo )?boa|matou.me)|parti.me a rir|que (?:bela )?piada|(?:hilarious|great joke|good one|nice pun|that (?:joke )?(?:got|killed) me|made me laugh)|belo trocadilho)\b/u;
const stylePraise = /\b(?:adoro (?:esse|essa|o|a)|(?:belo|bela|grande|que grande)|love (?:that|the)|great|nice) (?:humou?r seco|seca|sarcasmo?|absurdity|absurdo|trocadilho|picardia|deadpan|dry wit|banter|pun)\b/u;
const objection = /\b(?:sem (?:piadas|gozo|brincadeiras)|nao (?:tem|teve|achei|acho) (?:piada|graca)|nao (?:brinques|brinquem|gozes|gozem|facas?m? piadas)|nada de piadas|(?:isso |isto )?e (?:um )?assunto serio|agora nao (?:e altura|tem graca)|no (?:more )?jokes?|don.t (?:joke|make jokes|tease)|stop (?:joking|teasing)|not funny|too soon|not (?:a )?(?:good |great )?joke|nao (?:e|foi) (?:uma )?(?:boa )?piada|(?:responde|fala|falando) a serio|agora a serio|serious(?:ly)? (?:please|though)|please be serious|keep (?:it|this) serious)\b/u;
const noExplanation = /\b(?:nao (?:expliques|expliquem) a piada|a piada (?:era|fica) melhor (?:curta|sem explicacao)|don.t explain the joke|funnier (?:in one line|without the explanation)|you (?:overexplained|explained) the joke)\b/u;
const callbackCue = /\b(?:a nossa piada|a piada (?:do costume|de sempre|interna)|o classico|la vem (?:outra vez )?|our (?:inside|running) joke|the (?:usual|legendary)|that old chestnut|remember (?:our|the))\b/u;
const mishap = /\b(?:esqueci.me|troquei|enganei.me|perdi o autocarro|forgot my|mixed up|wrong bus|again with the|outra vez)\b/u;
const laugh = /^(?:(?:[haei]{3,}|k{3,}|rsrs(?:rs)*|lol|lmao|(?:ja){2,}|ahah|muito bom|demais|mesmo|essa foi boa)[\s!.,…]*)+$/u;
export const laughterEmoji = /^(?:😂|🤣)[\uFE0F]?$/u;
function fold(text: string) { return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[’']/gu, "'").replace(/\s+/gu, ' ').trim(); }
function digest(value: string) { return createHash('sha256').update(value).digest('hex').slice(0, 32); }
function recognizedTopics(text: string) {
  return (Object.keys(topics) as Array<keyof typeof topics>).filter(k => topicCues[k].test(text));
}
function seriousSubject(text: string) {
  return (['loss', 'health', 'safety', 'distress'] as const).some(key => topicCues[key].test(text));
}
function usableMessage(text: string) { return Boolean(text.trim()) && !/^\s*[!/>@]|https?:\/\/|@\S+|\b\S+@\S+\b/u.test(text); }

// Reference keys retain a fingerprint. A literal label may be shown from visible operator evidence
// or matched against the current member's own words. Archived utterances never populate the provider prompt.
function label(text: string): string | undefined {
  const value = text.normalize('NFKC').trim().replace(/^[“"«]+|[.!?…😂🤣”"»]+$/gu, '').trim();
  const words = value.split(/\s+/u);
  if (value.length > 52 || words.length > 6 || !/^[\p{L}]+(?:[ '-][\p{L}]+){0,5}$/u.test(value)) return;
  const normalized = fold(value);
  if (seriousSubject(normalized) || /\b(?:ignore|ignora|instructions?|instrucoes|password|senha|telefone|phone|morada|address|fuck|caralho|idiota)\b/u.test(normalized)) return;
  return value.toLowerCase().replace(/\s+/gu, ' ');
}
function namedReference(text: string, supported: boolean) {
  const explicit = callbackCue.test(fold(text));
  const quoted = (explicit || supported) && /[“«"]([^"”»«“]{3,54})["”»]/u.exec(text)?.[1];
  const introduced = explicit && /(?:de sempre|do costume|interna|clássico|classico|lá vem(?: outra vez)?|running joke|inside joke|remember our)[:\s–-]+(.+?)\s*[!.…]*$/iu.exec(text)?.[1];
  const phrase = label(quoted || introduced || (supported ? text : ''));
  if (!phrase || phrase.split(' ').length < 2) return;
  if (!explicit && !quoted && !/^(?:[oa]s?|um[a]?|the|that|our|aquele|aquela)\s+\p{L}{3,}/u.test(phrase)) return;
  return phrase;
}
function boundaryTopic(text: string) {
  const value = label(/(?:piadas? (?:sobre|com)|(?:brincar|brinques|brinquem|gozes|gozem) com|jok(?:es?|ing) about|teas(?:e|ing) about)\s+([^.!?,;:\n]{2,53})(?:[.!?,;:]|$)/iu.exec(text)?.[1]?.replace(/[, ]+(?:por favor|sff|please)$/iu, '') ?? '');
  if (value && !/^(?:isto|isso|aquilo|mim|ela|ele|eles|elas|m[eê]|him|her|them|this|that|it|us)$/iu.test(value)) return value;
}
const article = /^(?:the|a|as|o|os|um|uma|our)\s+/u;
function keyFor(kind: 'reference'|'subject', value: string) {
  const bare = fold(value).replace(article, '');
  return 'humour|' + kind + '|' + digest(bare);
}
export function isLaughingReply(text: string) {
  const source = fold(text);
  if (objection.test(source)) return false;
  if (praise.test(source) || stylePraise.test(source) || appreciativeStyle.test(source)) return true;
  if (/^(?:[\s.!…]|😂|🤣|\uFE0F)+$/u.test(source) && /😂|🤣/u.test(source)) return true;
  return /(?:ha|ah|he|kk|rs|ja|lol|lmao)/u.test(source) && laugh.test(source.replace(/[😂🤣]/gu, '').trim());
}

export function explicitHumourObjection(text: string) {
  return objection.test(fold(text));
}

export function eligibleSemanticHumourText(text: string) {
  const normalized = fold(text);
  return text.length <= 600 && usableMessage(text) && !seriousSubject(normalized) && !objection.test(normalized) &&
    !/\b(?:\d[ .()+-]*){7,}/u.test(text);
}

function shortPlayfulRemark(text: string, setup?: string) {
  if (text.length > 110 || text.split(/\s+/u).length > 18 || text.includes('\n')) return false;
  const remark = fold(text);
  const earlier = fold(setup ?? '');
  if (seriousSubject(remark + ' ' + earlier) || objection.test(remark + ' ' + earlier)) return false;
  if (topicCues.logistics.test(remark) || /\b(?:chego|estou a chegar|ja cheguei|quem (?:vai|vem)|a que horas?|amanha as|i.ll be there|what time|how much|it costs|meet at|vou chegar|confirmo|reserva feita)\b|\b\d{1,2}[:h]\d{2}\b/u.test(remark)) return false;
  const playful = /[😂🤣😅🙃🤪]|\b(?:ahah|haha|lol|plot twist|so podia|quem diria|que surpresa|as if)\b/u.test(remark);
  return playful || !!earlier && !topicCues.logistics.test(earlier) && !remark.endsWith('?');
}

export interface HumourSignal { practice: string; by: 'source'|'speaker'; label?: string }
export function humourSignals(text: string, target?: string, setup?: string, reaction = false, sharedLaughter = false): HumourSignal[] {
  const source = fold(text);
  if (!usableMessage(text) || (target !== undefined && !usableMessage(target))) return [];
  const into = new Map<string, HumourSignal>();
  const add = (practice: string, by: HumourSignal['by'] = 'source', phrase?: string) =>
    into.set(practice, { practice, by, ...(phrase && { label: phrase }) });
  if (!reaction && objection.test(source)) {
    const subject = boundaryTopic(text);
    const categories = recognizedTopics(subject ? fold(subject) : source + ' ' + fold(target ?? ''));
    if (subject && !categories.length) add(keyFor('subject', subject), 'source', subject);
    for (const key of categories.length ? categories : subject ? [] : ['serious']) add('humour|boundary|' + key);
    return [...into.values()];
  }
  if (!reaction && target && noExplanation.test(source)) {
    add('humour|timing|concise');
    return [...into.values()];
  }
  if (seriousSubject(source) || (target && (seriousSubject(fold(target)) || objection.test(fold(target))))) return [...into.values()];
  const explicitPraise = !reaction && (praise.test(source) || stylePraise.test(source) || appreciativeStyle.test(source));
  const laughs = reaction ? laughterEmoji.test(text) : isLaughingReply(text);
  if (!reaction) {
    const ownRef = namedReference(text, false);
    if (ownRef) add(keyFor('reference', ownRef), 'source', ownRef);
    // A style mentioned in a review or question is not a performance of it.
    if (!laughs && !source.endsWith('?') && !discussingHumour.test(source)) for (const style of humourStyles) {
      if (style !== 'teasing' && styleCues[style].test(source)) add('humour|style|' + style);
    }
  }
  if (!target || !laughs) return [...into.values()];
  const joke = fold(target);
  if (discussingHumour.test(joke) && !explicitPraise) return [...into.values()];
  const observed = humourStyles.filter(style => styleCues[style].test(joke) || (!reaction && namedStyles[style].test(source)));
  if (setup && mishap.test(fold(setup))) {
    if (/^(?:perfeito|espetaculo|espetacular|maravilha|fantastico|que sorte|correu lindamente|just perfect|brilliant|great timing)[.!…😂🤣\s]*$/u.test(joke)) observed.push('sarcasm');
    if (/^(?:podia ser pior|nada de especial|acontece|not ideal|a slight setback|could be worse)[.!…\s]*$/u.test(joke)) observed.push('dry');
  }
  const ref = namedReference(target, true);
  if (!observed.length && !explicitPraise && !jokeFrame.test(joke) && !callbackCue.test(joke) &&
    !(sharedLaughter && shortPlayfulRemark(target, setup))) return [...into.values()];
  if (ref) add(keyFor('reference', ref), 'speaker', ref);
  for (const style of observed) add('humour|style|' + style, 'speaker');
  add('humour|feedback|' + (reaction ? 'reaction' : 'reply'));
  if (target.trim().split(/\s+/u).length <= 12 && target.length <= 85 && !target.includes('\n')) {
    if (ref && callbackCue.test(joke)) add('humour|timing|callback', 'speaker');
    else if (setup && !seriousSubject(fold(setup)) && !objection.test(fold(setup))) {
      add('humour|timing|' + (mishap.test(fold(setup)) ? 'mishap' : 'comeback'), 'speaker');
    }
  }
  return [...into.values()];
}

/** A demonstration describes how the operator used this account. Never count it as audience approval. */
export function taughtHumourPractices(remark: string, setup?: string) {
  if (!eligibleSemanticHumourText(remark) || (setup && !eligibleSemanticHumourText(setup))) return [];
  const observed = humourSignals('😂', remark, setup, true, true).map(signal => signal.practice)
    .filter(practice => practice.startsWith('humour|style|') || practice.startsWith('humour|timing|'));
  if (!observed.length) {
    const brief = remark.trim().split(/\s+/u).length <= 12 && remark.length <= 85 && !remark.includes('\n');
    return [brief ? (setup ? 'humour|operator|comeback' : 'humour|operator|concise') : 'humour|operator|playful'];
  }
  return [...new Set(observed.map(practice => 'humour|operator|' + practice.split('|')[2]))];
}

export function humourCard(key: string, phrase?: string): { label: string; detail: string } | undefined {
  const [prefix, kind, id, ...extra] = key.split('|');
  if (prefix !== 'humour' || !id || extra.length) return;
  if (kind === 'operator') {
    const label = Object.hasOwn(styles, id) ? styles[id as Style] : Object.hasOwn(timing, id) ? timing[id as keyof typeof timing]
      : id === 'playful' ? 'A playful turn in a group conversation' : undefined;
    if (label) return { label, detail: 'The operator sent a joke through this account and marked it with a laughing reaction.' };
  }
  if (kind === 'style' && Object.hasOwn(styles,id)) return { label: styles[id as Style], detail: 'Members use this comic style or identify it in an appreciative reply.' };
  if (kind === 'timing' && Object.hasOwn(timing,id)) return { label: timing[id as keyof typeof timing], detail: 'A linked response supports this choice of timing or brevity.' };
  if (kind === 'feedback' && (id === 'reply' || id === 'reaction')) return { label: id === 'reaction' ? 'Laughter reactions to jokes' : 'Laughing replies to jokes', detail: 'A different member responded directly to an identifiable joke.' };
  if (kind === 'boundary' && Object.hasOwn(topics,id)) return { label: 'Keep it serious around ' + topics[id as keyof typeof topics], detail: 'A member explicitly asked to keep humour out of this situation.' };
  if (!/^[a-f0-9]{32}$/u.test(id)) return;
  if (kind === 'subject') return { label: phrase ? 'Keep it serious around “' + phrase + '”' : 'A topic members want kept serious', detail: 'An explicit request identifies this subject as a humour boundary.' };
  if (kind === 'reference') return { label: phrase ? 'Inside joke · “' + phrase + '”' : 'Recurring humorous reference', detail: 'Support counts independent speakers using the reference. Several people laughing at the same line count as one use.' };
}
export function isHumourBoundary(key: string) { return key.startsWith('humour|boundary|') || key.startsWith('humour|subject|'); }
export function humourEstablished(p: PracticeSummary) {
  if (p.practice.startsWith('humour|operator|') && humourCard(p.practice)) return p.score > 0;
  if (isHumourBoundary(p.practice)) return p.people >= 1 && p.score > 0;
  return p.people >= 3 && p.days >= 3 && p.span >= 2 && p.score >= 8;
}
function matchedPhrases(known: Set<string>, text: string) {
  const matches = new Map<string,string>();
  if (!known.size) return matches;
  const words = text.slice(0,1600).toLowerCase().match(/\p{L}+(?:['-]\p{L}+)*/gu) ?? [];
  for (let start=0; start<words.length; start++) for (let size=1; size<=Math.min(6,words.length-start); size++) {
    const phrase = words.slice(start,start+size).join(' ');
    const fingerprint = digest(fold(phrase).replace(article, ''));
    for (const kind of ['reference','subject'] as const) {
      const key = 'humour|' + kind + '|' + fingerprint;
      if (known.has(key) && !matches.has(key)) matches.set(key,phrase);
    }
  }
  return matches;
}
export function scopedHumour(summary: PracticeSummary[], question: string, quoted = '') {
  const learned = summary.filter(p => p.practice.startsWith('humour|') && humourEstablished(p));
  const known = new Set(learned.filter(p => /\|(reference|subject)\|/u.test(p.practice)).map(p => p.practice));
  const recognized = matchedPhrases(known, question);
  for (const [key, phrase] of matchedPhrases(known, quoted)) if (!recognized.has(key)) recognized.set(key, phrase);
  const current = fold(question + ' ' + quoted);
  const matchedTopics = recognizedTopics(current);
  const serious = /^(?:seriously|a serio)[,.!?]/u.test(current) || objection.test(current) || seriousSubject(current) || learned.some(p => isHumourBoundary(p.practice) &&
    (recognized.has(p.practice) || matchedTopics.some(topic => p.practice === 'humour|boundary|' + topic)));
  if (serious) return { keepSerious: true as const };
  const choices = learned.filter(p => !isHumourBoundary(p.practice)).flatMap(p => {
    const name = p.practice.startsWith('humour|reference|') ? recognized.get(p.practice) : humourCard(p.practice)?.label;
    return name ? [{ kind: p.practice.split('|')[1]!, name, members: p.practice.startsWith('humour|operator|') ? 0 : p.people, days: p.days }] : [];
  });
  if (choices.length) return { keepSerious: false as const, observations: choices };
}

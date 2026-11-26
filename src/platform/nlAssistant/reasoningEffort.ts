import type { AssistantModelInput } from './model';

const scopeLevels = ['minimal', 'low', 'medium', 'high'] as const;
export const ASSISTANT_SCOPE_REASONING_MODES = ['auto', ...scopeLevels] as const;
export const ASSISTANT_REASONING_EFFORTS = [...scopeLevels, 'xhigh', 'max'] as const;
export type AssistantReasoningEffort = typeof ASSISTANT_REASONING_EFFORTS[number];
export type AssistantReasoningMode = AssistantReasoningEffort | 'auto';

const analysisCues = [
  /\b(?:trade[ -]?offs?|pros (?:and|e) (?:cons|contras)|root cause|causa raiz|diagnose|diagnosis|diagnosticar?|diagnostico|debug(?:ging)?|depurar?)\b/u,
  /\b(?:prove|proof of|prova que|demonstra(?:r|cao)?|derive|derivation|deduz|step[ -]by[ -]step|passo a passo)\b/u,
  /\b(?:think (?:carefully|deeply)|pensa (?:bem|a fundo)|in depth|em profundidade)\b/u
];
const planning = /\b(?:compare|comparar?|comparacao|comparison|plan|planning|plano|planeia|planear|design|desenha|avaliar?|evaluate|analyse|analyze|analisar?|otimizar?|optimi[sz]e)\b/u;
const constraints = /\b(?:between|entre|recomend\w*|recommend\w*|propostas?|proposals?|alternativ\w*|options?|opcoes|riscos?|risks?|budget|orcamento|custos?|costs?|constraints?|restricoes|prazos?|deadlines?|assumptions?|hipoteses|cenarios?|scenarios?)\b/u;
const greeting = /^(?:(?:hey|hi|hello|ola|boas|bom dia|boa tarde|boa noite|good morning|good night|obrigad[oa]|thanks|thank you|de nada|valeu|ok(?:ay)?|ya|bora|tudo bem|how are you)(?:,\s*\p{L}[\p{L}.-]{0,24}|\s+(?:malta|pessoal|there|everyone|bro))?[\s\p{P}\p{S}\uFE0F]*)+$/u;
const quickLookup = /^(?:what time|when (?:is|does)|where is|who is|a que horas|que horas|quando (?:e|comeca)|onde (?:e|fica)|quem e|qual (?:e )?o horario|what is the capital of|qual (?:e )?a capital de)\b/u;
const translateOrSpell = /^(?:translate|traduz|spell|soletra)\b/u;
const arithmetic = /^(?:(?:quanto (?:e|da)|what(?: is|'s)|calculate|calcula)\s+)?\d+(?:[.,]\d+)?\s*[+*/×÷−-]\s*\d+(?:[.,]\d+)?\s*[?!=.]*$/u;
const multipleRequests = /[;\n]|\?.+\?|\b(?:because|porque|and|depois|tambem|why|e (?:como|onde|quando|explica))\b/u;
const followUp = /\b(?:this|that|it|why|continue|go on|isto|isso|porque|continua|explica melhor)\b/u;

function normalized(text: string): string {
  return text.slice(0, 8000).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
}

function asksForAnalysis(text: string): boolean {
  if (analysisCues.some(cue => cue.test(text)) || (planning.test(text) && constraints.test(text))) return true;
  const steps = text.length > 240 ? text.match(/^\s*\d+[.)]\s+\S/gmu) : null;
  return (steps?.length ?? 0) >= 3;
}

function automaticEffort({ question, context, history }: AssistantModelInput): AssistantReasoningEffort {
  const text = normalized(question);
  const results = history.at(-1)?.results ?? [];
  if (results.length > 1 || (history.length >= 2 && results.length > 0)) return 'high';
  const singleRequest = text.length <= 120 && !multipleRequests.test(text);
  if (singleRequest && translateOrSpell.test(text)) return 'low';
  if (asksForAnalysis(text)) return 'high';

  // A short follow-up can refer to a demanding task. Only consider its quote thread.
  if (text.length <= 180 && followUp.test(text) && 'conversation' in context) {
    const quoted = context.conversation?.messages.filter(message => message.source !== 'current_message').at(-1);
    if (quoted && asksForAnalysis(normalized(quoted.text))) return 'high';
  }
  if (!results.length && text.length <= 160 && greeting.test(text)) return 'low';
  if (singleRequest && (quickLookup.test(text) || arithmetic.test(text))) return 'low';
  return 'medium';
}

/** Resolve per request, including tool continuations and account failover. */
export function reasoningEffortForTurn(mode: AssistantReasoningMode, input: AssistantModelInput): AssistantReasoningEffort {
  const effort = mode === 'auto' ? automaticEffort(input) : mode;
  input.onReasoningEffort?.(effort);
  return effort;
}

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { normalizeLocale } from './locale';

// Public synthetic material only. IDs are stable across the two directions.
const englishPortuguese = [
  ['Do not cancel the event unless the organiser asks you to.', 'Não canceles o evento a menos que o organizador te peça.'],
  ['If you cannot attend, leave the list.', 'Se não puderes participar, sai da lista.'],
  ['Only remove the poll if no one has voted.', 'Só deves remover a sondagem se ninguém tiver votado.'],
  ['Your request has not been approved yet.', 'O teu pedido ainda não foi aprovado.'],
  ['You can still change your answer.', 'Ainda podes alterar a tua resposta.'],
  ['Wait until tomorrow before trying again.', 'Espera até amanhã para voltares a tentar.'],
  ['Do not send this message to the group.', 'Não envies esta mensagem para o grupo.'],
  ['The event will go ahead even if it rains.', 'O evento realiza-se mesmo que chova.'],
  ['If the room is full, join the waiting list.', 'Se a sala estiver cheia, inscreve-te na lista de espera.'],
  ['You have already chosen {choice}.', 'Já escolheste {choice}.'],
  ['Choose between {first} and {second}.', 'Escolhe entre {first} e {second}.'],
  ['Your reservation for {name} ends at {time}.', 'A tua reserva para {name} termina às {time}.'],
  ['{name} invited you. Thank {name} in the chat.', '{name} convidou-te. Agradece a {name} na conversa.'],
  ['Meet us here:\n{location}', 'Encontra-te connosco aqui:\n{location}'],
  ['Before you leave:\nSave your changes.\nClose the form.', 'Antes de saíres:\nGuarda as tuas alterações.\nFecha o formulário.'],
  ['Type /cancel.', 'Escreve /cancel.'],
  ['Use /language install.', 'Usa /language install.'],
  ['Visit https://example.org/help to read the guide.', 'Visita https://example.org/help para leres o guia.'],
  ['Ask @123456789 for help.', 'Pede ajuda a @123456789.'],
  ['{{#if ready}}You can start.{{else}}Please wait.{{/if}}', '{{#if ready}}Podes começar.{{else}}Espera, por favor.{{/if}}'],
  ['Bring your mobile phone.', 'Traz o teu telemóvel.'],
  ['Choose a file on your screen.', 'Escolhe um ficheiro no teu ecrã.'],
  ['Save a copy of the receipt.', 'Guarda uma cópia do recibo.'],
  ['The team has postponed the walk until Friday.', 'A equipa adiou a caminhada para sexta-feira.'],
  ['Her ticket is still valid. Yours has expired.', 'O bilhete dela ainda é válido. O teu caducou.'],
  ['Tell them you are on your way.', 'Diz-lhes que já vais a caminho.'],
  ['Only the organiser can change this time.', 'Só o organizador pode alterar esta hora.'],
  ['Leave the field blank to keep your current name.', 'Deixa o campo em branco para manteres o teu nome atual.'],
  ['The second session starts ten minutes later.', 'A segunda sessão começa dez minutos mais tarde.'],
  ['Registration closes two days before departure.', 'As inscrições terminam dois dias antes da partida.'],
  ['Up to three guests may accompany you.', 'Podes trazer até três convidados.'],
  ['At least two participants must confirm.', 'Pelo menos dois participantes têm de confirmar.'],
  ['The door opens at 18:30 and closes at 19:00.', 'A porta abre às 18:30 e fecha às 19:00.'],
  ['The walk begins in Porto and ends in Braga.', 'A caminhada começa no Porto e termina em Braga.'],
  ['Keep the original if the update fails.', 'Conserva o original se a atualização falhar.'],
  ['This change applies only to future events.', 'Esta alteração só se aplica a eventos futuros.'],
  ['Your draft will be lost if you close this window.', 'Perderás o teu rascunho se fechares esta janela.'],
  ['Guests can read the announcement but cannot edit it.', 'Os convidados podem ler o anúncio, mas não o podem editar.'],
  ['Was your last answer correct?', 'A tua última resposta estava correta?'],
  ['You can pick either option, but not both.', 'Podes escolher qualquer uma das opções, mas só uma.']
] as const;

export const corpusSha256 = createHash('sha256').update(JSON.stringify(englishPortuguese)).digest('hex');
export function translationCorpus(from: string, to: string) {
  const source = normalizeLocale(from), target = normalizeLocale(to);
  if (!((source === 'en' && target === 'pt-PT') || (source === 'pt-PT' && target === 'en'))) {
    throw new Error('Add a reviewed bilingual benchmark for this language pair first.');
  }
  return englishPortuguese.map(([en, pt], i) => ({ id: i + 1, source: source === 'en' ? en : pt, reference: target === 'en' ? en : pt }));
}

export const qualificationEvidence = z.object({
  corpusSha256: z.literal(corpusSha256), reportSha256: z.string().regex(/^[a-f0-9]{64}$/),
  structural: z.literal(40), criticalErrors: z.literal(0), accepted: z.number().int().min(38).max(40),
  reviewedBy: z.string().trim().min(1), reviewedAt: z.string().datetime()
});

import type { ControlSchemaMetadata as Field } from '../operatorConsole/controlCatalog/types';
import { privacyChoices } from './accountOperations';

type Location = 'account' | 'composer' | 'channel' | 'cloud';
type Label = readonly [string, string];
type Definition = {
  id: string;
  location: Location;
  label: Label;
  schema: Record<string, Field>;
  route: 'account' | 'message' | 'cloud' | 'web';
  dangerous?: boolean;
  available?: false;
  evidence: 'fixture' | 'source' | 'platform';
};
type Lang = 'en' | 'pt';
const string: Field = { type: 'string', required: true };
const number: Field = { type: 'number', required: true };
const flag: Field = { type: 'boolean' };
const option = (...values: string[]): Field => ({
  type: 'enum',
  required: true,
  enum: values.map((value) => ({ value, label: value }))
});
const array = (items: Field): Field => ({ type: 'array', items });
const obj = (properties: Record<string, Field>): Field => ({ type: 'object', properties });
const choice = obj({ id: string, title: string });
const choices = array(choice);
const header = { title: string, body: string };
const definitions: Definition[] = [];
function add(
  location: Location,
  route: Definition['route'],
  evidence: Definition['evidence'],
  id: string,
  label: Label,
  schema: Record<string, Field> = {},
  extra: Partial<Pick<Definition, 'dangerous' | 'available'>> = {}
) {
  definitions.push({ id, location, route, evidence, label, schema, ...extra });
}
const account = (id: string, label: Label, schema: Record<string, Field> = {}, dangerous = false) =>
  add('account', 'account', 'fixture', id, label, schema, { dangerous });
account('privacy.read', ['Read privacy settings', 'Consultar definições de privacidade']);
account('privacy.set', ['Change a privacy setting', 'Alterar uma definição de privacidade'], {
  field: option(...Object.keys(privacyChoices)),
  value: option(...new Set(Object.values(privacyChoices).flat()))
});
account('timer.read', [
  'Read the default disappearing timer',
  'Consultar a duração predefinida das mensagens temporárias'
]);
account(
  'timer.set',
  ['Set the default disappearing timer', 'Alterar a duração predefinida das mensagens temporárias'],
  { seconds: number }
);
account('qr.read', ['Show personal contact link', 'Mostrar ligação pessoal de contacto']);
account('qr.resolve', ['Resolve a personal contact link', 'Identificar um contacto pela ligação'], {
  code: string
});
account(
  'qr.rotate',
  ['Revoke and replace personal contact link', 'Revogar e substituir a ligação de contacto'],
  {},
  true
);
account('about.read', ['Read profile About', 'Consultar a descrição do perfil']);
account('about.set', ['Update profile About', 'Atualizar a descrição do perfil'], {
  text: string,
  emoji: string,
  seconds: number
});
account('about.clear', ['Clear profile About', 'Limpar a descrição do perfil'], {}, true);
account('username.read', ['Read own username', 'Consultar o teu nome de utilizador']);
account('username.check', ['Check one username', 'Verificar um nome de utilizador'], { username: string });
add(
  'account',
  'account',
  'source',
  'username.resolve',
  ['Resolve username', 'Identificar nome de utilizador'],
  { username: string, key: { type: 'string' } }
);
add(
  'account',
  'account',
  'source',
  'username.claim',
  ['Claim username', 'Atribuir nome de utilizador'],
  { username: string },
  { dangerous: true }
);
add(
  'account',
  'account',
  'source',
  'username.release',
  ['Release own username', 'Libertar o teu nome de utilizador'],
  {},
  { dangerous: true }
);
account('status.audience.inspect', [
  'Inspect legacy Status audience lists',
  'Consultar as listas antigas do público dos estados'
]);
for (const [id, en, pt] of [
  ['channel.list', 'List subscribed Channels', 'Listar canais seguidos'],
  ['channel.info', 'Read Channel details', 'Consultar detalhes do canal'],
  ['channel.follow', 'Follow Channel', 'Seguir canal'],
  ['channel.unfollow', 'Unfollow Channel', 'Deixar de seguir canal']
] as const)
  add(
    'channel',
    'account',
    id === 'channel.list' ? 'fixture' : 'source',
    id,
    [en, pt],
    id === 'channel.list' ? {} : { channel: string }
  );
add('channel', 'account', 'fixture', 'channel.create', ['Create Channel', 'Criar canal'], {
  name: string,
  description: { type: 'string' }
});
add('channel', 'account', 'fixture', 'channel.post', ['Publish Channel post', 'Publicar no canal'], {
  channel: string,
  text: string
});
add('channel', 'account', 'fixture', 'channel.edit', ['Edit Channel post', 'Editar publicação do canal'], {
  channel: string,
  postId: string,
  text: string
});
add(
  'channel',
  'account',
  'source',
  'channel.deletePost',
  ['Delete Channel post', 'Eliminar publicação do canal'],
  { channel: string, postId: string },
  { dangerous: true }
);
add('channel', 'account', 'source', 'channel.react', ['React to Channel post', 'Reagir a uma publicação'], {
  channel: string,
  serverId: number,
  reaction: string
});
add('composer', 'message', 'fixture', 'buttons', ['Reply buttons', 'Botões de resposta'], {
  ...header,
  format: option('native', 'legacy'),
  choices
});
add('composer', 'message', 'fixture', 'list', ['Selection list', 'Lista de opções'], {
  ...header,
  format: option('native', 'legacy'),
  openLabel: string,
  choices
});
add('composer', 'message', 'fixture', 'inline-form', ['Inline form', 'Formulário na conversa'], {
  ...header,
  fields: array(obj({ id: string, label: string, multiple: flag, customAnswer: flag, choices }))
});
add(
  'composer',
  'message',
  'source',
  'published-form',
  ['Published Business-app form', 'Formulário publicado na aplicação Business'],
  { ...header, formId: string, token: string, openLabel: string }
);
add('account', 'account', 'fixture', 'status.audience.saved', [
  'Read saved Status audience',
  'Consultar público guardado dos estados'
]);
add(
  'account',
  'account',
  'fixture',
  'status.audience.set',
  ['Set saved Status audience', 'Definir o público guardado dos estados'],
  { mode: option('contact', 'allow-list', 'deny-list'), contacts: array(string) },
  { dangerous: true }
);
add(
  'account',
  'account',
  'source',
  'about.legacySet',
  ['Set legacy About text', 'Alterar o texto antigo da descrição'],
  { text: string }
);
add(
  'channel',
  'account',
  'source',
  'channel.delete',
  ['Delete owned Channel', 'Eliminar o teu canal'],
  { channel: string },
  { dangerous: true }
);
for (const [id, en, pt] of [
  ['channel.inviteAdmin', 'Invite Channel admin', 'Convidar administrador do canal'],
  ['channel.revokeAdminInvite', 'Revoke Channel admin invitation', 'Revogar convite de administrador'],
  ['channel.demoteAdmin', 'Demote Channel admin', 'Remover cargo de administrador']
] as const)
  add(
    'channel',
    'account',
    'source',
    id,
    [en, pt],
    { channel: string, contact: string },
    { dangerous: true }
  );
add('composer', 'web', 'source', 'event.rsvp', ['Respond to event', 'Responder ao evento'], {
  messageId: string,
  response: option('none', 'going', 'declined', 'maybe')
});
add('composer', 'web', 'source', 'event.edit', ['Edit your event', 'Editar o teu evento'], {
  messageId: string,
  title: string,
  startsAt: string,
  endsAt: { type: 'string' },
  description: { type: 'string' },
  location: { type: 'string' }
});
add(
  'composer',
  'web',
  'source',
  'event.cancel',
  ['Cancel your event', 'Cancelar o teu evento'],
  { messageId: string },
  { dangerous: true }
);
add('composer', 'message', 'platform', 'text-table', ['Table as text', 'Tabela em texto'], {
  rows: array(obj({ cells: array(string) }))
});
add('composer', 'message', 'fixture', 'album', ['Media album', 'Álbum de multimédia']);
add('composer', 'web', 'fixture', 'carousel', ['Image carousel', 'Carrossel de imagens'], {
  body: string,
  cards: array(obj({ imageId: string, description: string, choices }))
});
const flow = (id: string, label: Label, schema: Record<string, Field> = {}, dangerous = false) =>
  add('cloud', 'cloud', 'source', id, label, schema, { dangerous });
flow('list', ['List Cloud Flows', 'Listar Flows na Cloud']);
flow('submission', ['Read a submitted Flow response', 'Consultar uma resposta submetida'], {
  requestId: string
});
flow('inspect', ['Inspect Flow and validation results', 'Consultar o Flow e a validação'], {
  flowId: string
});
flow('create', ['Create draft Flow', 'Criar rascunho de Flow'], { name: string, categories: array(string) });
flow('upload', ['Upload Flow JSON file', 'Carregar ficheiro JSON do Flow'], { flowId: string });
flow('publish', ['Publish a validated Flow', 'Publicar um Flow validado'], { flowId: string }, true);
flow('send', ['Send interactive Flow', 'Enviar Flow interativo'], {
  flowId: string,
  recipient: string,
  mode: option('draft', 'published'),
  screen: string,
  body: string,
  label: string
});
flow('template.create', ['Create a Flow message template', 'Criar um modelo de mensagem com Flow'], {
  flowId: string,
  name: string,
  language: string,
  category: option('UTILITY', 'MARKETING'),
  body: string,
  label: string,
  screen: string
});
flow('template.send', ['Send approved Flow template', 'Enviar modelo de Flow aprovado'], {
  name: string,
  language: string,
  recipient: string
});
const fieldLabels: Record<string, Label> = {
  requestId: ['Send request ID', 'ID do pedido de envio'],
  messageId: ['Original Web message ID', 'ID Web da mensagem original'],
  imageId: ['Image message ID in this chat', 'ID da mensagem com imagem nesta conversa'],
  cards: ['Cards', 'Cartões'],
  contacts: ['Contacts', 'Contactos'],
  contact: ['Contact', 'Contacto'],
  startsAt: ['Start time (ISO 8601)', 'Início (ISO 8601)'],
  endsAt: ['End time (ISO 8601)', 'Fim (ISO 8601)'],
  location: ['Location', 'Local'],
  response: ['Response', 'Resposta'],
  username: ['Username', 'Nome de utilizador'],
  key: ['Optional lookup key', 'Chave de pesquisa opcional'],
  id: ['ID', 'ID'],
  title: ['Title', 'Título'],
  body: ['Body', 'Mensagem'],
  label: ['Label', 'Etiqueta'],
  name: ['Name', 'Nome'],
  description: ['Description', 'Descrição'],
  choices: ['Choices', 'Opções'],
  field: ['Privacy field', 'Definição'],
  value: ['Value', 'Valor'],
  seconds: ['Duration in seconds', 'Duração em segundos'],
  text: ['Text', 'Texto'],
  code: ['Contact code or link', 'Código ou ligação de contacto'],
  fields: ['Questions', 'Perguntas'],
  multiple: ['Allow multiple choices', 'Permitir várias opções'],
  customAnswer: ['Allow free text', 'Permitir resposta livre'],
  openLabel: ['Button text', 'Texto do botão'],
  channel: ['Channel ID', 'ID do canal'],
  postId: ['Publication stanza ID', 'ID da publicação'],
  serverId: ['Numeric server ID', 'ID numérico do servidor'],
  reaction: ['Reaction', 'Reação'],
  flowId: ['Flow ID', 'ID do Flow'],
  formId: ['Published form ID', 'ID do formulário publicado'],
  token: ['Correlation token', 'Identificador da resposta'],
  category: ['Category', 'Categoria'],
  categories: ['Categories', 'Categorias'],
  screen: ['Initial screen', 'Ecrã inicial'],
  language: ['Language', 'Idioma'],
  recipient: ['Recipient number', 'Número do destinatário'],
  format: ['Message format', 'Formato da mensagem'],
  mode: ['Mode', 'Modo']
};
function translated(properties: Record<string, Field>, index: 0 | 1): Record<string, Field> {
  const local = (f: Field): Field => ({
    ...f,
    ...(f.properties ? { properties: translated(f.properties, index) } : {}),
    ...(f.items ? { items: local(f.items) } : {})
  });
  return Object.fromEntries(
    Object.entries(properties).map(([k, f]) => [k, { ...local(f), label: fieldLabels[k]?.[index] ?? k }])
  );
}
const tokens = (value: string | undefined) =>
  new Set(
    (value ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
const linkedComposerMessages = new Set(['buttons', 'list', 'inline-form', 'text-table', 'album']);

type NativeAccountCapabilities = { appType?: string; cloudConfigured?: boolean };

export function nativeOperationEnabled(binding: string, route: Definition['route'] | 'flow', id: string, account: NativeAccountCapabilities = {}) {
  if (route === 'message' && id === 'published-form') return account.appType === 'business';
  if (route === 'cloud') return account.cloudConfigured === true;
  return (
    (route === 'message' && linkedComposerMessages.has(id)) ||
    (route === 'web' && id === 'carousel') ||
    (route === 'flow' && id === 'inline-form') ||
    tokens(process.env.WABP_NATIVE_FIXTURE_BINDINGS).has(binding) ||
    tokens(process.env.WABP_NATIVE_VERIFIED_OPERATIONS).has(binding + '/' + route + '/' + id)
  );
}
export function nativeCapabilityCatalog(binding: string, language: Lang, account: NativeAccountCapabilities = {}) {
  const idx = language === 'pt' ? 1 : 0;
  return definitions.map((d) => ({
    id: d.id,
    location: d.location,
    route: d.route,
    label: d.label[idx],
    schema: obj(translated(d.schema, idx)),
    dangerous: d.dangerous ?? false,
    evidence: d.evidence,
    enabled: d.available !== false && nativeOperationEnabled(binding, d.route, d.id, account),
    ...(d.route === 'cloud' && !account.cloudConfigured ? { requirement: 'cloud-binding' } : {})
  }));
}
export function composerMethod(route: string, id: string) {
  if (route === 'web') return 'sendNativeWebMessage';
  if (id === 'text-table') return 'sendText';
  if (id === 'album') return 'sendNativeAlbumPart';
  return 'sendNativePrompt';
}
export function composerCapabilities(
  controls: ReturnType<typeof nativeCapabilityCatalog>,
  caps: { canSend: boolean; nativeMethods: string[] },
  chatId: string,
  language: Lang
) {
  const local = (en: string, pt: string) => language === 'pt' ? pt : en;
  const group = chatId.endsWith('@g.us');
  return controls.filter(control => control.location === 'composer' && !(group && control.id === 'published-form')).map(control => {
    const privateForm = group && control.id === 'inline-form';
    let unavailableReason: string | undefined;
    if (privateForm) {
      unavailableReason = local('Open a private chat with the recipient to send a form.', 'Abre uma conversa privada com o destinatário para enviar um formulário.');
    } else if (!control.enabled) {
      unavailableReason = control.id === 'published-form'
        ? local('Requires a verified WhatsApp Business account and the ID of an existing published form.', 'Requer uma conta WhatsApp Business verificada e o ID de um formulário já publicado.')
        : local('This action has not been enabled for this account.', 'Esta ação ainda não foi ativada para esta conta.');
    } else if (!caps.canSend) {
      unavailableReason = local('This account cannot currently send to this chat.', 'Neste momento, esta conta não pode enviar mensagens para esta conversa.');
    } else if (!caps.nativeMethods.includes(composerMethod(control.route, control.id))) {
      unavailableReason = control.route === 'web'
        ? local('Connect WhatsApp Web and enable this action under Transport Providers.', 'Liga o WhatsApp Web e ativa esta ação em Fornecedores de transporte.')
        : local('No connected provider has this sending method enabled.', 'Nenhum fornecedor ligado tem este método de envio ativo.');
    }
    return { ...control, enabled: !unavailableReason, ...(privateForm ? { requirement: 'private-chat' } : {}), ...(unavailableReason ? { unavailableReason } : {}) };
  });
}

export function requireNativeOperation(binding: string, route: Definition['route'], id: string, account: NativeAccountCapabilities = {}) {
  if (
    !definitions.some((d) => d.id === id && d.route === route && d.available !== false) ||
    !nativeOperationEnabled(binding, route, id, account)
  )
    throw Object.assign(new Error(id === 'published-form' && route === 'message'
      ? 'A verified WhatsApp Business account is required to send a published form.'
      : 'This native operation has not been enabled for the selected account.'), {
      statusCode: 409
    });
}

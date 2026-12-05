// Executed inside the immutable account-runtime image on the internal fixture network.
const assert = require('node:assert/strict');
const { PrismaClient } = require('@prisma/client');
const { FlowEngine } = require('./dist/src/adminBot/flows/flowEngine');
const { routeIncomingInteraction } = require('./dist/src/adminBot/router/incomingInteractionRouter');
const { WhatsmeowRpcAdapter } = require('./dist/src/platform/transport/whatsmeowRpcAdapter');
const { loadConfig } = require('./dist/src/platform/config/runtimeConfig');
const { I18nService } = require('./dist/src/platform/i18n/i18nService');

async function verifyMediaAndActions(db, transport, binding, peer, t) {
  const { createHash, randomUUID } = require('node:crypto');
  const { sendFlowOutput } = require('./dist/src/adminBot/flows/flowMediaOutput');
  const { NativeWorkflowActions } = require('./dist/src/platform/workflows/nativeActions');
  const { WorkflowActionCatalog } = require('./dist/src/platform/workflows/actionCatalog');
  const { nativeWorkflowAction } = require('./packages/plugin-sdk/dist/workflows');
  const owner = 'fixture.candidate',
    mediaIds = [randomUUID(), randomUUID()],
    bytes = Buffer.from('fixture-image');
  const read = async (id) => ({
    buffer: bytes,
    media: {
      id,
      pluginId: owner,
      filename: 'fixture.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex')
    }
  });
  const album = {
    db,
    binding,
    key: 'candidate-flow-album',
    owner,
    chatId: peer,
    transport,
    output: { kind: 'album', mediaIds },
    stores: { forPlugin: () => ({ read }) }
  };
  await sendFlowOutput(album);
  await sendFlowOutput(album);
  const declaration = nativeWorkflowAction(owner, 'channel.post', 'fixture.publish');
  const principal = {
    source: 'flow_completion',
    ownerPluginId: owner,
    scopeId: 'fixture-scope',
    actorIdentityId: 'fixture-actor',
    chatId: peer,
    runtimeBindingId: binding
  };
  const native = new NativeWorkflowActions({
    db,
    transport,
    identities: {},
    configFor: async () => ({ flowChannelId: '1234@newsletter' }),
    translatorFor: async () => t
  });
  const catalog = new WorkflowActionCatalog({
    native,
    enabled: async () => true,
    manifests: () => [{ pluginId: owner, workflowActions: [declaration] }],
    authorize: async (p, plugin, permissions) => {
      assert.equal(plugin, owner);
      assert.equal(p.actorIdentityId, principal.actorIdentityId);
      assert.deepEqual(permissions, ['fixture.publish']);
    }
  });
  const node = {
    id: 'post',
    actionId: declaration.actionId,
    version: 1,
    input: { text: 'isolated post' },
    bindings: [],
    conditions: [],
    dependsOn: []
  };
  node.prepared = await catalog.prepare(principal, node);
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await catalog.execute(principal, node, node.input, 'candidate-post', {})).status,
      'completed'
    );
  const metrics = await (await fetch('http://companion:32145/fixture/requests')).json();
  assert.deepEqual(metrics, { albumParts: ['parent', 'item', 'item'], channelPosts: 1 });
  console.log('Rebuilt runtime retained three album receipts and one authorized Channel post across replay.');
}

const db = new PrismaClient();
(async () => {
  const binding = 'native-candidate',
    peer = '12025550129@c.us';
  const i18n = new I18nService({ db, whatsAppAccountId: 'native-candidate-account' });
  await i18n.installFromDirectory('/app/language-packs/pt-PT');
  const installed = await db.languagePackInstallation.findFirstOrThrow({
    where: { whatsAppAccountId: 'native-candidate-account', locale: 'pt-PT' }
  });
  const key = 'flow.form.multiple';
  const stale = JSON.parse(JSON.stringify(installed.catalogsJson));
  assert.equal(typeof stale.core[key], 'string');
  delete stale.core[key];
  await db.languagePackInstallation.update({
    where: { id: installed.id },
    data: { catalogsJson: stale, sourceCatalogsJson: stale }
  });
  await i18n.refreshSourceBackedLanguagePacks();
  await i18n.reloadInstalledLanguagePacks();
  const t = i18n.translator('pt-PT');
  const refreshed = await db.languagePackInstallation.findUniqueOrThrow({ where: { id: installed.id } });
  assert.equal(t('core.' + key), refreshed.catalogsJson.core[key]);
  assert.match(t('core.' + key), /vírgulas/);
  const transport = new WhatsmeowRpcAdapter(loadConfig(), {
    spawnDaemon: false,
    baseUrl: 'http://companion:32145'
  });
  const engine = () => new FlowEngine(transport, db, undefined, undefined, binding, t);
  const flow = {
    flowType: 'candidate.native.form',
    t,
    context: 'private',
    timeoutMinutes: 10,
    initialStepId: 'colour',
    completionReply: false,
    steps: {
      colour: {
        id: 'colour',
        kind: 'form',
        prompt: 'Colour',
        fields: [
          {
            id: 'choice',
            label: 'Colour',
            multiple: false,
            required: true,
            choices: [
              { id: 'blue', title: 'Blue' },
              { id: 'green', title: 'Green' }
            ]
          }
        ]
      }
    }
  };
  const source = {
    id: 'false_' + peer + '_FLOWSTART',
    chatId: peer,
    authorWid: peer,
    senderWid: peer,
    context: 'private',
    fromMe: false,
    timestamp: new Date(),
    body: 'start',
    type: 'chat',
    links: [],
    mentions: [],
    hasMedia: false
  };
  const initial = engine();
  const { flowSessionId } = await initial.startFlow({ definition: flow, message: source });
  const prompt = await db.flowPrompt.findFirstOrThrow({ where: { flowSessionId, stepId: 'colour' } });
  assert.equal(prompt.status, 'OPEN');
  assert.ok(prompt.nativeStanzaId);
  const resumed = engine();
  resumed.register(flow);
  const message = {
    ...source,
    id: 'false_' + peer + '_FLOWRESPONSE',
    type: 'form-response',
    body: '',
    replyTo: { messageId: 'true_' + peer + '_' + prompt.nativeStanzaId },
    nativeContent: {
      kind: 'form-response',
      form: 'form_message',
      parentId: prompt.nativeStanzaId,
      answers: { choice: 'blue' }
    }
  };
  const dispatch = async (incoming) =>
    routeIncomingInteraction({
      message: incoming,
      flowLookup: resumed,
      transport,
      dispatchPromptLock: (lock) => resumed.dispatchPromptLock(lock, transport),
      onUnclaimed: async () => {}
    });
  await dispatch({ ...message, isHistoryMessage: true });
  assert.equal((await db.flowSession.findUniqueOrThrow({ where: { id: flowSessionId } })).status, 'ACTIVE');
  await dispatch(message);
  await dispatch(message);
  const row = await db.flowSession.findUniqueOrThrow({ where: { id: flowSessionId } });
  assert.equal(row.status, 'COMPLETED');
  assert.deepEqual(row.stateJson.data.colour, { choice: 'blue' });
  assert.equal(row.stateJson.navigationStack.length, 1);
  await verifyMediaAndActions(db, transport, binding, peer, t);
  console.log(
    'Rebuilt flow engine recovered one inline form, ignored archive replay, accepted its live reply once and refreshed stored Portuguese text.'
  );
})()
  .catch((err) => {
    console.error(err.stack);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());

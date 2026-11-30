import { TRAFFIC_PRESET_ACTION, TRAFFIC_PRESETS } from '../trafficPolicy';
import { OPERATOR_CONSOLE_ACTIONS } from '../actionDefinitions';
import { defineAction } from './define';
import type { ActionDescriptor, ControlSchemaMetadata } from './types';

const objectSchema: ControlSchemaMetadata = {
  type: 'object',
  properties: {}
};

function dockerAction(input: {
  id: string;
  label: string;
  description: string;
  order: number;
  composeCommand: string[];
  dangerous?: boolean | undefined;
  phrase?: string | undefined;
}): ActionDescriptor {
  return defineAction({
    id: input.id,
    label: input.label,
    description: input.description,
    plane: 'docker-lifecycle-action',
    domain: 'container-runtime',
    section: 'Docker Compose Lifecycle',
    order: input.order,
    visibility: 'host',
    inputSchema: input.dangerous
      ? { type: 'object', properties: { confirm: { type: 'boolean', required: true } } }
      : objectSchema,
    ui: { widget: 'action', affectedService: composeAffectedService(input.composeCommand) },
    dangerous: input.dangerous ?? false,
    confirmation: input.dangerous ? {
      required: true,
      phrase: input.phrase,
      message: 'This Docker Compose action changes container runtime state.'
    } : undefined,
    auditAction: 'operator_console.docker_lifecycle.action',
    relatedCommandIds: [],
    runtimeBridgeRequired: false,
    composeCommand: input.composeCommand
  });
}

export const dockerLifecycleActions: ActionDescriptor[] = [
  dockerAction({
    id: 'compose.build',
    label: 'Build image',
    description: 'Build the application image used by bot, operator-console, worker, and migrate services.',
    order: 10,
    composeCommand: ['build'],
    dangerous: true,
    phrase: 'build image'
  }),
  dockerAction({
    id: 'compose.migrate',
    label: 'Run migrations',
    description: 'Run the migrate service through Docker Compose.',
    order: 20,
    composeCommand: ['--profile', 'tools', 'run', '--rm', 'migrate'],
    dangerous: true,
    phrase: 'run migrations'
  }),
  dockerAction({
    id: 'compose.infrastructure.start',
    label: 'Start infrastructure',
    description: 'Start postgres and redis services.',
    order: 30,
    composeCommand: ['up', '-d', 'postgres', 'redis']
  }),
  dockerAction({
    id: 'compose.bot.start',
    label: 'Start bot',
    description: 'Start postgres, redis, run migrations, then rebuild and start bot.',
    order: 40,
    composeCommand: ['up', '-d', '--build', '--force-recreate', 'bot']
  }),
  dockerAction({
    id: 'compose.bot.stop',
    label: 'Stop bot',
    description: 'Stop the bot service.',
    order: 50,
    composeCommand: ['stop', 'bot']
  }),
  dockerAction({
    id: 'compose.bot.restart',
    label: 'Restart bot',
    description: 'Rebuild and recreate the bot service so code and DB-backed account config changes take effect.',
    order: 60,
    composeCommand: ['up', '-d', '--build', '--force-recreate', 'bot'],
    dangerous: true,
    phrase: 'restart bot'
  }),
  dockerAction({
    id: 'compose.worker.start',
    label: 'Start worker',
    description: 'Start the optional worker service.',
    order: 70,
    composeCommand: ['--profile', 'worker', 'up', '-d', 'worker']
  }),
  dockerAction({
    id: 'compose.worker.stop',
    label: 'Stop worker',
    description: 'Stop the optional worker service.',
    order: 80,
    composeCommand: ['stop', 'worker']
  }),
  dockerAction({
    id: 'compose.operator-console.restart',
    label: 'Restart operator console',
    description: 'Request a restart of the operator-console service.',
    order: 90,
    composeCommand: ['restart', 'operator-console'],
    dangerous: true,
    phrase: 'restart operator-console'
  }),
  dockerAction({
    id: 'compose.logs',
    label: 'Show logs',
    description: 'Fetch recent Compose logs for platform services.',
    order: 100,
    composeCommand: ['logs', '--tail', '200', 'postgres', 'redis', 'bot', 'operator-console', 'worker', 'migrate']
  }),
  dockerAction({
    id: 'compose.backup.now',
    label: 'Backup now',
    description: 'Run the backup script in the bot service container.',
    order: 110,
    composeCommand: ['run', '--rm', 'bot', 'npm', 'run', 'backup'],
    dangerous: true,
    phrase: 'backup now'
  }),
  dockerAction({
    id: 'compose.dependencies.check',
    label: 'Dependency update check',
    description: 'Run the dependency update checker in the bot service container.',
    order: 120,
    composeCommand: ['run', '--rm', 'bot', 'npm', 'run', 'deps:update']
  })
];

export const schemaBackedOperatorActions: ActionDescriptor[] = OPERATOR_CONSOLE_ACTIONS.map((action, index) => defineAction({
  id: action.id,
  label: action.title,
  description: action.description,
  plane: action.runtime === 'bot' ? 'runtime-bridge-action' : 'db-domain-state',
  domain: action.domain,
  section: `${action.domain} operations`,
  order: 1000 + index,
  visibility: 'bot_admin',
  inputSchema: action.dangerous
    ? action.inputSchema ?? { type: 'object', properties: { confirm: { type: 'boolean', required: true } } }
    : action.inputSchema ?? objectSchema,
  defaultInput: action.defaultInput,
  ui: { widget: 'action' },
  permission: action.permission,
  dangerous: action.dangerous ?? false,
  confirmation: action.confirmation,
  auditAction: action.mutation === 'none' ? undefined : 'operator_console.action',
  auditExemptReason: action.mutation === 'none' ? 'Read-only operator-console action.' : undefined,
  relatedCommandIds: action.commands ?? [],
  runtimeBridgeRequired: action.runtime === 'bot'
}));

export const builtinActions: ActionDescriptor[] = [
  defineAction({
    id: TRAFFIC_PRESET_ACTION, label: 'Traffic preset', description: 'Apply all timing values and private message limits of a traffic preset to the selected account.',
    plane: 'db-runtime-setting', domain: 'whatsapp-accounts-providers', section: 'Traffic policy', order: 299,
    visibility: 'host', ui: { widget: 'action' }, permission: 'bot.runtime.manage', dangerous: false,
    inputSchema: { type: 'object', properties: { runtimeBindingId: { type: 'string', required: true }, presetId: { type: 'enum', required: true, enum: TRAFFIC_PRESETS.map(({ id, label }) => ({ value: id, label })) } } },
    auditAction: 'operator_console.traffic.preset', relatedCommandIds: [], runtimeBridgeRequired: false
  }),
  ...dockerLifecycleActions,
  ...schemaBackedOperatorActions
];

function composeAffectedService(command: string[]): string {
  const service = [...command].reverse().find((part) => ['postgres', 'redis', 'bot', 'operator-console', 'worker', 'migrate'].includes(part));
  return service ?? 'compose project';
}

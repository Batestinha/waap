import type { OperatorConsoleActionDescriptor } from './types';

type ActionInput = Omit<OperatorConsoleActionDescriptor, 'apiPath' | 'method'> & {
  method?: OperatorConsoleActionDescriptor['method'] | undefined;
};

function action(input: ActionInput): OperatorConsoleActionDescriptor {
  return {
    ...input,
    apiPath: `/api/v1/operator-console/actions/${input.id}`,
    method: input.method ?? 'POST'
  };
}

export const OPERATOR_CONSOLE_ACTIONS: OperatorConsoleActionDescriptor[] = [
  action({
    id: 'crew.overview',
    title: 'Read worker crews',
    description: "Read each crew's employer bot and workers, how ready each worker is to take over, and the bots that can join a crew.",
    domain: 'accounts',
    commands: [],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
      }
    }
  }),
  action({
    id: 'crew.create',
    title: 'Create a crew',
    description: "Make a bot the employer of a new crew. Nothing is sent and nothing changes for its communities.",
    domain: 'accounts',
    commands: [],
    mutation: 'durable',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        employerBindingId: { type: 'string', min: 1, required: true }
      }
    }
  }),
  action({
    id: 'crew.worker.add',
    title: 'Add a worker',
    description: "Add a bot to a crew as a standby worker. A standby worker sends nothing; the crew shows how ready it is to take over.",
    domain: 'accounts',
    commands: [],
    mutation: 'durable',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        crewId: { type: 'string', min: 1, required: true },
        workerBindingId: { type: 'string', min: 1, required: true },
        duties: { type: 'array', items: { type: 'string' } }
      }
    }
  }),
  action({
    id: 'crew.worker.duties',
    title: 'Change worker duties',
    description: "Change what a worker does for its employer.",
    domain: 'accounts',
    commands: [],
    mutation: 'durable',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        crewId: { type: 'string', min: 1, required: true },
        workerBindingId: { type: 'string', min: 1, required: true },
        duties: { type: 'array', items: { type: 'string' } }
      }
    }
  }),
  action({
    id: 'crew.worker.remove',
    title: 'Remove a worker',
    description: "Take a bot out of its crew. Its own communities and settings are unchanged.",
    domain: 'accounts',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        crewId: { type: 'string', min: 1, required: true },
        workerBindingId: { type: 'string', min: 1, required: true },
        reason: { type: 'string', min: 1, required: true },
        confirm: { type: 'boolean', required: true }
      }
    },
    confirmation: { required: true }
  }),
  action({
    id: 'crew.distribution.set',
    title: 'Set how crew bots share a chat',
    description: "Bot Profiles: when two crew bots act in one chat, crew order (employer first) or synergetic (the bot that can answer soonest). Set for the crew or one chat; clear a chat to follow the crew.",
    domain: 'accounts',
    commands: [],
    mutation: 'durable',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        crewId: { type: 'string', min: 1, required: true },
        mode: { type: 'string', enum: [{ value: 'crewOrder', label: 'Crew order' }, { value: 'synergetic', label: 'Synergetic' }] },
        chatId: { type: 'string' }
      }
    }
  }),
  action({
    id: 'crew.default.capture',
    title: 'Make a bot\'s setup the crew\'s starting default',
    description: "Bot Profiles: copies one crew bot's chat profiles, stand-asides and private-chat profiles as the setup new crew bots start from. Nothing changes for any bot now.",
    domain: 'accounts',
    commands: [],
    mutation: 'durable',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        crewId: { type: 'string', min: 1, required: true },
        fromBindingId: { type: 'string', min: 1, required: true }
      }
    }
  }),
  action({
    id: 'crew.default.preview',
    title: 'Preview the starting default for a bot',
    description: "Bot Profiles: what applying the crew's starting default would add for a bot (only chats and people it has no choice for yet).",
    domain: 'accounts',
    commands: [],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        crewId: { type: 'string', min: 1, required: true },
        bindingId: { type: 'string', min: 1, required: true }
      }
    }
  }),
  action({
    id: 'crew.default.apply',
    title: 'Apply the starting default to a bot',
    description: "Bot Profiles: adds the crew's starting default to a bot where it has no choice yet. Never changes what the bot already has.",
    domain: 'accounts',
    commands: [],
    mutation: 'durable',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        crewId: { type: 'string', min: 1, required: true },
        bindingId: { type: 'string', min: 1, required: true }
      }
    }
  }),
  action({
    id: 'chat.crew.overview',
    title: 'Crew bots in a group',
    description: "Bot Profiles: every bot of the bot's crew in one group, the profile each uses there, and the plugins more than one of them runs.",
    domain: 'groups',
    commands: [],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        bindingId: { type: 'string', min: 1, required: true },
        chatId: { type: 'string', min: 1, required: true }
      }
    }
  }),
  action({
    id: 'chat.profile.select', title: 'Choose a chat profile', domain: 'groups',
    description: 'Assign an existing profile, follow an inherited profile, or make and assign a named copy of the settings.',
    commands: [], mutation: 'durable', permission: 'group.scope.manage', runtime: 'operator-console', status: 'implemented',
    inputSchema: { type: 'object', properties: { bindingId: { type: 'string', required: true }, chatId: { type: 'string', required: true },
      expectedProfileId: { type: 'string' }, profileId: { type: 'string' }, copyName: { type: 'string' } } }
  }),
  action({
    id: 'operational.route.move', title: 'Change the serving crew or solo bot', domain: 'groups',
    description: 'Move a duty and its pending work to another crew or solo bot.',
    commands: [], mutation: 'durable', permission: 'group.scope.manage', runtime: 'operator-console', status: 'implemented',
    inputSchema: { type: 'object', properties: { assignmentId: { type: 'string', required: true },
      revision: { type: 'number', required: true }, routeKind: { type: 'string', required: true }, routeId: { type: 'string', required: true } } }
  }),
  action({
    id: 'chat.crew.stand-aside',
    title: 'A bot stops or resumes acting in a group',
    description: "Bot Profiles: the bot stays in the group but does nothing there (no plugins, no commands); its profile choice is kept for when it resumes.",
    domain: 'groups',
    commands: [],
    mutation: 'durable',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        bindingId: { type: 'string', min: 1, required: true },
        chatId: { type: 'string', min: 1, required: true },
        standsAside: { type: 'boolean', required: true }
      }
    }
  }),
  action({
    id: 'crew.units',
    title: 'Communities and groups a crew manages',
    description: "Bot Profiles: the communities and groups of a crew's bots, each chat in them, its members, and what every crew bot uses there.",
    domain: 'accounts',
    commands: [],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        crewId: { type: 'string', min: 1, required: true }
      }
    }
  }),
  action({
    id: 'crew.chats',
    title: "A crew's chats",
    description: "Bot Profiles: a crew's communities with their chats, its standalone groups and its people, with the profile every crew bot uses in each.",
    domain: 'accounts',
    commands: [],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        crewId: { type: 'string', min: 1, required: true },
        query: { type: 'string', max: 120 },
        peopleLimit: { type: 'number', min: 1, max: 1000 }
      }
    }
  }),
  action({
    id: 'chat.fixture.set',
    title: 'Mark a chat as a test group or production',
    description: "The WABP fixture flag, for every bot alike: a test group (fixture) or production. Inherit drops the chat's own mark: it follows its community's main group, else the WhatsApp Web canary's groups, else production.",
    domain: 'groups',
    commands: [],
    mutation: 'durable',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', min: 1, required: true },
        mark: { type: 'string', required: true, enum: [{ value: 'fixture', label: 'Test group (fixture)' }, { value: 'production', label: 'Production' },
          { value: 'inherit', label: 'Follow its community' }] }
      }
    }
  }),
  action({
    id: 'unit.detail',
    title: 'A community or group',
    description: "Bot Profiles: one community or group of a crew: its chats and why each belongs, the profiles each crew bot uses there, the plugins they turn on, members and roles.",
    domain: 'accounts',
    commands: [],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        crewId: { type: 'string', min: 1, required: true },
        unitId: { type: 'string', min: 1, required: true }
      }
    }
  }),
  action({
    id: 'profile.usage',
    title: 'Where a Bot Profile is used',
    description: "Bot Profiles: every bot that uses a profile, the groups it uses it in, and how many people have it in private chats.",
    domain: 'scopes',
    commands: [],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        botProfileId: { type: 'string', min: 1, required: true }
      }
    }
  }),
  action({
    id: 'person.crew.overview',
    title: 'Crew bots with a person',
    description: "Bot Profiles: for every bot of the bot's crew, the profiles it uses in a person's private chat (from their groups and communities, and private-only ones).",
    domain: 'groups',
    commands: [],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        bindingId: { type: 'string', min: 1, required: true },
        chatId: { type: 'string', min: 1, required: true }
      }
    }
  }),
  action({
    id: 'person.crew.profiles',
    title: 'Change a person\'s private-only profiles',
    description: "Bot Profiles: give a person a private-only profile with one bot, take it away, or make the bot stay out of (or come back to) their private chat.",
    domain: 'groups',
    commands: [],
    mutation: 'durable',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        bindingId: { type: 'string', min: 1, required: true },
        chatId: { type: 'string', min: 1, required: true },
        change: { type: 'object', required: true }
      }
    }
  }),
  action({
    id: 'profiles.v2.set',
    title: 'Switch Bot Profiles on or off',
    description: "Bot Profiles v2 for every bot: communities and groups own their data, members and roles; each bot picks a profile per chat; private chats get the person's profiles. Switching on first brings communities and groups up to date with today's links.",
    domain: 'accounts',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', required: true },
        reason: { type: 'string', min: 1, required: true },
        confirm: { type: 'boolean', required: true }
      }
    },
    confirmation: { required: true }
  }),
  action({
    id: 'crew.employer.swap',
    title: 'Make a worker the employer',
    description: "After a worker took over the employer's communities (Move a community), make it the employer; the old employer becomes a standby worker.",
    domain: 'accounts',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        crewId: { type: 'string', min: 1, required: true },
        workerBindingId: { type: 'string', min: 1, required: true },
        reason: { type: 'string', min: 1, required: true },
        confirm: { type: 'boolean', required: true }
      }
    },
    confirmation: { required: true }
  }),
  action({
    id: 'crew.role.drain',
    title: 'Take a bot out of a crew role',
    description: "Take a crew bot out of a role the host's crew relay fails over (such as login codes), or put it back. While it is out, the relay sends the role's requests to another ready bot of the crew; if none is ready, nothing serves the role.",
    domain: 'accounts',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        bindingId: { type: 'string', min: 1, required: true },
        role: { type: 'string', min: 1, required: true },
        drained: { type: 'boolean', required: true },
        reason: { type: 'string', min: 1, required: true },
        confirm: { type: 'boolean', required: true }
      }
    },
    confirmation: { required: true }
  }),
  action({
    id: 'crew.remove',
    title: 'Remove a crew',
    description: "Remove a crew that has no workers left.",
    domain: 'accounts',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        crewId: { type: 'string', min: 1, required: true },
        reason: { type: 'string', min: 1, required: true },
        confirm: { type: 'boolean', required: true }
      }
    },
    confirmation: { required: true }
  }),

  action({
    id: 'scope.transfer.overview',
    title: 'Plan moving a community',
    description: "Read a community's current bot, the bots it can move to, the plan for a chosen bot, queued jobs and past moves with their steps.",
    domain: 'scopes',
    commands: [],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        scopeId: { type: 'string', min: 1, required: true },
        toBindingId: { type: 'string' }
      }
    }
  }),
  action({
    id: 'scope.transfer.apply',
    title: 'Move community to another bot',
    description: 'Move the community to another bot account, keeping its ID, settings and links. Refused unless the reviewed plan is unchanged and has no blockers.',
    domain: 'scopes',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        scopeId: { type: 'string', min: 1, required: true },
        toBindingId: { type: 'string', min: 1, required: true },
        fingerprint: { type: 'string', min: 1, required: true },
        reason: { type: 'string', min: 1, required: true },
        confirm: { type: 'boolean', required: true }
      }
    },
    confirmation: { required: true }
  }),
  action({
    id: 'scope.transfer.jobs.move',
    title: 'Move queued jobs',
    description: "Move the community's queued plugin jobs from the old bot to the new one, keeping their timing; chosen job types are dropped instead.",
    domain: 'scopes',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        transferId: { type: 'string', min: 1, required: true },
        drop: { type: 'array', items: { type: 'string' } },
        confirm: { type: 'boolean', required: true }
      }
    },
    confirmation: { required: true }
  }),
  action({
    id: 'scope.transfer.data.plan',
    title: 'Check plugin data adoption',
    description: "Read whether the new bot can adopt the old bot's plugin data: versions, operator migrations and what each holds.",
    domain: 'scopes',
    commands: [],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        transferId: { type: 'string', min: 1, required: true }
      }
    }
  }),
  action({
    id: 'scope.transfer.data.adopt',
    title: 'Adopt plugin data',
    description: "The new bot adopts the old bot's plugin databases whole (replacing a retired bot); its own files are kept as a backup. Both bots must be stopped.",
    domain: 'scopes',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        transferId: { type: 'string', min: 1, required: true },
        confirm: { type: 'boolean', required: true }
      }
    },
    confirmation: { required: true }
  }),
  action({
    id: 'scope.transfer.copy.activity',
    title: 'Inspect an interim copy',
    description: 'Read what a temporary copy of the community was used for since a time.',
    domain: 'scopes',
    commands: [],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        copyScopeId: { type: 'string', min: 1, required: true },
        since: { type: 'string', min: 1, required: true }
      }
    }
  }),
  action({
    id: 'scope.transfer.copy.remove',
    title: 'Fold an interim copy',
    description: 'Remove a temporary copy of the community after the real one moved to the same bot.',
    domain: 'scopes',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        transferId: { type: 'string', min: 1, required: true },
        copyScopeId: { type: 'string', min: 1, required: true },
        reason: { type: 'string', min: 1, required: true },
        confirm: { type: 'boolean', required: true }
      }
    },
    confirmation: { required: true }
  }),
  action({
    id: 'scope.transfer.rollback',
    title: 'Undo a community move',
    description: 'Move the community back to its previous bot from the move receipt.',
    domain: 'scopes',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        transferId: { type: 'string', min: 1, required: true },
        reason: { type: 'string', min: 1, required: true },
        confirm: { type: 'boolean', required: true }
      }
    },
    confirmation: { required: true }
  }),

  action({
    id: 'group.list',
    title: 'List groups',
    description: 'Read managed group inventory.',
    domain: 'groups',
    commands: [],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented'
  }),
  action({
    id: 'group.status',
    title: 'Inspect group',
    description: 'Read one managed group status record.',
    domain: 'groups',
    commands: ['/gm status'],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented'
  }),
  action({
    id: 'group.ignored',
    title: 'List ignored groups',
    description: 'Read ignored group inventory.',
    domain: 'groups',
    commands: ['/gm ignored'],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented'
  }),
  action({
    id: 'group.discover',
    title: 'Discover groups',
    description: 'Discover groups visible to the live WhatsApp runtime.',
    domain: 'groups',
    commands: [],
    mutation: 'cache',
    runtime: 'bot',
    status: 'implemented'
  }),
  action({
    id: 'group.newScope',
    title: 'Create Bot Profile',
    description: 'Create a named Bot Profile.',
    domain: 'groups',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'group.attach',
    title: 'Add group to a Bot Profile',
    description: 'Link a group to a Bot Profile and sync its WhatsApp details.',
    domain: 'groups',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'bot',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'group.detach',
    title: 'Remove group from its Bot Profile',
    description: 'Remove a direct Bot Profile link from a group.',
    domain: 'groups',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'group.health',
    title: 'Snapshot group health',
    description: 'Read live bot capability state for a group.',
    domain: 'groups',
    commands: ['/gm health'],
    mutation: 'cache',
    runtime: 'bot',
    status: 'implemented'
  }),
  action({
    id: 'group.leave',
    title: 'Mark group left',
    description: 'Mark a group as left in persisted management state.',
    domain: 'groups',
    commands: ['/gm leave'],
    mutation: 'durable',
    dangerous: true,
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'group.restore',
    title: 'Restore group',
    description: 'Restore a left group to discovered state.',
    domain: 'groups',
    commands: ['/gm restore'],
    mutation: 'durable',
    dangerous: true,
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'group.ignore',
    title: 'Ignore group',
    description: 'Mark a group ignored.',
    domain: 'groups',
    commands: ['/gm ignore'],
    mutation: 'durable',
    dangerous: true,
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'group.unignore',
    title: 'Unignore group',
    description: 'Restore an ignored group to discovered state.',
    domain: 'groups',
    commands: ['/gm unignore'],
    mutation: 'durable',
    dangerous: true,
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'group.coveragePolicy',
    title: 'Read coverage policy',
    description: 'Read the coverage (inheritance) policy for a group.',
    domain: 'groups',
    commands: [],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented'
  }),
  // 12-01: after moving a community between bots, the new owner must be added to (and made admin in) groups the
  // old owner created or kept alone; until now only the runtime's internal endpoint could, with no audit trail.
  action({
    id: 'group.participants.add',
    title: 'Add participants',
    description: 'The selected bot adds the given WhatsApp accounts to one of its groups (for example its crew employer after a community move).',
    domain: 'groups',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'bot',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'group.participants.promote',
    title: 'Promote participant to admin',
    description: 'The selected bot makes one participant a WhatsApp admin. Community policy may reserve WhatsApp admin for the bots.',
    domain: 'groups',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'bot',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'group.communityInherit',
    title: 'Set community inheritance',
    description: 'Enable or disable community inheritance for a group.',
    domain: 'groups',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'bot',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'subowner.list',
    title: 'List subowners',
    description: 'Read active subowners.',
    domain: 'subowners',
    commands: ['/so list'],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented'
  }),
  action({
    id: 'subowner.grant',
    title: 'Grant subowner',
    description: 'Directly grant subowner access to one or more known accounts.',
    domain: 'subowners',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'subowner.revoke',
    title: 'Revoke subowner',
    description: 'Revoke subowner access from one or more accounts.',
    domain: 'subowners',
    commands: ['/so revoke'],
    mutation: 'durable',
    dangerous: true,
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'subowner.audit',
    title: 'Subowner audit',
    description: 'Read recent subowner audit events.',
    domain: 'subowners',
    commands: ['/so audit'],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented'
  }),

  ...([
    ['account.inspect', '/am inspect', 'Read one account access profile.'],
    ['account.sources', '/am sources', 'Read access source lines for an account.'],
    ['account.explain', '/am explain', 'Explain an account access profile.'],
    ['account.list', '/am list', 'Read account inventory from cached state.']
  ] as const).map(([id, command, description]) => action({
    id,
    title: command.replace('/am ', ''),
    description,
    domain: 'accounts',
    commands: [command],
    mutation: 'none',
    permission: 'permission.inspect',
    runtime: 'operator-console',
    status: 'implemented'
  })),
  action({
    id: 'account.refreshContacts',
    title: 'Refresh contacts',
    description: 'Refresh contact inventory from the live WhatsApp runtime.',
    domain: 'accounts',
    commands: ['/am refresh-contacts'],
    mutation: 'cache',
    permission: 'permission.inspect',
    runtime: 'bot',
    status: 'implemented'
  }),
  action({
    id: 'account.refreshKnownAccounts',
    title: 'Refresh contacts and group members',
    description: 'Refresh contacts and sync participant records for every enrolled managed group from the live WhatsApp runtime.',
    domain: 'accounts',
    commands: [],
    mutation: 'cache',
    permission: 'permission.inspect',
    runtime: 'bot',
    status: 'implemented'
  }),
  action({
    id: 'whatsapp.transport.pairing.request',
    title: 'Request a pairing code',
    description: 'Request a pairing code for the account\'s WhatsApp connection through the live bot runtime.',
    domain: 'accounts',
    commands: [],
    mutation: 'cache',
    runtime: 'bot',
    status: 'implemented'
  }),
  action({
    id: 'whatsapp.transport.qr.start',
    title: 'Start QR setup',
    description: 'Start QR setup for the account\'s WhatsApp connection through the live bot runtime.',
    domain: 'accounts',
    commands: [],
    mutation: 'cache',
    runtime: 'bot',
    status: 'implemented'
  }),
  action({
    id: 'whatsapp.transport.unpair',
    title: 'Unlink the WhatsApp connection',
    description: 'Unlink the account\'s WhatsApp connection through the live bot runtime.',
    domain: 'accounts',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'bot',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'whatsapp.account.displayName.set',
    title: 'Set WhatsApp display name',
    description: 'Update the live WhatsApp account display name through the active transport provider.',
    domain: 'accounts',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'bot',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        displayName: { type: 'string', min: 1, required: true },
        confirm: { type: 'boolean', required: true }
      }
    },
    confirmation: { required: true }
  }),

  action({
    id: 'scope.list',
    title: 'List Bot Profiles',
    description: 'List Bot Profiles.',
    domain: 'scopes',
    commands: [],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented'
  }),
  action({
    id: 'scope.dump',
    title: 'View Bot Profile details',
    description: 'Read the details of Bot Profiles.',
    domain: 'scopes',
    commands: [],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented'
  }),
  action({
    id: 'scope.tree',
    title: 'Bot Profile hierarchy',
    description: 'Show how Bot Profiles are nested.',
    domain: 'scopes',
    commands: [],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented'
  }),
  action({
    id: 'scope.duplicate',
    title: 'Duplicate Bot Profile',
    description: 'Copy selected configuration into a new Bot Profile.',
    domain: 'scopes',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    permission: 'group.scope.manage',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        runtimeBindingId: { type: 'string', required: true },
        sourceScopeId: { type: 'string', required: true },
        name: { type: 'string', min: 1, required: true },
        copyPlugins: { type: 'boolean', required: true },
        copyLanguage: { type: 'boolean', required: true },
        copyArchivePolicy: { type: 'boolean', required: true },
        copyGroups: { type: 'boolean', required: true },
        copyAccess: { type: 'boolean', required: true },
        copyIdentityPluginConfig: { type: 'boolean', required: true },
        confirm: { type: 'boolean', required: true }
      }
    },
    defaultInput: {
      copyPlugins: true,
      copyLanguage: true,
      copyArchivePolicy: true,
      copyGroups: false,
      copyAccess: false,
      copyIdentityPluginConfig: false
    },
    confirmation: { required: true }
  }),
  action({
    id: 'scope.timezone',
    title: 'Set Bot Profile timezone',
    description: 'Set an IANA timezone, or clear it to inherit from the nearest configured ancestor and then UTC.',
    domain: 'scopes',
    commands: [],
    mutation: 'durable',
    dangerous: false,
    permission: 'group.scope.manage',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        runtimeBindingId: { type: 'string', required: true },
        scopeId: { type: 'string', required: true },
        timezone: { type: 'string', nullable: true }
      }
    }
  }),
  action({
    id: 'scope.aiLocality',
    title: 'Keep AI local',
    description: 'Keep every AI task for this Bot Profile and its children on local models, or return each task to its own rule. A task that needs the cloud then fails instead of sending group content out.',
    domain: 'scopes',
    commands: [],
    mutation: 'durable',
    dangerous: false,
    permission: 'group.scope.manage',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        runtimeBindingId: { type: 'string', required: true },
        scopeId: { type: 'string', required: true },
        locality: {
          type: 'enum',
          required: true,
          enum: [
            { value: 'any', label: 'Each task decides' },
            { value: 'local-only', label: 'Local models only' }
          ]
        }
      }
    }
  }),
  action({
    id: 'scope.rename',
    title: 'Rename Bot Profile',
    description: 'Change the name of a Bot Profile.',
    domain: 'scopes',
    commands: [],
    mutation: 'durable',
    dangerous: false,
    permission: 'group.scope.manage',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        runtimeBindingId: { type: 'string', required: true },
        scopeId: { type: 'string', required: true },
        name: { type: 'string', min: 1, required: true }
      }
    }
  }),
  action({
    id: 'scope.member-collection',
    title: 'Member collection',
    description: 'Whether people in any group of this collection count as its members (one welcome per person, member preferences, inheritance).',
    domain: 'scopes',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    permission: 'group.scope.manage',
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true },
    inputSchema: {
      type: 'object',
      properties: {
        runtimeBindingId: { type: 'string', required: true },
        scopeId: { type: 'string', required: true },
        memberCollection: { type: 'boolean', required: true }
      }
    }
  }),
  action({
    id: 'scope.delete',
    title: 'Delete Bot Profile',
    description: 'Delete a Bot Profile and its related data.',
    domain: 'scopes',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  }),

  action({
    id: 'permission.roles',
    title: 'List roles',
    description: 'Read role inventory.',
    domain: 'permissions',
    commands: ['/pm roles'],
    mutation: 'cache',
    runtime: 'operator-console',
    status: 'implemented'
  }),
  action({
    id: 'permission.grant',
    title: 'Grant role',
    description: 'Grant a role to an identity.',
    domain: 'permissions',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    permission: 'permission.grant',
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'permission.revoke',
    title: 'Revoke role',
    description: 'Revoke a role from an identity.',
    domain: 'permissions',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    permission: 'permission.revoke',
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'permission.allow',
    title: 'Allow permission',
    description: 'Create or update an explicit allow override.',
    domain: 'permissions',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    permission: 'permission.grant',
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'permission.reconcileAllows',
    title: 'Reconcile allowed identities',
    description: 'Replace the explicit allow overrides for one permission in this Bot Profile.',
    domain: 'permissions',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    permission: 'permission.grant',
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'permission.deny',
    title: 'Deny permission',
    description: 'Create or update an explicit deny override.',
    domain: 'permissions',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    permission: 'permission.grant',
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'permission.clearOverride',
    title: 'Clear permission override',
    description: 'Remove an explicit permission override.',
    domain: 'permissions',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    permission: 'permission.grant',
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'permission.suspensions.allow',
    title: 'Let plugins revoke permissions',
    description: "Allow or stop plugins that declare it revoking people's permissions on this bot. Revocations already in force stay until they end or are restored.",
    domain: 'permissions',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    permission: 'permission.grant',
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  }),
  action({
    id: 'permission.suspension.lift',
    title: 'Restore revoked permissions',
    description: 'End, at once, a revocation a plugin put on a person\'s permissions.',
    domain: 'permissions',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    permission: 'permission.grant',
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  }),
  ...([
    ['permission.assignments', '/pm assignments', 'Read role assignments.'],
    ['permission.overrides', '/pm overrides', 'Read permission overrides.'],
    ['permission.effective', '/pm effective', 'Read effective permissions.'],
    ['permission.matrix', '/pm matrix', 'Read role permission matrix.'],
    ['permission.whoCan', '/pm who-can', 'Read who can perform a permission action.'],
    ['permission.why', '/pm why', 'Explain a permission decision.'],
    ['permission.simulate', '/pm simulate', 'Simulate a permission decision.']
  ] as const).map(([id, command, description]) => action({
    id,
    title: command.replace('/pm ', ''),
    description,
    domain: 'permissions',
    commands: [command],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented'
  })),

  ...([
    ['audit.recent', '/audit recent', 'Read recent audit events.'],
    ['audit.search', '/audit search', 'Search audit events.'],
    ['audit.show', '/audit show', 'Read one audit event.']
  ] as const).map(([id, command, description]) => action({
    id,
    title: command.replace('/audit ', ''),
    description,
    domain: 'audit',
    commands: [command],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented'
  })),

  action({
    id: 'outbox.list',
    title: 'List outbox',
    description: 'Read persisted outbox rows.',
    domain: 'outbox',
    commands: ['/ops outbox'],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented'
  }),
  action({
    id: 'outbox.show',
    title: 'Inspect outbox message',
    description: 'Read one outbox row.',
    domain: 'outbox',
    commands: ['/ops outbox-show'],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented'
  }),
  action({
    id: 'outbox.retry',
    title: 'Retry outbox message',
    description: 'Move a failed outbox message back to pending.',
    domain: 'outbox',
    commands: ['/ops outbox-retry'],
    mutation: 'durable',
    dangerous: true,
    permission: 'ops.retry',
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  }),

  ...([
    ['language.list', '/language list', 'Read installed language packs.', 'none'],
    ['language.validate', '/language validate', 'Validate a language pack directory.', 'none'],
    ['language.install', '/language install', 'Install a language pack from a server path.', 'durable'],
    ['language.enable', '/language enable', 'Enable a locale for a language-pack target.', 'durable'],
    ['language.disable', '/language disable', 'Disable a locale for a language-pack target.', 'durable'],
    ['language.uninstall', '/language uninstall', 'Uninstall a language pack locale.', 'durable'],
    ['language.set', '/language set', 'Set a locale preference.', 'durable'],
    ['language.revision.retry', '/language revision retry', 'Retry a language pack revision.', 'durable'],
    ['language.revision.rollback', '/language revision rollback', 'Restore the previous pack revision.', 'durable'],
    ['language.generate', '/language generate', 'Generate or sync a local language pack.', 'durable'],
    ['language.reload', '/language reload', 'Reload runtime language catalogs.', 'cache'],
    ['language.status', '/language status', 'Read language-pack status.', 'none']
  ] as const).map(([id, command, description, mutation]) => action({
    id,
    title: command.replace('/language ', ''),
    description,
    domain: 'language',
    commands: [command],
    mutation: mutation as OperatorConsoleActionDescriptor['mutation'],
    dangerous: mutation === 'durable',
    runtime: 'operator-console',
    status: 'implemented',
    ...(mutation === 'durable' ? { confirmation: { required: true } } : {})
  })),

  action({
    id: 'chatArchive.replayNow',
    title: 'Fetch history',
    description: 'Fetch existing WhatsApp messages for selected conversations and add them to the chat archive.',
    domain: 'chat-archive',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    runtime: 'bot',
    status: 'implemented',
    confirmation: { required: true }
  }),

  action({
    id: 'official.sticker-thief.reimportArchive',
    title: 'Re-import stickers from archive',
    description: 'Collect any missed stickers from the archives covered by this Bot Profile.',
    domain: 'official-plugin-settings',
    commands: [],
    mutation: 'durable',
    dangerous: false,
    permission: 'plugin.configure',
    runtime: 'bot',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        runtimeBindingId: { type: 'string', required: true },
        scopeId: { type: 'string', required: true }
      }
    }
  }),
  action({
    id: 'official.address-book-sync.backfill',
    title: 'Backfill address book',
    description: 'Save unknown current members or repair plugin-saved number fallback names through official.address-book-sync.',
    domain: 'official-plugin-settings',
    commands: [],
    mutation: 'durable',
    dangerous: true,
    permission: 'plugin.configure',
    runtime: 'bot',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        runtimeBindingId: { type: 'string', required: true },
        scopeId: { type: 'string', required: true },
        chatId: { type: 'string' },
        mode: {
          type: 'enum',
          enum: [
            { value: 'unknown-members', label: 'Save unknown members' },
            { value: 'repair-phone-fallbacks', label: 'Repair number fallback names' }
          ]
        },
        dryRun: { type: 'boolean' },
        participantWids: { type: 'array', items: { type: 'string' } },
        confirm: { type: 'boolean', required: true }
      }
    },
    defaultInput: { mode: 'unknown-members', dryRun: false },
    confirmation: { required: true }
  }),

  ...([
    ['plugin.list', '/plugin list', 'Read plugin instances.'],
    ['plugin.wabs', '/plugin wabs', 'Read WABS metadata.'],
    ['plugin.status', '/plugin status', 'Read plugin status.'],
    ['plugin.explain', '/plugin explain', 'Explain plugin metadata and policy.']
  ] as const).map(([id, command, description]) => action({
    id,
    title: command.replace('/plugin ', ''),
    description,
    domain: 'plugins',
    commands: [command],
    mutation: 'none',
    runtime: 'operator-console',
    status: 'implemented'
  })),
  ...([
    ['plugin.install', '/plugin install', 'Install a plugin package.', 'plugin.install'],
    ['plugin.installSource', '/plugin install-source', 'Install a plugin from an explicit source.', 'plugin.install'],
    ['plugin.update', '/plugin update', 'Update a plugin package.', 'plugin.update'],
    ['plugin.remove', '/plugin remove', 'Remove a plugin package; purge plugin data only when explicitly requested.', 'plugin.remove'],
    ['plugin.enable', '/plugin enable', 'Enable a plugin in a Bot Profile.', 'plugin.enable'],
    ['plugin.disable', '/plugin disable', 'Disable a plugin in a Bot Profile.', 'plugin.enable'],
    ['plugin.config', '/plugin config', 'Configure a plugin in a Bot Profile.', 'plugin.configure'],
    ['plugin.configUnset', '/plugin config-unset', 'Unset a plugin config key.', 'plugin.configure'],
    ['plugin.configReset', '/plugin config-reset', 'Reset a plugin’s Bot Profile configuration.', 'plugin.configure'],
    ['plugin.verify', '/plugin verify', 'Verify a plugin package.', 'plugin.trust'],
    ['plugin.trust', '/plugin trust', 'Set plugin trust level.', 'plugin.trust']
  ] as const).map(([id, command, description, permission]) => action({
    id,
    title: command.replace('/plugin ', ''),
    description,
    domain: 'plugins',
    commands: [command],
    mutation: 'durable',
    dangerous: true,
    permission,
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  })),
  action({
    id: 'plugin.removalAbandon',
    title: 'Abandon a removal consumer',
    description: 'Explicitly abandon one exact runtime process that cannot provide its plugin-removal drain acknowledgement.',
    domain: 'plugins',
    commands: ['/plugin removal-abandon'],
    mutation: 'durable',
    dangerous: true,
    permission: 'plugin.remove',
    runtime: 'operator-console',
    status: 'implemented',
    inputSchema: {
      type: 'object',
      properties: {
        pluginId: { type: 'string', required: true },
        consumerKey: { type: 'string', required: true },
        processInstanceId: { type: 'string', required: true }
      }
    },
    confirmation: { required: true }
  }),
  action({
    id: 'plugin.reload',
    title: 'Recycle plugin runtimes',
    description: 'Request a coordinated process recycle so running bots and workers load the durable plugin inventory.',
    domain: 'plugins',
    commands: ['/plugin reload'],
    mutation: 'durable',
    dangerous: true,
    permission: 'plugin.update',
    runtime: 'operator-console',
    status: 'implemented',
    confirmation: { required: true }
  })
];

export function operatorConsoleActionsForDomain(domain: string): OperatorConsoleActionDescriptor[] {
  return OPERATOR_CONSOLE_ACTIONS.filter((entry) => entry.domain === domain);
}

export function operatorConsoleActionsByCommand(): Map<string, OperatorConsoleActionDescriptor[]> {
  const byCommand = new Map<string, OperatorConsoleActionDescriptor[]>();
  for (const entry of OPERATOR_CONSOLE_ACTIONS) {
    for (const command of entry.commands ?? []) {
      const actions = byCommand.get(command) ?? [];
      actions.push(entry);
      byCommand.set(command, actions);
    }
  }
  return byCommand;
}

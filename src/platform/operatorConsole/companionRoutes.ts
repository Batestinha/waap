import { constants, promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { whatsappSessionLocalAuthPath } from './envFile';
import { companionRoutingRequired, desktopModel, reserveCompanion } from '../whatsapp/companion';
import type { IdentityChannel, IdentityStatus } from './primaryDeviceIdentities';

const exit = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const routes = z.object({
  format: z.literal(1), at: z.string().datetime(), revision: z.string(),
  accounts: z.record(z.string(), z.object({
    route: z.string().nullable(), state: z.enum(['reported', 'ready', 'blocked']),
    source: z.enum(['primary', 'manual', 'unknown']), detail: z.string().max(250)
  }))
});

function availableExits(status: IdentityStatus | null, current?: string | null): string[] {
  return (status?.exitList ?? []).filter(e => e.up && !e.system && (e.name === current || (status?.exits.whenFull === 'share'
    ? e.assigned.every(holder => /^WABP companion \d+$/.test(holder))
    : e.assigned.length === 0 && e.identities.length === 0))).map(e => e.name);
}

export interface CompanionView {
  slot: number;
  enforced: boolean;
  model: string;
  pairingLabel: string;
  os: string;
  applied: boolean;
  route: string | null;
  state: 'reported' | 'ready' | 'blocked' | 'unknown';
  detail: string;
  manualExit: string | null;
  exits: string[];
}

// Only the console publishes the account-to-number mapping. The host resolves current registrations
// from the primary sidecar's saved inventory on each pass. Bot containers receive no control channel.
export class CompanionRoutes {
  private lastRevision: bigint | null = null;
  private policyInode?: bigint;
  private running: Promise<void> | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private publishFailed = false;

  constructor(private readonly db: PrismaClient, private readonly channel: IdentityChannel) {}

  start(log: (line: string) => void): void {
    const tick = async () => {
      try {
        await this.sync();
        this.publishFailed = false;
      } catch {
        if (!this.publishFailed) log('Companion route policy could not be published.');
        this.publishFailed = true;
      }
      if (!this.stopped) { this.timer = setTimeout(tick, 15_000); this.timer.unref(); }
    };
    void tick();
  }

  stop(): void { this.stopped = true; clearTimeout(this.timer); }

  sync(): Promise<void> {
    this.running ??= this.publish().finally(() => { this.running = null; });
    return this.running;
  }

  private async publish(): Promise<void> {
    const { revision } = await this.db.whatsmeowRouteRevision.findUniqueOrThrow({ where: { id: 1 } });
    const file = path.join(this.channel.dir, 'companion-policy.json');
    if (revision === this.lastRevision) {
      // Renewal is a metadata update, with no rewrite of the mapping.
      try {
        const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = await handle.stat({ bigint: true });
          if (stat.isFile() && stat.ino === this.policyInode) {
            const now = new Date();
            await handle.utimes(now, now);
            return;
          }
        } finally { await handle.close(); }
      } catch (e) {
        if (!['ENOENT', 'ELOOP'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
      }
    }
    const sessionFields = { id: true, localAuthPath: true, whatsAppAccountId: true } as const;
    const rows = await this.db.whatsmeowCompanion.findMany({ orderBy: { slot: 'asc' }, select: {
      slot: true, routeKey: true, targetNumber: true, manualExit: true,
      session: { select: { ...sessionFields, runtimeBindings: { select: { id: true }, take: 1 } } },
      account: { select: { phoneNumber: true, wid: true, sessions: { select: sessionFields },
        runtimeBinding: { select: { whatsAppSession: { select: sessionFields } } } } }
    } });
    const accounts = rows.flatMap(r => {
      if (r.session?.whatsAppAccountId || r.session?.runtimeBindings.length) return [];
      const sessions = r.session ? [r.session] : [...(r.account?.sessions ?? [])];
      if (r.account?.runtimeBinding) sessions.push(r.account.runtimeBinding.whatsAppSession);
      const profiles = sessions.map(session => path.join(session.localAuthPath || whatsappSessionLocalAuthPath(session.id), 'operator-console-browser'));
      return [{ slot: r.slot, key: r.routeKey, profiles: [...new Set(profiles)].sort(), manual: r.manualExit,
        number: (r.account?.phoneNumber ?? /^(\d{6,15})(?::\d+)?@(?:c\.us|s\.whatsapp\.net)$/.exec(r.account?.wid ?? '')?.[1]
          ?? r.targetNumber ?? '').replace(/\D/g, '') }];
    });
    const temp = file + '.' + randomUUID();
    try {
      await fs.writeFile(temp, JSON.stringify({ format: 1, revision: String(revision), accounts }), { flag: 'wx', mode: 0o600 });
      this.policyInode = (await fs.lstat(temp, { bigint: true })).ino;
      await fs.rename(temp, file);
    } finally { await fs.rm(temp, { force: true }); }
    this.lastRevision = revision;
  }

  private async report() {
    try {
      const file = await fs.open(path.join(this.channel.dir, 'companion-status.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > 2_000_000) return null;
        const data = routes.parse(JSON.parse(await file.readFile('utf8')));
        const age = Date.now() - Date.parse(data.at);
        if (age < -5000 || age > 120_000) return null;
        return data;
      } finally { await file.close(); }
    } catch { return null; }
  }

  async view(accountId: string | null, sessionId: string): Promise<CompanionView | null> {
    const where = accountId ? { accountId } : { sessionId };
    let profile = await this.db.whatsmeowCompanion.findUnique({ where });
    if (!profile && await this.db.whatsAppSession.findUnique({ where: { id: sessionId }, select: { id: true } })) {
      profile = await reserveCompanion(this.db, accountId, sessionId);
    }
    if (!profile) return null;
    const [report, status, revision] = await Promise.all([this.report(), this.channel.status(),
      this.db.whatsmeowRouteRevision.findUniqueOrThrow({ where: { id: 1 } })]);
    const entry = report?.revision === String(revision.revision) ? report.accounts[String(profile.slot)] : undefined;
    return { slot: profile.slot, enforced: companionRoutingRequired(profile.slot), model: desktopModel(profile.slot), os: 'Linux (Debian 12)', pairingLabel: 'Chrome (Linux)',
      applied: Boolean(profile.appliedDevice && !profile.pendingKey), manualExit: profile.manualExit, route: entry?.route ?? null,
      state: entry?.state ?? 'unknown', detail: entry?.detail ?? 'Waiting for the host to confirm the route.',
      exits: availableExits(status, profile.manualExit) };
  }

  async setManual(accountId: string | null, sessionId: string, raw: unknown): Promise<void> {
    const profile = await reserveCompanion(this.db, accountId, sessionId);
    const parsed = z.object({ exit: exit.nullable() }).strict().safeParse(raw);
    if (!parsed.success) throw Object.assign(new Error('Invalid external companion exit.'), { statusCode: 400 });
    const choice = parsed.data.exit;
    if (profile.manualExit === choice) { await this.sync(); return; }
    if (choice && choice !== 'host') {
      const status = await this.channel.status();
      if (!availableExits(status).includes(choice)) throw Object.assign(new Error('Select an available account exit.'), { statusCode: 409 });
    }
    await this.db.whatsmeowCompanion.update({ where: { slot: profile.slot }, data: { manualExit: choice } });
    await this.sync();
  }
}

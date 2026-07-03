type RuntimeActionResponse = {
  ok?: boolean;
  result?: unknown;
  error?: string;
};

type ProbeHealthReport = {
  generatedAt: string;
  sessionReadyState: string;
  whatsappWebJsVersion?: string;
  whatsappWebBuild?: string;
  probes: Array<{
    id: string;
    risk: string;
    status: string;
    detail?: string;
    lastError?: string;
    lastVerificationAt?: string;
  }>;
};

const args = new Set(process.argv.slice(2));
const mutating = args.has('--mutating');

async function main(): Promise<void> {
  const baseUrl = process.env.PROBES_RUNTIME_BASE_URL ?? process.env.RUNTIME_BASE_URL ?? `http://127.0.0.1:${process.env.PROBES_RUNTIME_PORT ?? '3200'}`;
  const token = process.env.PROBES_ADMIN_TOKEN ?? process.env.BOT_INTERNAL_ADMIN_TOKEN ?? '';
  const health = await postRuntimeAction<ProbeHealthReport>(baseUrl, token, 'transport.privateProbes.status', {});
  printHealth(health);

  if (!mutating) {
    return;
  }

  if (process.env.PROBES_ALLOW_MUTATION !== '1') {
    throw new Error('Refusing mutating probes without PROBES_ALLOW_MUTATION=1.');
  }
  const groupId = process.env.PROBES_MUTATING_GROUP_ID?.trim();
  if (!groupId) {
    throw new Error('Mutating probes require PROBES_MUTATING_GROUP_ID to point at a disposable test group.');
  }

  const detail = await postRuntimeAction<Record<string, unknown>>(baseUrl, token, 'group.liveDetail', { chatId: groupId });
  const currentJoinApproval = currentNativeControlValue(detail, 'group.joinApproval');
  if (typeof currentJoinApproval !== 'boolean') {
    throw new Error('Unable to read current group.joinApproval value from live detail.');
  }

  const propertyResult = await postRuntimeAction(baseUrl, token, 'native.group.joinApproval.set', {
    controlId: 'group.joinApproval',
    chatId: groupId,
    value: currentJoinApproval
  });
  console.log(`mutating group.property.set canary: ${JSON.stringify(propertyResult)}`);

  if (process.env.PROBES_MUTATING_RESET_INVITE === '1') {
    const resetResult = await postRuntimeAction(baseUrl, token, 'native.group.inviteLink.reset', {
      controlId: 'group.inviteLink.reset',
      chatId: groupId,
      value: {}
    });
    console.log(`mutating group.invite.reset canary: ${JSON.stringify(resetResult)}`);
  } else {
    console.log('mutating group.invite.reset canary skipped; set PROBES_MUTATING_RESET_INVITE=1 to reset the disposable group invite link.');
  }

  const historyParticipantWids = (process.env.PROBES_MUTATING_HISTORY_PARTICIPANT_WIDS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (historyParticipantWids.length > 0) {
    const historyResult = await postRuntimeAction(baseUrl, token, 'native.group.members.addWithHistory', {
      controlId: 'group.messageHistoryOnAdd',
      chatId: groupId,
      value: {
        participantWids: historyParticipantWids,
        selectedMessageCount: process.env.PROBES_MUTATING_HISTORY_MESSAGE_COUNT ?? '25',
        autoSendInviteV4: process.env.PROBES_MUTATING_HISTORY_AUTO_INVITE !== '0'
      }
    });
    console.log(`mutating group.historyBundle.send canary: ${JSON.stringify(historyResult)}`);
  } else {
    console.log('mutating group.historyBundle.send canary skipped; set PROBES_MUTATING_HISTORY_PARTICIPANT_WIDS to add disposable test participants with history.');
  }
}

async function postRuntimeAction<T = unknown>(
  baseUrl: string,
  token: string,
  actionId: string,
  body: unknown
): Promise<T> {
  const url = new URL(`/internal/admin/actions/${encodeURIComponent(actionId)}`, baseUrl);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token.trim()) {
    headers['x-wa-bot-admin-token'] = token.trim();
  }
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  });
  const payload = await response.json().catch(() => null) as RuntimeActionResponse | null;
  if (!response.ok || payload?.ok !== true) {
    throw new Error(payload?.error ?? `Runtime action ${actionId} failed with HTTP ${response.status}.`);
  }
  return payload.result as T;
}

function printHealth(report: ProbeHealthReport): void {
  console.log(`private probes generatedAt=${report.generatedAt} session=${report.sessionReadyState}`);
  console.log(`whatsapp-web.js=${report.whatsappWebJsVersion ?? 'unknown'} whatsapp-web=${report.whatsappWebBuild ?? 'unknown'}`);
  for (const probe of report.probes) {
    const suffix = [
      probe.detail,
      probe.lastError ? `lastError=${probe.lastError}` : undefined,
      probe.lastVerificationAt ? `lastVerified=${probe.lastVerificationAt}` : undefined
    ].filter(Boolean).join(' ');
    console.log(`${probe.id} ${probe.risk} ${probe.status}${suffix ? ` ${suffix}` : ''}`);
  }
}

function currentNativeControlValue(detail: Record<string, unknown>, controlId: string): unknown {
  const nativeControls = asRecord(detail.nativeControls);
  const controls = Array.isArray(nativeControls.controls) ? nativeControls.controls : [];
  for (const entry of controls) {
    const record = asRecord(entry);
    const descriptor = asRecord(record.descriptor);
    if (descriptor.id === controlId) {
      return record.currentValue;
    }
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

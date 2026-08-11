export interface MemberOptionControl {
  id: string;
  mutationKind: string;
  memberOptionRules?: MemberOptionRule[] | undefined;
}

export type MemberOptionEligibility =
  | 'known-non-participants'
  | 'participants'
  | 'non-admin-participants'
  | 'admin-participants';

export interface MemberOptionRule {
  path: string;
  eligibility: MemberOptionEligibility;
  value?: 'wid' | 'identity_id' | undefined;
  when?: { path: string; equals: string } | undefined;
}

export interface MemberOptionLiveDetail {
  status?: { chatId?: string; displayName?: string } | null | undefined;
  participants?: Array<{
    wid: string;
    identityId: string;
    isBot: boolean;
    displayName?: string | undefined;
    isAdmin: boolean;
    isSuperAdmin: boolean;
  }> | undefined;
  contacts?: Array<{
    wid: string;
    identityId: string;
    displayName?: string | undefined;
  }> | undefined;
}

export interface WidSelectOption {
  value: string;
  label: string;
}

interface WidOptionEntry {
  identityId: string;
  wid: string;
  displayName?: string | undefined;
  details: Set<string>;
}

export function memberOptionsForNativeControl(
  control: MemberOptionControl,
  live: MemberOptionLiveDetail | MemberOptionLiveDetail[] | null | undefined,
  draft: unknown = undefined,
  path = ''
): WidSelectOption[] {
  const rule = memberOptionRuleForPath(control.memberOptionRules, path, draft);
  if (!rule) {
    return [];
  }
  const liveDetails = Array.isArray(live) ? live : live ? [live] : [];
  if (!liveDetails.length) {
    return [];
  }
  const multiTarget = liveDetails.length > 1;
  const contactNames = contactNamesByIdentityId(liveDetails);
  const rows = new Map<string, WidOptionEntry>();
  const eligibleParticipantIdentityIds = eligibleParticipantIdentityIdsForLiveDetails(liveDetails, rule.eligibility);
  const participantIdentityIds = participantIdentityIdsForLiveDetails(liveDetails);

  for (const detail of liveDetails) {
    const targetName = detail.status?.displayName || detail.status?.chatId;
    for (const participant of detail.participants ?? []) {
      if (!participant.identityId) {
        continue;
      }
      if (!eligibleParticipantIdentityIds.has(participant.identityId)) {
        continue;
      }
      const row = rows.get(participant.identityId) ?? {
        identityId: participant.identityId,
        wid: participant.wid,
        details: new Set<string>()
      };
      row.displayName = readableName(row.displayName, row.wid) ??
        readableName(participant.displayName, participant.wid) ??
        contactNames.get(participant.identityId);
      const role = participant.isBot
        ? 'bot'
        : participant.isSuperAdmin
          ? 'super admin'
          : participant.isAdmin
            ? 'admin'
            : 'member';
      row.details.add(multiTarget && targetName ? `${targetName}: ${role}` : role);
      rows.set(participant.identityId, row);
    }
  }

  for (const detail of liveDetails) {
    for (const contact of detail.contacts ?? []) {
      if (!contact.wid || !contact.identityId) {
        continue;
      }
      const row = rows.get(contact.identityId);
      if (row) {
        row.displayName = readableName(row.displayName, row.wid) ?? readableName(contact.displayName, row.wid);
        rows.set(contact.identityId, row);
        continue;
      }
      if (rule.eligibility !== 'known-non-participants' || participantIdentityIds.has(contact.identityId)) {
        continue;
      }
      const displayName = readableName(contact.displayName, contact.wid);
      rows.set(contact.identityId, {
        identityId: contact.identityId,
        wid: contact.wid,
        ...(displayName ? { displayName } : {}),
        details: new Set(['known contact'])
      });
    }
  }

  return [...rows.values()]
    .map((entry) => ({
      value: rule.value === 'identity_id' ? entry.identityId : entry.wid,
      label: widOptionLabel(entry)
    }))
    .sort((left, right) => left.label.localeCompare(right.label));
}

export function memberOptionPathsForNativeControl(control: MemberOptionControl): string[] {
  return [...new Set((control.memberOptionRules ?? []).map((rule) => rule.path))];
}

export function memberDisplayName(
  participant: { wid: string; identityId: string; displayName?: string | undefined },
  contacts: Array<{ wid: string; identityId: string; displayName?: string | undefined }> | undefined
): string {
  return readableName(participant.displayName, participant.wid) ??
    contactNamesByIdentityId([{ contacts }]).get(participant.identityId) ??
    participant.wid;
}

function memberOptionRuleForPath(rules: MemberOptionRule[] | undefined, path: string, draft: unknown): MemberOptionRule | undefined {
  const pathRules = (rules ?? []).filter((rule) => rule.path === path);
  return pathRules.find((rule) => rule.when && ruleConditionMatches(rule.when, draft)) ??
    pathRules.find((rule) => !rule.when);
}

function ruleConditionMatches(when: { path: string; equals: string }, draft: unknown): boolean {
  return valueAtPath(draft, when.path) === when.equals;
}

function valueAtPath(value: unknown, path: string): string | undefined {
  if (!path) {
    return typeof value === 'string' ? value : undefined;
  }
  const current = path.split('.').reduce<unknown>((entry, segment) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return undefined;
    }
    return (entry as Record<string, unknown>)[segment];
  }, value);
  return typeof current === 'string' ? current : undefined;
}

function participantIdentityIdsForLiveDetails(liveDetails: MemberOptionLiveDetail[]): Set<string> {
  const identityIds = new Set<string>();
  for (const detail of liveDetails) {
    for (const participant of detail.participants ?? []) {
      identityIds.add(participant.identityId);
    }
  }
  return identityIds;
}

function eligibleParticipantIdentityIdsForLiveDetails(
  liveDetails: MemberOptionLiveDetail[],
  eligibility: MemberOptionEligibility
): Set<string> {
  if (eligibility === 'known-non-participants') {
    return new Set<string>();
  }
  const eligibleCounts = new Map<string, number>();
  for (const detail of liveDetails) {
    const eligibleInDetail = new Set<string>();
    for (const participant of detail.participants ?? []) {
      if (participantIsEligible(participant, eligibility)) {
        eligibleInDetail.add(participant.identityId);
      }
    }
    for (const identityId of eligibleInDetail) {
      eligibleCounts.set(identityId, (eligibleCounts.get(identityId) ?? 0) + 1);
    }
  }
  return new Set([...eligibleCounts.entries()]
    .filter(([, count]) => count === liveDetails.length)
    .map(([identityId]) => identityId));
}

function participantIsEligible(
  participant: { isBot: boolean; isAdmin: boolean; isSuperAdmin: boolean },
  eligibility: MemberOptionEligibility
): boolean {
  if (participant.isBot) {
    return false;
  }
  switch (eligibility) {
    case 'participants':
      return true;
    case 'non-admin-participants':
      return !participant.isAdmin && !participant.isSuperAdmin;
    case 'admin-participants':
      return participant.isAdmin && !participant.isSuperAdmin;
    case 'known-non-participants':
      return false;
  }
}

function contactNamesByIdentityId(liveDetails: MemberOptionLiveDetail[]): Map<string, string> {
  const contactNames = new Map<string, string>();
  for (const detail of liveDetails) {
    for (const contact of detail.contacts ?? []) {
      const displayName = readableName(contact.displayName, contact.wid);
      if (contact.identityId && displayName && !contactNames.has(contact.identityId)) {
        contactNames.set(contact.identityId, displayName);
      }
    }
  }
  return contactNames;
}

function widOptionLabel(entry: WidOptionEntry): string {
  const displayName = readableName(entry.displayName, entry.wid);
  return [
    displayName ?? entry.wid,
    displayName ? entry.wid : undefined,
    widOptionDetail([...entry.details])
  ].filter(Boolean).join(' / ');
}

function widOptionDetail(details: string[]): string {
  if (details.length <= 3) {
    return details.join(', ');
  }
  return `${details.slice(0, 2).join(', ')} + ${details.length - 2} more`;
}

function readableName(value: string | undefined, wid: string): string | undefined {
  const normalized = value?.trim();
  if (!normalized || normalized === wid) {
    return undefined;
  }
  return normalized;
}

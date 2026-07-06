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
  when?: { path: string; equals: string } | undefined;
}

export interface MemberOptionLiveDetail {
  status?: { chatId?: string; displayName?: string } | null | undefined;
  participants?: Array<{ wid: string; displayName?: string | undefined; isAdmin: boolean; isSuperAdmin: boolean }> | undefined;
  contacts?: Array<{ wid: string; displayName?: string | undefined }> | undefined;
  botWid?: string | undefined;
}

export interface WidSelectOption {
  value: string;
  label: string;
}

interface WidOptionEntry {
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
  const contactNames = contactNamesByWid(liveDetails);
  const rows = new Map<string, WidOptionEntry>();
  const eligibleParticipantWids = eligibleParticipantWidsForLiveDetails(liveDetails, rule.eligibility);
  const participantWids = participantWidsForLiveDetails(liveDetails);

  for (const detail of liveDetails) {
    const targetName = detail.status?.displayName || detail.status?.chatId;
    for (const participant of detail.participants ?? []) {
      if (!eligibleParticipantWids.has(participant.wid)) {
        continue;
      }
      const row = rows.get(participant.wid) ?? { wid: participant.wid, details: new Set<string>() };
      row.displayName = readableName(row.displayName, participant.wid) ?? readableName(participant.displayName, participant.wid) ?? contactNames.get(participant.wid);
      const role = participant.wid === detail.botWid
        ? 'bot'
        : participant.isSuperAdmin
          ? 'super admin'
          : participant.isAdmin
            ? 'admin'
            : 'member';
      row.details.add(multiTarget && targetName ? `${targetName}: ${role}` : role);
      rows.set(participant.wid, row);
    }
  }

  for (const detail of liveDetails) {
    for (const contact of detail.contacts ?? []) {
      if (!contact.wid) {
        continue;
      }
      const row = rows.get(contact.wid);
      if (row) {
        row.displayName = readableName(row.displayName, row.wid) ?? readableName(contact.displayName, row.wid);
        rows.set(contact.wid, row);
        continue;
      }
      if (rule.eligibility !== 'known-non-participants' || participantWids.has(contact.wid)) {
        continue;
      }
      const displayName = readableName(contact.displayName, contact.wid);
      rows.set(contact.wid, {
        wid: contact.wid,
        ...(displayName ? { displayName } : {}),
        details: new Set(['known contact'])
      });
    }
  }

  return [...rows.values()]
    .map((entry) => ({
      value: entry.wid,
      label: widOptionLabel(entry)
    }))
    .sort((left, right) => left.label.localeCompare(right.label));
}

export function memberOptionPathsForNativeControl(control: MemberOptionControl): string[] {
  return [...new Set((control.memberOptionRules ?? []).map((rule) => rule.path))];
}

export function memberDisplayName(
  participant: { wid: string; displayName?: string | undefined },
  contacts: Array<{ wid: string; displayName?: string | undefined }> | undefined
): string {
  return readableName(participant.displayName, participant.wid) ?? contactNamesByWid([{ contacts }]).get(participant.wid) ?? participant.wid;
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

function participantWidsForLiveDetails(liveDetails: MemberOptionLiveDetail[]): Set<string> {
  const wids = new Set<string>();
  for (const detail of liveDetails) {
    for (const participant of detail.participants ?? []) {
      wids.add(participant.wid);
    }
  }
  return wids;
}

function eligibleParticipantWidsForLiveDetails(liveDetails: MemberOptionLiveDetail[], eligibility: MemberOptionEligibility): Set<string> {
  if (eligibility === 'known-non-participants') {
    return new Set<string>();
  }
  const eligibleCounts = new Map<string, number>();
  for (const detail of liveDetails) {
    const eligibleInDetail = new Set<string>();
    for (const participant of detail.participants ?? []) {
      if (participantIsEligible(participant, detail.botWid, eligibility)) {
        eligibleInDetail.add(participant.wid);
      }
    }
    for (const wid of eligibleInDetail) {
      eligibleCounts.set(wid, (eligibleCounts.get(wid) ?? 0) + 1);
    }
  }
  return new Set([...eligibleCounts.entries()]
    .filter(([, count]) => count === liveDetails.length)
    .map(([wid]) => wid));
}

function participantIsEligible(
  participant: { wid: string; isAdmin: boolean; isSuperAdmin: boolean },
  botWid: string | undefined,
  eligibility: MemberOptionEligibility
): boolean {
  if (participant.wid === botWid) {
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

function contactNamesByWid(liveDetails: MemberOptionLiveDetail[]): Map<string, string> {
  const contactNames = new Map<string, string>();
  for (const detail of liveDetails) {
    for (const contact of detail.contacts ?? []) {
      const displayName = readableName(contact.displayName, contact.wid);
      if (contact.wid && displayName && !contactNames.has(contact.wid)) {
        contactNames.set(contact.wid, displayName);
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

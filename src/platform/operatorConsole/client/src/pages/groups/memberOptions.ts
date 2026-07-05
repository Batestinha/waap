export interface MemberOptionControl {
  id: string;
  mutationKind: string;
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
  live: MemberOptionLiveDetail | MemberOptionLiveDetail[] | null | undefined
): WidSelectOption[] {
  const liveDetails = Array.isArray(live) ? live : live ? [live] : [];
  const multiTarget = liveDetails.length > 1;
  const includeContactOnlyRows = control.id.includes('.members.add') ||
    control.id === 'group.messageHistoryOnAdd' ||
    control.id === 'community.childGroups.create';
  const contactNames = contactNamesByWid(liveDetails);
  const rows = new Map<string, WidOptionEntry>();

  for (const detail of liveDetails) {
    const targetName = detail.status?.displayName || detail.status?.chatId;
    for (const participant of detail.participants ?? []) {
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
      if (!includeContactOnlyRows) {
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

export function memberDisplayName(
  participant: { wid: string; displayName?: string | undefined },
  contacts: Array<{ wid: string; displayName?: string | undefined }> | undefined
): string {
  return readableName(participant.displayName, participant.wid) ?? contactNamesByWid([{ contacts }]).get(participant.wid) ?? participant.wid;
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

export interface PendingRequest { wid: string; requestedAt?: string }
export interface PolicyRequest { wid: string; aliases: string[]; status: string; managed: boolean; source: string }
const canonical = (wid: string) => wid.replace(/:\d+@/, '@').replace(/@s\.whatsapp\.net$/, '@c.us');

/** Input is for one exact group. A policy record alone never grants a native action. */
export function joinRequestRows(live: PendingRequest[], policies: PolicyRequest[]) {
  const rows = new Map<string, {wid: string; live: boolean; managed: boolean; labels: string[]}>();
  for (const request of live) rows.set(canonical(request.wid), { wid: request.wid, live: true, managed: false, labels: [] });
  for (const request of policies) {
    const keys = [...new Set([request.wid, ...request.aliases].map(canonical))];
    const matches = keys.filter(key => rows.get(key)?.live);
    // With more than one live alias keep the records separate and withhold ambiguous approvals.
    if (matches.length > 1 && request.managed) for (const match of matches) rows.get(match)!.managed = true;
    const key = matches.length === 1 ? matches[0]! : canonical(request.wid);
    const row = rows.get(key) ?? { wid: request.wid, live: false, managed: false, labels: [] as string[] };
    row.labels.push(request.source + ' · ' + request.status);
    row.managed ||= request.managed;
    rows.set(key, row);
  }
  return [...rows.values()];
}

export function attentionEmpty(status: string, filtered: boolean, active: number, fresh: boolean) {
  if (!fresh) return 'Waiting for an up-to-date result';
  if (filtered) return 'No matching alerts';
  if (status === 'active') return active === 0 ? 'All clear' : 'No actionable alerts in this view';
  return status === 'unread' ? 'No unread notifications' : 'Nothing matches this view';
}

export interface Roster {
  employerBindingId: string;
  workers: { bindingId: string }[];
}
export function rosterIds(crew: Roster) {
  return [crew.employerBindingId, ...crew.workers.map(worker => worker.bindingId)];
}

export function departureImpact(crew: Roster, id: string, name: (id: string) => string) {
  const members = rosterIds(crew);
  const remaining = members.filter(member => member !== id);
  if (!members.includes(id)) return null;
  if (!remaining.length) return {
    action: 'Dissolve crew', detail: 'Removing the only member dissolves this crew. The bot keeps its own settings.'
  };
  const employer = id === crew.employerBindingId;
  return {
    action: employer ? 'Remove and promote' : 'Remove member',
    detail: `${name(remaining[0]!)} ${employer ? 'will become' : 'remains'} the employer. Remaining members: ${remaining.map(name).join(', ')}.`
  };
}

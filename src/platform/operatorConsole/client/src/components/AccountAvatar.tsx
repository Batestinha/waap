import { Avatar } from '#ui';

/** Ant Avatar falls back to the name when the private photo is missing or unreadable. */
export function AccountAvatar(props: { name: string; src?: string | null | undefined; size?: number }) {
  const initials = props.name.trim().split(/\s+/u).map(part => Array.from(part)[0] ?? '').slice(0, 2).join('').toLocaleUpperCase();
  return <Avatar className="operator-account-avatar" size={props.size ?? 38} src={props.src || undefined} alt={`${props.name} WhatsApp profile picture`}>
    {initials || '?'}
  </Avatar>;
}

type Face = { name: string; src?: string | null | undefined };

export function CrewAvatar({ members, size = 22 }: { members: readonly Face[]; size?: number }) {
  return <span aria-hidden="true" className="operator-crew-avatar">
    {members.slice(0, 3).map((member, index) =>
      <AccountAvatar key={index} name={member.name} src={member.src} size={size} />)}
  </span>;
}

export function IdentityLabel({ members, label }: { members: readonly Face[]; label: React.ReactNode }) {
  if (!members.length) return <>{label}</>;
  return <span className="operator-identity-label"><CrewAvatar members={members} size={20} /><span>{label}</span></span>;
}

// Keep plain option labels for search and typeahead.
export function identityRenderers(faces: (value: string) => Face[]) {
  const render = ({ value, label }: { value: string; label: React.ReactNode }) =>
    <IdentityLabel members={faces(value)} label={label} />;
  return { renderOption: render, renderSelection: render };
}

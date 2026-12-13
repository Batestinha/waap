import { Avatar } from '@m3/ui';

/** Ant Avatar falls back to the name when the private photo is missing or unreadable. */
export function AccountAvatar(props: { name: string; src?: string | null | undefined; size?: number }) {
  const initials = props.name.trim().split(/\s+/u).map(part => Array.from(part)[0] ?? '').slice(0, 2).join('').toLocaleUpperCase();
  return <Avatar className="operator-account-avatar" size={props.size ?? 38} src={props.src || undefined} alt={`${props.name} WhatsApp profile picture`}>
    {initials || '?'}
  </Avatar>;
}

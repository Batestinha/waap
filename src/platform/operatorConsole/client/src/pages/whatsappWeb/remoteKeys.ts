/** The parts of a keyboard event that say what a key does. */
export interface KeyPress {
  key: string;
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

/**
 * A key that types its character, which the viewer sends as text: a key without modifiers (Shift aside),
 * or a character that AltGr or Option makes (@ or € on many layouts), which differs from the key's own
 * letter or digit. Ctrl or Cmd with a letter is a shortcut, sent as a key.
 */
export function typedCharacter(event: KeyPress): boolean {
  if ([...event.key].length !== 1 || event.metaKey) return false;
  if (!event.ctrlKey && !event.altKey) return true;
  const own = /^(?:Key|Digit)(.)$/.exec(event.code)?.[1]?.toLowerCase() ?? '';
  return event.altKey && event.key.toLowerCase() !== own;
}

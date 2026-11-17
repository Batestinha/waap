const SPECIAL_KEYS: Record<string, number> = {
  Backspace: 8, Tab: 9, Enter: 13, NumpadEnter: 13, Shift: 16, Control: 17,
  Alt: 18, Pause: 19, CapsLock: 20, Escape: 27, Space: 32, ' ': 32,
  PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38,
  ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46, Meta: 91,
  ShiftLeft: 16, ShiftRight: 16, ControlLeft: 17, ControlRight: 17,
  AltLeft: 18, AltRight: 18, MetaLeft: 91, MetaRight: 92
};

export function whatsAppWebKeyPayload(input: {
  type?: string | undefined; key?: string | undefined; code?: string | undefined;
  text?: string | undefined; modifiers?: number | undefined;
}) {
  const code = input.code ?? input.key ?? '';
  let virtualKey = SPECIAL_KEYS[code] ?? SPECIAL_KEYS[input.key ?? ''];
  if (/^Key[A-Z]$/.test(code)) virtualKey = code.charCodeAt(3);
  else if (/^Digit[0-9]$/.test(code)) virtualKey = code.charCodeAt(5);
  else if (/^Numpad[0-9]$/.test(code)) virtualKey = 96 + Number(code.slice(-1));
  else if (/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(code)) virtualKey = 111 + Number(code.slice(1));
  else if (/^[a-z0-9]$/i.test(code)) virtualKey = code.toUpperCase().charCodeAt(0);
  const type: 'keyDown' | 'keyUp' = input.type === 'up' ? 'keyUp' : 'keyDown';
  // Chromium uses the virtual key for editing and shortcut default actions.
  // Supplying only DOM key/code reports an event but does not perform the edit.
  return {
    type, modifiers: input.modifiers ?? 0,
    ...(input.key !== undefined ? { key: input.key } : {}),
    ...(input.code !== undefined ? { code: input.code } : {}),
    ...(virtualKey !== undefined ? { windowsVirtualKeyCode: virtualKey } : {}),
    ...(type === 'keyDown' && input.text ? { text: input.text } : {})
  };
}

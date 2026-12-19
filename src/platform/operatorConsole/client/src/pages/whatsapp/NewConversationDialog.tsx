import { useEffect, useRef, useState } from 'react';
import { Button, Input, DialogPanel, Segmented } from '#ui';
import { conversationAddress } from './conversationDirectory';

export interface ConversationChoice {
  id: string;
  label: string;
  phone?: string | undefined;
  aliases?: string[] | undefined;
}

export function NewConversationDialog(props: {
  open: boolean;
  choices: ConversationChoice[];
  onSearch: (query: string) => void;
  searching: boolean;
  error: string;
  onClose: () => void;
  onOpen: (id: string) => void;
}) {
  const searchInput = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [number, setNumber] = useState('');
  const [byNumber, setByNumber] = useState(false);
  const value = (byNumber ? number : query).trim();
  const search = value.toLowerCase();
  const digits = /^\+?[\d(). -]+$/.test(search) ? search.replace(/\D/g, '') : '';
  const directoryQuery = byNumber || !props.open ? '' : digits || search;
  const { onSearch } = props;
  useEffect(() => {
    if (directoryQuery.length < 2) { onSearch(''); return; }
    const timer = window.setTimeout(() => onSearch(directoryQuery), 250);
    return () => window.clearTimeout(timer);
  }, [directoryQuery, onSearch]);

  const matches = byNumber ? [] : props.choices.filter(choice =>
    choice.label.toLowerCase().includes(search)
    || [choice.id, ...(choice.aliases ?? [])].some(id => id.toLowerCase().includes(digits || search))
    || (digits && choice.phone?.replace(/\D/g, '').includes(digits))).slice(0, 30);
  const address = conversationAddress(value);
  const target = byNumber ? address : matches.find(choice => choice.id.toLowerCase() === search)?.id || address;
  const submit = () => { if (target) props.onOpen(target); };

  return <DialogPanel className="conversation-dialog new-chat-picker" open={props.open} unmountOnClose initialFocus={searchInput} title="New chat" onDismiss={props.onClose}
    onClosed={() => { setQuery(''); setNumber(''); setByNumber(false); }}
    actions={byNumber || target ? <Button variant="primary" disabled={!target} onClick={submit}>Open chat</Button> : null}>
    <Segmented block aria-label="Choose a recipient" value={byNumber ? 'number' : 'directory'}
      options={[{ value: 'directory', label: 'Chats' }, { value: 'number', label: 'Phone number' }]}
      onChange={mode => {
        setByNumber(mode === 'number');
        if (mode === 'directory') requestAnimationFrame(() => searchInput.current?.focus());
      }} />
    {byNumber ? <>
      <label htmlFor="chat-number">WhatsApp number with country code</label>
      <Input key="number" id="chat-number" autoFocus type="tel" inputMode="tel" autoComplete="off"
        placeholder="+…" value={number} onChange={event => setNumber(event.target.value)} onEnter={submit} />
      {value && !target && <span role="status">Enter 6 to 15 digits, starting with the country code.</span>}
    </> : <>
      <Input key="search" ref={searchInput} aria-label="Search people and groups" placeholder="Name or number"
        value={query} onChange={event => setQuery(event.target.value)} onEnter={submit} />
      {props.error && <span role="alert">{props.error}</span>}
      {matches.length ? <ul aria-label="Matching conversations" className="conversation-suggestions">
        {matches.map(choice => <li key={choice.id}>
          <Button variant="text" fullWidth onClick={() => props.onOpen(choice.id)}>
            <span>{choice.label}{choice.phone && choice.phone !== choice.label && <small>{choice.phone}</small>}</span>
          </Button>
        </li>)}
      </ul> : <span role="status">{props.searching ? 'Searching…' : 'No matches. Try another name or a phone number.'}</span>}
    </>}
  </DialogPanel>;
}

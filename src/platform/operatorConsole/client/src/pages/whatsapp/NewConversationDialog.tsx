import { useState } from 'react';
import { Button, Input, Modal } from '@m3/ui';

interface ConversationChoice {
  id: string;
  label: string;
}

export function NewConversationDialog(props: {
  open: boolean;
  choices: ConversationChoice[];
  onClose: () => void;
  onOpen: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<ConversationChoice>();
  const value = query.trim();
  const search = value.toLowerCase();
  const matches = !selected && search ? props.choices.filter(choice =>
    choice.label.toLowerCase().includes(search) || choice.id.toLowerCase().includes(search)).slice(0, 8) : [];
  const phone = /^[+()0-9 .-]+$/.test(value) ? value.replace(/\D/g, '') : '';
  const address = selected?.id ?? props.choices.find(choice => choice.id.toLowerCase() === search)?.id
    ?? (/^[^\s@]+@(s\.whatsapp\.net|c\.us|lid)$/.test(value) ? value : '');
  const target = address || (phone ? `${phone}@s.whatsapp.net` : '');
  const open = () => { if (target) props.onOpen(target); };

  return <Modal className="conversation-dialog" open={props.open} destroyOnHidden title="New conversation" onCancel={props.onClose}
    afterClose={() => { setQuery(''); setSelected(undefined); }}
    onOk={open} okText="Open chat" okButtonProps={{ disabled: !target }}>
    <p>Suggestions cover loaded chats only. Enter a full WhatsApp number to start a new chat.</p>
    <Input autoFocus aria-label="Contact, group or WhatsApp number"
      placeholder="Search people and groups, or enter a WhatsApp number"
      value={query} onChange={event => { setSelected(undefined); setQuery(event.target.value); }}
      onPressEnter={open} />
    {matches.length > 0 && <ul aria-label="Matching conversations" className="conversation-suggestions">
      {matches.map(choice => <li key={choice.id}>
        <Button type="text" block onClick={() => { setSelected(choice); setQuery(choice.label); }}>{choice.label}</Button>
      </li>)}
    </ul>}
  </Modal>;
}

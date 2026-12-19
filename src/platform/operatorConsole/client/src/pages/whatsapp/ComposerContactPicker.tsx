import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, DialogPanel, Input, LoadingIndicator, Tag } from '#ui';
import { Check, Plus } from '#ui/icons';
import { api, withQueryParams } from '../../api/client';
import {
  contactPhone, contactsForSharing, maxSharedContacts, searchShareableContacts, toggleSharedContact,
  type AddressBookContact, type ShareableContact,
} from './contactCards';

const rowHeight = 52;
const overscan = 3;

export function ComposerContactPicker({ runtimeBindingId, pt, initial, onDismiss, onPreview }: {
  runtimeBindingId: string; pt: boolean; initial: ShareableContact[];
  onDismiss(): void; onPreview(contacts: ShareableContact[]): void;
}) {
  const [selected, setSelected] = useState(initial);
  const [query, setQuery] = useState('');
  const [contacts, setContacts] = useState<ShareableContact[]>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [manual, setManual] = useState(false);
  const [name, setName] = useState('');
  const [number, setNumber] = useState('');
  const [viewport, setViewport] = useState({ top: 0, height: 0 });
  const [focusRow, setFocusRow] = useState<number>();
  const scroll = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    void api<{ rows: AddressBookContact[] }>(withQueryParams('/api/v1/whatsapp/contacts', { runtimeBindingId }),
      { signal: controller.signal }).then(({ rows }) => {
      if (!controller.signal.aborted) setContacts(contactsForSharing(rows));
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [runtimeBindingId, attempt]);
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node) return;
    const update = () => setViewport({ top: node.scrollTop, height: node.clientHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const matches = useMemo(() => searchShareableContacts(contacts ?? [], query), [contacts, query]);
  const first = Math.max(0, Math.floor(viewport.top / rowHeight) - overscan);
  const last = Math.ceil((viewport.top + viewport.height) / rowHeight) + overscan;
  const selectedIds = new Set(selected.map(contact => contact.id));
  const full = selected.length >= maxSharedContacts;
  const phone = contactPhone(number);
  const addManual = () => {
    if (!phone || !name.trim() || full || selectedIds.has(phone)) return;
    setSelected(current => toggleSharedContact(current, { id: phone, phone, name: name.trim() }));
    setName('');
    setNumber('');
    setManual(false);
    search.current?.focus();
  };
  const enabled = (contact: ShareableContact) => Boolean(contact.phone && (!full || selectedIds.has(contact.id)));
  function moveFocus(from: number, step: number) {
    const node = scroll.current;
    if (!node) return;
    for (let index = from + step; index >= 0 && index < matches.length; index += step) {
      if (!enabled(matches[index]!)) continue;
      const top = index * rowHeight;
      if (top < node.scrollTop) node.scrollTop = top;
      else if (top + rowHeight > node.scrollTop + node.clientHeight) node.scrollTop = top + rowHeight - node.clientHeight;
      setViewport({ top: node.scrollTop, height: node.clientHeight });
      setFocusRow(index);
      return;
    }
    if (step < 0) search.current?.focus();
  }
  useLayoutEffect(() => {
    if (focusRow === undefined) return;
    scroll.current?.querySelector<HTMLButtonElement>(`[data-contact-row="${focusRow}"]`)?.focus();
    setFocusRow(undefined);
  }, [focusRow]);

  return <DialogPanel open unmountOnClose title={pt ? 'Partilhar contactos' : 'Share contacts'}
    className="composer-contact-dialog" width={460} onDismiss={onDismiss} actions={<>
      <Button onClick={onDismiss}>{pt ? 'Cancelar' : 'Cancel'}</Button>
      <Button variant="primary" disabled={!selected.length} onClick={() => onPreview(selected)}>
        {pt ? 'Pré-visualizar' : 'Preview'}{selected.length ? ` (${selected.length})` : ''}
      </Button>
    </>}>
    <div className="composer-contact-picker">
      <Input ref={search} autoFocus aria-label={pt ? 'Pesquisar contactos' : 'Search contacts'}
        placeholder={pt ? 'Nome ou número' : 'Name or number'} value={query} onChange={event => {
          setQuery(event.target.value);
          if (scroll.current) scroll.current.scrollTop = 0;
          setViewport(value => ({ ...value, top: 0 }));
        }} onKeyDown={event => {
          if (event.key === 'ArrowDown' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            moveFocus(-1, 1);
          }
        }}/>
      {selected.length > 0 && <div className="composer-contact-chips" aria-label={pt ? 'Contactos selecionados' : 'Selected contacts'}>
        {selected.map(contact => <Tag key={contact.id} closable onClose={() => setSelected(current => toggleSharedContact(current, contact))}>
          {contact.name}
        </Tag>)}
      </div>}
      {full && <small role="status">{pt ? 'Podes partilhar até 20 contactos.' : 'You can share up to 20 contacts.'}</small>}
      {failed ? <Alert tone="error" title={pt ? 'Não foi possível carregar os contactos.' : 'Could not load contacts.'}
        action={<Button onClick={() => { setFailed(false); setAttempt(value => value + 1); }}>{pt ? 'Tentar novamente' : 'Retry'}</Button>}/>
        : contacts ? !matches.length && <small role="status">{pt ? 'Nenhum contacto encontrado' : 'No matching contacts'}</small>
          : <LoadingIndicator/>}
      <div ref={scroll} className="composer-contact-scroll" onScroll={event => {
        setViewport({ top: event.currentTarget.scrollTop, height: event.currentTarget.clientHeight });
      }}>
        <div style={{ height: matches.length * rowHeight, paddingTop: first * rowHeight }}>
          {matches.slice(first, last).map((contact, offset) => {
            const index = first + offset;
            return <Button key={contact.id} variant="text" className="composer-contact-row"
              style={{ height: rowHeight }} data-contact-row={index} aria-pressed={selectedIds.has(contact.id)}
              disabled={!enabled(contact)} onClick={() => setSelected(current => toggleSharedContact(current, contact))}
              onKeyDown={event => {
                if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                event.preventDefault();
                moveFocus(index, event.key === 'ArrowUp' ? -1 : 1);
              }}>
              <span className="composer-contact-avatar" aria-hidden>{contact.name.split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join('').toUpperCase()}</span>
              <span className="composer-contact-name"><strong>{contact.name}</strong>
                <small>{contact.phone ? '+' + contact.phone : pt ? 'Número indisponível' : 'Phone number unavailable'}</small>
              </span>
              {selectedIds.has(contact.id) && <Check size={18}/>}
            </Button>;
          })}
        </div>
      </div>
      {manual ? <div className="composer-contact-manual">
        <Input autoFocus maxLength={512} aria-label={pt ? 'Nome do contacto' : 'Contact name'}
          placeholder={pt ? 'Nome' : 'Name'} value={name} onChange={event => setName(event.target.value)}/>
        <Input type="tel" maxLength={40} aria-label={pt ? 'Número do contacto' : 'Contact number'}
          placeholder={pt ? 'Número com indicativo' : 'Number with country code'} value={number}
          onChange={event => setNumber(event.target.value)}/>
        <Button size="small" disabled={!phone || !name.trim() || full || selectedIds.has(phone)} onClick={addManual}>
          {pt ? 'Adicionar contacto' : 'Add contact'}
        </Button>
      </div> : <Button size="small" variant="text" icon={<Plus size={16}/>} disabled={full} onClick={() => setManual(true)}>
        {pt ? 'Introduzir um número' : 'Enter a number'}
      </Button>}
    </div>
  </DialogPanel>;
}

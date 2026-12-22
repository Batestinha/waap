import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Avatar, Button, Checkbox, Empty, Popover, SearchField, Sheet, SheetClose, SheetContent, SheetTitle } from '#ui';
import { Check, ChevronDown, Plus, X } from '#ui/icons';
import type { UnitMenu, UnitSummary } from '../../../unitInbox';
import { useOptionalPageData } from '../app/hooks';
import { useAccountContext } from '../app/AccountContext';
import { withQueryParams } from '../api/client';
import { useIsPhone } from '../components/modern';
import { SymbolicIcon } from '../components/SymbolicIcon';

export const UnitContext = createContext<ReturnType<typeof useUnitMenu> | null>(null);
export const useSelectedUnit = () => useContext(UnitContext);
const labels: Record<string, string> = { BOT: 'Bot', COMMUNITY: 'Community', GROUP: 'Group', PERSONAL: 'Personal',
  SERVICE: 'Service', SHARED: 'Shared', UNASSIGNED: 'Chats without a unit' };

export function useUnitMenu(page: string, refresh: () => void) {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const { remember } = useAccountContext();
  const inbox = page === 'chat-archive';
  const enabled = inbox || page === 'scopes';
  const selected = params.get('unitId') || params.get('unit') || (params.get('view') === 'unassigned' ? 'unassigned' : '');
  const legacy = inbox && !selected && params.get('chatId');
  const menu = useOptionalPageData<UnitMenu>(enabled ? withQueryParams('/api/v1/operator-console/units', {
    selected: selected || undefined, chatId: legacy || undefined, binding: legacy ? params.get('as') : undefined
  }) : null, 0, refresh);
  const ambiguous = Boolean(legacy && menu.data && menu.data.matches.length > 1);
  const active = menu.data?.units.find(u => u.id === selected);
  const last = useRef('');
  useEffect(() => {
    if (!active) { last.current = ''; return; }
    if (active.id === last.current) return;
    last.current = active.id;
    remember('unit', active.id);
  }, [active, remember]);
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (!timer) timer = setTimeout(() => { timer = undefined; if (!document.hidden) menu.reload(); }, 3000);
    };
    window.addEventListener('waap:directory-changed', menu.reload);
    window.addEventListener('waap:chat-activity', schedule);
    window.addEventListener('focus', menu.reload);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('waap:directory-changed', menu.reload);
      window.removeEventListener('waap:chat-activity', schedule);
      window.removeEventListener('focus', menu.reload);
    };
  }, [enabled, menu.reload]);
  useEffect(() => {
    if (!menu.data || ambiguous || !enabled) return;
    const id = menu.data.selected;
    if (inbox && params.get('scopeTab') === 'language') {
      navigate(withQueryParams('/units/manage', { unitId: id && id !== 'unassigned' ? id : undefined, tab: 'profiles',
        scopeTab: 'language', profileId: params.get('profileId') }), { replace: true });
    } else if (inbox && !active) {
      if (!id) { navigate('/units/manage', { replace: true }); return; }
      const next = new URLSearchParams(selected ? '' : params);
      next.set('unitId', id);
      setParams(next, { replace: true });
    } else if (!inbox && !selected && !params.has('profileId') && params.get('tab') === 'work' && id) {
      setParams({ unitId: id, tab: 'work' }, { replace: true });
    }
  }, [enabled, active, ambiguous, inbox, menu.data, navigate, params, selected, setParams]);
  const choose = (id: string) => {
    if (ambiguous) {
      const next = new URLSearchParams(params);
      next.set('unitId', id);
      setParams(next, { replace: true });
    } else setParams(inbox ? { unitId: id, inbox: 'list' } : id === 'unassigned' ? { view: 'unassigned' } : { unitId: id });
  };
  return { ...menu, active, ambiguous, choose };
}

function UnitRows({ units, choose, active }: { units: UnitSummary[]; choose: (id: string) => void; active: string }) {
  return <div className="context-picker-list">
    {units.map(u => <button key={u.id} type="button" className="context-choice" aria-pressed={u.id === active}
      onClick={() => choose(u.id)}>
      {u.avatar ? <Avatar src={u.avatar} size={28} alt="" /> : <SymbolicIcon name={u.kind === 'PERSONAL' ? 'people' : u.kind === 'BOT' ? 'bot' : u.kind === 'UNASSIGNED' ? 'messages' :
        u.kind === 'GROUP' ? 'groups' : 'units'} size={20} />}
      <span className="switch-copy"><strong>{u.name}</strong><small>{[labels[u.kind], u.owner].filter(Boolean).join(' · ')}</small></span>
      {u.unread > 0 && <span className="unit-count" aria-label={u.unread + ' unread chats'}>{u.unread}</span>}
      {u.id === active && <Check size={16} aria-hidden="true" />}
    </button>)}
    {!units.length && <Empty compact description="No matching units" />}
  </div>;
}

export function UnitPicker({ menu }: { menu: ReturnType<typeof useUnitMenu> }) {
  const phone = useIsPhone();
  const navigate = useNavigate();
  const trigger = useRef<HTMLButtonElement>(null);
  const [query, search] = useState('');
  const [unread, filter] = useState(false);
  const [open, toggle] = useState(false);
  const change = (value: boolean) => {
    toggle(value);
    if (value) menu.reload();
    else { search(''); filter(false); }
  };
  const title = 'Switch Management Unit';
  const current = menu.active;
  const elsewhere = menu.data?.elsewhere ?? 0;
  const label = current?.name || 'All Management Units';
  const button = <button type="button" ref={trigger} className="operator-context-switcher" aria-haspopup="dialog"
    aria-expanded={open} aria-label={title + ', ' + label + (elsewhere ? ', ' + elsewhere + ' unread elsewhere' : '')}
    onClick={() => { if (phone) change(true); }}>
    {current?.avatar ? <Avatar src={current.avatar} size={24} alt="" /> : <SymbolicIcon name="units" size={20} />}
    <span className="switch-copy"><strong>{label}</strong>{current && <small>{current.owner || labels[current.kind]}</small>}</span>
    {elsewhere > 0 && <span className="unit-count" title={elsewhere + ' unread chats elsewhere'}>{elsewhere}</span>}
    <ChevronDown size={16} aria-hidden="true" />
  </button>;
  const needle = query.trim().toLocaleLowerCase();
  const rows = (menu.data?.units ?? []).filter(u => (!unread || u.unread > 0) &&
    [u.name, u.id, u.owner, labels[u.kind], ...u.members ?? [], ...u.bindings].some(s => s?.toLocaleLowerCase().includes(needle)));
  const panel = <div className="context-picker-panel" onKeyDown={e => {
    if (!['ArrowDown','ArrowUp'].includes(e.key)) return;
    const choices = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('.context-choice')];
    if (!choices.length) return;
    e.preventDefault();
    const i = choices.indexOf(e.target as HTMLButtonElement);
    choices[(e.key === 'ArrowDown' ? i + 1 : i <= 0 ? choices.length - 1 : i - 1) % choices.length]?.focus();
  }}>
    <SearchField autoFocus={!phone} allowClear aria-label="Find a management unit" placeholder="Find a unit or owner"
      value={query} onChange={e => search(e.target.value)} />
    <Checkbox checked={unread} onChange={e => filter(e.target.checked)}>Unread only</Checkbox>
    <UnitRows units={rows} active={current?.id ?? ''} choose={id => { menu.choose(id); change(false); }} />
    <Button onClick={() => { change(false); navigate('/units/manage'); }}>All Management Units</Button>
    <Button icon={<Plus size={16} />} onClick={() => { change(false); navigate('/units/manage?create=1'); }}>Create Management Unit…</Button>
  </div>;
  if (phone) return <>{button}<Sheet open={open} onOpenChange={change}>
    <SheetContent className="context-sheet" finalFocus={trigger}>
      <div className="context-sheet-heading"><SheetTitle>{title}</SheetTitle>
        <SheetClose aria-label="Close selector"><X size={18} /></SheetClose></div>{panel}
    </SheetContent>
  </Sheet></>;
  return <Popover open={open} onOpenChange={change} trigger="click" placement="bottomRight"
    title={title} content={panel} overlayClassName="context-picker-popover">{button}</Popover>;
}

export function UnitMatches({ menu }: { menu: ReturnType<typeof useUnitMenu> }) {
  return <div className="m-page m-page-narrow"><h2>Choose a management unit for this conversation</h2>
    <UnitRows units={menu.data?.units.filter(u => menu.data?.matches.includes(u.id)) ?? []} active="" choose={menu.choose} /></div>;
}

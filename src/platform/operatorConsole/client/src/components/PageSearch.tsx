import { useState, type ReactNode } from 'react';
import { DirectorySearch, DirectorySearchButton, ListSearch, useSkin } from '@m3/ui';
import { createPortal } from 'react-dom';
import { usePageCommands, type PageCommandGroups } from '../layout/PageCommands';
import { useHeaderSlot } from '../layout/HeaderSlots';

export function PageChrome({ actions, controls, commands = {} }: { actions?: ReactNode; controls?: ReactNode; commands?: PageCommandGroups }) {
  usePageCommands(commands);
  const toolbar = useHeaderSlot('chrome');
  const panel = useHeaderSlot('filters');
  return <>{toolbar ? createPortal(actions, toolbar) : actions}{panel ? createPortal(controls, panel) : controls}</>;
}

export function PageSearch({ query, onQuery, label, actionLabel, actions, controls, commands }: {
  query: string; onQuery: (query: string) => void; label: string;
  actionLabel?: string | undefined;
  actions?: ReactNode; controls?: ReactNode; commands?: PageCommandGroups | undefined;
}) {
  const toolbar = useHeaderSlot('chrome');
  const desktopSearch = useHeaderSlot('search');
  const { skin } = useSkin();
  const [search, setSearch] = useState(false);
  const closeSearch = () => {
    setSearch(false);
    if (query) onQuery('');
    requestAnimationFrame(() => toolbar?.querySelector<HTMLButtonElement>('[data-ui="directory-search-trigger"]')?.focus());
  };
  const top = <><DirectorySearchButton open={search} onClick={() => search ? closeSearch() : setSearch(true)} label={actionLabel} />{actions}</>;
  const below = <>{search && <DirectorySearch value={query} onChange={onQuery} label={label} onClose={closeSearch} />}{controls}</>;
  if (desktopSearch) return <>
    {createPortal(<ListSearch value={query} onChange={event => onQuery(event.target.value)}
      aria-label={label} placeholder={skin === 'breeze' ? 'Search…' : label} />, desktopSearch)}
    <PageChrome actions={actions} controls={controls} commands={commands ?? {}} />
  </>;
  return <PageChrome actions={top} controls={below} commands={commands ?? {}} />;
}

import { useState, type ReactNode } from 'react';
import { AdwaitaSearchBar, DirectorySearch, DirectorySearchButton, ListSearch, useSkin } from '@m3/ui';
import { createPortal } from 'react-dom';
import { useHeaderSlot } from '../layout/HeaderSlots';

export function PageChrome({ actions, controls }: { actions?: ReactNode; controls?: ReactNode }) {
  const toolbar = useHeaderSlot('chrome');
  const panel = useHeaderSlot('filters');
  return <>{toolbar ? createPortal(actions, toolbar) : actions}{panel ? createPortal(controls, panel) : controls}</>;
}

export function PageSearch({ query, onQuery, label, actionLabel, actions, controls }: {
  query: string; onQuery: (query: string) => void; label: string;
  actionLabel?: string | undefined;
  actions?: ReactNode; controls?: ReactNode | undefined;
}) {
  const toolbar = useHeaderSlot('chrome');
  const searchAction = useHeaderSlot('searchAction');
  const desktopSearch = useHeaderSlot('search');
  const { skin } = useSkin();
  const [search, setSearch] = useState(false);
  const closeSearch = () => {
    setSearch(false);
    if (query) onQuery('');
    requestAnimationFrame(() => (searchAction ?? toolbar)?.querySelector<HTMLButtonElement>('[data-ui="directory-search-trigger"]')?.focus());
  };
  const searchVisible = search || skin === 'adwaita' && Boolean(query);
  const trigger = <DirectorySearchButton open={searchVisible} onClick={() => searchVisible ? closeSearch() : setSearch(true)} label={actionLabel} />;
  const searchField = searchVisible && <DirectorySearch value={query} onChange={onQuery} label={label} onClose={closeSearch} />;
  const below = <>{skin === 'adwaita' && searchField ? <AdwaitaSearchBar>{searchField}</AdwaitaSearchBar> : searchField}{controls}</>;
  if (desktopSearch && skin !== 'adwaita') return <>
    {createPortal(<ListSearch value={query} onChange={event => onQuery(event.target.value)}
      aria-label={label} placeholder={skin === 'breeze' ? 'Search…' : label} />, desktopSearch)}
    <PageChrome actions={actions} controls={controls} />
  </>;
  if (searchAction) return <>
    {createPortal(trigger, searchAction)}
    <PageChrome actions={actions} controls={below} />
  </>;
  return <PageChrome actions={<>{trigger}{actions}</>} controls={below} />;
}

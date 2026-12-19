import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, Input } from '#ui';
import { Flag, Utensils } from 'lucide-react';
import { Clock, MapPin, Package, Shapes, Smile, Sprout, Star, Users } from '../../../components/ActionSymbols';
import { emojiGroups, loadEmojiCatalog, readEmojiTone, readRecentEmoji, rememberEmoji, rememberEmojiTone, tonedEmoji, type EmojiCatalog, type EmojiEntry } from './emojiCatalog';
import { emojiGridKey, moveEmoji, type EmojiPosition } from './emojiPickerKeys';

const categories = [
  [Clock, 'Recent', 'Recentes'],
  [Smile, 'Smileys', 'Caras'],
  [Users, 'People', 'Pessoas'],
  [Sprout, 'Nature', 'Natureza'],
  [Utensils, 'Food', 'Comida'],
  [MapPin, 'Travel', 'Viagens'],
  [Star, 'Activities', 'Atividades'],
  [Package, 'Objects', 'Objetos'],
  [Shapes, 'Symbols', 'Símbolos'],
  [Flag, 'Flags', 'Bandeiras'],
] as const;
const tones = [
  ['✋', 'Default', 'Predefinido'], ['✋🏻', 'Light', 'Claro'], ['✋🏼', 'Medium light', 'Médio-claro'],
  ['✋🏽', 'Medium', 'Médio'], ['✋🏾', 'Medium dark', 'Médio-escuro'], ['✋🏿', 'Dark', 'Escuro'],
] as const;

const ROW_HEIGHT = 44;
const HEADING_HEIGHT = 28;
const OVERSCAN = 2 * ROW_HEIGHT;

interface EmojiPickerProps {
  onPick(emoji: string, options: { keyboard: boolean; trusted: boolean }): void;
  onClose(): void;
  disabled?: boolean;
}

export function EmojiPicker({ onPick, onClose, disabled }: EmojiPickerProps) {
  const pt = navigator.language.startsWith('pt');
  const [catalog, setCatalog] = useState<EmojiCatalog>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const [recents] = useState(readRecentEmoji);
  const [tone, setTone] = useState(readEmojiTone);
  const [showTones, setShowTones] = useState(false);
  const [position, setPosition] = useState<EmojiPosition>({ section: 0, index: 0 });
  const [viewport, setViewport] = useState({ top: 0, width: 280, height: 240 });
  const scroll = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const toneButton = useRef<HTMLButtonElement>(null);
  const toneChoices = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<EmojiPosition | null>(null);
  const searching = Boolean(query.trim());
  const columns = Math.max(1, Math.floor(viewport.width / ROW_HEIGHT));
  const sections = useMemo(() => {
    if (!catalog) return [];
    if (searching) return [{ category: -1, entries: catalog.search(query) }];
    return [
      { category: 0, entries: recents.flatMap(emoji => {
        const entry = catalog.byEmoji.get(emoji);
        return entry ? [entry] : [];
      }) },
      ...emojiGroups.map((group, index) => ({ category: index + 1, entries: catalog.groups[group] })),
    ].filter(section => section.entries.length);
  }, [catalog, query, recents, searching]);
  let totalHeight = 0;
  const layout = sections.map(section => {
    const top = totalHeight;
    const heading = section.category < 0 ? 0 : HEADING_HEIGHT;
    const rows = Math.ceil(section.entries.length / columns);
    totalHeight += heading + rows * ROW_HEIGHT;
    return { ...section, top, heading, rows };
  });

  useEffect(() => {
    let active = true;
    void loadEmojiCatalog().then(data => { if (active) setCatalog(data); }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [attempt]);
  useLayoutEffect(() => { search.current?.focus(); }, []);
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node) return;
    const update = () => setViewport({ top: node.scrollTop, width: node.clientWidth, height: node.clientHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    const button = scroll.current?.querySelector<HTMLButtonElement>(`[data-emoji-section="${target.section}"][data-emoji-index="${target.index}"]`);
    if (button) {
      pendingFocus.current = null;
      button.focus({ preventScroll: true });
    }
  });
  useLayoutEffect(() => {
    if (showTones) toneChoices.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
  }, [showTones]);

  function updateQuery(value: string) {
    setQuery(value);
    setPosition({ section: 0, index: 0 });
    if (scroll.current) scroll.current.scrollTop = 0;
    setViewport(current => ({ ...current, top: 0 }));
  }

  function focusEmoji(target: EmojiPosition) {
    const section = layout[target.section];
    const node = scroll.current;
    if (!node || !section?.entries[target.index]) return;
    const top = section.top + section.heading + Math.floor(target.index / columns) * ROW_HEIGHT;
    if (top < node.scrollTop + section.heading) node.scrollTop = top - section.heading;
    else if (top + ROW_HEIGHT > node.scrollTop + node.clientHeight) node.scrollTop = top + ROW_HEIGHT - node.clientHeight;
    pendingFocus.current = target;
    setPosition(target);
    setViewport(current => ({ ...current, top: node.scrollTop }));
  }

  function pick(entry: EmojiEntry, keyboard: boolean, trusted: boolean) {
    if (disabled) return;
    rememberEmoji(entry);
    onPick(tonedEmoji(entry, tone), { keyboard, trusted });
  }

  const visibleSection = Math.max(0, layout.reduce((active, section, index) => section.top <= viewport.top + 1 ? index : active, 0));
  const activeCategory = layout[visibleSection]?.category;
  const focusedSection = layout[position.section];
  const focusedRow = focusedSection
    ? focusedSection.top + focusedSection.heading + Math.floor(position.index / columns) * ROW_HEIGHT : -ROW_HEIGHT;
  const firstSection = layout[visibleSection];
  const firstRow = firstSection ? Math.max(0, Math.floor((viewport.top - firstSection.top - firstSection.heading) / ROW_HEIGHT)) : 0;
  const tabStop = focusedRow + ROW_HEIGHT > viewport.top && focusedRow < viewport.top + viewport.height
    ? position : { section: visibleSection, index: firstRow * columns };

  return <div className="emoji-picker" onKeyDown={event => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    if (showTones) {
      setShowTones(false);
      toneButton.current?.focus();
    } else onClose();
  }}>
    <div className="emoji-picker-search">
      <Input ref={search} value={query} aria-label={pt ? 'Pesquisar emojis' : 'Search emoji'}
        placeholder={pt ? 'Pesquisar emojis' : 'Search emoji'} onChange={event => updateQuery(event.target.value)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'ArrowDown' && sections.length) {
            event.preventDefault();
            focusEmoji({ section: 0, index: 0 });
          } else if (event.key === 'Enter' && searching && sections[0]?.entries[0]) {
            event.preventDefault();
            pick(sections[0].entries[0], true, event.nativeEvent.isTrusted);
          }
        }}/>
      <Button ref={toneButton} variant="text" aria-label={pt ? 'Tom de pele' : 'Skin tone'} aria-expanded={showTones}
        onClick={() => setShowTones(!showTones)}>{tones[tone]?.[0]}</Button>
    </div>
    {showTones && <div ref={toneChoices} className="emoji-picker-tones" role="group" aria-label={pt ? 'Tons de pele' : 'Skin tones'}>
      {tones.map(([sample, en, label], index) => <Button key={sample} variant={tone === index ? 'primary' : 'text'}
        aria-label={pt ? label : en} title={pt ? label : en} aria-pressed={tone === index} onClick={() => {
          rememberEmojiTone(index);
          setTone(index);
          setShowTones(false);
          toneButton.current?.focus();
        }}>{sample}</Button>)}
    </div>}
    {!searching && catalog && <nav className="emoji-picker-categories" aria-label={pt ? 'Categorias de emojis' : 'Emoji categories'}>
      {categories.map(([Icon, en, label], category) => {
        const index = layout.findIndex(section => section.category === category);
        if (index < 0) return null;
        return <Button key={en} variant="text" icon={<Icon size={17}/>} aria-label={pt ? label : en} title={pt ? label : en}
          aria-current={activeCategory === category ? 'true' : undefined} onClick={() => {
            const node = scroll.current;
            if (!node) return;
            node.scrollTop = layout[index]!.top;
            setViewport(current => ({ ...current, top: node.scrollTop }));
            setPosition({ section: index, index: 0 });
          }}/>;
      })}
    </nav>}
    {failed && <div className="emoji-picker-status" role="status">
      <span>{pt ? 'Não foi possível carregar os emojis.' : 'Could not load emoji.'}</span>
      <Button size="small" onClick={() => { setFailed(false); setAttempt(value => value + 1); search.current?.focus(); }}>
        {pt ? 'Tentar novamente' : 'Retry'}
      </Button>
    </div>}
    {!failed && !catalog && <div className="emoji-picker-status" role="status">{pt ? 'A carregar emojis…' : 'Loading emoji…'}</div>}
    {catalog && !sections.length && <div className="emoji-picker-status" role="status">{pt ? 'Nenhum emoji encontrado' : 'No matching emoji'}</div>}
    <div ref={scroll} className="emoji-picker-scroll" onScroll={event => {
      const top = event.currentTarget.scrollTop;
      setViewport(current => current.top === top ? current : { ...current, top });
    }}>
      {layout.map(({ category, entries, heading, rows, top }, section) => {
        const first = Math.min(rows, Math.max(0, Math.floor((viewport.top - OVERSCAN - top - heading) / ROW_HEIGHT)));
        const last = Math.min(rows, Math.max(first, Math.ceil((viewport.top + viewport.height + OVERSCAN - top - heading) / ROW_HEIGHT)));
        const visible = entries.slice(first * columns, last * columns);
        const label = category < 0 ? undefined : categories[category]?.[pt ? 2 : 1];
        return <section key={category} aria-label={label} style={{ height: heading + rows * ROW_HEIGHT }}>
          {label && <h3 style={{ height: heading }}>{label}</h3>}
          <div className="composer-emoji-grid" style={{
            gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gridAutoRows: ROW_HEIGHT,
            paddingTop: first * ROW_HEIGHT,
          }}>
            {visible.map((entry, offset) => {
              const index = first * columns + offset;
              const emoji = tonedEmoji(entry, tone);
              return <Button key={entry[0]} variant="text" className="emoji-picker-choice" disabled={Boolean(disabled)}
                data-emoji-section={section} data-emoji-index={index} aria-label={`Insert ${emoji}`} title={entry[pt ? 2 : 1]}
                tabIndex={tabStop.section === section && Math.min(entries.length - 1, tabStop.index) === index ? 0 : -1}
                onFocus={() => setPosition({ section, index })}
                onClick={event => pick(entry, event.detail === 0, event.nativeEvent.isTrusted)}
                onKeyDown={event => emojiGridKey({ key: event.key, ctrlKey: event.ctrlKey, altKey: event.altKey, metaKey: event.metaKey,
                  isComposing: event.nativeEvent.isComposing, preventDefault: () => event.preventDefault(),
                  stopPropagation: () => event.stopPropagation() }, {
                  move: key => focusEmoji(moveEmoji(sections.map(value => value.entries.length), { section, index }, key, columns)),
                  choose: () => pick(entry, true, event.nativeEvent.isTrusted),
                  search: key => { updateQuery(query + key); search.current?.focus(); },
                  close: onClose,
                })}>{emoji}</Button>;
            })}
          </div>
        </section>;
      })}
    </div>
  </div>;
}

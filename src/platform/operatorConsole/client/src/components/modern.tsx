import { Link } from 'react-router-dom';
import type { ReactElement, ReactNode, Ref } from 'react';
import { useEffect, useState } from 'react';
import { AdwaitaStatusPage, Badge, Button, Dropdown, Input, ListDetail, SkinLabel, Tooltip, Typography, useSkin } from '@m3/ui';
import { ArrowLeft, ChevronDown, ChevronRight, Ellipsis, Search, SlidersHorizontal } from 'lucide-react';

/**
 * Shared building blocks for console pages, written down from the 11-06 redesign:
 * list + detail like Chats, one-row detail headers with panel tabs, settings sections,
 * plain status words and technical identifiers kept behind a disclosure.
 */

export type Tone = 'ok' | 'warning' | 'critical' | 'info' | 'neutral';

const PHONE_QUERY = '(max-width: 760px)';

/** True at the console's phone breakpoint (one pane, icon-only tabs). */
export function useIsPhone(): boolean {
  const [phone, setPhone] = useState(() => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(PHONE_QUERY).matches);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const media = window.matchMedia(PHONE_QUERY);
    const update = () => setPhone(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return phone;
}

export function StatusLabel(props: { tone: Tone; children: ReactNode; title?: string | undefined }): ReactElement {
  return <span className={`m-status m-status-${props.tone}`} title={props.title}><span className="m-status-dot" aria-hidden />{props.children}</span>;
}

export function Toolbar(props: { start?: ReactNode; end?: ReactNode; className?: string | undefined }): ReactElement {
  return <div className={['m-toolbar', props.className].filter(Boolean).join(' ')}>
    <div className="m-toolbar-start">{props.start}</div>
    {props.end ? <div className="m-toolbar-end">{props.end}</div> : null}
  </div>;
}

export function Section(props: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string | undefined;
  id?: string | undefined;
  flush?: boolean | undefined;
}): ReactElement {
  return <section id={props.id} className={['m-section', props.flush ? 'm-section-flush' : '', props.className].filter(Boolean).join(' ')}>
    {props.title || props.description || props.actions ? <header className="m-section-header">
      <div className="m-section-heading">
        {props.title ? <h3 className="m-section-title"><SkinLabel>{props.title}</SkinLabel></h3> : null}
        {props.description ? <p className="m-section-description">{props.description}</p> : null}
      </div>
      {props.actions ? <div className="m-section-actions">{props.actions}</div> : null}
    </header> : null}
    {props.children}
  </section>;
}

export function EntityRow(props: {
  linkRef?: Ref<HTMLAnchorElement>;
  to?: string | undefined;
  leading?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  meta?: ReactNode;
  trailing?: ReactNode;
  selected?: boolean | undefined;
  tone?: Tone | undefined;
  onClick?: (() => void) | undefined;
  className?: string | undefined;
  ariaLabel?: string | undefined;
}): ReactElement {
  const className = ['m-row', props.selected ? 'selected' : '', props.tone ? `m-row-${props.tone}` : '', props.onClick || props.to ? 'm-row-button' : '', props.className].filter(Boolean).join(' ');
  const body = <>
    {props.leading ? <span className="m-row-leading">{props.leading}</span> : null}
    <span className="m-row-copy">
      <span className="m-row-heading"><strong>{props.title}</strong>{props.meta ? <span className="m-row-meta">{props.meta}</span> : null}</span>
      {props.subtitle ? <span className="m-row-subtitle">{props.subtitle}</span> : null}
    </span>
  </>;
  if (props.onClick || props.to) {
    return <div className={className}>
      {props.to ? <Link ref={props.linkRef} to={props.to} className="m-row-main" data-roving-item aria-label={props.ariaLabel} aria-current={props.selected ? 'page' : undefined} data-workspace-directory-selection={props.selected || undefined}>{body}</Link> :
      <button type="button" className="m-row-main" data-roving-item onClick={props.onClick} aria-label={props.ariaLabel} aria-current={props.selected ? 'true' : undefined}>{body}</button>}
      {props.trailing ? <span className="m-row-trailing">{props.trailing}</span> : null}
    </div>;
  }
  return <div className={className}><span className="m-row-main">{body}</span>{props.trailing ? <span className="m-row-trailing">{props.trailing}</span> : null}</div>;
}

export function RowIcon(props: { children: ReactNode; tone?: Tone | undefined }): ReactElement {
  return <span className={`m-row-icon m-row-icon-${props.tone ?? 'neutral'}`}>{props.children}</span>;
}

export interface Fact {
  label: string;
  value: ReactNode;
  /** Identifiers, paths and internal states: shown only inside Technical details. */
  technical?: boolean | undefined;
  /** A plain-text value that gets a copy button in Technical details. */
  copy?: string | undefined;
  hidden?: boolean | undefined;
}

export function FactList(props: { facts: Fact[]; className?: string | undefined; technicalTitle?: string | undefined }): ReactElement {
  const visible = props.facts.filter(fact => !fact.hidden && !fact.technical && !isBlank(fact.value));
  const technical = props.facts.filter(fact => !fact.hidden && fact.technical && (!isBlank(fact.value) || fact.copy));
  return <div className={['m-facts-wrap', props.className].filter(Boolean).join(' ')}>
    {visible.length ? <dl className="m-facts">
      {visible.map(fact => <div className="m-fact" key={fact.label}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>)}
    </dl> : null}
    {technical.length ? <TechnicalDetails title={props.technicalTitle} items={technical} /> : null}
  </div>;
}

export function TechnicalDetails(props: { items: Fact[]; title?: string | undefined }): ReactElement {
  const [open, setOpen] = useState(false);
  return <div className={`m-technical ${open ? 'open' : ''}`}>
    <button type="button" className="m-technical-toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}{props.title ?? 'Technical details'}
    </button>
    {open ? <dl className="m-facts m-facts-technical">
      {props.items.map(item => <div className="m-fact" key={item.label}><dt>{item.label}</dt><dd>
        {item.copy ? <Typography.Text code copyable={{ text: item.copy }}>{isBlank(item.value) ? item.copy : item.value}</Typography.Text> : item.value}
      </dd></div>)}
    </dl> : null}
  </div>;
}

export function SettingsSection(props: { title: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode; id?: string | undefined }): ReactElement {
  return <Section id={props.id} className="m-settings-section" title={props.title} description={props.description} actions={props.actions}>
    <div className="m-setting-rows">{props.children}</div>
  </Section>;
}

export function SettingRow(props: { label: ReactNode; help?: ReactNode; children: ReactNode; stacked?: boolean | undefined; htmlFor?: string | undefined }): ReactElement {
  return <div className={`m-setting-row ${props.stacked ? 'stacked' : ''}`}>
    <div className="m-setting-label">
      {props.htmlFor ? <label htmlFor={props.htmlFor}>{props.label}</label> : <span>{props.label}</span>}
      {props.help ? <span className="m-setting-help">{props.help}</span> : null}
    </div>
    <div className="m-setting-control">{props.children}</div>
  </div>;
}

export function DangerZone(props: { title?: ReactNode; description?: ReactNode; children: ReactNode }): ReactElement {
  return <Section className="m-danger" title={props.title ?? 'Danger zone'} description={props.description}>
    <div className="m-danger-rows">{props.children}</div>
  </Section>;
}

export function DangerRow(props: { title: ReactNode; description: ReactNode; action: ReactNode }): ReactElement {
  return <div className="m-danger-row"><div><strong>{props.title}</strong><span>{props.description}</span></div><div className="m-danger-action">{props.action}</div></div>;
}

export function SplitWorkspace(props: {
  rail: ReactNode;
  detail?: ReactNode;
  hasDetail: boolean;
  className?: string | undefined;
  railWidth?: number | undefined;
}): ReactElement {
  return <ListDetail className={['m-split', props.hasDetail ? 'has-detail' : '', props.className].filter(Boolean).join(' ')}
    style={props.railWidth ? { ['--m-rail-width' as string]: `${props.railWidth}px` } : undefined}
    selected={props.hasDetail} railClassName="m-split-rail" detailClassName="m-split-detail"
    list={props.rail} detail={props.detail} />;
}

export function RailHeader(props: { title: ReactNode; actions?: ReactNode; children?: ReactNode }): ReactElement {
  return <div className="m-rail-header">
    <div className="m-rail-title"><h4>{props.title}</h4>{props.actions ? <div className="m-rail-actions">{props.actions}</div> : null}</div>
    {props.children}
  </div>;
}

export function RailList(props: { children: ReactNode; label?: string | undefined }): ReactElement {
  return <div className="m-rail-list" role="list" aria-label={props.label}>{props.children}</div>;
}

export interface PanelTab { id: string; label: string; icon: ReactNode; badge?: number | undefined }

export function PanelTabs(props: { items: PanelTab[]; active: string; label: string; className: string; onChange: (id: string) => void }) {
  const { skin } = useSkin();
  if (skin === 'breeze') return <Dropdown trigger={['click']} menu={{ items: props.items.map(tab => ({
    key: tab.id, label: tab.label, icon: tab.icon, onClick: () => props.onChange(tab.id),
  })) }}>
    <Button className={props.className} type="text" icon={<Ellipsis size={18} />} aria-label={`${props.label} panels`} />
  </Dropdown>;
  return <div role="tablist" aria-label={props.label} className={props.className}>
    {props.items.map((tab, index) => {
      const active = tab.id === props.active;
      return <Button key={tab.id} role="tab" id={`tab-${tab.id}`} aria-controls={`panel-${tab.id}`}
        aria-selected={active} tabIndex={active ? 0 : -1} aria-label={tab.label} title={tab.label}
        type={active ? 'primary' : 'text'} icon={tab.icon} onClick={() => props.onChange(tab.id)}
        onKeyDown={event => {
          const count = props.items.length;
          const target = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
            : event.key === 'ArrowRight' ? (index + 1) % count : event.key === 'ArrowLeft' ? (index + count - 1) % count : -1;
          if (target < 0) return;
          event.preventDefault();
          const item = props.items[target]!;
          document.getElementById(`tab-${item.id}`)?.focus();
          props.onChange(item.id);
        }}><span className="conversation-panel-label">{tab.label}</span></Button>;
    })}
  </div>;
}

export function DetailHeader(props: {
  leading?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  onBack?: (() => void) | undefined;
  backLabel?: string | undefined;
  visibleTabs?: boolean;
  tabs?: PanelTab[] | undefined;
  activeTab?: string | undefined;
  onTab?: ((id: string) => void) | undefined;
  actions?: ReactNode;
}): ReactElement {
  const { skin } = useSkin();
  return <header className="m-detail-header">
    {props.onBack ? <Button className="m-detail-back" data-keyboard-back type="text" icon={<ArrowLeft size={18} />} aria-label={props.backLabel ?? 'Back to list'} onClick={props.onBack} /> : null}
    {props.leading ? <span className="m-detail-leading">{props.leading}</span> : null}
    <div className="m-detail-title">
      <Typography.Text strong ellipsis>{props.title}</Typography.Text>
      {props.subtitle ? <span className="m-detail-subtitle">{props.subtitle}</span> : null}
    </div>
    {props.tabs?.length ? skin === 'breeze' && !props.visibleTabs ? <Dropdown trigger={['click']} menu={{ items: props.tabs.map(tab => ({
      key: tab.id, label: tab.label, icon: tab.icon, onClick: () => props.onTab?.(tab.id),
    })) }}>
      <Button type="text" icon={<ChevronDown size={16} />} aria-label="Panels"><SkinLabel>{props.tabs.find(tab => tab.id === props.activeTab)?.label}</SkinLabel></Button>
    </Dropdown> : <nav className="m-panel-tabs" data-visible-tabs={props.visibleTabs} aria-label="Panels">
      {props.tabs.map(tab => <Tooltip key={tab.id} title={tab.label} className="m-panel-tab-tip">
        <Button type={tab.id === props.activeTab ? 'primary' : 'text'} icon={tab.icon} aria-label={tab.label} aria-pressed={tab.id === props.activeTab} onClick={() => props.onTab?.(tab.id)}>
          <span className="m-panel-tab-label">{tab.label}</span>{tab.badge ? <Badge count={tab.badge} size="small" className="m-panel-tab-badge" /> : null}
        </Button>
      </Tooltip>)}
    </nav> : null}
    {props.actions ? <div className="m-detail-actions">{props.actions}</div> : null}
  </header>;
}

export function DetailBody(props: { children: ReactNode; className?: string | undefined }): ReactElement {
  return <div className={['m-detail-body', props.className].filter(Boolean).join(' ')}>{props.children}</div>;
}

export function FilterBar(props: {
  query?: string | undefined;
  onQuery?: ((value: string) => void) | undefined;
  placeholder?: string | undefined;
  primary?: ReactNode;
  more?: ReactNode;
  activeMore?: number | undefined;
}): ReactElement {
  const [open, setOpen] = useState(false);
  return <div className={`m-filter-bar ${open ? 'open' : ''}`}>
    {props.onQuery ? <Input allowClear className="m-filter-search" prefix={<Search size={15} />} value={props.query} placeholder={props.placeholder ?? 'Search'} aria-label={props.placeholder ?? 'Search'} onChange={event => props.onQuery?.(event.target.value)} /> : null}
    {props.primary ? <div className="m-filter-primary">{props.primary}</div> : null}
    {props.more ? <>
      <Button className="m-filter-toggle" icon={<SlidersHorizontal size={15} />} aria-expanded={open} aria-label="More filters" onClick={() => setOpen(value => !value)}>
        {props.activeMore ? <Badge count={props.activeMore} size="small" /> : null}
      </Button>
      <div className="m-filter-more">{props.more}</div>
    </> : null}
  </div>;
}

export function EmptyState(props: { icon?: ReactNode; title: ReactNode; description?: ReactNode; action?: ReactNode; compact?: boolean | undefined }): ReactElement {
  const { skin } = useSkin();
  if (skin === 'adwaita') return <div data-adwaita-status-compact={props.compact || undefined}>
    <AdwaitaStatusPage icon={props.icon} title={props.title} description={props.description} action={props.action} />
  </div>;
  return <div className={`m-empty ${props.compact ? 'compact' : ''}`}>
    {props.icon ? <span className="m-empty-icon">{props.icon}</span> : null}
    <strong>{props.title}</strong>
    {props.description ? <span>{props.description}</span> : null}
    {props.action ? <div className="m-empty-action">{props.action}</div> : null}
  </div>;
}

export function MetricTile(props: { to?: string; label: string; value: ReactNode; detail?: ReactNode; tone?: Tone | undefined; onClick?: (() => void) | undefined; icon?: ReactNode }): ReactElement {
  const body = <>
    <span className="m-metric-top">{props.icon ? <span className="m-metric-icon">{props.icon}</span> : null}<span className="m-metric-label">{props.label}</span>{props.to && <ChevronRight size={16} aria-hidden />}</span>
    <span className="m-metric-value">{props.value}</span>
    {props.detail ? <span className="m-metric-detail">{props.detail}</span> : null}
  </>;
  const className = `m-metric m-metric-${props.tone ?? 'neutral'}`;
  if (props.to) return <Link to={props.to} className={`${className} m-metric-button`}>{body}</Link>;
  return props.onClick ? <button type="button" className={`${className} m-metric-button`} onClick={props.onClick}>{body}</button> : <div className={className}>{body}</div>;
}

export function MetricGrid(props: { children: ReactNode; label?: string | undefined }): ReactElement {
  return <section className="m-metric-grid" aria-label={props.label}>{props.children}</section>;
}

export function Timeline(props: { groups: Array<{ label: string; items: ReactNode[] }> }): ReactElement {
  return <div className="m-timeline">
    {props.groups.map(group => <section key={group.label} className="m-timeline-group">
      <h4 className="m-timeline-day">{group.label}</h4>
      <div className="m-timeline-items">{group.items}</div>
    </section>)}
  </div>;
}

function isBlank(value: ReactNode): boolean {
  return value === null || value === undefined || value === '' || value === false;
}

/** "just now", "5 min ago", "yesterday 14:05", "3 Nov 14:05". */
export function formatWhen(value: string | number | Date | null | undefined, now = new Date()): string {
  if (value === null || value === undefined || value === '') return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.valueOf())) return String(value);
  const seconds = Math.round((now.valueOf() - date.valueOf()) / 1000);
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (seconds >= 0 && seconds < 45) return 'just now';
  if (seconds >= 0 && seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} min ago`;
  if (sameDay(date, now)) return `today ${time}`;
  const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, yesterday)) return `yesterday ${time}`;
  const sameYear = date.getFullYear() === now.getFullYear();
  return `${date.toLocaleDateString([], { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) })} ${time}`;
}

export function dayLabel(value: string | Date, now = new Date()): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.valueOf())) return 'Earlier';
  if (sameDay(date, now)) return 'Today';
  const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, yesterday)) return 'Yesterday';
  return date.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** Sentence case for labels that arrive in Title Case or as identifiers ("Primary Device" → "Primary device"). */
export function sentenceCase(value: string): string {
  const keep = /^(WhatsApp|WABP|WABS|API|QR|ID|IDs|URL|UTC|PIN|MFA|TOTP|GIF|JSON|CSV|HTML|Web|OpenAI|Piwigo)$/;
  const words = value.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').trim().split(/\s+/);
  return words.map((word, index) => {
    if (keep.test(word)) return word;
    if (index === 0) return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    return /^[A-Z]{2,}$/.test(word) ? word : word.toLowerCase();
  }).join(' ');
}

export function toneForSeverity(severity: string | null | undefined): Tone {
  return severity === 'critical' ? 'critical' : severity === 'warning' ? 'warning' : severity === 'info' ? 'info' : 'neutral';
}

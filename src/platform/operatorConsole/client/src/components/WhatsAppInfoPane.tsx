import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Avatar, Button, Dropdown, Typography } from 'antd';
import { ArrowLeft, ChevronRight, Ellipsis, Info, Puzzle, RefreshCw, Smartphone, type LucideIcon } from 'lucide-react';
import { WabpMark } from './WabpMark';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';

export interface WhatsAppInfoPage {
  id: string;
  title: string;
  icon: LucideIcon;
  detail?: ReactNode;
  toolbar?: ReactNode;
  content: ReactNode;
  href?: string;
  /** USER 12-11: Settings tells WhatsApp's own settings apart from WABP's and from plugins'. Default: native. */
  embedded?: boolean;
  origin?: 'contextual' | 'native' | 'wabp' | 'plugin' | undefined;
  /** Plugin pages: the plugin's name, shown as a badge. */
  pluginName?: string | undefined;
  /** A plugin section shown inside this native page instead of in the Plugins block (R2 settingsSections placement). */
  joins?: string | undefined;
}

const BLOCKS: Array<{ origin: NonNullable<WhatsAppInfoPage['origin']>; label: string; note: string }> = [
  { origin: 'native', label: 'WhatsApp', note: 'Settings WhatsApp itself keeps for this chat' },
  { origin: 'contextual', label: 'In this chat', note: 'Tools for this conversation' },
  { origin: 'wabp', label: 'WABP', note: 'Who serves this chat and how. Read only.' },
  { origin: 'plugin', label: 'Plugins', note: 'Added by the plugins turned on here' }
];
const blockIcon = (origin: NonNullable<WhatsAppInfoPage['origin']>) => origin === 'wabp' ? <WabpMark size={16} />
  : origin === 'plugin' || origin === 'contextual' ? <Puzzle size={16} aria-hidden /> : <Smartphone size={16} aria-hidden />;

export function WhatsAppInfoPane(props: {
  title: string;
  avatarUrl?: string | undefined;
  subtitle?: ReactNode;
  description?: string | undefined;
  loading?: boolean;
  refresh: () => void;
  feedback?: ReactNode;
  pages: WhatsAppInfoPage[];
  technical: ReactNode;
  footer?: ReactNode;
}) {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const landmark = new URLSearchParams(location.search);
  // The app can append these defaults on a direct return. The link still carries its resolved account.
  for (const key of ['as', 'runtimeBindingId', 'account']) landmark.delete(key);
  landmark.sort();
  const returnKey = 'chat-settings-return:' + location.pathname + '?' + landmark.toString();
  const requested = params.get('info');
  const technical: WhatsAppInfoPage = {
    id: 'technical', title: 'Technical details', icon: Info, content: props.technical
  };
  // Plugin sections that join a native page are drawn inside it, marked with the plugin's name; unknown pages fall back.
  const joined = props.pages.filter(page => page.joins && (page.joins === 'technical' || props.pages.some(other => other.id === page.joins && !other.joins)));
  const ownPages = props.pages.filter(page => !joined.includes(page));
  const addons = (id: string) => joined.filter(page => page.joins === id);
  const pages = [...ownPages, technical];
  const active = pages.find(page => page.id === requested);
  const [visited, setVisited] = useState<string[]>([]);
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const previous = useRef<WhatsAppInfoPage | undefined>(undefined);
  const savedScroll = useRef(0);

  const open = (id?: string) => {
    const next = new URLSearchParams(params);
    next.delete('pluginSection');
    if (id) {
      savedScroll.current = root.current?.closest('.conversation-settings')?.scrollTop ?? 0;
      next.set('info', id);
      setParams(next, { preventScrollReset: true, state: { whatsappInfoBack: true } });
    } else if (location.state?.whatsappInfoBack) {
      navigate(-1);
    } else {
      next.delete('info');
      setParams(next, { replace: true, preventScrollReset: true });
    }
  };

  useLayoutEffect(() => {
    const scrollPane = root.current?.closest('.conversation-settings');
    const oldPage = previous.current;
    if (active && active.id !== oldPage?.id) {
      if (scrollPane) scrollPane.scrollTop = 0;
      heading.current?.focus({ preventScroll: true });
      setVisited(current => current.includes(active.id) ? current : [...current, active.id]);
    } else if (!active && oldPage) {
      if (scrollPane) scrollPane.scrollTop = savedScroll.current;
      root.current?.querySelector<HTMLButtonElement>(`[data-info-page="${oldPage.id}"]`)?.focus({ preventScroll: true });
    }
    previous.current = active;
  }, [active?.id]);

  useLayoutEffect(() => {
    const saved = sessionStorage.getItem(returnKey);
    if (!saved) return;
    let position: { id: string; scroll: number };
    try { position = JSON.parse(saved) as typeof position; }
    catch { sessionStorage.removeItem(returnKey); return; }
    if (!position || typeof position.id !== 'string' || typeof position.scroll !== 'number') return;
    const source = [...(root.current?.querySelectorAll<HTMLElement>('[data-chat-return]') ?? [])]
      .find(node => node.dataset.chatReturn === position.id && !node.closest('[hidden]'));
    if (!source) return;
    const pane = root.current?.closest('.conversation-settings');
    const frame = requestAnimationFrame(() => {
      if (!source.isConnected) return;
      if (pane) pane.scrollTop = position.scroll;
      source.focus({ preventScroll: true });
      sessionStorage.removeItem(returnKey);
    });
    return () => cancelAnimationFrame(frame);
  }, [returnKey, active?.id, props.pages]);

  return <div ref={root} className="whatsapp-info" onClickCapture={event => {
    const link = (event.target as Element).closest<HTMLElement>('a[data-chat-return]');
    if (!link || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    sessionStorage.setItem(returnKey, JSON.stringify({
      id: link.dataset.chatReturn, scroll: root.current?.closest('.conversation-settings')?.scrollTop ?? 0
    }));
  }}>
    {props.feedback}
    <div hidden={Boolean(active)}>
      <header className="whatsapp-info-profile">
        <Avatar size={72} src={props.avatarUrl}>{props.title.slice(0, 1)}</Avatar>
        <div className="whatsapp-info-name">
          <Typography.Title level={3}>{props.title}</Typography.Title>
          {props.subtitle ? <div className="whatsapp-info-subtitle">{props.subtitle}</div> : null}
          {props.description ? <Typography.Paragraph ellipsis={{ rows: 2, expandable: true, symbol: 'Read more' }}>
            {props.description}
          </Typography.Paragraph> : null}
        </div>
        <Dropdown trigger={['click']} menu={{
          items: [
            { key: 'refresh', icon: <RefreshCw size={16} />, label: 'Refresh from WhatsApp', disabled: Boolean(props.loading) },
            { key: 'technical', icon: <Info size={16} />, label: 'Technical details' }
          ],
          onClick: ({ key }) => key === 'refresh' ? props.refresh() : open(key)
        }}>
          <Button type="text" data-info-page="technical" aria-label="Settings options" icon={<Ellipsis size={22} />} />
        </Dropdown>
      </header>
      {BLOCKS.map(block => {
        const rows = ownPages.filter(page => (page.origin ?? 'native') === block.origin);
        if (!rows.length) return null;
        return <section key={block.origin} className={`whatsapp-info-block is-${block.origin}`} aria-label={`${block.label} settings`}>
          <header className="whatsapp-info-block-head">{blockIcon(block.origin)}<strong>{block.label}</strong><span>{block.note}</span></header>
          <div className="whatsapp-info-list">
            {rows.map(({ id, title, icon: Icon, detail, pluginName, href }) => {
              const contents = <>
                <Icon size={20} aria-hidden />
                <strong>{title}{pluginName ? <span className="whatsapp-info-plugin">{pluginName}</span> : null}
                  {[...new Set(addons(id).filter(page => !page.embedded).map(page => page.pluginName ?? 'Plugin'))].map(name =>
                    <span key={name} className="whatsapp-info-plugin is-addon" title={`${name} adds to this page`}><Puzzle size={10} aria-hidden /> {name}</span>)}</strong>
                {detail ? <span className="whatsapp-info-value">{detail}</span> : null}
                <ChevronRight className="whatsapp-info-chevron" size={17} aria-hidden />
              </>;
              return href ? <Link className="whatsapp-info-row" key={id} to={href} data-chat-return={id}>{contents}</Link>
                : <button type="button" className="whatsapp-info-row" key={id} data-info-page={id} onClick={() => open(id)}>{contents}</button>;
            })}
          </div>
        </section>;
      })}
      {props.footer ? <div className="whatsapp-info-footer">{props.footer}</div> : null}
    </div>
    {active ? <header className="whatsapp-info-detail-header">
      <Button type="text" aria-label="Back to Settings" onClick={() => open()} icon={<ArrowLeft size={20} />} />
      <h2 tabIndex={-1} ref={heading}>{active.title}</h2>
      {active.origin && active.origin !== 'native' ? <span className={`whatsapp-info-origin is-${active.origin}`}>{blockIcon(active.origin)}
        {active.origin === 'wabp' ? 'WABP · read only' : active.pluginName ?? 'Plugin'}</span> : null}
      {active.toolbar ? <div className="whatsapp-info-detail-toolbar">{active.toolbar}</div> : null}
    </header> : null}
    {pages.filter(page => page.id === active?.id || visited.includes(page.id)).map(page =>
      <section key={page.id} hidden={page.id !== active?.id}>{page.content}
        {addons(page.id).map(addon => addon.embedded ? <div key={addon.id}>{addon.content}</div> : <section key={addon.id} className="whatsapp-info-addon" aria-label={`${addon.pluginName ?? 'Plugin'}: ${addon.title}`}>
          <header><Puzzle size={14} aria-hidden /><strong>{addon.title}</strong><span>Added by {addon.pluginName ?? 'a plugin'}</span></header>
          {addon.content}
        </section>)}
      </section>
    )}
  </div>;
}

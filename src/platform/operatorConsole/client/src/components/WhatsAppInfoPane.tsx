import { ActionIcon } from './ActionIcon';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Avatar, Button, ActionMenu, Heading, BodyParagraph } from '#ui';
import { ArrowLeft, Info, Puzzle, Smartphone, type ActionSymbol } from "./ActionSymbols";
import { ChevronRight } from "#ui/icons";
import { PluginContribution } from './PluginContribution';
import { WaapMark } from './WaapMark';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';

export interface WhatsAppInfoPage {
  id: string;
  title: string;
  icon: ActionSymbol;
  detail?: ReactNode;
  toolbar?: ReactNode;
  content: ReactNode;
  href?: string;
  /** USER 12-11: Settings tells WhatsApp's own settings apart from WAAP's and from plugins'. Default: native. */
  embedded?: boolean;
  origin?: 'contextual' | 'native' | 'wabp' | 'plugin' | undefined;
  /** Plugin pages: the plugin that provides the feature. */
  pluginName?: string | undefined;
  contributors?: string[];
  taskLabel?: string;
  /** A plugin section shown inside this native page instead of in the Plugins block (R2 settingsSections placement). */
  joins?: string | undefined;
}

const BLOCKS: Array<{ origin: NonNullable<WhatsAppInfoPage['origin']>; label: string }> = [
  { origin: 'native', label: 'WhatsApp' },
  { origin: 'wabp', label: 'WAAP' },
  { origin: 'plugin', label: 'Extensions' }
];
const blockIcon = (origin: NonNullable<WhatsAppInfoPage['origin']>) => origin === 'wabp' ? <WaapMark size={16} />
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
  const info = params.get('info');
  const legacyPlugin = info === 'technical' && params.has('pluginSection') && params.has('linkedPlugin');
  const requested = legacyPlugin && props.pages.some(page => page.id === 'workspace') &&
    !props.pages.some(page => page.joins === 'technical') ? 'workspace' : info;
  const technical: WhatsAppInfoPage = {
    id: 'technical', title: 'Technical details', icon: Info, content: props.technical
  };
  const joined = props.pages.filter(page => page.joins);
  const ownPages = props.pages.filter(page => !page.joins);
  // A missing native destination becomes one task row shared by every applicable contribution.
  for (const page of joined) {
    if (page.joins === 'technical' || ownPages.some(p => p.id === page.joins)) continue;
    ownPages.push({ id: page.joins!, title: page.taskLabel ?? page.title, icon: Puzzle, origin: 'plugin', content: null });
  }
  const addons = (id: string) => joined.filter(page => page.joins === id);
  const pages = [...ownPages, technical];
  const destination = joined.find(page => page.id === requested)?.joins ?? requested;
  const active = pages.find(page => page.id === destination);
  const [visited, setVisited] = useState<string[]>([]);
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const previous = useRef<WhatsAppInfoPage | undefined>(undefined);
  const savedScroll = useRef(0);

  const open = (id?: string) => {
    const next = new URLSearchParams(params);
    for (const key of ['pluginSection', 'linkedPlugin', 'linkedTool', 'linkedPlacement', 'linkedPanel']) next.delete(key);
    if (id) {
      savedScroll.current = root.current?.closest('.conversation-settings')?.scrollTop ?? 0;
      next.set('info', id);
      setParams(next, { preventScrollReset: true, state: { ...location.state, whatsappInfoBack: true } });
    } else if (location.state?.whatsappInfoBack && !root.current?.closest('#panel-settings')) {
      navigate(-1);
    } else {
      next.delete('info');
      setParams(next, { replace: true, preventScrollReset: true, state: location.state });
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
          <Heading level={3}>{props.title}</Heading>
          {props.subtitle ? <div className="whatsapp-info-subtitle">{props.subtitle}</div> : null}
          {props.description ? <BodyParagraph ellipsis={{ rows: 2, expandable: true, symbol: 'Read more' }}>
            {props.description}
          </BodyParagraph> : null}
        </div>
        <ActionMenu actions={[
            { key: 'refresh', icon: <ActionIcon name="refresh" />, label: 'Refresh from WhatsApp', disabled: Boolean(props.loading) },
            { key: 'technical', icon: <Info size={16} />, label: 'Technical details' }
          ]} onAction={(key) => key === 'refresh' ? props.refresh() : open(key)}>
          <Button variant="text" data-info-page="technical" aria-label="Settings options" icon={<ActionIcon name="overflow" />} />
        </ActionMenu>
      </header>
      {BLOCKS.map(block => {
        const rows = ownPages.filter(page => (page.origin === 'contextual' ? 'plugin' : page.origin ?? 'native') === block.origin);
        if (!rows.length) return null;
        return <section key={block.origin} className={`whatsapp-info-block is-${block.origin}`} aria-label={block.label}>
          <h3 className="whatsapp-info-block-head">{blockIcon(block.origin)}{block.label}</h3>
          <div className="whatsapp-info-list">
            {rows.map(({ id, title, icon: Icon, detail, contributors, pluginName, href }) => {
              const sources = [...new Set([
                ...(pluginName ? [pluginName] : []),
                ...(contributors ?? []),
                ...addons(id).flatMap(page => page.contributors ?? (page.pluginName ? [page.pluginName] : []))
              ])];
              const contents = <>
                <Icon className="whatsapp-info-row-icon" size={20} aria-hidden />
                <span className="whatsapp-info-row-copy">
                  <strong>{title}</strong>
                  {detail ? <span className="whatsapp-info-value">{detail}</span> : null}
                  {sources.length ? <span className="whatsapp-info-value" title={sources.join(', ')}>{sources.slice(0, 2).join(', ')}{sources.length > 2 ? ' +' + (sources.length - 2) : ''}</span> : null}
                </span>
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
      <Button variant="text" aria-label="Back to Settings" onClick={() => open()} icon={<ArrowLeft size={20} />} />
      <h2 tabIndex={-1} ref={heading}>{active.title}</h2>
      {active.origin === 'wabp' && <span className="whatsapp-info-origin is-wabp">{blockIcon(active.origin)} WAAP</span>}
      {active.pluginName && <span className="whatsapp-info-origin">From {active.pluginName}</span>}
      {active.toolbar ? <div className="whatsapp-info-detail-toolbar">{active.toolbar}</div> : null}
    </header> : null}
    {pages.filter(page => page.id === active?.id || visited.includes(page.id)).map(page =>
      <section key={page.id} hidden={page.id !== active?.id}>
        {page.pluginName ? <PluginContribution name={page.pluginName}>{page.content}</PluginContribution> : page.content}
        {addons(page.id).map(addon => addon.embedded || !addon.pluginName ? <div key={addon.id}>{addon.content}</div>
          : <PluginContribution key={addon.id} name={addon.pluginName} title={addon.title}>{addon.content}</PluginContribution>)}
      </section>
    )}
  </div>;
}

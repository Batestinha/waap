import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Avatar, Button, Dropdown, Typography } from 'antd';
import { ArrowLeft, ChevronRight, Ellipsis, Info, RefreshCw, type LucideIcon } from 'lucide-react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';

export interface WhatsAppInfoPage {
  id: string;
  title: string;
  icon: LucideIcon;
  detail?: ReactNode;
  content: ReactNode;
}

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
  const requested = params.get('info');
  const technical: WhatsAppInfoPage = {
    id: 'technical', title: 'Technical details', icon: Info, content: props.technical
  };
  const pages = [...props.pages, technical];
  const active = pages.find(page => page.id === requested);
  const [visited, setVisited] = useState<string[]>([]);
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const previous = useRef<WhatsAppInfoPage | undefined>(undefined);
  const savedScroll = useRef(0);

  const open = (id?: string) => {
    const next = new URLSearchParams(params);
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

  return <div ref={root} className="whatsapp-info">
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
          <Button type="text" data-info-page="technical" aria-label="WhatsApp info options" icon={<Ellipsis size={22} />} />
        </Dropdown>
      </header>
      <div className="whatsapp-info-list">
        {props.pages.map(({ id, title, icon: Icon, detail }) => <button
          type="button" className="whatsapp-info-row" key={id} data-info-page={id} onClick={() => open(id)}>
          <Icon size={20} aria-hidden />
          <strong>{title}</strong>
          {detail ? <span className="whatsapp-info-value">{detail}</span> : null}
          <ChevronRight className="whatsapp-info-chevron" size={17} aria-hidden />
        </button>)}
      </div>
      {props.footer ? <div className="whatsapp-info-footer">{props.footer}</div> : null}
    </div>
    {active ? <div className="whatsapp-info-detail-header">
      <Button type="text" aria-label="Back to WhatsApp info" onClick={() => open()} icon={<ArrowLeft size={20} />} />
      <h2 tabIndex={-1} ref={heading}>{active.title}</h2>
    </div> : null}
    {pages.filter(page => page.id === active?.id || visited.includes(page.id)).map(page =>
      <section key={page.id} hidden={page.id !== active?.id}>{page.content}</section>
    )}
  </div>;
}

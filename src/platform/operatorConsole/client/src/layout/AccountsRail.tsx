import { Button, Input, Space, Tag, Tooltip, Typography } from 'antd';
import { PanelLeftClose, PanelLeftOpen, Plus, Search } from 'lucide-react';
import { useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useAccountContext } from '../app/AccountContext';
import { AccountAvatar } from '../components/AccountAvatar';
import { navIcon } from '../components/NavigationIcon';
import { AsyncBoundary } from '../components/AsyncState';
import { accountConnectionLabel, accountSearchText, selectAccountRuntime, sessionIsActiveLinkState, type WhatsAppAccountGroup } from '../pages/sessions/accountModel';

export function AccountsRail(props: { collapsed: boolean; showTooltips?: boolean; onCollapse?: (() => void) | undefined; onConnect: () => void; onSelected: (settings: boolean) => void }) {
  const context = useAccountContext();
  const [query, setQuery] = useState('');
  const location = useLocation();
  const normalized = query.trim().toLocaleLowerCase();
  const accounts = normalized ? context.accounts.filter(account => accountSearchText(account).toLocaleLowerCase().includes(normalized)) : context.accounts;
  const settingsOpen = location.pathname === context.settingsPage?.path;
  const select = (account: WhatsAppAccountGroup, settings = false) => { context.selectAccount(account, settings); props.onSelected(settings || account.runtimeCount === 0); };
  return <nav className={`operator-account-rail ${props.collapsed ? 'is-collapsed' : ''}`} aria-label="WhatsApp accounts">
    <div className="operator-account-rail-heading">
      {!props.collapsed ? <Typography.Text strong>{context.settingsPage?.accountNavigation?.label ?? 'Accounts'}</Typography.Text> : null}
      {props.onCollapse ? <Button type="text" size="small" icon={props.collapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />} onClick={props.onCollapse} aria-label={props.collapsed ? 'Expand accounts' : 'Collapse accounts'} /> : null}
    </div>
    <Tooltip title={props.collapsed ? 'Connect account' : undefined} placement="right">
      <Button className="operator-connect-account" type="primary" block icon={<Plus size={16} />} onClick={props.onConnect} aria-label="Connect account">
        {props.collapsed ? null : context.settingsPage?.accountNavigation?.connectLabel ?? 'Connect account'}
      </Button>
    </Tooltip>
    {!props.collapsed && context.accounts.length >= 6 ? <Input aria-label="Find an account" placeholder="Find an account" prefix={<Search size={14} />} value={query} allowClear onChange={event => setQuery(event.target.value)} /> : null}
    <AsyncBoundary state={context.state}>
      {() => <div className="operator-account-list">
        {accounts.map(account => {
          const selected = account.id === context.selectedAccount?.id;
          const runtime = selectAccountRuntime(account.runtimes);
          const bot = context.runtimeContext.state?.bots.find(candidate => candidate.runtimeBindingId === runtime?.runtimeBindingId);
          const running = bot?.running ?? Boolean(runtime?.bot.running);
          const status = !runtime ? 'No bot' : running ? 'Running' : 'Stopped';
          const activeLink = sessionIsActiveLinkState(account.state) || account.providerLinks.some(link => link.status === 'LINKING');
          const needsLink = activeLink || !(account.whatsAppAccountWid || account.wid);
          const connection = accountConnectionLabel({ activeLink, needsLink, loggedOut: Boolean(account.loggedOut), connected: account.state === 'READY' && running });
          return <div key={account.id} className={`operator-account-row ${selected ? 'is-selected' : ''}`}>
            <Tooltip title={props.collapsed ? `${account.displayLabel} · ${status}` : undefined} placement="right">
              <button type="button" className="operator-account-select" onClick={() => select(account)} aria-pressed={selected} aria-label={`${account.displayLabel}, ${connection}, ${status}`}>
                <AccountAvatar name={account.displayLabel} src={account.profilePictureUrl} />
                {!props.collapsed ? <span className="operator-account-copy">
                  <span className="operator-account-name">{account.displayLabel}</span>
                  <span className="operator-account-phone">{account.whatsAppAccountFormattedPhoneNumber ?? account.whatsAppAccountPhoneNumber ?? 'Linking a phone'}</span>
                  <span className="operator-account-connection">{connection}</span>
                  <Tag className="operator-account-status" color={runtime ? running ? 'success' : 'error' : 'default'}>{status}</Tag>
                </span> : <span className={`operator-account-dot ${runtime ? running ? 'is-running' : 'is-stopped' : ''}`} aria-label={status} />}
              </button>
            </Tooltip>
            <Tooltip title={props.showTooltips === false ? undefined : `${context.settingsPage?.accountNavigation?.settingsLabel ?? 'Account connections'} for ${account.displayLabel}`} placement="right">
              <Button className="operator-account-settings" type="text" size="small" icon={navIcon(context.settingsPage?.accountNavigation?.icon)} onClick={() => select(account, true)} aria-label={`${context.settingsPage?.accountNavigation?.settingsLabel ?? 'Account connections'} for ${account.displayLabel}`} aria-pressed={selected && settingsOpen} />
            </Tooltip>
            {!props.collapsed && needsLink ? <Button className="operator-account-resume" type="link" size="small" onClick={() => select(account, true)}>Finish linking</Button> : null}
          </div>;
        })}
        {!accounts.length && !props.collapsed ? <Space direction="vertical"><Typography.Text type="secondary">{query ? 'No account matches.' : 'Connect a WhatsApp account to get started.'}</Typography.Text></Space> : null}
      </div>}
    </AsyncBoundary>
  </nav>;
}

import type { ReactElement } from 'react';
import { ProviderCoverage } from './ProviderCoverage';
import { useEffect, useMemo, useState } from 'react';
import { App, Alert, Button, Empty, Input, InputNumber, List, Select, Space, Switch, Typography } from 'antd';
import { Plus, RefreshCw, Search, Settings } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData, usePageData } from '../../app/hooks';
import { api, errorMessage } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceList } from '../../components/ResourceList';
import { StatusTag } from '../../components/StatusTag';
import { EntityRail, EntityWorkspace, WorkbenchLayout, WorkspaceStack } from '../../components/WorkbenchLayout';
import { asRecord, displayNameForRecord, stringValue } from '../../components/value';
import type {
  LauncherState,
  ProviderMethodCatalogEntryState,
  ProviderMethodCatalogState,
  ProviderMethodPolicyState,
  ProviderMethodProviderCatalogState,
  WhatsAppAccountSummary
} from '../../types';

const COVERAGE_OPTIONS = [
  { value: 'all', label: 'All' },
  { value: 'MISSING', label: 'Missing' },
  { value: 'PARTIAL', label: 'Partial' },
  { value: 'WIRED', label: 'Wired' },
  { value: 'NOT_APPLICABLE', label: 'Not applicable' },
  { value: 'BLOCKED', label: 'Blocked' }
];

export function ProviderCatalogPanel(props: RoutedPageProps): ReactElement {
  const catalog = usePageData<ProviderMethodCatalogState>('/api/v1/providers/method-catalog', props.refreshKey, props.onAuthLost);
  const accounts = usePageData<LauncherState>('/api/v1/accounts', props.refreshKey, props.onAuthLost);
  const [selectedProviderId, setSelectedProviderId] = useState('');
  const [selectedAccountId, setSelectedAccountId] = useState('');
  const [coverageFilter, setCoverageFilter] = useState('MISSING');
  const [query, setQuery] = useState('');

  useEffect(() => {
    const firstProviderId = catalog.data?.providers[0]?.providerId;
    if (!selectedProviderId && firstProviderId) {
      setSelectedProviderId(firstProviderId);
    }
  }, [catalog.data?.providers, selectedProviderId]);

  useEffect(() => {
    const firstAccountId = accounts.data?.accounts[0]?.whatsAppAccountId;
    if (!selectedAccountId && firstAccountId) {
      setSelectedAccountId(firstAccountId);
    }
  }, [accounts.data?.accounts, selectedAccountId]);

  return (
    <AsyncBoundary state={catalog}>
      {(catalogData) => (
        <AsyncBoundary state={accounts}>
          {(accountData) => {
            const selectedProvider = catalogData.providers.find((provider) => provider.providerId === selectedProviderId)
              ?? catalogData.providers[0]
              ?? null;
            const selectedAccount = accountData.accounts.find((account) => account.whatsAppAccountId === selectedAccountId) ?? null;
            return (
              <WorkspaceStack>
                <ProviderCoverage {...props}/>
                <WorkbenchLayout
                  rail={(
                    <EntityRail
                      title="Providers"
                      extra={<Button icon={<RefreshCw size={15} />} onClick={() => { catalog.reload(); accounts.reload(); }}>Refresh</Button>}
                    >
                      <ResourceList
                        rows={catalogData.providers}
                        preferredColumns={['providerLabel', 'upstreamMethodCount', 'wiredCount', 'partialCount', 'missingCount']}
                        hiddenColumns={['providerId', 'methods', 'notApplicableCount', 'blockedCount']}
                        actions={(row) => <StatusTag value={`${Number(asRecord(row).missingCount ?? 0)} missing`} negative={['0 missing']} />}
                        onInspect={(row) => setSelectedProviderId(stringValue(asRecord(row).providerId))}
                      />
                    </EntityRail>
                  )}
                  workspace={(
                    <EntityWorkspace
                      title={selectedProvider?.providerLabel ?? 'Providers'}
                      description={selectedProvider ? providerSummary(selectedProvider) : 'No provider catalog available'}
                    >
                      {selectedProvider ? (
                        <ProviderWorkspace
                          provider={selectedProvider}
                          accounts={accountData.accounts}
                          selectedAccount={selectedAccount}
                          selectedAccountId={selectedAccountId}
                          onSelectedAccountChange={setSelectedAccountId}
                          coverageFilter={coverageFilter}
                          onCoverageFilterChange={setCoverageFilter}
                          query={query}
                          onQueryChange={setQuery}
                          onChanged={() => {
                            catalog.reload();
                            accounts.reload();
                          }}
                          refreshKey={props.refreshKey}
                          onAuthLost={props.onAuthLost}
                        />
                      ) : (
                        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No provider catalog available" />
                      )}
                    </EntityWorkspace>
                  )}
                />
              </WorkspaceStack>
            );
          }}
        </AsyncBoundary>
      )}
    </AsyncBoundary>
  );
}

function ProviderWorkspace(props: {
  provider: ProviderMethodProviderCatalogState;
  accounts: WhatsAppAccountSummary[];
  selectedAccount: WhatsAppAccountSummary | null;
  selectedAccountId: string;
  onSelectedAccountChange: (accountId: string) => void;
  coverageFilter: string;
  onCoverageFilterChange: (coverage: string) => void;
  query: string;
  onQueryChange: (query: string) => void;
  onChanged: () => void;
  refreshKey: number;
  onAuthLost: () => void;
}): ReactElement {
  const policy = useOptionalPageData<ProviderMethodPolicyState>(
    props.selectedAccountId
      ? `/api/v1/whatsapp-accounts/${encodeURIComponent(props.selectedAccountId)}/provider-method-policy`
      : null,
    props.refreshKey,
    props.onAuthLost
  );
  const filteredMethods = useMemo(() => filterMethods(
    props.provider.methods,
    props.coverageFilter,
    props.query
  ), [props.provider.methods, props.coverageFilter, props.query]);
  const accountOptions = props.accounts.map((account) => ({
    value: account.whatsAppAccountId,
    label: displayNameForRecord(account, account.formattedPhoneNumber ?? account.wid ?? account.whatsAppAccountId)
  }));

  return (
    <Space direction="vertical" size="large" className="full-width provider-method-page">
      <ProviderTotals provider={props.provider} />
      <Space wrap className="provider-method-toolbar">
        <Select
          className="provider-method-account-select"
          placeholder="Select WhatsApp account"
          showSearch
          optionFilterProp="label"
          value={props.selectedAccountId || null}
          options={accountOptions}
          onChange={props.onSelectedAccountChange}
        />
        <Select
          value={props.coverageFilter}
          options={COVERAGE_OPTIONS}
          onChange={props.onCoverageFilterChange}
        />
        <Input
          prefix={<Search size={15} />}
          allowClear
          placeholder="Search methods"
          value={props.query}
          onChange={(event) => props.onQueryChange(event.target.value)}
        />
      </Space>
      {!props.accounts.length ? (
        <Alert type="info" showIcon message="Link a primary provider before configuring provider method policy." />
      ) : null}
      <AsyncBoundary state={policy}>
        {(policyData) => (
          <ProviderMethodList
            provider={props.provider}
            methods={filteredMethods}
            selectedAccount={props.selectedAccount}
            policy={policyData}
            onPolicyChanged={() => {
              policy.reload();
              props.onChanged();
            }}
            onWorkItemCreated={props.onChanged}
          />
        )}
      </AsyncBoundary>
    </Space>
  );
}

function ProviderTotals(props: { provider: ProviderMethodProviderCatalogState }): ReactElement {
  return (
    <Space wrap>
      <StatusTag value={`${props.provider.wiredCount} wired`} positive={[`${props.provider.wiredCount} wired`]} />
      <StatusTag value={`${props.provider.partialCount} partial`} />
      <StatusTag value={`${props.provider.missingCount} missing`} negative={[`${props.provider.missingCount} missing`]} />
      <StatusTag value={`${props.provider.notApplicableCount} not applicable`} />
    </Space>
  );
}

function ProviderMethodList(props: {
  provider: ProviderMethodProviderCatalogState;
  methods: ProviderMethodCatalogEntryState[];
  selectedAccount: WhatsAppAccountSummary | null;
  policy: ProviderMethodPolicyState;
  onPolicyChanged: () => void;
  onWorkItemCreated: () => void;
}): ReactElement {
  if (!props.methods.length) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No methods match the current filters" />;
  }
  return (
    <List
      className="provider-method-list"
      dataSource={props.methods}
      renderItem={(method) => (
        <List.Item>
          <ProviderMethodRow
            provider={props.provider}
            method={method}
            selectedAccount={props.selectedAccount}
            policy={props.policy}
            onPolicyChanged={props.onPolicyChanged}
            onWorkItemCreated={props.onWorkItemCreated}
          />
        </List.Item>
      )}
    />
  );
}

function ProviderMethodRow(props: {
  provider: ProviderMethodProviderCatalogState;
  method: ProviderMethodCatalogEntryState;
  selectedAccount: WhatsAppAccountSummary | null;
  policy: ProviderMethodPolicyState;
  onPolicyChanged: () => void;
  onWorkItemCreated: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const workItem = props.method.workItem;
  const platformMethods = props.method.platformMethods;
  const canCreateWorkItem = props.method.coverageStatus === 'MISSING' || props.method.coverageStatus === 'PARTIAL' || props.method.coverageStatus === 'BLOCKED';

  const createWorkItem = async () => {
    try {
      await api('/api/v1/providers/work-items', {
        method: 'POST',
        bodyJson: {
          providerId: props.method.providerId,
          upstreamMethod: props.method.upstreamMethod,
          ...(props.selectedAccount ? { whatsAppAccountId: props.selectedAccount.whatsAppAccountId } : {})
        }
      });
      message.success('Adapter work item approved.');
      props.onWorkItemCreated();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };

  return (
    <div className="provider-method-row">
      <Space direction="vertical" size={6} className="full-width">
        <Space wrap align="center">
          <Typography.Text strong>{props.method.upstreamMethod}</Typography.Text>
          <StatusTag value={coverageLabel(props.method.coverageStatus)} positive={['wired']} negative={['missing', 'blocked']} />
          <StatusTag value={props.method.risk} negative={['dangerous-mutation', 'internal']} />
          {workItem ? <StatusTag value={`work item ${workItem.status.toLowerCase()}`} /> : null}
        </Space>
        <Typography.Text type="secondary">{props.method.signature}</Typography.Text>
        <Typography.Text>{props.method.coverageReason}</Typography.Text>
        <Typography.Text type="secondary">{props.method.sourceRef}</Typography.Text>
        {platformMethods.length ? (
          <Space direction="vertical" size={4} className="full-width">
            {platformMethods.map((methodName) => (
              <PlatformMethodRouting
                key={methodName}
                account={props.selectedAccount}
                providerId={props.provider.providerId}
                methodName={methodName}
                policy={props.policy}
                onChanged={props.onPolicyChanged}
              />
            ))}
          </Space>
        ) : null}
        <Space wrap>
          {canCreateWorkItem ? (
            <Button
              icon={<Plus size={15} />}
              disabled={Boolean(workItem)}
              onClick={() => void createWorkItem()}
            >
              {workItem ? 'Work item approved' : 'Approve work item'}
            </Button>
          ) : null}
        </Space>
      </Space>
    </div>
  );
}

function PlatformMethodRouting(props: {
  account: WhatsAppAccountSummary | null;
  providerId: string;
  methodName: string;
  policy: ProviderMethodPolicyState;
  onChanged: () => void;
}): ReactElement {
  const ownership = props.policy.ownership.find((entry) => entry.methodName === props.methodName);
  if (ownership) {
    return <FixedMethodOwner methodName={props.methodName} ownerProviderId={ownership.ownerProviderId} />;
  }
  return <MethodPolicyControl {...props} />;
}

function FixedMethodOwner(props: {
  methodName: string;
  ownerProviderId: string;
}): ReactElement {
  return (
    <div className="provider-method-policy-row">
      <Space wrap align="center">
        <Settings size={15} />
        <Typography.Text>{featureLabel(props.methodName)}</Typography.Text>
        <StatusTag value={`Owned by ${props.ownerProviderId}`} positive={[`Owned by ${props.ownerProviderId}`]} />
      </Space>
    </div>
  );
}

function MethodPolicyControl(props: {
  account: WhatsAppAccountSummary | null;
  providerId: string;
  methodName: string;
  policy: ProviderMethodPolicyState;
  onChanged: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const entry = props.policy.policies.find((policy) =>
    policy.providerId === props.providerId && policy.methodName === props.methodName
  );
  const save = async (patch: Record<string, unknown>) => {
    if (!props.account) {
      message.info('Select a WhatsApp account first.');
      return;
    }
    try {
      await api(`/api/v1/whatsapp-accounts/${encodeURIComponent(props.account.whatsAppAccountId)}/provider-method-policy`, {
        method: 'PATCH',
        bodyJson: {
          providerId: props.providerId,
          methodName: props.methodName,
          ...patch
        }
      });
      props.onChanged();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  return (
    <div className="provider-method-policy-row">
      <Space wrap align="center">
        <Settings size={15} />
        <Typography.Text>{featureLabel(props.methodName)}</Typography.Text>
        <Switch
          size="small"
          disabled={!props.account}
          checked={entry?.enabled !== false}
          onChange={(enabled) => void save({ enabled })}
        />
        <InputNumber
          size="small"
          min={0}
          max={999}
          placeholder="Preference"
          disabled={!props.account}
          value={entry?.preferenceOrder ?? null}
          onChange={(preferenceOrder) => void save({ preferenceOrder })}
        />
      </Space>
    </div>
  );
}

function filterMethods(
  methods: ProviderMethodCatalogEntryState[],
  coverageFilter: string,
  query: string
): ProviderMethodCatalogEntryState[] {
  const normalizedQuery = query.trim().toLowerCase();
  return methods.filter((method) => {
    if (coverageFilter !== 'all' && method.coverageStatus !== coverageFilter) {
      return false;
    }
    if (!normalizedQuery) {
      return true;
    }
    return method.upstreamMethod.toLowerCase().includes(normalizedQuery) ||
      method.signature.toLowerCase().includes(normalizedQuery) ||
      method.platformMethods.some((platformMethod) => platformMethod.toLowerCase().includes(normalizedQuery)) ||
      method.sourceRef.toLowerCase().includes(normalizedQuery);
  });
}

function providerSummary(provider: ProviderMethodProviderCatalogState): string {
  return `${provider.upstreamMethodCount} upstream methods, ${provider.wiredCount} wired, ${provider.partialCount} partial, ${provider.missingCount} missing`;
}

function coverageLabel(status: ProviderMethodCatalogEntryState['coverageStatus']): string {
  if (status === 'NOT_APPLICABLE') {
    return 'not applicable';
  }
  return status.toLowerCase();
}

function featureLabel(methodName: string): string {
  return methodName
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/^./, (letter) => letter.toUpperCase());
}

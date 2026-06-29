import type { ReactElement } from 'react';
import { useState } from 'react';
import { Button, Card, Drawer, Select, Space } from 'antd';
import { RefreshCw } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { ActionResultDrawer } from '../../components/ActionResultDrawer';
import { AsyncBoundary } from '../../components/AsyncState';
import { JsonDeveloperPanel } from '../../components/JsonDeveloperPanel';
import { ResourceTable } from '../../components/ResourceTable';
import { asArray, asRecord, stringValue, type JsonRecord } from '../../components/value';

const GROUP_MODES = ['OBSERVE', 'ASSIST', 'MANAGE'];

export function GroupsPage(props: RoutedPageProps): ReactElement {
  const groups = usePageData<Record<string, unknown>>('/api/v1/groups', props.refreshKey, props.onAuthLost);
  const scopes = usePageData<unknown[]>('/api/v1/scopes', props.refreshKey, props.onAuthLost);
  const [selected, setSelected] = useState<unknown | null>(null);
  const [scopeId, setScopeId] = useState('');
  const reload = () => {
    groups.reload();
    scopes.reload();
  };
  const actions = useOperatorActionRunner(reload);
  const scopeRows = asArray(scopes.data).map(asRecord);
  const effectiveScopeId = scopeId || stringValue(scopeRows.find((scope) => stringValue(scope.kind) !== 'GLOBAL')?.id ?? scopeRows[0]?.id);
  const scopeOptions = scopeRows.map((scope) => ({ value: stringValue(scope.id), label: scopeLabel(scope) })).filter((option) => option.value);

  return (
    <>
      <Space direction="vertical" size="large" className="full-width">
        <Card title="Group Operations">
          <Space wrap>
            <Select
              placeholder="Current scope"
              value={effectiveScopeId || null}
              style={{ minWidth: 280 }}
              options={scopeOptions}
              loading={scopes.loading}
              onChange={(value) => setScopeId(value)}
            />
            <Button
              icon={<RefreshCw size={16} />}
              onClick={() => void actions.runAction({
                actionId: 'group.discover',
                successMessage: 'Group list refreshed.'
              })}
            >
              Refresh List
            </Button>
          </Space>
        </Card>
        <Card title="Groups">
          <AsyncBoundary state={groups}>
            {(data) => (
              <ResourceTable
                rows={asArray(data.groups)}
                preferredColumns={['displayName', 'name', 'chatId', 'enrollmentStatus', 'managementMode', 'scopeIds', 'communityName', 'lastSyncedAt']}
                onInspect={setSelected}
                actions={(row) => (
                  <GroupRowActions
                    group={asRecord(row)}
                    scopeId={effectiveScopeId}
                    runAction={actions.runAction}
                  />
                )}
              />
            )}
          </AsyncBoundary>
        </Card>
      </Space>
      <Drawer title={String(asRecord(selected).displayName ?? asRecord(selected).name ?? 'Group')} open={selected !== null} onClose={() => setSelected(null)} width={760}>
        <JsonDeveloperPanel value={selected} defaultOpen />
      </Drawer>
      <ActionResultDrawer result={actions.result} onClose={() => actions.setResult(null)} />
    </>
  );
}

function GroupRowActions(props: {
  group: JsonRecord;
  scopeId: string;
  runAction: ReturnType<typeof useOperatorActionRunner>['runAction'];
}): ReactElement {
  const chatId = stringValue(props.group.chatId);
  const attached = props.scopeId ? groupHasScope(props.group, props.scopeId) : false;
  const mode = stringValue(props.group.managementMode, 'OBSERVE');
  return (
    <Space size={4} wrap>
      <Select
        size="small"
        disabled={!chatId}
        value={mode}
        style={{ minWidth: 110 }}
        options={GROUP_MODES.map((value) => ({ value, label: value }))}
        onChange={(nextMode) => void props.runAction({
          actionId: 'group.mode',
          body: { chatId, mode: nextMode },
          confirm: true,
          confirmTitle: 'Change group mode',
          confirmContent: `Set ${chatId} management mode to ${nextMode}?`,
          successMessage: 'Group mode updated.'
        })}
      />
      <Button
        size="small"
        danger={attached}
        disabled={!chatId || !props.scopeId}
        onClick={() => void props.runAction({
          actionId: attached ? 'group.detach' : 'group.attach',
          body: { chatId, scopeId: props.scopeId },
          confirm: true,
          confirmTitle: attached ? 'Detach group' : 'Attach group',
          confirmContent: `${attached ? 'Remove' : 'Add'} ${chatId} ${attached ? 'from' : 'to'} scope ${props.scopeId}?`,
          successMessage: attached ? 'Group removed from current scope.' : 'Group added to current scope.'
        })}
      >
        {attached ? 'Remove' : 'Add'}
      </Button>
    </Space>
  );
}

function groupHasScope(group: JsonRecord, scopeId: string): boolean {
  if (!scopeId) return false;
  const scopeIds = asArray(group.scopeIds).map(String);
  if (scopeIds.includes(scopeId)) return true;
  return asArray(group.scopes).some((scope) => stringValue(asRecord(scope).id ?? asRecord(scope).scopeId) === scopeId);
}

function scopeLabel(scope: JsonRecord): string {
  const name = stringValue(scope.name ?? scope.id, 'Scope');
  const kind = stringValue(scope.kind);
  const id = stringValue(scope.id);
  return [name, kind, id].filter(Boolean).join(' / ');
}

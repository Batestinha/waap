import type { ReactElement } from 'react';
import { useMemo, useState } from 'react';
import { App, Button, Card, DatePicker, Drawer, Form, Input, Select, Space, Switch, Tabs } from 'antd';
import { Download, Eye } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { JsonDeveloperPanel } from '../../components/JsonDeveloperPanel';
import { ResourceTable } from '../../components/ResourceTable';
import { asArray, asRecord, stringValue } from '../../components/value';
import type { ChatArchiveState } from '../../types';
import { api, errorMessage } from '../../api/client';

export function ArchivePage(props: RoutedPageProps): ReactElement {
  const [filters, setFilters] = useState({ query: '', chatId: '', authorWid: '', since: '', until: '', limit: '50' });
  const query = useMemo(() => new URLSearchParams(Object.entries(filters).filter(([, value]) => value.trim())), [filters]);
  const archive = usePageData<ChatArchiveState>(`/api/v1/chat/archive?${query.toString()}`, props.refreshKey, props.onAuthLost);
  const [selectedMessage, setSelectedMessage] = useState<unknown | null>(null);

  return (
    <AsyncBoundary state={archive}>
      {(data) => {
        const chats = asArray(data.chats).map(asRecord);
        return (
          <>
            <Tabs
              items={[
                {
                  key: 'conversations',
                  label: 'Conversations',
                  children: (
                    <Space direction="vertical" size="large" className="full-width">
                      <Card title="Search">
                        <Space wrap>
                          <Input.Search placeholder="Search messages" value={filters.query} onChange={(event) => setFilters((current) => ({ ...current, query: event.target.value }))} onSearch={() => archive.reload()} />
                          <Select
                            allowClear
                            placeholder="Chat"
                            style={{ minWidth: 260 }}
                            value={filters.chatId || undefined}
                            options={chats.map((chat) => ({ value: stringValue(chat.chatId), label: stringValue(chat.name ?? chat.chatId) }))}
                            onChange={(value) => setFilters((current) => ({ ...current, chatId: value ?? '' }))}
                          />
                          <DatePicker.RangePicker onChange={(_dates, strings) => setFilters((current) => ({ ...current, since: strings[0] ?? '', until: strings[1] ?? '' }))} />
                        </Space>
                      </Card>
                      <Card title="Archived Chats">
                        <ResourceTable
                          rows={chats}
                          preferredColumns={['name', 'chatId', 'archivedMessageCount', 'firstMessageAt', 'lastMessageAt', 'retired']}
                          actions={(row) => <ArchiveExportButtons chatId={stringValue(asRecord(row).chatId)} />}
                        />
                      </Card>
                      <Card title="Transcript Results">
                        <ResourceTable rows={asArray(data.results)} onInspect={setSelectedMessage} />
                      </Card>
                    </Space>
                  )
                },
                {
                  key: 'policy',
                  label: 'Retention & Capture Policy',
                  children: <ArchivePolicy policy={data.policy} onChanged={archive.reload} />
                }
              ]}
            />
            <Drawer title="Message Detail" open={selectedMessage !== null} onClose={() => setSelectedMessage(null)} width={720}>
              <JsonDeveloperPanel value={selectedMessage} defaultOpen />
            </Drawer>
          </>
        );
      }}
    </AsyncBoundary>
  );
}

function ArchiveExportButtons(props: { chatId: string }): ReactElement {
  const exportUrl = (format: string) => `/api/v1/chat/archive-export?${new URLSearchParams({ chatId: props.chatId, format }).toString()}`;
  return (
    <Space size={4}>
      <Button size="small" type="text" icon={<Eye size={15} />} onClick={() => window.open(exportUrl('html'), '_blank', 'noopener,noreferrer')} />
      <Button size="small" type="text" icon={<Download size={15} />} onClick={() => window.location.assign(exportUrl('html'))} />
      <Button size="small" type="text" onClick={() => window.location.assign(exportUrl('txt'))}>TXT</Button>
    </Space>
  );
}

function ArchivePolicy(props: { policy: unknown; onChanged: () => void }): ReactElement {
  const { message } = App.useApp();
  const record = asRecord(props.policy);
  return (
    <Card>
      <Form
        layout="vertical"
        initialValues={{
          archiveAllManagedGroups: record.archiveAllManagedGroups !== false,
          communityMemberAccess: record.communityMemberAccess === true,
          retentionDays: record.retentionDays ?? '',
          scopeIds: asArray(record.scopeIds).join('\n')
        }}
        onValuesChange={async (_changed, values) => {
          try {
            await api('/api/v1/chat/archive-policy', {
              method: 'POST',
              bodyJson: {
                archiveAllManagedGroups: values.archiveAllManagedGroups,
                communityMemberAccess: values.communityMemberAccess,
                retentionDays: values.retentionDays ? Number(values.retentionDays) : null,
                scopeIds: String(values.scopeIds ?? '').split(/\s+/).filter(Boolean)
              }
            });
            props.onChanged();
          } catch (error) {
            message.error(errorMessage(error));
          }
        }}
      >
        <Form.Item name="archiveAllManagedGroups" label="Archive all managed groups" valuePropName="checked"><Switch /></Form.Item>
        <Form.Item name="communityMemberAccess" label="Community member access" valuePropName="checked"><Switch /></Form.Item>
        <Form.Item name="retentionDays" label="Retention days"><Input type="number" /></Form.Item>
        <Form.Item name="scopeIds" label="Manual scope IDs"><Input.TextArea rows={6} /></Form.Item>
      </Form>
    </Card>
  );
}

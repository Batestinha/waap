import type { ReactElement } from 'react';
import { useMemo, useState } from 'react';
import { Alert, App, Button, Card, DatePicker, Descriptions, Drawer, Form, Input, InputNumber, Select, Space, Statistic, Switch, Tabs, Typography } from 'antd';
import { Download, Eye, FileJson, FileText } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceList } from '../../components/ResourceList';
import { ResourceView } from '../../components/ResourceView';
import { StatusTag } from '../../components/StatusTag';
import { asArray, asRecord, stringValue } from '../../components/value';
import type { ChatArchiveState } from '../../types';
import { api, errorMessage, withQueryParams } from '../../api/client';

export function ArchivePage(props: RoutedPageProps): ReactElement {
  const [filters, setFilters] = useState({ query: '', chatId: '', authorWid: '', since: '', until: '', limit: '50' });
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId || undefined;
  const query = useMemo(() => {
    const entries = Object.entries({ ...filters, runtimeBindingId })
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim() !== '');
    return new URLSearchParams(entries);
  }, [filters, runtimeBindingId]);
  const archive = useOptionalPageData<ChatArchiveState>(runtimeBindingId ? `/api/v1/chat/archive?${query.toString()}` : null, props.refreshKey, props.onAuthLost);
  const [selectedMessage, setSelectedMessage] = useState<unknown | null>(null);

  if (!runtimeBindingId) {
    return <Alert type="info" showIcon message="Select a bot in the header to browse chat archive data and retention policy." />;
  }

  return (
    <AsyncBoundary state={archive}>
      {(data) => {
        const chats = asArray(data.chats).map(asRecord);
        const results = asArray(data.results);
        return (
          <>
            <Tabs
              items={[
                {
                  key: 'conversations',
                  label: 'Conversations',
                  children: (
                    <Space direction="vertical" size="large" className="full-width">
                      <ArchiveSummary data={data} />
                      <ArchiveSearchCard chats={chats} filters={filters} setFilters={setFilters} onSearch={archive.reload} />
                      <Card title="Archived Chats">
                      <ArchiveChatGroups chats={chats} filters={filters} runtimeBindingId={runtimeBindingId} onSelectChat={(chatId) => setFilters((current) => ({ ...current, chatId }))} />
                      </Card>
                      <Card title="Transcript Results">
                        <ResourceList rows={results} onInspect={setSelectedMessage} />
                      </Card>
                      <Card title="Community Grouping">
                        <ResourceList rows={communityRows(chats)} preferredColumns={['communityName', 'scopeId', 'chatCount', 'archivedMessageCount']} />
                      </Card>
                    </Space>
                  )
                },
                {
                  key: 'policy',
                  label: 'Retention & Capture Policy',
                  children: <ArchivePolicy policy={data.policy} runtimeBindingId={runtimeBindingId} onChanged={archive.reload} />
                }
              ]}
            />
            <Drawer title="Message Detail" open={selectedMessage !== null} onClose={() => setSelectedMessage(null)} width={720}>
              <Space direction="vertical" size="large" className="full-width">
                <MessageMediaLinks message={selectedMessage} runtimeBindingId={runtimeBindingId} />
                <ResourceView value={selectedMessage} />
              </Space>
            </Drawer>
          </>
        );
      }}
    </AsyncBoundary>
  );
}

function ArchiveSummary(props: { data: ChatArchiveState }): ReactElement {
  const chats = asArray(props.data.chats).map(asRecord);
  const database = asRecord(props.data.database);
  const totalMessages = chats.reduce((sum, chat) => sum + Number(chat.archivedMessageCount ?? chat.messageCount ?? 0), 0);
  const retired = chats.filter((chat) => chat.retired === true).length;
  return (
    <div className="page-grid three-column">
      <Card><Statistic title="Archived Chats" value={chats.length} suffix={`${retired} retired`} /></Card>
      <Card><Statistic title="Archived Messages" value={totalMessages} /></Card>
      <Card>
        <Descriptions size="small" column={1}>
          <Descriptions.Item label="Database"><StatusTag value={database.ok === false ? 'attention' : 'ok'} /></Descriptions.Item>
          <Descriptions.Item label="Message">{stringValue(database.message ?? database.error, 'healthy')}</Descriptions.Item>
        </Descriptions>
      </Card>
    </div>
  );
}

function ArchiveSearchCard(props: {
  chats: Array<Record<string, unknown>>;
  filters: ArchiveFilters;
  setFilters: (updater: (current: ArchiveFilters) => ArchiveFilters) => void;
  onSearch: () => void;
}): ReactElement {
  return (
    <Card title="Search">
      <Space wrap>
        <Input.Search placeholder="Search messages" value={props.filters.query} onChange={(event) => props.setFilters((current) => ({ ...current, query: event.target.value }))} onSearch={props.onSearch} />
        <Select
          allowClear
          showSearch
          placeholder="Chat"
          style={{ minWidth: 260 }}
          value={props.filters.chatId || undefined}
          options={props.chats.map((chat) => ({ value: stringValue(chat.chatId), label: stringValue(chat.name ?? chat.chatId) }))}
          onChange={(value) => props.setFilters((current) => ({ ...current, chatId: value ?? '' }))}
        />
        <Input placeholder="Author WID" value={props.filters.authorWid} onChange={(event) => props.setFilters((current) => ({ ...current, authorWid: event.target.value }))} />
        <InputNumber min={1} max={100} value={Number(props.filters.limit || 50)} onChange={(value) => props.setFilters((current) => ({ ...current, limit: value ? String(value) : '' }))} addonAfter="results" />
        <DatePicker.RangePicker onChange={(_dates, strings) => props.setFilters((current) => ({ ...current, since: strings[0] ?? '', until: strings[1] ?? '' }))} />
        <Button onClick={() => props.setFilters(() => ({ query: '', chatId: '', authorWid: '', since: '', until: '', limit: '50' }))}>Clear</Button>
      </Space>
    </Card>
  );
}

type ArchiveFilters = {
  query: string;
  chatId: string;
  authorWid: string;
  since: string;
  until: string;
  limit: string;
};

function ArchiveChatGroups(props: { chats: Array<Record<string, unknown>>; filters: ArchiveFilters; runtimeBindingId: string; onSelectChat: (chatId: string) => void }): ReactElement {
  const groups = new Map<string, Array<Record<string, unknown>>>();
  for (const chat of props.chats) {
    const community = stringValue(chat.communityDisplayName ?? chat.communityName ?? chat.communityChatId ?? chat.communityId, 'Ungrouped');
    groups.set(community, [...(groups.get(community) ?? []), chat]);
  }
  if (!props.chats.length) {
    return <Typography.Text type="secondary">No archived chats yet.</Typography.Text>;
  }
  return (
    <Space direction="vertical" size="large" className="full-width archive-community-list">
      {Array.from(groups.entries()).map(([community, chats]) => (
        <section className="archive-community" key={community}>
          <Typography.Title level={5}>{community}</Typography.Title>
          <ResourceList
            rows={chats}
            preferredColumns={['name', 'chatId', 'archivedMessageCount', 'firstMessageAt', 'lastMessageAt', 'scopeId', 'retired']}
            actions={(row) => {
              const chatId = stringValue(asRecord(row).chatId);
              return (
                <Space size={4}>
                  <Button size="small" type="text" onClick={() => props.onSelectChat(chatId)}>Search</Button>
                  <ArchiveExportButtons chatId={chatId} filters={props.filters} runtimeBindingId={props.runtimeBindingId} />
                </Space>
              );
            }}
          />
        </section>
      ))}
    </Space>
  );
}

function ArchiveExportButtons(props: { chatId: string; filters: ArchiveFilters; runtimeBindingId: string }): ReactElement {
  const exportUrl = (format: string, disposition = 'attachment') => {
    const params = new URLSearchParams({ chatId: props.chatId, format });
    params.set('runtimeBindingId', props.runtimeBindingId);
    params.set('disposition', disposition);
    if (props.filters.since) params.set('since', props.filters.since);
    if (props.filters.until) params.set('until', props.filters.until);
    return `/api/v1/chat/archive-export?${params.toString()}`;
  };
  return (
    <Space size={4}>
      <Button size="small" type="text" icon={<Eye size={15} />} onClick={() => window.open(exportUrl('html', 'inline'), '_blank', 'noopener,noreferrer')} />
      <Button size="small" type="text" icon={<Download size={15} />} onClick={() => window.location.assign(exportUrl('html'))} />
      <Button size="small" type="text" icon={<FileText size={15} />} onClick={() => window.location.assign(exportUrl('txt'))}>TXT</Button>
      <Button size="small" type="text" icon={<FileJson size={15} />} onClick={() => window.location.assign(exportUrl('json'))}>JSON</Button>
    </Space>
  );
}

function ArchivePolicy(props: { policy: unknown; runtimeBindingId: string; onChanged: () => void }): ReactElement {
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
          scopeIds: asArray(record.scopeIds).map(String)
        }}
        onValuesChange={async (_changed, values) => {
          try {
            await api('/api/v1/chat/archive-policy', {
              method: 'POST',
              bodyJson: {
                archiveAllManagedGroups: values.archiveAllManagedGroups,
                communityMemberAccess: values.communityMemberAccess,
                retentionDays: values.retentionDays ? Number(values.retentionDays) : null,
                scopeIds: Array.isArray(values.scopeIds) ? values.scopeIds : [],
                runtimeBindingId: props.runtimeBindingId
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
        <Form.Item name="scopeIds" label="Manual scope IDs"><Select mode="tags" tokenSeparators={[',', '\n']} /></Form.Item>
      </Form>
    </Card>
  );
}

function MessageMediaLinks(props: { message: unknown | null; runtimeBindingId: string }): ReactElement | null {
  const record = asRecord(props.message);
  const mediaRows = [
    ...asArray(record.media),
    ...asArray(record.mediaItems),
    ...(record.mediaId ? [{ mediaId: record.mediaId, filename: record.mediaFilename }] : [])
  ].map(asRecord);
  if (!mediaRows.length) return null;
  return (
    <Card title="Media">
      <Space direction="vertical" className="full-width">
        {mediaRows.map((media, index) => {
          const mediaId = stringValue(media.mediaId ?? media.id);
          return (
            <Space key={mediaId || index} wrap>
              <Typography.Text>{stringValue(media.filename ?? media.name ?? mediaId, 'media')}</Typography.Text>
              <Button disabled={!mediaId} href={withQueryParams(`/api/v1/chat/archive/media/${encodeURIComponent(mediaId)}/download`, { runtimeBindingId: props.runtimeBindingId })} icon={<Download size={15} />}>Download</Button>
            </Space>
          );
        })}
      </Space>
    </Card>
  );
}

function communityRows(chats: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const rows = new Map<string, Record<string, unknown>>();
  for (const chat of chats) {
    const communityName = stringValue(chat.communityName ?? chat.communityId ?? 'Ungrouped');
    const scopeId = stringValue(chat.scopeId);
    const key = `${communityName}:${scopeId}`;
    const current = rows.get(key) ?? { communityName, scopeId, chatCount: 0, archivedMessageCount: 0 };
    current.chatCount = Number(current.chatCount) + 1;
    current.archivedMessageCount = Number(current.archivedMessageCount) + Number(chat.archivedMessageCount ?? chat.messageCount ?? 0);
    rows.set(key, current);
  }
  return [...rows.values()];
}

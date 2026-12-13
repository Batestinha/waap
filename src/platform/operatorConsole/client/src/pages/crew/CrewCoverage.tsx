import { useEffect, useState, type ReactElement } from 'react';
import { Alert, Card, Checkbox, Space, Spin, Table, Tag, Typography } from '@m3/ui';
import { errorMessage } from '../../api/client';
import { ORIGIN_LABEL, ProfileCell, runAction, type CrewChat, type CrewChats } from './crewModel';

/** Membership gaps the crew readiness check found for one worker: not a member, not an admin, not checked yet. */
export type CoverageGap = { chatId: string; state: 'known' | 'unknown'; member: boolean; admin: boolean };

/**
 * Bot Profiles console (user 12-10, mockup "Crew"): can each crew bot stand in for the other? One row per chat of the
 * crew, one column per bot: what it uses there, and what keeps it from standing in (not in the group, not an admin).
 */
export function CrewCoverage(props: { crewId: string; gaps: Record<string, CoverageGap[]>; refreshKey: number; onOpen?: (id: string) => void }): ReactElement {
  const [gapsOnly, setGapsOnly] = useState(false);
  const [data, setData] = useState<CrewChats | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setError(null); setData(null);
    runAction<CrewChats>('crew.chats', { crewId: props.crewId, peopleLimit: 1 })
      .then(result => { if (live) setData(result); }).catch((failure: unknown) => { if (live) setError(errorMessage(failure)); });
    return () => { live = false; };
  }, [props.crewId, props.refreshKey]);
  if (error) return <Alert type="error" showIcon message={error} />;
  if (!data) return <Spin />;
  const rows = [...data.communities.flatMap(unit => unit.chats.map(chat => ({ chat, context: `${unit.name} · ${ORIGIN_LABEL[chat.origin ?? ''] ?? 'group'}` }))),
    ...data.groups.map(chat => ({ chat, context: 'Group' }))];
  const gapFor = (bindingId: string, chatId: string) => props.gaps[bindingId]?.find(gap => gap.chatId === chatId);
  const incomplete = rows.filter(row => data.bots.some(bot => !row.chat.cells[bot.bindingId]?.present || gapFor(bot.bindingId, row.chat.chatId)));
  const missing = incomplete.length;
  const visible = gapsOnly ? incomplete : rows;
  const unchecked = rows.some(row => data.bots.some(bot => gapFor(bot.bindingId, row.chat.chatId)?.state === 'unknown'));
  return <Card size="small" className="crew-section" title={<Space wrap><span>Coverage</span>
    <Typography.Text type="secondary">can each bot stand in for the other in every chat?</Typography.Text></Space>}
    extra={!rows.length || !data.bots.length ? <Tag>Coverage not checked</Tag> : data.bots.length > 1 ? unchecked ? <Tag color="gold">Checks incomplete</Tag> : missing ? <Tag color="gold">{missing} {missing === 1 ? 'gap' : 'gaps'}</Tag> : <Tag color="green">No gaps</Tag> : null}>
    <Checkbox checked={gapsOnly} onChange={event => setGapsOnly(event.target.checked)}>Gaps and unchecked only</Checkbox>
    <Table<{ chat: CrewChat; context: string }> size="small" rowKey={row => row.chat.chatId} dataSource={visible} locale={{ emptyText: rows.length ? "No matching gaps" : "No chats checked" }} scroll={{ x: 'max-content' }}
      onRow={row => props.onOpen ? { onClick: () => props.onOpen?.(row.chat.chatId), style: { cursor: 'pointer' } } : {}}
      pagination={visible.length > 20 ? { pageSize: 20, size: 'small' } : false}
      columns={[
        { title: 'Chat', key: 'chat', fixed: 'left', width: 168, render: (_, row) => <div className="crew-chat-name"><button type="button" className="crew-chat-open" onClick={event => { event.stopPropagation(); props.onOpen?.(row.chat.chatId); }}>{row.chat.displayName}</button>
          <Typography.Text type="secondary">{row.context}</Typography.Text></div> },
        ...data.bots.map(bot => ({ title: bot.name, key: bot.bindingId, render: (_: unknown, row: { chat: CrewChat }) => {
          const gap = gapFor(bot.bindingId, row.chat.chatId);
          const cell = row.chat.cells[bot.bindingId];
          return <Space size={4} wrap>
            {gap && !cell?.present ? null : <ProfileCell cell={cell} />}
            {gap ? gap.state === 'unknown' ? <Tag>Not checked yet</Tag> : !gap.member ? <Tag color="red">Not a member</Tag> : !gap.admin ? <Tag color="orange">Not admin</Tag> : null : null}
          </Space>;
        } }))
      ]} />
  </Card>;
}

import { useState, type ReactElement } from 'react';
import { App, Radio, Space, Typography } from '@m3/ui';
import { errorMessage } from '../../api/client';
import { runAction, type FixtureStatus } from './crewModel';

type Mark = 'production' | 'fixture' | 'inherit';

/**
 * The waap fixture flag of one chat (user 12-10): a test group or production, for every bot alike. A chat of a community
 * can follow its community's main group instead of a mark of its own. Saves on change.
 */
export function ChatFixtureControl(props: { chatId: string; status: FixtureStatus; inCommunity: boolean; communityRoot?: boolean; onChanged: () => void }): ReactElement {
  const { message } = App.useApp();
  const initial: Mark = props.status.reason === 'marked' ? props.status.fixture ? 'fixture' : 'production'
    : props.inCommunity && props.status.reason === 'community' ? 'inherit' : props.status.fixture ? 'fixture' : 'production';
  const [mark, setMark] = useState<Mark>(initial);
  const [saving, setSaving] = useState(false);
  const change = async (next: Mark) => {
    const previous = mark;
    setMark(next); setSaving(true);
    try { await runAction('chat.fixture.set', { chatId: props.chatId, mark: next }); props.onChanged(); }
    catch (failure) { setMark(previous); message.error(errorMessage(failure)); }
    finally { setSaving(false); }
  };
  const hint = props.status.reason === 'canary' && props.status.fixture ? 'A WhatsApp Web canary group: a test group unless marked otherwise.'
    : props.status.reason === 'community' ? `Follows its community: ${props.status.fixture ? 'a test community' : 'production'}.`
      : props.status.source === 'grandfathered' ? 'Marked on 12-10 with the other old test groups.'
        : props.status.source === 'creation' ? 'Marked when it was created.' : null;
  const rootHint = props.communityRoot ? 'Its community\'s groups follow this main group unless marked themselves.' : null;
  return <Space direction="vertical" size={4} className="full-width">
    <Typography.Text strong>Test group</Typography.Text>
    <Radio.Group size="small" optionType="button" value={mark} disabled={saving} aria-label="Test group or production"
      onChange={event => void change(event.target.value as Mark)} options={[
        { value: 'production', label: 'Production' }, { value: 'fixture', label: 'Test group (fixture)' },
        ...(props.inCommunity ? [{ value: 'inherit' as Mark, label: 'Follow its community' }] : [])]} />
    {hint ? <Typography.Text type="secondary">{hint}</Typography.Text> : null}
    {rootHint ? <Typography.Text type="secondary">{rootHint}</Typography.Text> : null}
  </Space>;
}

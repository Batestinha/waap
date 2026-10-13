import type { ReactElement } from 'react';
import { Alert, Button, Card, Descriptions, List, Progress, Space, Tag, Timeline, Typography } from 'antd';
import { Download, ExternalLink, MapPin } from 'lucide-react';
import { asArray, asRecord, stringValue } from '../../components/value';

export function ArchiveObjectView(props: { message: unknown }): ReactElement | null {
  const message = asRecord(props.message);
  const view = asRecord(message.objectView);
  let object: ReactElement | null;
  switch (stringValue(view.kind)) {
    case 'poll':
      object = <PollView view={view} />;
      break;
    case 'event':
      object = <EventView view={view} />;
      break;
    case 'location':
      object = <LocationView view={view} />;
      break;
    case 'contacts':
      object = <ContactsView view={view} />;
      break;
    case 'interactive_response':
      object = <InteractiveResponseView view={view} />;
      break;
    case 'unsupported':
      object = <Alert showIcon type="info" message="Unsupported WhatsApp object" description={stringValue(view.detectedType, 'Unknown type')} />;
      break;
    default:
      object = null;
  }
  const hasActivity = asArray(message.objectStateEvents).length > 0;
  if (!object && !hasActivity) {
    return null;
  }
  return (
    <Space direction="vertical" size="large" className="full-width">
      {object}
      {hasActivity ? <ObjectStateTimeline message={message} hidePollVoters={view.hideParticipantName === true} /> : null}
    </Space>
  );
}

function ObjectStateTimeline(props: { message: Record<string, unknown>; hidePollVoters: boolean }): ReactElement | null {
  const pollTitle = stringValue(asRecord(props.message.objectView).question, 'this poll');
  const events = asArray(props.message.objectStateEvents)
    .map(asRecord)
    .sort((left, right) => stringValue(left.occurredAt).localeCompare(stringValue(right.occurredAt)));
  if (events.length === 0) {
    return null;
  }
  const latestPollVoteByIdentity = new Map<string, Record<string, unknown>>();
  const items = events.map((event) => {
    const transition = pollVoteTransition(event, latestPollVoteByIdentity);
    const actorIdentityId = stringValue(asRecord(event.actorIdentity).identityId);
    if (stringValue(event.eventKind) === 'POLL_VOTE' && actorIdentityId) {
      latestPollVoteByIdentity.set(actorIdentityId, event);
    }
    return {
      children: (
        <Space direction="vertical" size={1}>
          <Typography.Text>{objectStateEventText(event, props.hidePollVoters, transition, pollTitle)}</Typography.Text>
          <Typography.Text type="secondary">{stringValue(event.occurredAt)}</Typography.Text>
        </Space>
      )
    };
  });
  return (
    <Card title="Object activity">
      <Timeline items={items} />
    </Card>
  );
}

function objectStateEventText(
  event: Record<string, unknown>,
  hidePollVoters: boolean,
  pollTransition?: 'voted' | 'changed' | 'cleared' | undefined,
  pollTitle = 'this poll'
): string {
  const kind = stringValue(event.eventKind);
  const payload = asRecord(event.payload);
  const identity = asRecord(event.actorIdentity);
  const actor = kind === 'POLL_VOTE' && hidePollVoters
    ? 'Anonymous voter'
    : stringValue(identity.displayName, 'Participant');
  if (kind === 'POLL_VOTE') {
    const options = asArray(payload.selectedOptions)
      .map(asRecord)
      .map((option) => stringValue(option.name, stringValue(option.id, String(option.ordinal ?? ''))))
      .filter(Boolean);
    return event.removed === true || options.length === 0
      ? `${actor} removed his vote from “${pollTitle}”`
      : pollTransition === 'changed'
        ? `${actor} changed his vote in “${pollTitle}” to: ${options.join(', ')}`
        : `${actor} voted in “${pollTitle}” with: ${options.join(', ')}`;
  }
  if (kind === 'EVENT_RESPONSE') {
    const guestCount = numberValue(payload.guestCount);
    return `${actor} responded: ${stringValue(payload.response, 'unknown')}${guestCount > 0 ? ` (+${guestCount})` : ''}`;
  }
  if (kind === 'LIVE_LOCATION') {
    const location = asRecord(payload.location);
    const coordinates = [location.latitude, location.longitude]
      .filter((value) => typeof value === 'number')
      .join(', ');
    return `${actor} updated a live location${coordinates ? `: ${coordinates}` : ''}`;
  }
  if (kind === 'MESSAGE_EDIT') {
    const before = asRecord(payload.before);
    const after = asRecord(payload.after);
    return `${actor} edited: ${stringValue(before.bodyText, stringValue(before.messageType, 'message'))} to: ${stringValue(after.bodyText, stringValue(after.messageType, 'message'))}`;
  }
  return `${actor} updated this object`;
}

function pollVoteTransition(
  event: Record<string, unknown>,
  latestByIdentity: ReadonlyMap<string, Record<string, unknown>>
): 'voted' | 'changed' | 'cleared' | undefined {
  if (stringValue(event.eventKind) !== 'POLL_VOTE') {
    return undefined;
  }
  const actorIdentityId = stringValue(asRecord(event.actorIdentity).identityId);
  const selected = pollSelectionKeys(asRecord(event.payload));
  if (event.removed === true || selected.length === 0) {
    return 'cleared';
  }
  const previous = actorIdentityId ? latestByIdentity.get(actorIdentityId) : undefined;
  if (!previous || previous.removed === true) {
    return 'voted';
  }
  const previousSelected = pollSelectionKeys(asRecord(previous.payload));
  return previousSelected.length > 0
    && (previousSelected.length !== selected.length || previousSelected.some((key, index) => key !== selected[index]))
    ? 'changed'
    : 'voted';
}

function pollSelectionKeys(payload: Record<string, unknown>): string[] {
  return asArray(payload.selectedOptions)
    .map(asRecord)
    .map((option) => `${stringValue(option.id)}\0${stringValue(option.name)}\0${String(option.ordinal ?? '')}`)
    .sort();
}

function PollView(props: { view: Record<string, unknown> }): ReactElement {
  const options = asArray(props.view.options).map(asRecord);
  const totalVoters = numberValue(props.view.totalVoters);
  const selectable = numberValue(props.view.selectableOptionsCount);
  return (
    <Card title={stringValue(props.view.question, 'Poll')} extra={<Tag>{totalVoters} voter{totalVoters === 1 ? '' : 's'}</Tag>}>
      <Space direction="vertical" size="middle" className="full-width">
        <Typography.Text type="secondary">
          {selectable === 1 ? 'Choose one option' : selectable > 1 ? `Choose up to ${selectable}` : 'Multiple selections allowed'}
          {props.view.endsAt ? ` · Ended ${stringValue(props.view.endsAt)}` : ''}
        </Typography.Text>
        <List
          dataSource={options}
          renderItem={(option) => {
            const votes = numberValue(option.voteCount);
            const voters = asArray(option.voters).map(asRecord);
            return (
              <List.Item>
                <Space direction="vertical" size={2} className="full-width">
                  <Space className="full-width" style={{ justifyContent: 'space-between' }}>
                    <Typography.Text>{numberValue(option.ordinal)}. {stringValue(option.name, stringValue(option.id))}</Typography.Text>
                    <Typography.Text strong>{votes}</Typography.Text>
                  </Space>
                  <Progress percent={totalVoters > 0 ? Math.round(votes / totalVoters * 100) : 0} showInfo={false} size="small" />
                  {voters.length > 0 ? (
                    <Typography.Text type="secondary">
                      {voters.map((voter) => stringValue(voter.displayName, stringValue(voter.wid))).join(', ')}
                    </Typography.Text>
                  ) : null}
                </Space>
              </List.Item>
            );
          }}
        />
      </Space>
    </Card>
  );
}

function EventView(props: { view: Record<string, unknown> }): ReactElement {
  const location = asRecord(props.view.location);
  const rsvp = asRecord(props.view.rsvp);
  return (
    <Card title={stringValue(props.view.title, 'Event')} extra={props.view.cancelled === true ? <Tag color="red">Cancelled</Tag> : <Tag color="green">Scheduled</Tag>}>
      <Descriptions column={1} size="small">
        {props.view.description ? <Descriptions.Item label="Description">{stringValue(props.view.description)}</Descriptions.Item> : null}
        {props.view.startsAt ? <Descriptions.Item label="Starts">{stringValue(props.view.startsAt)}</Descriptions.Item> : null}
        {props.view.endsAt ? <Descriptions.Item label="Ends">{stringValue(props.view.endsAt)}</Descriptions.Item> : null}
        {Object.keys(location).length > 0 ? <Descriptions.Item label="Location"><LocationSummary location={location} /></Descriptions.Item> : null}
        {props.view.joinLink ? (
          <Descriptions.Item label="Join">
            <Button type="link" size="small" icon={<ExternalLink size={14} />} href={stringValue(props.view.joinLink)} target="_blank" rel="noreferrer">Open link</Button>
          </Descriptions.Item>
        ) : null}
        <Descriptions.Item label="Extra guests">{props.view.extraGuestsAllowed === true ? 'Allowed' : 'Not allowed'}</Descriptions.Item>
        {Object.keys(rsvp).length > 0 ? (
          <Descriptions.Item label="RSVP snapshot">
            <Space wrap>
              <Tag color="green">{numberValue(rsvp.going)} going</Tag>
              <Tag color="gold">{numberValue(rsvp.maybe)} maybe</Tag>
              <Tag>{numberValue(rsvp.notGoing)} not going</Tag>
              {numberValue(rsvp.extraGuests) > 0 ? <Tag color="blue">+{numberValue(rsvp.extraGuests)} guests</Tag> : null}
            </Space>
          </Descriptions.Item>
        ) : null}
      </Descriptions>
    </Card>
  );
}

function LocationView(props: { view: Record<string, unknown> }): ReactElement {
  return (
    <Card title={props.view.live === true ? 'Live location' : 'Location'} extra={<MapPin size={17} />}>
      <Space direction="vertical" size="small">
        <LocationSummary location={asRecord(props.view.location)} />
        {props.view.updatedAt ? <Typography.Text type="secondary">Updated {stringValue(props.view.updatedAt)}</Typography.Text> : null}
      </Space>
    </Card>
  );
}

function LocationSummary(props: { location: Record<string, unknown> }): ReactElement {
  const coordinates = [props.location.latitude, props.location.longitude]
    .filter((value) => typeof value === 'number')
    .join(', ');
  const locationLink = props.location.mapUrl ?? props.location.url;
  return (
    <Space direction="vertical" size={2}>
      {props.location.name ? <Typography.Text strong>{stringValue(props.location.name)}</Typography.Text> : null}
      {props.location.address ? <Typography.Text>{stringValue(props.location.address)}</Typography.Text> : null}
      {props.location.description ? <Typography.Text type="secondary">{stringValue(props.location.description)}</Typography.Text> : null}
      {coordinates ? <Typography.Text code>{coordinates}</Typography.Text> : null}
      {locationLink ? (
        <Button type="link" size="small" icon={<ExternalLink size={14} />} href={stringValue(locationLink)} target="_blank" rel="noreferrer">Open location</Button>
      ) : null}
    </Space>
  );
}

function ContactsView(props: { view: Record<string, unknown> }): ReactElement {
  const contacts = asArray(props.view.contacts).map(asRecord);
  return (
    <Card title={`Contact${contacts.length === 1 ? '' : 's'}`}>
      <List
        dataSource={contacts}
        renderItem={(contact, index) => {
          const displayName = stringValue(contact.displayName, `Contact ${index + 1}`);
          const phones = asArray(contact.phones).map(String);
          const vcard = stringValue(contact.vcard);
          return (
            <List.Item
              {...(vcard
                ? {
                    actions: [
                      <Button key="vcard" size="small" icon={<Download size={14} />} onClick={() => downloadVcard(displayName, vcard)}>Download vCard</Button>
                    ]
                  }
                : {})}
            >
              <List.Item.Meta
                title={<Space>{displayName}{contact.selfContact === true ? <Tag>Self</Tag> : null}</Space>}
                description={phones.length > 0 ? phones.join(', ') : 'No phone fields retained'}
              />
            </List.Item>
          );
        }}
      />
    </Card>
  );
}

function InteractiveResponseView(props: { view: Record<string, unknown> }): ReactElement {
  return (
    <Card title="Interactive response" extra={<Tag>{stringValue(props.view.controlType, 'control')}</Tag>}>
      <Descriptions column={1} size="small">
        {props.view.selectedLabel ? <Descriptions.Item label="Selected">{stringValue(props.view.selectedLabel)}</Descriptions.Item> : null}
        {props.view.selectedId ? <Descriptions.Item label="Stable ID"><Typography.Text code copyable>{stringValue(props.view.selectedId)}</Typography.Text></Descriptions.Item> : null}
        {props.view.selectedIndex !== undefined ? <Descriptions.Item label="Index">{numberValue(props.view.selectedIndex)}</Descriptions.Item> : null}
      </Descriptions>
    </Card>
  );
}

function downloadVcard(displayName: string, vcard: string): void {
  const url = URL.createObjectURL(new Blob([vcard], { type: 'text/vcard;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${displayName.trim().replace(/[^a-z0-9._-]+/gi, '-') || 'contact'}.vcf`;
  anchor.click();
  URL.revokeObjectURL(url);
}

function numberValue(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

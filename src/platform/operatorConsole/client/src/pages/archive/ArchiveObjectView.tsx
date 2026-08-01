import type { ReactElement } from 'react';
import { Alert, Button, Card, Descriptions, List, Progress, Space, Tag, Typography } from 'antd';
import { Download, ExternalLink, MapPin } from 'lucide-react';
import { asArray, asRecord, stringValue } from '../../components/value';

export function ArchiveObjectView(props: { message: unknown }): ReactElement | null {
  const view = asRecord(asRecord(props.message).objectView);
  switch (stringValue(view.kind)) {
    case 'poll':
      return <PollView view={view} />;
    case 'event':
      return <EventView view={view} />;
    case 'location':
      return <LocationView view={view} />;
    case 'contacts':
      return <ContactsView view={view} />;
    case 'interactive_response':
      return <InteractiveResponseView view={view} />;
    case 'unsupported':
      return <Alert showIcon type="info" message="Unsupported WhatsApp object" description={stringValue(view.detectedType, 'Unknown type')} />;
    default:
      return null;
  }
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
  return (
    <Space direction="vertical" size={2}>
      {props.location.name ? <Typography.Text strong>{stringValue(props.location.name)}</Typography.Text> : null}
      {props.location.address ? <Typography.Text>{stringValue(props.location.address)}</Typography.Text> : null}
      {props.location.description ? <Typography.Text type="secondary">{stringValue(props.location.description)}</Typography.Text> : null}
      {coordinates ? <Typography.Text code>{coordinates}</Typography.Text> : null}
      {props.location.mapUrl ? (
        <Button type="link" size="small" icon={<ExternalLink size={14} />} href={stringValue(props.location.mapUrl)} target="_blank" rel="noreferrer">Open map</Button>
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

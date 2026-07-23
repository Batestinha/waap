import type { ReactElement } from 'react';
import { Select, Space, Typography } from 'antd';
import type { RuntimeContextBot, RuntimeContextSelection } from '../types';
import { StatusTag } from '../components/StatusTag';

interface RuntimeSelectOption {
  value: string;
  label: string;
  searchText: string;
  reference?: string | undefined;
  status: string;
}

export function RuntimeContextControls(props: {
  runtimeContext: RuntimeContextSelection;
}): ReactElement {
  const context = props.runtimeContext.state;
  const bots = context?.bots ?? [];
  const selectedBot = selectedRuntimeBot(bots, props.runtimeContext.selectedRuntimeBindingId);

  if (bots.length === 1 && selectedBot) {
    return (
      <Space wrap className="operator-runtime-controls">
        <Typography.Text type="secondary">Bot:</Typography.Text>
        <Typography.Text strong>{selectedBot.label}</Typography.Text>
        <StatusTag value={runtimeStatus(selectedBot)} positive={['running']} negative={['stopped']} />
      </Space>
    );
  }

  const options = bots.map(runtimeSelectOption);

  return (
    <Space wrap className="operator-runtime-controls">
      <Typography.Text type="secondary" className="operator-runtime-count">Bot</Typography.Text>
      <Select
        allowClear
        showSearch
        className="operator-runtime-select"
        loading={props.runtimeContext.loading}
        disabled={props.runtimeContext.loading || !bots.length}
        placeholder={props.runtimeContext.loading ? 'Loading bots' : 'Select bot to manage'}
        value={props.runtimeContext.selectedRuntimeBindingId || undefined}
        options={options}
        optionFilterProp="searchText"
        optionRender={(option) => {
          const data = option.data as RuntimeSelectOption;
          return (
            <Space direction="vertical" size={0} className="full-width">
              <Space size="small" wrap>
                <Typography.Text>{data.label}</Typography.Text>
                <StatusTag value={data.status} positive={['running']} negative={['stopped']} />
              </Space>
              {data.reference ? <Typography.Text type="secondary">{data.reference}</Typography.Text> : null}
            </Space>
          );
        }}
        onChange={(value) => props.runtimeContext.setSelectedRuntimeBindingId(value ?? '')}
      />
      {selectedBot ? <StatusTag value={runtimeStatus(selectedBot)} positive={['running']} negative={['stopped']} /> : null}
    </Space>
  );
}

function selectedRuntimeBot(bots: RuntimeContextBot[], runtimeBindingId: string): RuntimeContextBot | undefined {
  const selected = runtimeBindingId
    ? bots.find((bot) => bot.runtimeBindingId === runtimeBindingId)
    : undefined;
  return selected ?? (bots.length === 1 ? bots[0] : undefined);
}

function runtimeSelectOption(bot: RuntimeContextBot): RuntimeSelectOption {
  const reference = runtimeReference(bot);
  return {
    value: bot.runtimeBindingId,
    label: bot.label,
    ...(reference ? { reference } : {}),
    status: runtimeStatus(bot),
    searchText: [
      bot.label,
      reference,
      bot.runtimeBindingId,
      bot.whatsAppAccountId,
      bot.whatsAppSessionId,
      bot.envFile
    ].filter(Boolean).join(' ')
  };
}

function runtimeReference(bot: RuntimeContextBot): string {
  return [
    bot.whatsAppAccountDisplayName,
    bot.whatsAppSessionDisplayName,
    bot.envFile
  ].filter((value): value is string => Boolean(value?.trim() && value !== bot.label)).join(' / ');
}

function runtimeStatus(bot: RuntimeContextBot): string {
  if (bot.managed && bot.task === 'docker stop bot') {
    return 'stopping';
  }
  if (bot.managed && bot.task && !bot.running) {
    return 'starting';
  }
  return bot.running ? 'running' : 'stopped';
}

import { useLocation, useNavigate } from 'react-router-dom';
import type { ReactElement } from 'react';
import { Select, Space, Typography } from 'antd';
import type { RuntimeContextBot, RuntimeContextSelection } from '../types';
import { StatusTag } from '../components/StatusTag';
import { runtimeBotReference, runtimeBotStatus, selectedRuntimeBot } from '../app/runtimeContext';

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
  const navigate=useNavigate();
  const location=useLocation();
  const selectRuntime=(value:string) => {
    const params=new URLSearchParams(location.search);
    ['chatId','scopeId','cursor','messageSnapshot','mediaCursor','mediaSnapshot','focusMessage'].forEach(key => params.delete(key));
    value ? params.set('runtimeBindingId',value) : params.delete('runtimeBindingId');
    props.runtimeContext.setSelectedRuntimeBindingId(value);
    navigate({pathname:location.pathname,search:params.toString()});
  };
  const context = props.runtimeContext.state;
  const bots = context?.bots ?? [];
  const selectedBot = selectedRuntimeBot(bots, props.runtimeContext.selectedRuntimeBindingId);

  if (bots.length === 1 && selectedBot) {
    return (
      <Space wrap className="operator-runtime-controls">
        <Typography.Text type="secondary">Bot:</Typography.Text>
        <Typography.Text strong>{selectedBot.label}</Typography.Text>
        <StatusTag value={runtimeBotStatus(selectedBot)} positive={['running']} negative={['stopped']} />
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
        onChange={(value) => selectRuntime(value ?? '')}
      />
      {selectedBot ? <StatusTag value={runtimeBotStatus(selectedBot)} positive={['running']} negative={['stopped']} /> : null}
    </Space>
  );
}

function runtimeSelectOption(bot: RuntimeContextBot): RuntimeSelectOption {
  const reference = runtimeBotReference(bot);
  return {
    value: bot.runtimeBindingId,
    label: bot.label,
    ...(reference ? { reference } : {}),
    status: runtimeBotStatus(bot),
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

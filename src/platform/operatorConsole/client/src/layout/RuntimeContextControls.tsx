import type { ReactElement } from 'react';
import { Select, Space, Typography } from 'antd';
import type { RuntimeContextSelection } from '../types';

export function RuntimeContextControls(props: {
  runtimeContext: RuntimeContextSelection;
}): ReactElement {
  const context = props.runtimeContext.state;
  const bots = context?.bots ?? [];
  const runningCount = context?.counts.running ?? 0;
  const totalCount = context?.counts.total ?? 0;

  return (
    <Space wrap className="operator-runtime-controls">
      <Typography.Text className="operator-runtime-count">{runningCount} running / {totalCount} bots</Typography.Text>
      <Select
        allowClear
        className="operator-runtime-select"
        loading={props.runtimeContext.loading}
        disabled={props.runtimeContext.loading || !bots.length}
        placeholder="Select bot"
        value={props.runtimeContext.selectedRuntimeBindingId || undefined}
        options={bots.map((bot) => ({
          value: bot.runtimeBindingId,
          label: `${bot.label}${bot.running ? ' (running)' : ' (stopped)'}`
        }))}
        optionFilterProp="label"
        onChange={(value) => props.runtimeContext.setSelectedRuntimeBindingId(value ?? '')}
      />
    </Space>
  );
}

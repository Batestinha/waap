import type { ReactElement } from 'react';
import { useState } from 'react';
import { App, Button, Dropdown, Select, Space, Tooltip, Typography } from 'antd';
import type { MenuProps } from 'antd';
import { Play, RotateCw, Square, Trash2, Unlink } from 'lucide-react';
import type { RuntimeContextSelection, RuntimeContextState } from '../types';
import { api, errorMessage } from '../api/client';

type LifecycleAction = 'start' | 'stop' | 'restart';
type ForgetMode = 'link' | 'link-and-bot';
type BusyAction = LifecycleAction | `forget-${ForgetMode}`;

export function RuntimeContextControls(props: {
  runtimeContext: RuntimeContextSelection;
  refresh: () => void;
}): ReactElement {
  const { message, modal } = App.useApp();
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null);
  const context = props.runtimeContext.state;
  const bots = context?.bots ?? [];
  const selectedIds = props.runtimeContext.selectedRuntimeBindingIds;
  const selectedSet = new Set(selectedIds);
  const selectedBots = bots.filter((bot) => selectedSet.has(bot.runtimeBindingId));
  const hasSelection = selectedBots.length > 0;
  const canStart = selectedBots.some((bot) => !bot.running);
  const canStop = selectedBots.some((bot) => bot.running);
  const canRestart = canStop;
  const busy = busyAction !== null;
  const runningCount = context?.counts.running ?? 0;
  const totalCount = context?.counts.total ?? 0;

  const runLifecycle = async (action: LifecycleAction) => {
    if (!selectedIds.length) {
      return;
    }
    setBusyAction(action);
    try {
      const next = await api<RuntimeContextState>('/api/v1/runtime-context/lifecycle', {
        method: 'POST',
        bodyJson: { runtimeBindingIds: selectedIds, action }
      });
      props.runtimeContext.replaceState(next);
      message.success(lifecycleSuccessMessage(action));
      props.refresh();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setBusyAction(null);
    }
  };

  const runForget = async (mode: ForgetMode) => {
    if (!selectedIds.length) {
      return;
    }
    setBusyAction(`forget-${mode}`);
    try {
      const next = await api<RuntimeContextState>('/api/v1/runtime-context/forget', {
        method: 'POST',
        bodyJson: { runtimeBindingIds: selectedIds, mode, confirm: true }
      });
      props.runtimeContext.replaceState(next);
      message.success(mode === 'link' ? 'WhatsApp unlink requested.' : 'WhatsApp link and bot removal requested.');
      props.refresh();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setBusyAction(null);
    }
  };

  const confirmForget = (mode: ForgetMode) => {
    modal.confirm({
      title: mode === 'link' ? 'Forget WhatsApp link?' : 'Forget link and remove bot?',
      content: mode === 'link'
        ? 'Selected running bots will be stopped, the WhatsApp account will be unlinked, and bot deployments will remain available for relinking.'
        : 'Selected running bots will be stopped, the WhatsApp account will be unlinked, and bot deployments for those WhatsApp links will be removed.',
      okText: mode === 'link' ? 'Forget link' : 'Forget and remove bot',
      okButtonProps: { danger: true },
      onOk: () => runForget(mode)
    });
  };

  const forgetItems: MenuProps['items'] = [
    {
      key: 'link',
      label: 'Forget WhatsApp link',
      icon: <Unlink size={15} />,
      danger: true,
      disabled: !hasSelection || busy
    },
    {
      key: 'link-and-bot',
      label: 'Forget link and remove bot',
      icon: <Trash2 size={15} />,
      danger: true,
      disabled: !hasSelection || busy
    }
  ];

  return (
    <Space wrap className="operator-runtime-controls">
      <Typography.Text className="operator-runtime-count">{runningCount} running / {totalCount} bots</Typography.Text>
      <Select
        mode="multiple"
        allowClear
        maxTagCount="responsive"
        className="operator-runtime-select"
        loading={props.runtimeContext.loading}
        disabled={props.runtimeContext.loading || !bots.length}
        placeholder="Select bots"
        value={selectedIds}
        options={bots.map((bot) => ({
          value: bot.runtimeBindingId,
          label: `${bot.label}${bot.running ? ' (running)' : ' (stopped)'}`
        }))}
        optionFilterProp="label"
        onChange={(value) => props.runtimeContext.setSelectedRuntimeBindingIds(value)}
      />
      <Tooltip title="Start selected stopped bots">
        <Button
          icon={<Play size={15} />}
          disabled={!canStart || busy}
          loading={busyAction === 'start'}
          onClick={() => void runLifecycle('start')}
        >
          Start
        </Button>
      </Tooltip>
      <Tooltip title="Stop selected running bots">
        <Button
          icon={<Square size={15} />}
          disabled={!canStop || busy}
          loading={busyAction === 'stop'}
          onClick={() => void runLifecycle('stop')}
        >
          Stop
        </Button>
      </Tooltip>
      <Tooltip title="Restart selected running bots">
        <Button
          icon={<RotateCw size={15} />}
          disabled={!canRestart || busy}
          loading={busyAction === 'restart'}
          onClick={() => void runLifecycle('restart')}
        >
          Restart
        </Button>
      </Tooltip>
      <Dropdown
        disabled={!hasSelection || busy}
        menu={{
          items: forgetItems,
          onClick: ({ key }) => confirmForget(key as ForgetMode)
        }}
      >
        <Button danger icon={<Unlink size={15} />} loading={busyAction?.startsWith('forget') ?? false}>
          Forget
        </Button>
      </Dropdown>
    </Space>
  );
}

function lifecycleSuccessMessage(action: LifecycleAction): string {
  if (action === 'start') {
    return 'Bot start requested.';
  }
  if (action === 'stop') {
    return 'Bot stop requested.';
  }
  return 'Bot restart requested.';
}

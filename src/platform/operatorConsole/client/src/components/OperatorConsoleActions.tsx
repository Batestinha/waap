import { useFeedback } from "#ui";
import { ActionIcon } from './ActionIcon';
import type { ReactElement } from 'react';
import { Button, Popconfirm, Space, Tooltip } from '#ui';
import { ExternalLink, Eye, Play, RotateCw, Square } from "lucide-react";
import { Settings } from "#ui/icons";
import { useNavigate } from 'react-router-dom';
import { api, errorMessage } from '../api/client';
import type { OperatorConsoleOverviewAction, OperatorConsoleOverviewActionIcon } from '../types';

export function OperatorConsoleActions(props: {
  actions: OperatorConsoleOverviewAction[];
  reload: () => void;
  size?: 'small' | 'middle' | 'large' | undefined;
  className?: string | undefined;
  confirmationDescription?: string | undefined;
}): ReactElement | null {
  const navigate = useNavigate();
  const { message } = useFeedback();
  if (!props.actions.length) {
    return null;
  }
  const run = async (action: Extract<OperatorConsoleOverviewAction, { kind: 'request' }>) => {
    try {
      await api(action.path, { method: action.method, bodyJson: {} });
      message.success(`${action.label} completed.`);
      props.reload();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  return (
    <Space wrap size="small" className={props.className ?? 'overview-actions'}>
      {props.actions.map((action) => {
        const button = (
          <Button
            key={`${action.kind}-${action.label}-${action.path}`}
            size={props.size ?? 'small'}
            icon={operatorConsoleActionIcon(action.icon)}
            onClick={() => {
              if (action.kind === 'navigate') {
                navigate(action.path);
                return;
              }
              if (!action.confirm) {
                void run(action);
              }
            }}
          >
            {action.label}
          </Button>
        );
        if (action.kind === 'request' && action.confirm) {
          return (
            <Popconfirm
              key={`${action.kind}-${action.label}-${action.path}`}
              title={action.label}
              description={props.confirmationDescription ?? 'Confirm this runtime action.'}
              okText="Run"
              onConfirm={() => void run(action)}
            >
              {button}
            </Popconfirm>
          );
        }
        return button;
      })}
    </Space>
  );
}

export function operatorConsoleActionIcon(icon: OperatorConsoleOverviewActionIcon): ReactElement {
  const size = 15;
  const icons = {
    eye: <Eye size={size} />,
    settings: <Settings size={size} />,
    play: <Play size={size} />,
    stop: <Square size={size} />,
    restart: <RotateCw size={size} />,
    refresh: <ActionIcon name="refresh" />,
    external: <ExternalLink size={size} />
  } satisfies Record<OperatorConsoleOverviewActionIcon, ReactElement>;
  return (
    <Tooltip title={iconLabel(icon)}>
      {icons[icon]}
    </Tooltip>
  );
}

function iconLabel(icon: OperatorConsoleOverviewActionIcon): string {
  return icon === 'eye'
    ? 'Inspect'
    : icon === 'settings'
      ? 'Settings'
      : icon === 'play'
        ? 'Start'
        : icon === 'stop'
          ? 'Stop'
          : icon === 'restart'
            ? 'Restart'
            : icon === 'refresh'
              ? 'Refresh'
              : 'Open';
}

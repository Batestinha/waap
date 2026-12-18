import { useFeedback } from "#ui";
import { ActionIcon } from './ActionIcon';
import type { ReactElement } from 'react';
import { Button, ConfirmAction, Space, Tooltip } from '#ui';
import { ExternalLink, Eye, Play, RotateCw, Square } from "./ActionSymbols";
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
  const { toast } = useFeedback();
  if (!props.actions.length) {
    return null;
  }
  const run = async (action: Extract<OperatorConsoleOverviewAction, { kind: 'request' }>) => {
    try {
      await api(action.path, { method: action.method, bodyJson: {} });
      toast.success(`${action.label} completed.`);
      props.reload();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };
  return (
    <Space wrap size="small" className={props.className ?? 'overview-actions'}>
      {props.actions.map((action) => {
        const button = (
          <Button
            key={`${action.kind}-${action.label}-${action.path}`}
            variant="text"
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
            <ConfirmAction confirm={{ label: "Run", onPress: () => void run(action) }}
              key={`${action.kind}-${action.label}-${action.path}`}
              title={action.label}
              detail={props.confirmationDescription ?? 'Confirm this runtime action.'}
            >
              {button}
            </ConfirmAction>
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

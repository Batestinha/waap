import type { ReactElement } from 'react';
import { App, Button, Popconfirm, Space } from '@m3/ui';
import { Play } from 'lucide-react';
import type { OperatorConsoleActionDescriptor } from '../../types';
import { errorMessage, runOperatorAction } from '../../api/client';

export function QuickActions(props: { actions: OperatorConsoleActionDescriptor[] }): ReactElement | null {
  const { message } = App.useApp();
  const quickActions = props.actions.filter((action) => action.status === 'implemented' && !action.dangerous && action.mutation !== 'durable').slice(0, 4);
  if (!quickActions.length) {
    return null;
  }
  return (
    <Space wrap>
      {quickActions.map((action) => (
        <Button
          key={action.id}
          icon={<Play size={15} />}
          onClick={async () => {
            try {
              await runOperatorAction(action.id);
              message.success(`${action.title} completed.`);
            } catch (error) {
              message.error(errorMessage(error));
            }
          }}
        >
          {action.title}
        </Button>
      ))}
    </Space>
  );
}

export function DangerousActionButton(props: {
  action: OperatorConsoleActionDescriptor;
  body?: Record<string, unknown>;
  onDone?: () => void;
}): ReactElement {
  const { message } = App.useApp();
  return (
    <Popconfirm
      title={props.action.title}
      description={props.action.confirmation?.phrase ? `Confirm ${props.action.confirmation.phrase}.` : props.action.description}
      okText="Run"
      okButtonProps={{ danger: Boolean(props.action.dangerous) }}
      onConfirm={async () => {
        try {
          await runOperatorAction(props.action.id, props.action.dangerous ? { ...(props.body ?? {}), confirm: true } : props.body);
          message.success(`${props.action.title} completed.`);
          props.onDone?.();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }}
    >
      <Button danger={Boolean(props.action.dangerous)} icon={<Play size={15} />}>{props.action.title}</Button>
    </Popconfirm>
  );
}

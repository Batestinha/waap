import { useFeedback } from "#ui";
import type { ReactElement } from 'react';
import { Button, Popconfirm } from '#ui';
import { PageActions } from '../../components/PageActions';
import { Play } from 'lucide-react';
import type { OperatorConsoleActionDescriptor } from '../../types';
import { errorMessage, runOperatorAction } from '../../api/client';

export function QuickActions(props: { actions: OperatorConsoleActionDescriptor[] }): ReactElement | null {
  const { message } = useFeedback();
  const quickActions = props.actions.filter((action) => action.status === 'implemented' && !action.dangerous && action.mutation !== 'durable').slice(0, 4);
  if (!quickActions.length) {
    return null;
  }
  return <PageActions menu={quickActions.map(action => ({
    key: action.id, label: action.title, icon: <Play size={16} />,
    onClick: async () => {
      try {
        await runOperatorAction(action.id);
        message.success(`${action.title} completed.`);
      } catch (error) {
        message.error(errorMessage(error));
      }
    },
  }))} />;
}

export function DangerousActionButton(props: {
  action: OperatorConsoleActionDescriptor;
  body?: Record<string, unknown>;
  onDone?: () => void;
}): ReactElement {
  const { message } = useFeedback();
  return (
    <Popconfirm
      title={props.action.title}
      description={props.action.confirmation?.phrase ? `Confirm ${props.action.confirmation.phrase}.` : props.action.description}
      okText="Run"
      okButtonProps={{ destructive: Boolean(props.action.dangerous) }}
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
      <Button destructive={Boolean(props.action.dangerous)} icon={<Play size={15} />}>{props.action.title}</Button>
    </Popconfirm>
  );
}

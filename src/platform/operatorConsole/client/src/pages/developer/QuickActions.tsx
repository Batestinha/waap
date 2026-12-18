import { useFeedback } from "#ui";
import type { ReactElement } from 'react';
import { Button, ConfirmAction } from '#ui';
import { PageActions } from '../../components/PageActions';
import { Play } from '../../components/ActionSymbols';
import type { OperatorConsoleActionDescriptor } from '../../types';
import { errorMessage, runOperatorAction } from '../../api/client';

export function QuickActions(props: { actions: OperatorConsoleActionDescriptor[] }): ReactElement | null {
  const { toast } = useFeedback();
  const quickActions = props.actions.filter((action) => action.status === 'implemented' && !action.dangerous && action.mutation !== 'durable').slice(0, 4);
  if (!quickActions.length) {
    return null;
  }
  return <PageActions menu={quickActions.map(action => ({
    key: action.id, label: action.title, icon: <Play size={16} />,
    onClick: async () => {
      try {
        await runOperatorAction(action.id);
        toast.success(`${action.title} completed.`);
      } catch (error) {
        toast.error(errorMessage(error));
      }
    },
  }))} />;
}

export function DangerousActionButton(props: {
  action: OperatorConsoleActionDescriptor;
  body?: Record<string, unknown>;
  onDone?: () => void;
}): ReactElement {
  const { toast } = useFeedback();
  return (
    <ConfirmAction confirm={{ label: "Run", onPress: async () => {
        try {
          await runOperatorAction(props.action.id, props.action.dangerous ? { ...(props.body ?? {}), confirm: true } : props.body);
          toast.success(`${props.action.title} completed.`);
          props.onDone?.();
        } catch (error) {
          toast.error(errorMessage(error));
        }
      }, destructive: Boolean(props.action.dangerous) }}
      title={props.action.title}
      detail={props.action.confirmation?.phrase ? `Confirm ${props.action.confirmation.phrase}.` : props.action.description}
    >
      <Button destructive={Boolean(props.action.dangerous)} icon={<Play size={15} />}>{props.action.title}</Button>
    </ConfirmAction>
  );
}

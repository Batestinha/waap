import { useFeedback } from "#ui";
import { useCallback, useState } from 'react';
import { errorMessage, runOperatorAction } from '../api/client';

export interface OperatorActionRunOptions<T = unknown> {
  actionId: string;
  body?: Record<string, unknown>;
  confirm?: boolean;
  confirmTitle?: string;
  confirmContent?: string;
  successMessage?: string;
  /** Autosave updates the local draft without reloading or remounting the editor. */
  refreshOnSuccess?: boolean;
  onSuccess?: (result: T) => void;
  validateResult?: (result: T) => string | null | undefined;
}

export function useOperatorActionRunner(defaultOnSuccess?: () => void, runtimeBindingId?: string | undefined): {
  result: unknown | null;
  setResult: (value: unknown | null) => void;
  runAction: <T = unknown>(options: OperatorActionRunOptions<T>) => Promise<T | null>;
} {
  const { message, modal } = useFeedback();
  const [result, setResult] = useState<unknown | null>(null);

  const runAction = useCallback(async <T = unknown,>(options: OperatorActionRunOptions<T>): Promise<T | null> => {
    const execute = async (): Promise<T | null> => {
      try {
        const baseBody = runtimeBindingId ? { ...(options.body ?? {}), runtimeBindingId } : options.body;
        const body = options.confirm ? { ...(baseBody ?? {}), confirm: true } : baseBody;
        const payload = await runOperatorAction<T>(options.actionId, body ?? {});
        const validationError = options.validateResult?.(payload);
        if (validationError) {
          throw new Error(validationError);
        }
        setResult(payload);
        message.success(options.successMessage ?? 'Action completed.');
        options.onSuccess?.(payload);
        if (options.refreshOnSuccess !== false) defaultOnSuccess?.();
        return payload;
      } catch (error) {
        const text = errorMessage(error);
        setResult({ error: text });
        message.error(text);
        return null;
      }
    };

    if (!options.confirm) {
      return execute();
    }

    return new Promise<T | null>((resolve) => {
      modal.confirm({
        title: options.confirmTitle ?? 'Confirm action',
        content: options.confirmContent ?? 'This action changes operator-console state.',
        okButtonProps: { destructive: true },
        onOk: async () => {
          resolve(await execute());
        },
        onCancel: () => resolve(null)
      });
    });
  }, [defaultOnSuccess, message, modal, runtimeBindingId]);

  return { result, setResult, runAction };
}

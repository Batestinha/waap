import { useCallback, useState } from 'react';
import { App } from 'antd';
import { errorMessage, runOperatorAction } from '../api/client';

export interface OperatorActionRunOptions<T = unknown> {
  actionId: string;
  body?: Record<string, unknown>;
  confirm?: boolean;
  confirmTitle?: string;
  confirmContent?: string;
  successMessage?: string;
  onSuccess?: (result: T) => void;
}

export function useOperatorActionRunner(defaultOnSuccess?: () => void): {
  result: unknown | null;
  setResult: (value: unknown | null) => void;
  runAction: <T = unknown>(options: OperatorActionRunOptions<T>) => Promise<T | null>;
} {
  const { message, modal } = App.useApp();
  const [result, setResult] = useState<unknown | null>(null);

  const runAction = useCallback(async <T = unknown,>(options: OperatorActionRunOptions<T>): Promise<T | null> => {
    const execute = async (): Promise<T | null> => {
      try {
        const body = options.confirm ? { ...(options.body ?? {}), confirm: true } : options.body;
        const payload = await runOperatorAction<T>(options.actionId, body ?? {});
        setResult(payload);
        message.success(options.successMessage ?? 'Action completed.');
        options.onSuccess?.(payload);
        defaultOnSuccess?.();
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
        okButtonProps: { danger: true },
        onOk: async () => {
          resolve(await execute());
        },
        onCancel: () => resolve(null)
      });
    });
  }, [defaultOnSuccess, message, modal]);

  return { result, setResult, runAction };
}

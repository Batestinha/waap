import { useEffect, useState } from 'react';
import { Alert, Button, Space } from '@m3/ui';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { nativeControlOperationProgress, OperationResultSummary } from './NativeOperationResult';

type OperationTarget = { runtimeBindingId: string; onStatus?: ((status?: string) => void) | undefined } & (
  | { operationId: string; initial?: unknown; chatId?: never; controlId?: never }
  | { chatId: string; controlId: string; operationId?: never; initial?: unknown }
);

const OPERATIONS = '/api/v1/whatsapp/native-controls/operations';

export function NativeOperationStatus(props: OperationTarget) {
  const [result, setResult] = useState<unknown>(props.initial);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const { operationId, runtimeBindingId, chatId, controlId, initial } = props;

  useEffect(() => {
    const controller = new AbortController();
    if (initial) setResult(initial);
    const path = operationId
      ? withQueryParams(`${OPERATIONS}/${encodeURIComponent(operationId)}`, { runtimeBindingId })
      : withQueryParams(OPERATIONS, { runtimeBindingId, chatId, controlId });
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const response = await api(path, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setResult(response);
        setError('');
        const progress = nativeControlOperationProgress(response);
        if (progress?.status === 'queued' || progress?.status === 'running') timer = setTimeout(() => void load(), 3000);
      } catch (reason) {
        if (!controller.signal.aborted) setError(errorMessage(reason));
      }
    };
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [operationId, runtimeBindingId, chatId, controlId, revision, initial]);

  const operation = nativeControlOperationProgress(result);
  useEffect(() => { props.onStatus?.(operation?.status); }, [operation?.status, props.onStatus]);
  if (!operation && !error) {
    return operationId ? <Alert type="info" message="Loading operation…" /> : null;
  }
  const status = operation?.status;
  const label = controlId === 'community.dismantle' ? 'Community dismantling' : 'Dismantling';
  return <Space direction="vertical" className="full-width">
    {operation ? <Alert showIcon type={status === 'failed' ? 'error' : status === 'succeeded' ? 'success' : 'info'}
      message={`${label} · ${status}`} description={operation.error}
      action={chatId ? <Button size="small" href={withQueryParams('/operations/activity', {
        runtimeBindingId, operationId: operation.operationId
      })}>View in Activity</Button> : null} /> : null}
    {error ? <Alert type="warning" message="Could not read the operation" description={error}
      action={<Button size="small" onClick={() => setRevision(value => value + 1)}>Retry</Button>} /> : null}
    {result ? <OperationResultSummary result={result} /> : null}
  </Space>;
}

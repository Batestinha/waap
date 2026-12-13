import type { ReactElement } from 'react';
import { Alert, Space, Tag, Typography } from '@m3/ui';

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function OperationResultSummary(props: { result: unknown }): ReactElement | null {
  const steps = operationAttentionSteps(props.result);
  if (!steps.length) {
    return null;
  }
  const failedSteps = steps.filter((step) => step.status === 'failed' || step.status === 'partial');
  const participantSteps = steps.filter((step) => step.kind === 'participant');
  return (
    <Space direction="vertical" size="small" className="full-width">
      <Alert
        type={operationSummaryAlertType(steps, failedSteps)}
        showIcon
        message={operationSummaryMessage(steps, failedSteps, participantSteps)}
        description={failedSteps.length ? failedSteps.map(operationStepFailureDescription).join(' ') : undefined}
      />
      <Space direction="vertical" size={4} className="full-width">
        {steps.map((step, index) => (
          <Space key={`${step.name}-${index}`} wrap size="small">
            <Tag color={operationStepColor(step.status)}>{step.status}</Tag>
            <Typography.Text>{step.label ?? operationStepLabel(step.name)}</Typography.Text>
            {step.detail ? <Typography.Text type="secondary" copyable>{step.detail}</Typography.Text> : null}
            {step.message ? <Typography.Text type="secondary">{step.message}</Typography.Text> : null}
          </Space>
        ))}
      </Space>
    </Space>
  );
}

interface NativeControlOperationProgress {
  operationId: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  error?: string | undefined;
}

export function nativeControlOperationProgress(result: unknown): NativeControlOperationProgress | undefined {
  const direct = recordValue(result);
  const nested = recordValue(direct?.result);
  for (const candidate of [direct, nested]) {
    if (
      typeof candidate?.operationId === 'string' &&
      (
        candidate.status === 'queued' ||
        candidate.status === 'running' ||
        candidate.status === 'succeeded' ||
        candidate.status === 'failed'
      )
    ) {
      return {
        operationId: candidate.operationId,
        status: candidate.status,
        ...(typeof candidate.error === 'string' ? { error: candidate.error } : {})
      };
    }
  }
  return undefined;
}

interface OperationStepView {
  name: string;
  status: string;
  kind?: 'operation' | 'participant' | 'bulk-target' | undefined;
  label?: string | undefined;
  detail?: string | undefined;
  message?: string | undefined;
}

export function failedOperationSteps(result: unknown): OperationStepView[] {
  return operationAttentionSteps(result).filter((step) => step.status === 'failed' || step.status === 'partial');
}

function operationAttentionSteps(result: unknown): OperationStepView[] {
  return [
    ...operationSteps(result),
    ...participantResultSteps(result),
    ...bulkTargetSteps(result)
  ];
}

function operationSteps(result: unknown): OperationStepView[] {
  const record = resultRecords(result).find((entry) => Array.isArray(entry.steps));
  const rawSteps = Array.isArray(record?.steps) ? record.steps : [];
  return rawSteps.flatMap((step) => {
    const stepRecord = recordValue(step);
    if (!stepRecord) {
      return [];
    }
    const name = typeof stepRecord?.name === 'string' ? stepRecord.name : undefined;
    const status = typeof stepRecord?.status === 'string' ? stepRecord.status : undefined;
    if (!name || !status) {
      return [];
    }
    return [{
      name,
      status,
      kind: 'operation',
      ...(typeof stepRecord.message === 'string' ? { message: stepRecord.message } : {})
    }];
  });
}

function participantResultSteps(result: unknown): OperationStepView[] {
  return resultRecords(result).flatMap((record) => {
    const rawResults = Array.isArray(record.results) ? record.results : [];
    return rawResults.flatMap((entry) => {
      const entryRecord = recordValue(entry);
      if (!entryRecord || typeof entryRecord.participantWid !== 'string' || typeof entryRecord.status !== 'string') {
        return [];
      }
      const displayName = typeof entryRecord.displayName === 'string' && entryRecord.displayName.trim()
        ? entryRecord.displayName.trim()
        : undefined;
      const operation = typeof entryRecord.operation === 'string' ? entryRecord.operation : 'role change';
      return [{
        name: `${operation}:${entryRecord.participantWid}`,
        status: entryRecord.status,
        kind: 'participant',
        label: displayName ?? entryRecord.participantWid,
        ...(displayName ? { detail: entryRecord.participantWid } : {}),
        ...(typeof entryRecord.message === 'string' ? { message: entryRecord.message } : {})
      }];
    });
  });
}

function bulkTargetSteps(result: unknown): OperationStepView[] {
  const record = recordValue(result);
  const rawResults = Array.isArray(record?.results) ? record.results : [];
  return rawResults.flatMap((entry) => {
    const entryRecord = recordValue(entry);
    if (!entryRecord || typeof entryRecord.chatId !== 'string' || typeof entryRecord.status !== 'string') {
      return [];
    }
    if (entryRecord.status === 'succeeded' || entryRecord.status === 'would_run' || entryRecord.status === 'skipped') {
      return [];
    }
    return [{
      name: `bulk:${entryRecord.chatId}`,
      status: entryRecord.status,
      kind: 'bulk-target',
      label: entryRecord.chatId,
      ...(typeof entryRecord.reason === 'string' ? { message: entryRecord.reason } : {})
    }];
  });
}

function resultRecords(result: unknown): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  const seen = new Set<object>();
  let current = recordValue(result);
  while (current && !seen.has(current) && records.length < 4) {
    records.push(current);
    seen.add(current);
    current = recordValue(current.result);
  }
  return records;
}

function operationSummaryAlertType(
  steps: OperationStepView[],
  failedSteps: OperationStepView[]
): 'success' | 'warning' | 'error' {
  if (!failedSteps.length) {
    return 'success';
  }
  return failedSteps.length === steps.length && failedSteps.some((step) => step.status === 'failed')
    ? 'error'
    : 'warning';
}

function operationSummaryMessage(
  steps: OperationStepView[],
  failedSteps: OperationStepView[],
  participantSteps: OperationStepView[]
): string {
  if (participantSteps.length) {
    const failedParticipants = participantSteps.filter((step) => step.status === 'failed' || step.status === 'partial');
    return failedParticipants.length
      ? `${failedParticipants.length} of ${participantSteps.length} participant role changes need attention.`
      : `All ${participantSteps.length} participant role changes completed.`;
  }
  return failedSteps.length
    ? `${failedSteps.length} of ${steps.length} operation items need attention.`
    : `All ${steps.length} operation items completed.`;
}

function operationStepFailureDescription(step: OperationStepView): string {
  const label = step.label ?? operationStepLabel(step.name);
  return step.message ? `${label}: ${step.message}` : label;
}

function operationStepColor(status: string): string {
  switch (status) {
    case 'succeeded':
      return 'green';
    case 'failed':
      return 'red';
    case 'partial':
      return 'orange';
    case 'skipped':
      return 'default';
    default:
      return 'blue';
  }
}

function operationStepLabel(name: string): string {
  const labels: Record<string, string> = {
    listCommunityChildren: 'List community children',
    dismantleCommunityChild: 'Dismantle community child',
    readMetadata: 'Read metadata',
    checkCapabilities: 'Check capabilities',
    resolveBotIdentity: 'Resolve bot identity',
    fetchParticipants: 'Fetch participants',
    removeParticipants: 'Remove participants',
    unlinkCommunity: 'Unlink from community',
    leaveGroup: 'Leave group',
    verifyWhatsAppAbsence: 'Verify WhatsApp absence',
    deleteChat: 'Delete chat',
    managementCleanup: 'Management cleanup'
  };
  return labels[name] ?? name;
}


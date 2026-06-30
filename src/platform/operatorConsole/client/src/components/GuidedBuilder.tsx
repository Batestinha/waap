import type { DragEvent, ReactElement, ReactNode } from 'react';
import { Button, Input, Typography } from 'antd';

export interface BuilderTemplateVariable {
  token: string;
  label: string;
}

export function GuidedBuilder(props: { children: ReactNode; className?: string | undefined }): ReactElement {
  return <div className={['guided-builder', props.className].filter(Boolean).join(' ')}>{props.children}</div>;
}

export function BuilderSection(props: {
  title: string;
  extra?: ReactNode | undefined;
  children: ReactNode;
}): ReactElement {
  return (
    <div className="guided-builder-section">
      <div className="guided-builder-section-head">
        <Typography.Title level={5}>{props.title}</Typography.Title>
        {props.extra}
      </div>
      {props.children}
    </div>
  );
}

export function BuilderItemList(props: { children: ReactNode }): ReactElement {
  return <div className="guided-builder-list">{props.children}</div>;
}

export function BuilderItemCard(props: { children: ReactNode }): ReactElement {
  return <div className="guided-builder-card">{props.children}</div>;
}

export function BuilderTokenTemplateInput(props: {
  label: string;
  value: string;
  variables: BuilderTemplateVariable[];
  preview?: string | undefined;
  multiline?: boolean | undefined;
  mimeType: string;
  onChange: (value: string) => void;
}): ReactElement {
  const insertToken = (token: string, target?: EventTarget | null) => {
    const value = props.value ?? '';
    const text = `{${token}}`;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      const start = target.selectionStart ?? value.length;
      const end = target.selectionEnd ?? start;
      props.onChange(`${value.slice(0, start)}${text}${value.slice(end)}`);
      return;
    }
    props.onChange(`${value}${text}`);
  };
  const onDragStart = (event: DragEvent<HTMLElement>, token: string) => {
    event.dataTransfer.effectAllowed = 'copy';
    event.dataTransfer.setData(props.mimeType, token);
    event.dataTransfer.setData('text/plain', `{${token}}`);
  };
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    const token = event.dataTransfer.getData(props.mimeType);
    if (!token) {
      return;
    }
    event.preventDefault();
    insertToken(token, event.target);
  };
  return (
    <div className="guided-template-builder" data-template-builder onDragOver={(event) => event.preventDefault()} onDrop={onDrop}>
      <div className="guided-template-head">
        <Typography.Text strong>{props.label}</Typography.Text>
        {props.preview ? <Typography.Text type="secondary">{props.preview}</Typography.Text> : null}
      </div>
      {props.multiline ? (
        <Input.TextArea rows={3} value={props.value} onChange={(event) => props.onChange(event.target.value)} />
      ) : (
        <Input value={props.value} onChange={(event) => props.onChange(event.target.value)} />
      )}
      <div className="guided-token-palette">
        {props.variables.map((variable) => (
          <Button
            key={variable.token}
            size="small"
            className="guided-token-button"
            draggable
            onDragStart={(event) => onDragStart(event, variable.token)}
            onClick={() => insertToken(variable.token)}
          >
            <span>{`{${variable.token}}`}</span>
            <small>{variable.label}</small>
          </Button>
        ))}
      </div>
    </div>
  );
}

import type { KeyboardEvent, ReactElement, ReactNode } from 'react';
import { useRef, useState } from 'react';
import { Button, Input, Tooltip, Typography } from 'antd';
import type { TextAreaRef } from 'antd/es/input/TextArea';
import { HelpCircle } from 'lucide-react';
import { useOperatorDraftActivity } from '../app/editActivity';

export interface BuilderTemplateVariable {
  token: string;
  label: string;
}

export function GuidedBuilder(props: { children: ReactNode; className?: string | undefined }): ReactElement {
  return <div className={['guided-builder', props.className].filter(Boolean).join(' ')}>{props.children}</div>;
}

export function BuilderSection(props: {
  title: string;
  description?: ReactNode | undefined;
  extra?: ReactNode | undefined;
  children: ReactNode;
}): ReactElement {
  return (
    <div className="guided-builder-section">
      <div className="guided-builder-section-head">
        <div className="guided-builder-section-title">
          <Typography.Title level={5}>{props.title}</Typography.Title>
          {props.description ? (
            <Tooltip title={props.description}>
              <Button
                type="text"
                size="small"
                className="guided-builder-section-help"
                icon={<HelpCircle size={14} />}
                aria-label={`${props.title} section help`}
              />
            </Tooltip>
          ) : null}
        </div>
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
  disabled?: boolean | undefined;
  maxLength?: number | undefined;
  placeholder?: string | undefined;
  onChange: (value: string) => void;
  onCommit?: ((value: string) => void) | undefined;
}): ReactElement {
  const inputRef = useRef<TextAreaRef | null>(null);
  const selectionRef = useRef({ start: props.value.length, end: props.value.length });
  const [focused, setFocused] = useState(false);

  useOperatorDraftActivity({ focused });

  const textArea = () => inputRef.current?.resizableTextArea?.textArea;
  const rememberSelection = (target = textArea()) => {
    if (!target) {
      return;
    }
    selectionRef.current = {
      start: target.selectionStart ?? props.value.length,
      end: target.selectionEnd ?? props.value.length
    };
  };
  const onEditorKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter') {
      if (!props.multiline) {
        event.preventDefault();
      }
    }
  };

  const insertToken = (token: string) => {
    const tokenText = `{${token}}`;
    const start = clampSelectionOffset(selectionRef.current.start, props.value);
    const end = clampSelectionOffset(selectionRef.current.end, props.value);
    const lower = Math.min(start, end);
    const upper = Math.max(start, end);
    const next = `${props.value.slice(0, lower)}${tokenText}${props.value.slice(upper)}`;
    if (props.maxLength !== undefined && next.length > props.maxLength) {
      return;
    }
    const nextCaret = lower + tokenText.length;
    props.onChange(next);
    window.requestAnimationFrame(() => {
      const target = textArea();
      target?.focus({ preventScroll: true });
      target?.setSelectionRange(nextCaret, nextCaret);
      selectionRef.current = { start: nextCaret, end: nextCaret };
    });
  };
  return (
    <div
      className="guided-template-builder"
      data-template-builder
      data-operator-editor
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => {
        const nextTarget = event.relatedTarget;
        if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) {
          setFocused(false);
        }
      }}
    >
      <div className="guided-template-head">
        <Typography.Text strong>{props.label}</Typography.Text>
        {props.preview ? <Typography.Text type="secondary">{props.preview}</Typography.Text> : null}
      </div>
      <Input.TextArea
        ref={inputRef}
        disabled={props.disabled}
        maxLength={props.maxLength}
        className={['guided-template-editor', props.multiline ? 'guided-template-editor-multiline' : undefined].filter(Boolean).join(' ')}
        aria-label={props.label}
        autoSize={props.multiline ? { minRows: 4, maxRows: 10 } : { minRows: 1, maxRows: 3 }}
        placeholder={props.placeholder ?? 'Template'}
        value={props.value}
        onChange={(event) => {
          props.onChange(event.target.value);
          rememberSelection(event.target);
        }}
        onBlur={(event) => {
          rememberSelection(event.target);
          props.onCommit?.(event.target.value);
        }}
        onKeyDown={onEditorKeyDown}
        onKeyUp={(event) => rememberSelection(event.currentTarget)}
        onMouseUp={(event) => rememberSelection(event.currentTarget)}
        onSelect={(event) => rememberSelection(event.currentTarget)}
      />
      <div className="guided-token-palette">
        {props.variables.map((variable) => (
          <Button
            key={variable.token}
            size="small"
            disabled={Boolean(props.disabled)}
            className="guided-token-button"
            onMouseDown={(event) => event.preventDefault()}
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

function clampSelectionOffset(offset: number, value: string): number {
  return Math.max(0, Math.min(offset, value.length));
}

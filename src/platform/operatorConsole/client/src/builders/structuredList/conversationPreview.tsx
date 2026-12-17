import { useEffect, useRef, useState, type ReactElement } from 'react';
import { Alert, Button, Input, Space, BodyText, Heading, ButtonGroup } from '#ui';
import { api, errorMessage } from '../../api/client';
import type { Item } from './model';
import type { RowSelection } from './rowPage';

type Answer = { step: string; value: string };
type Preview = {
  messages: Array<{ side: 'member' | 'bot'; text: string; target?: RowSelection }>;
  current?: { step: string; options: Array<{ value: string; label: string }>; canSkip: boolean };
  outcomes?: Array<{ title: string; details: string[] }>;
  notices: string[];
  consumed: number;
};

export function ConversationPreview(props: {
  endpoint: string;
  mode: string;
  item: Item;
  active: boolean;
  onSelect(target: RowSelection): void;
}): ReactElement {
  const [inputs, setInputs] = useState<Answer[]>([]);
  const [reply, setReply] = useState('');
  const [result, setResult] = useState<Preview>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const transcript = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!props.active) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    const timer = window.setTimeout(() => {
      api<Preview>(props.endpoint, { method: 'POST', signal: controller.signal, bodyJson: { item: props.item, mode: props.mode, inputs } })
        .then(value => {
          if (controller.signal.aborted) return;
          setResult(value);
          // When an edit changes the path, drop answers that no longer belong to it.
          if (value.current && value.consumed < inputs.length) setInputs(inputs.slice(0, value.consumed));
        })
        .catch(error => { if (!controller.signal.aborted) setError(errorMessage(error)); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 200);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [props.active, props.endpoint, props.mode, props.item, inputs, retry]);
  useEffect(() => {
    const node = transcript.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [result?.messages.length, props.active]);
  const step = result?.current?.step;
  const canAnswer = Boolean(step) && !loading && !error && inputs.length < 60;
  const answer = (value: string) => {
    if (!canAnswer || !step || !value.trim()) return;
    setLoading(true);
    setInputs(current => [...current, { step, value }]);
    setReply('');
  };
  return <section className="conversation-preview" aria-label="Member preview">
    <Space wrap>
      <BodyText strong>Member preview</BodyText>
      <Button size="small" disabled={!inputs.length} onClick={() => setInputs(current => current.slice(0, -1))}>Back</Button>
      <Button size="small" disabled={!inputs.length} onClick={() => { setInputs([]); setReply(''); }}>Restart</Button>
      {loading ? <span role="status">Updating preview…</span> : null}
    </Space>
    {error ? <Alert type="error" message="Preview unavailable" description={error}
      action={<Button onClick={() => setRetry(value => value + 1)}>Retry</Button>} /> : null}
    <div className="conversation-preview-transcript" ref={transcript} role="log" aria-label="Simulated conversation">
      {result?.messages.map((message, index) => {
        const className = `conversation-preview-message is-${message.side}`;
        return message.target
          ? <button type="button" className={className} key={index} onClick={() => props.onSelect(message.target!)}>{message.text}</button>
          : <p className={className} key={index}>{message.text}</p>;
      })}
    </div>
    {step ? <form onSubmit={event => { event.preventDefault(); answer(reply); }}>
      <Space wrap>
        {result?.current?.options.map(option => <Button key={option.value} disabled={!canAnswer}
          onClick={() => answer(option.value)}>{option.label}</Button>)}
        {result?.current?.canSkip ? <Button disabled={!canAnswer} onClick={() => answer('/skip')}>Skip</Button> : null}
      </Space>
      <ButtonGroup className="full-width">
        <Input aria-label="Member reply" maxLength={1000} value={reply} placeholder="Reply as a member"
          onChange={event => setReply(event.target.value)} />
        <Button type="submit" disabled={!canAnswer || !reply.trim()}>Send in preview</Button>
      </ButtonGroup>
    </form> : null}
    {result?.outcomes?.length ? <div aria-label="Predicted outcomes">
      <BodyText strong>Predicted outcomes</BodyText>
      {result.outcomes.map(outcome => <section key={outcome.title}>
        <Heading level={5}>{outcome.title}</Heading>
        <ul>{outcome.details.map((detail, index) => <li key={index}>{detail}</li>)}</ul>
      </section>)}
    </div> : null}
    {result?.notices.length ? <ul aria-label="Preview limitations">{result.notices.map((notice, index) => <li key={index}>{notice}</li>)}</ul> : null}
  </section>;
}

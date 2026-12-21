import { type ReactNode, useState, useEffect, createContext } from 'react';
import { Button, Space, Input, ComboBox, Alert, Card } from '#ui';
import { api, errorMessage } from '../../api/client';
import { asArray, asRecord, stringValue } from '../../components/value';
import type { Item } from './model';
import './flowTools.css';

type Option = { label: string; value: string };
/** Optional read-only walkthrough operation. Send the unsaved item, scenario,
 * ordered responses and current lookup query. Only the reachable prefix is
 * replayed. A missing question means the preview has reached its outputs. */
interface StructuredWalkthroughRequest {
  item: Record<string,unknown>;
  scenario: Record<string,string>;
  responses: Array<{key:string;value:unknown}>;
  query?: string;
}
interface Result {
  question?: {key:string;index:number;label:string;required:boolean;search:boolean;options:Array<{label:string;value:unknown}>};
  trace: Array<{label:string;value:string;index:number;rule?:string}>;
  skipped: Array<{label:string;rule:string}>;
  warnings:string[];
  variables:Record<string,unknown>;
  outputs:Array<{label:string;text:string}>;
}

type Reply = StructuredWalkthroughRequest['responses'][number];
export const PictureContext = createContext<{ stage: string; picker: ReactNode } | null>(null);
export const WalkContext = createContext<number | undefined>(undefined);

export function Walkthrough({
  item,
  url,
  active,
  close,
}: {
  item: Item;
  url: string;
  active: (index: number | undefined) => void;
  close: () => void;
}) {
  const tools = asRecord(item.flowTools);
  const [scenario, setScenario] = useState<Record<string, string>>({});
  const [responses, setResponses] = useState<Reply[]>([]);
  const [value, setValue] = useState('');
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState('');
  const [page, setPage] = useState('Conversation');
  const units = asArray(tools.targets)
    .map(asRecord)
    .filter((t) => asArray(item.units).includes(t.value))
    .map((t) => ({ label: stringValue(t.label), value: stringValue(t.value) }));
  const unit = scenario.unit ?? units[0]?.value;
  useEffect(() => {
    const controller = new AbortController();
    setResult(undefined);
    setError('');
    active(undefined);
    const timer = setTimeout(() => {
      api<Result>(url, {
        method: 'POST',
        signal: controller.signal,
        bodyJson: { item, responses, scenario: { ...scenario, unit }, query },
      })
        .then((next) => {
          if (controller.signal.aborted) return;
          setResult(next);
          active(next.question?.index);
          if (next.trace.length < responses.length) setResponses(responses.slice(0, next.trace.length));
          if (!next.question) setPage('Results');
        })
        .catch((reason) => {
          if (!controller.signal.aborted) setError(errorMessage(reason));
        });
    }, 240);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [url, item, responses, scenario, query, unit, active]);
  const question = result?.question;
  function reset(next: Reply[]) {
    setResponses(next);
    setPage('Conversation');
    setQuery('');
    setValue('');
  }
  function reply(answer: unknown) {
    if (question) reset([...responses, { key: question.key, value: answer }]);
  }
  const selector = (label: string, key: string, options: Option[]) => (
    <label key={key}>
      {label}
      <ComboBox
        size="small"
        options={options}
        value={key === 'unit' ? unit : (scenario[key] ?? options[0]?.value)}
        onChange={(v: string) => {
          setScenario({ ...scenario, [key]: v });
          reset(key === 'unit' ? [] : responses);
        }}
      />
    </label>
  );
  return (
    <aside className="flow-walk" aria-label="Test conversation">
      <Space wrap>
        <strong>Test conversation</strong>
        <Button size="small" onClick={close}>
          Close
        </Button>
      </Space>
      {units.length ? selector('Unit', 'unit', units) : null}
      {asArray(tools.scenarios)
        .map(asRecord)
        .map((s) => selector(stringValue(s.label), stringValue(s.key), s.options as Option[]))}
      <Space wrap>
        {['Conversation', 'Results', 'Variables'].map((name) => (
          <Button key={name} size="small" aria-pressed={page === name} onClick={() => setPage(name)}>
            {name}
          </Button>
        ))}
      </Space>
      <div aria-live="polite">
        {error ? <Alert tone="error" title={error} /> : !result ? 'Checking path…' : null}
        {result?.warnings.map((w, i) => (
          <p key={i}>{w}</p>
        ))}
        {page === 'Conversation' ? (
          <>
            {result?.trace.map((t, i) => (
              <p key={i}>
                <strong>{t.label}</strong> · {t.value}
                {t.rule ? <small>Matched {t.rule}</small> : null}
              </p>
            ))}
            {result?.skipped.map((t, i) => (
              <small key={i}>
                Skipped {t.label} · {t.rule}
              </small>
            ))}
            {question ? (
              <Card title={question.label} size="small">
                {question.search || !question.options.length ? (
                  <Space wrap>
                    <Input aria-label={question.label} value={value} onChange={(e) => setValue(e.target.value)} />
                    <Button onClick={() => (question.search ? setQuery(value) : reply(value))}>
                      {question.search ? 'Search' : 'Answer'}
                    </Button>
                  </Space>
                ) : null}
                <Space wrap>
                  {question.options.map((o, i) => (
                    <Button key={i} onClick={() => reply(o.value)}>
                      {o.label}
                    </Button>
                  ))}
                  {!question.required ? <Button onClick={() => reply(null)}>Skip</Button> : null}
                </Space>
              </Card>
            ) : null}
          </>
        ) : page === 'Results' ? (
          result?.outputs.length ? (
            result.outputs.map((o) => (
              <Card key={o.label} title={o.label} size="small">
                <div style={{ whiteSpace: 'pre-wrap' }}>{o.text}</div>
              </Card>
            ))
          ) : (
            'Complete the conversation to see the messages.'
          )
        ) : (
          Object.entries(result?.variables ?? {}).map(([k, v]) => (
            <p key={k}>
              <strong>{k}</strong> · {String(v ?? 'Unknown')}
            </p>
          ))
        )}
      </div>
      <Space wrap>
        <Button disabled={!responses.length} onClick={() => reset(responses.slice(0, -1))}>
          Back
        </Button>
        <Button onClick={() => reset([])}>Restart</Button>
      </Space>
    </aside>
  );
}

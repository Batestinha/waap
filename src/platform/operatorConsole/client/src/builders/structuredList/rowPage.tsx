import { useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { Button } from '#ui';
import { ArrowLeft } from '../../components/ActionSymbols';
import { useLocation, useNavigate } from 'react-router-dom';

/** A stage, one of its steps, or (Core API 0.3.87) one of its branches. */
export type RowSelection = { stage: string; step?: number | undefined; branch?: string | undefined };
interface RowPageEntry { owner: string; stage: string; step: number; rowId: string }

/** An overflowing wrapper with visible overflow leaves scrolling to an ancestor. */
export function rowScrollPositions(target: HTMLElement): Array<[HTMLElement, number]> {
  const positions: Array<[HTMLElement, number]> = [];
  const doc = target.ownerDocument;
  for (let node: HTMLElement | null = target; node; node = node.parentElement) {
    const hasRange = node.scrollHeight > node.clientHeight;
    const overflow = hasRange ? doc.defaultView?.getComputedStyle(node).overflowY : undefined;
    const canScroll = hasRange && (node.scrollTop !== 0 || overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay');
    if (node === doc.scrollingElement || canScroll) positions.push([node, node.scrollTop]);
  }
  return positions;
}

/** Keep a returned row in place as native history and asynchronous previews settle. User navigation releases it. */
export function preserveRowAnchor(list: HTMLElement, target: HTMLElement, top: number, positions: Array<[HTMLElement, number]>) {
  const view = list.ownerDocument.defaultView;
  if (!view) return;
  const align = () => {
    if (!target.isConnected) return;
    for (const [scroller] of positions) {
      const shift = target.getBoundingClientRect().top - top;
      if (Math.abs(shift) <= 1) break;
      scroller.scrollBy({ top: shift, behavior: 'instant' });
    }
  };
  align();
  const observer = new view.ResizeObserver(align);
  observer.observe(list);
  let frame = view.requestAnimationFrame(align);
  const events = new view.AbortController();
  const capture = { capture: true, signal: events.signal };
  // Native POP can scroll after React commits even when the list keeps its size.
  view.addEventListener('scroll', () => {
    view.cancelAnimationFrame(frame);
    frame = view.requestAnimationFrame(align);
  }, { ...capture, passive: true });
  const stop = () => { observer.disconnect(); events.abort(); view.cancelAnimationFrame(frame); };
  for (const name of ['pointerdown', 'wheel', 'touchstart', 'keydown']) view.addEventListener(name, stop, capture);
  view.addEventListener('focusin', event => { if (event.target !== target) stop(); }, capture);
  return stop;
}

/** The list and the detail share their caller's draft. Only the drill-down gets a history entry. */
export function RowPage(props: {
  owner: string; selection: RowSelection; focusNonce?: number | undefined; focusInRow: boolean;
  rowId(selection: RowSelection): string | undefined;
  resolve(entry: RowPageEntry): RowSelection | undefined;
  onSelect(selection: RowSelection): void;
  list(selection: RowSelection, select: (next: RowSelection) => void, open: (selection: RowSelection, newRowId?: string) => void): ReactNode;
  detail(selection: RowSelection): ReactNode;
}): ReactElement {
  const location = useLocation();
  const navigate = useNavigate();
  const marker = location.state?.structuredRow as RowPageEntry | undefined;
  const selected = marker?.owner === props.owner ? props.resolve(marker) : undefined;
  const list = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const [listSelection, setListSelection] = useState(props.selection);
  const origin = useRef<{ target?: HTMLElement | undefined; top?: number | undefined; scroll: Array<[HTMLElement, number]> } | undefined>(undefined);
  const lastFocus = useRef(props.focusNonce);
  const navigateToRow = (next: RowSelection, newRowId?: string) => {
    const rowId = newRowId ?? props.rowId(next);
    if (rowId === undefined || next.step === undefined) return;
    if (!selected) {
      const target = Array.from(list.current?.querySelectorAll<HTMLElement>('[data-step-position]') ?? [])
        .find(node => node.dataset.stepPosition === JSON.stringify([next.stage, next.step]));
      const start = target ?? list.current;
      const scroll = start ? rowScrollPositions(start) : [];
      origin.current = { target, top: target?.getBoundingClientRect().top, scroll };
    }
    if (selected?.stage === next.stage && selected.step === next.step) return;
    const entry: RowPageEntry = { owner: props.owner, stage: next.stage, step: next.step, rowId };
    void navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, {
      replace: Boolean(selected), preventScrollReset: true, state: { ...location.state, structuredRow: entry }
    });
  };
  // A validation link can select a row from the save bar, outside this component.
  useEffect(() => {
    if (props.focusNonce === lastFocus.current) return;
    lastFocus.current = props.focusNonce;
    if (props.focusNonce === undefined) return;
    if (props.focusInRow) navigateToRow(props.selection);
    else {
      setListSelection(props.selection);
      if (selected) void navigate(-1);
    }
  }, [props.focusNonce, props.selection]);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (selected && !wasOpen.current) {
      back.current?.focus({ preventScroll: true });
      back.current?.scrollIntoView({ block: 'start' });
    } else if (!selected && wasOpen.current && origin.current) {
      const { target, top, scroll } = origin.current;
      target?.focus({ preventScroll: true });
      for (const [node, top] of scroll) node.scrollTo({ top, behavior: 'instant' });
      // Returning from detail can reflow previews above this row as capabilities or fonts settle.
      // Preserve the row's position in the viewport until the operator resumes interacting.
      if (target && top !== undefined && scroll.length && list.current) {
        wasOpen.current = false;
        return preserveRowAnchor(list.current, target, top, scroll);
      }
    }
    wasOpen.current = Boolean(selected);
  }, [selected?.stage, selected?.step]);
  return <>
    <div hidden={Boolean(selected)} ref={list}>{props.list(listSelection, next => {
      setListSelection(next);
      props.onSelect(next);
    }, (next, newRowId) => {
      if (newRowId === undefined && props.rowId(next) === undefined) setListSelection(next);
      props.onSelect(next);
      navigateToRow(next, newRowId);
    })}</div>
    {selected ? <section className="structured-phone-row" aria-label="Edit selected row">
      <Button ref={back} icon={<ArrowLeft size={16} />} onClick={() => void navigate(-1)}>Back</Button>
      {props.detail(selected)}
    </section> : null}
  </>;
}

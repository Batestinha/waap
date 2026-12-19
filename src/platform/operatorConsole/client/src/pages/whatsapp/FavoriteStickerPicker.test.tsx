import * as React from 'react';
import { Button, LoadingIndicator } from '#ui';
import { ImageOff } from 'lucide-react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FavoriteStickerPicker } from './FavoriteStickerPicker';

const hooks = vi.hoisted(() => ({ ref: vi.fn(), state: vi.fn(), effect: vi.fn() }));
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof React>(), useRef: hooks.ref, useState: hooks.state, useEffect: hooks.effect,
}));

type Element = React.ReactElement<Record<string, unknown>>;
function elements(node: React.ReactNode): Element[] {
  return React.Children.toArray(node).flatMap(child => React.isValidElement<Record<string, unknown>>(child)
    ? [child, ...elements(child.props.children as React.ReactNode)] : []);
}

type PickerProps = React.ComponentProps<typeof FavoriteStickerPicker>;
type Tile = { dataset: { stickerId: string }; scrollIntoView: ReturnType<typeof vi.fn> };

class TileObserver {
  observe = vi.fn<(target: Tile) => void>();
  disconnect = vi.fn();

  constructor(private callback: IntersectionObserverCallback, readonly options: IntersectionObserverInit) {
    observers.push(this);
  }

  show(visibility: Record<string, boolean>) {
    const entries = this.observe.mock.calls.flatMap(([target]) => {
      const isIntersecting = visibility[target.dataset.stickerId];
      return isIntersecting === undefined ? [] : [{ target, isIntersecting }];
    });
    this.callback(entries as unknown as IntersectionObserverEntry[], this as unknown as IntersectionObserver);
  }
}

let observers: TileObserver[];

function mount(runtimeBindingId: string, onPick = vi.fn<PickerProps['onPick']>()) {
  let props: PickerProps = { runtimeBindingId, onPick };
  let key: React.Key | null = null;
  let slots: { value?: unknown; deps?: readonly unknown[]; cleanup?: void | (() => void) }[] = [];
  const effects: (() => void)[] = [];
  const targets = new Map<string, Tile>();
  let index = 0;
  const slot = () => slots[index++] ??= {};
  hooks.ref.mockImplementation(initial => {
    const state = slot();
    return state.value ??= { current: initial };
  });
  hooks.state.mockImplementation(initial => {
    const state = slot();
    if (!('value' in state)) state.value = typeof initial === 'function' ? initial() : initial;
    return [state.value, (next: unknown) => {
      state.value = typeof next === 'function' ? next(state.value) : next;
    }];
  });
  hooks.effect.mockImplementation((effect: () => void | (() => void), deps: readonly unknown[]) => {
    const state = slot();
    if (!state.deps || deps.some((dep, i) => !Object.is(dep, state.deps?.[i]))) {
      effects.push(() => { state.cleanup?.(); state.cleanup = effect(); });
      state.deps = deps;
    }
  });
  const unmount = () => {
    slots.reverse().forEach(state => state.cleanup?.());
    slots = [];
  };
  const render = () => {
    const picker = FavoriteStickerPicker(props);
    if (picker.key !== key) {
      unmount();
      key = picker.key;
    }
    index = 0;
    const result = (picker.type as (props: typeof picker.props) => React.ReactElement)(picker.props);
    const nodes = elements(result);
    const grid = nodes.find(node => node.props.className === 'favorite-sticker-grid');
    const ref = grid?.props.ref as React.RefObject<unknown>;
    ref.current = { querySelectorAll: () => nodes.flatMap(node => {
      const id = node.props['data-sticker-id'];
      if (typeof id !== 'string') return [];
      const target = targets.get(id) ?? { dataset: { stickerId: id }, scrollIntoView: vi.fn() };
      targets.set(id, target);
      return [target];
    }) };
    effects.splice(0).forEach(effect => effect());
    return nodes;
  };
  const tile = (number: number) => render().find(node =>
    node.type === Button && node.props['aria-label'] === `Choose favourite sticker ${number}`);
  render();
  return {
    render,
    tile,
    focus(number: number, id: string) {
      const target = targets.get(id)!;
      (tile(number)?.props.onFocus as (event: { currentTarget: Tile }) => void)({ currentTarget: target });
      return target.scrollIntoView;
    },
    refresh() {
      const button = render().find(node => node.type === Button && node.props.children === 'Refresh');
      (button?.props.onClick as () => void)();
      render();
    },
    setProps(next: Partial<PickerProps>) { props = { ...props, ...next }; render(); },
    unmount,
  };
}

beforeEach(() => {
  observers = [];
  vi.useFakeTimers();
  vi.stubGlobal('React', React);
  vi.stubGlobal('navigator', { language: 'en' });
  vi.stubGlobal('IntersectionObserver', TileObserver);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stickerList(...ids: string[]) {
  return Response.json({ items: ids.map(id => ({ id })), hasMore: false, nextOffset: ids.length });
}

function image(cacheHit = false) {
  return new Response('image', { headers: cacheHit ? { 'x-favorite-sticker-cache': 'hit' } : {} });
}

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function imageIds(fetcher: ReturnType<typeof vi.fn>) {
  return fetcher.mock.calls.flatMap(([url]) => /\/favorites\/([^/]+)\/image/.exec(String(url))?.[1] ?? []);
}

function children(tile: Element | undefined) {
  return elements(tile?.props.children as React.ReactNode);
}

it('allows four concurrent images and fills available slots with nearby tiles', async () => {
  const first = pending<Response>();
  const second = pending<Response>();
  const never = pending<Response>();
  const fetcher = vi.fn()
    .mockResolvedValueOnce(stickerList('a', 'b', 'c', 'd', 'e', 'f'))
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockReturnValue(never.promise);
  vi.stubGlobal('fetch', fetcher);
  const view = mount('bot-a');
  await vi.advanceTimersByTimeAsync(0);
  view.render();
  const observer = observers[0]!;
  observer.show({ a: true, b: true, c: true, d: true, e: true });
  view.focus(1, 'a');
  expect(imageIds(fetcher)).toEqual(['a', 'b', 'c', 'd']);
  observer.show({ e: false, f: true });
  first.resolve(image(true));
  await vi.advanceTimersByTimeAsync(0);
  expect(imageIds(fetcher)).toEqual(['a', 'b', 'c', 'd', 'f']);
  observer.show({ e: true });
  second.resolve(image(true));
  await vi.advanceTimersByTimeAsync(0);
  expect(imageIds(fetcher)).toEqual(['a', 'b', 'c', 'd', 'f', 'e']);
  view.unmount();
});

it('keeps all refused images loading, honors the latest deadline and retries serially', async () => {
  const nextAt = Date.now() + 10_000;
  const first = pending<Response>();
  const second = pending<Response>();
  const third = pending<Response>();
  const fourth = pending<Response>();
  const fetcher = vi.fn()
    .mockResolvedValueOnce(stickerList('a', 'b', 'c', 'd', 'e'))
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockReturnValueOnce(third.promise)
    .mockReturnValueOnce(fourth.promise)
    .mockResolvedValueOnce(image())
    .mockResolvedValueOnce(image(true))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(image());
  vi.stubGlobal('fetch', fetcher);
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL');
  const view = mount('bot-a');
  await vi.advanceTimersByTimeAsync(0);
  view.render();
  observers[0]!.show({ a: true, b: true, c: true, d: true, e: true });
  first.resolve(Response.json({ error: `At its pace for media downloads; next at ${new Date(nextAt).toISOString()}.` }, { status: 429 }));
  second.resolve(new Response(null, { status: 429, headers: { 'retry-after': '8' } }));
  third.resolve(new Response(null, { status: 429 }));
  await vi.advanceTimersByTimeAsync(9999);
  for (const number of [1, 2, 3]) expect(children(view.tile(number)).some(node => node.type === LoadingIndicator)).toBe(true);
  expect(imageIds(fetcher)).toEqual(['a', 'b', 'c', 'd']);
  await vi.advanceTimersByTimeAsync(1);
  expect(imageIds(fetcher)).toEqual(['a', 'b', 'c', 'd']);
  fourth.resolve(image(true));
  await vi.advanceTimersByTimeAsync(0);
  expect(imageIds(fetcher)).toEqual(['a', 'b', 'c', 'd', 'a']);
  expect(children(view.tile(1)).some(node => node.type === 'img')).toBe(true);
  await vi.advanceTimersByTimeAsync(2499);
  expect(imageIds(fetcher)).toHaveLength(5);
  await vi.advanceTimersByTimeAsync(1);
  expect(imageIds(fetcher)).toEqual(['a', 'b', 'c', 'd', 'a', 'b', 'c']);
  expect(children(view.tile(3)).some(node => node.type === ImageOff)).toBe(true);
  await vi.advanceTimersByTimeAsync(2500);
  expect(imageIds(fetcher)).toEqual(['a', 'b', 'c', 'd', 'a', 'b', 'c', 'e']);
  view.unmount();
  expect(revokeUrl).toHaveBeenCalledTimes(4);
});

it('loads near tiles and focused tiles while leaving unloaded stickers selectable', async () => {
  const selection = pending<void>();
  const onPick = vi.fn(() => selection.promise);
  const never = pending<Response>();
  const fetcher = vi.fn()
    .mockResolvedValueOnce(stickerList('a', 'b', 'c', 'd'))
    .mockReturnValue(never.promise);
  vi.stubGlobal('fetch', fetcher);
  const view = mount('bot-a', onPick);
  await vi.advanceTimersByTimeAsync(0);
  view.render();
  expect(imageIds(fetcher)).toEqual([]);
  const observer = observers[0]!;
  expect(observer.options.rootMargin).toBe('120px 0px');
  observer.show({ a: true, b: false, c: false, d: false });
  expect(imageIds(fetcher)).toEqual(['a']);
  expect(view.tile(3)?.props.disabled).toBe(false);
  expect(view.focus(3, 'c')).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
  observer.show({ c: true, d: true });
  expect(imageIds(fetcher)).toEqual(['a', 'c', 'd']);
  const unloaded = view.tile(2);
  expect(unloaded?.props.disabled).toBe(false);
  (unloaded?.props.onClick as () => void)();
  expect(onPick).toHaveBeenCalledWith('b');
  expect(imageIds(fetcher)).toEqual(['a', 'c', 'd']);
  expect(children(view.tile(2)).filter(node => node.type === LoadingIndicator)).toHaveLength(2);
  expect(view.tile(2)?.props.disabled).toBe(true);
  expect(view.tile(3)?.props.disabled).toBe(true);
  selection.resolve(undefined);
  await vi.advanceTimersByTimeAsync(0);
  expect(view.tile(2)?.props.disabled).toBe(false);
  view.setProps({ disabled: true });
  expect(view.tile(2)?.props.disabled).toBe(true);
  view.unmount();
});

it('cancels the calm fallback retry when the picker closes', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(stickerList('a'))
    .mockResolvedValueOnce(new Response(null, { status: 429 }));
  vi.stubGlobal('fetch', fetcher);
  const view = mount('bot-a');
  await vi.advanceTimersByTimeAsync(0);
  view.render();
  observers[0]!.show({ a: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(fetcher).toHaveBeenCalledTimes(2);
  view.unmount();
  expect(observers[0]!.disconnect).toHaveBeenCalledOnce();
  expect((fetcher.mock.calls[1]?.[1] as RequestInit).signal?.aborted).toBe(true);
  await vi.runAllTimersAsync();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('aborts in-flight previews on account change and ignores late responses', async () => {
  const old = pending<Response>();
  const fetcher = vi.fn()
    .mockResolvedValueOnce(stickerList('a'))
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce(stickerList('a'))
    .mockResolvedValueOnce(image());
  vi.stubGlobal('fetch', fetcher);
  const createUrl = vi.spyOn(URL, 'createObjectURL');
  const view = mount('bot-a');
  await vi.advanceTimersByTimeAsync(0);
  view.render();
  observers[0]!.show({ a: true });
  view.setProps({ runtimeBindingId: 'bot-b' });
  expect((fetcher.mock.calls[1]?.[1] as RequestInit).signal?.aborted).toBe(true);
  expect(observers[0]!.disconnect).toHaveBeenCalledOnce();
  old.resolve(image());
  await vi.advanceTimersByTimeAsync(0);
  view.render();
  expect(createUrl).not.toHaveBeenCalled();
  observers[1]!.show({ a: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(fetcher.mock.calls[3]?.[0]).toContain('runtimeBindingId=bot-b');
  expect(createUrl).toHaveBeenCalledOnce();
  view.unmount();
});

it('cancels the previous list when refreshed and keeps previews still in the list', async () => {
  const old = pending<Response>();
  const fetcher = vi.fn()
    .mockResolvedValueOnce(stickerList('a', 'b', 'c'))
    .mockResolvedValueOnce(image())
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce(stickerList('a', 'b', 'd'))
    .mockResolvedValueOnce(image());
  vi.stubGlobal('fetch', fetcher);
  const createUrl = vi.spyOn(URL, 'createObjectURL');
  const view = mount('bot-a');
  await vi.advanceTimersByTimeAsync(0);
  view.render();
  observers[0]!.show({ a: true, b: true });
  await vi.advanceTimersByTimeAsync(0);
  view.refresh();
  await vi.advanceTimersByTimeAsync(0);
  view.render();
  expect((fetcher.mock.calls[2]?.[1] as RequestInit).signal?.aborted).toBe(true);
  expect(observers[0]!.disconnect).toHaveBeenCalledOnce();
  observers[0]!.show({ c: true });
  old.resolve(image());
  await vi.advanceTimersByTimeAsync(0);
  expect(imageIds(fetcher)).toEqual(['a', 'b']);
  expect(createUrl).toHaveBeenCalledOnce();
  observers[1]!.show({ a: true, b: true });
  expect(imageIds(fetcher)).toEqual(['a', 'b', 'b']);
  await vi.advanceTimersByTimeAsync(0);
  expect(createUrl).toHaveBeenCalledTimes(2);
  view.unmount();
});

import { describe, expect, it } from 'vitest';
import { rootViewSlot, viewPlacement } from '../src/platform/operatorConsole/client/src/layout/navigationPolicy';

const pool = ['Overview', 'Placement', 'Exits', 'Activity'];
describe('workspace navigation', () => {
  it('keeps page views inside their workspace even when the window has room', () => {
    expect(viewPlacement('page', pool, true)).toBe('local');
    expect(viewPlacement('page', pool, false)).toBe('local');
  });

  it('reserves the shell switcher for a single root without a parent or a context picker', () => {
    expect(rootViewSlot(0, false, false, true)).toBe('header');
    expect(rootViewSlot(0, false, false, false)).toBe('bottom');
    for (const wide of [true, false]) {
      expect(rootViewSlot(2, false, false, wide)).toBeNull();
      expect(rootViewSlot(0, true, false, wide)).toBeNull();
      expect(rootViewSlot(0, false, true, wide)).toBeNull();
    }
    expect(viewPlacement('workspace', pool, false)).toBe('local');
    expect(viewPlacement('workspace', ['Explore', 'Installed', 'Updates'], true)).toBe('root');
  });

  it('hides redundant controls and keeps large sets out of the header', () => {
    expect(viewPlacement('workspace', [], true)).toBe('hidden');
    expect(viewPlacement('page', ['Overview'], false)).toBe('hidden');
    expect(viewPlacement('workspace', ['List', 'Grid'], true)).toBe('local');
    expect(viewPlacement('workspace', ['All', 'New', 'Active', 'Drafts', 'Saved'], true)).toBe('root');
    expect(viewPlacement('workspace', [...pool, 'Long translated view label'], true)).toBe('local');
    expect(viewPlacement('page', [...pool, 'Jobs', 'Logs'], false)).toBe('chooser');
  });
});

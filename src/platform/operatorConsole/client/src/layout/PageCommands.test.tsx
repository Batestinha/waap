import { describe, expect, it, vi } from 'vitest';
import { createPageCommands, type PageCommandGroups } from './PageCommands';

describe('desktop page commands', () => {
  it('uses the active page’s current callback even when a menu was opened earlier', () => {
    const commands = createPageCommands();
    const before = vi.fn();
    const after = vi.fn();
    let groups: PageCommandGroups = { view: [{
      key: 'scope', label: 'Scope', children: [{ key: 'selected', label: 'Selected account', onClick: before }],
    }] };
    const unregister = commands.add('statistics', () => groups);
    const openItem = commands.items('view')[0]?.children?.[0];
    expect(openItem).toBeDefined();

    groups = { view: [{
      key: 'scope', label: 'Scope', children: [{ key: 'selected', label: 'Selected account', onClick: after }],
    }] };
    openItem?.onClick?.({ key: '' });
    expect(before).not.toHaveBeenCalled();
    expect(after).toHaveBeenCalledWith({ key: 'selected' });

    groups.view?.[0]?.children?.forEach(item => { item.disabled = true; });
    openItem?.onClick?.({ key: '' });
    expect(after).toHaveBeenCalledTimes(1);

    unregister();
    openItem?.onClick?.({ key: '' });
    expect(after).toHaveBeenCalledTimes(1);
    expect(commands.items('view')).toEqual([]);
  });
});

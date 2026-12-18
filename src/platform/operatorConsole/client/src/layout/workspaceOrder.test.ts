import { describe, expect, it } from 'vitest';
import { customizedOrder } from './workspaceOrder';

describe('an order kept only in this browser', () => {
  it('counts as customized only when it names workspaces', () => {
    for (const empty of [null, undefined, 'bots', {}, [], [1, '', null]]) expect(customizedOrder(empty)).toBeNull();
    expect(customizedOrder(['installation', 'bots', 'bots', 3])).toEqual(['installation', 'bots']);
  });
});

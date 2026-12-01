import { describe, expect, it } from 'vitest';
import { replayDateBody } from '../src/platform/operatorConsole/operationsService';

describe('history fetch from a console-view form (Core API 0.3.50)', () => {
  it('turns plain dates into the day range, drops empty fields and keeps datetimes', () => {
    expect(replayDateBody({ confirm: true, chatIds: ['g@g.us'], since: '2026-11-30', until: '2026-12-01', limit: 500 }))
      .toEqual({ confirm: true, chatIds: ['g@g.us'], since: '2026-11-30T00:00:00.000Z', until: '2026-12-02T00:00:00.000Z', limit: 500 });
    expect(replayDateBody({ since: '', until: null, limit: '' })).toEqual({});
    expect(replayDateBody({ since: '2026-11-30T10:00:00.000Z' })).toEqual({ since: '2026-11-30T10:00:00.000Z' });
  });
});

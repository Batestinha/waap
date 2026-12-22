/** Date-only requests cover the whole UTC day. Replay compares the end exclusively. */
export function parseReplayDate(value: string, flag: string): string {
  const day = /^\d{4}-\d{2}-\d{2}$/u.test(value);
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || (day && date.toISOString().slice(0, 10) !== value)) {
    throw new Error(`${flag} must be a valid ISO date/time.`);
  }
  if (day && flag === '--until') date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString();
}

const ERROR_KINDS = Symbol.for('@waaps/plugin-sdk/error-kinds/v1');
function kinds(value: unknown): readonly string[] {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return [];
  const data = Object.getOwnPropertyDescriptor(value, ERROR_KINDS)?.value;
  return Array.isArray(data) && data.every(item => typeof item === 'string') ? data : [];
}
export function markPortableError(error: Error, kind: string): void {
  Object.defineProperty(error, ERROR_KINDS, { value: Object.freeze([...kinds(error), kind]), configurable: true });
}
export function hasPortableErrorKind(value: unknown, kind: string): boolean { return kinds(value).includes(kind); }
export function isPortableError(value: unknown): value is Error { return value instanceof Error || kinds(value).length > 0; }

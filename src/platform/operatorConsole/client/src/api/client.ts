import { clearPageReads, isDirectoryRead } from '../app/pageReadCache';
import { AUTH_INVALID_EVENT, SIGNED_OUT_EVENT, authenticationLocale } from "./browser-auth";
import { OPERATOR_CONSOLE_FRONTEND_BUILD_ID } from '../buildInfo';

const FRONTEND_BUILD_REQUEST_HEADER = 'x-operator-console-frontend-build-id';
const FRONTEND_STALE_RESPONSE_HEADER = 'x-operator-console-frontend-stale';
// CSRF double-submit pairs: [cookie set by the sign-in provider, header the server expects].
const CSRF_COOKIE_HEADERS: ReadonlyArray<readonly [cookie: string, header: string]> = [
  ['__Host-topomare-csrf', 'x-topomare-csrf'],
  ['__Host-wabp-csrf', 'x-wabp-csrf'],
  ['wabp-csrf', 'x-wabp-csrf']
];

/** Adds the signed-in browser's CSRF header to a mutation's headers. */
export function applyCsrfHeader(headers: Headers): Headers {
  if (CSRF_COOKIE_HEADERS.some(([, header]) => headers.has(header))) return headers;
  for (const [cookie, header] of CSRF_COOKIE_HEADERS) {
    const token = readBrowserCookie(cookie);
    if (token) {
      headers.set(header, token);
      break;
    }
  }
  return headers;
}

type FrontendStaleHandler = () => void;

const frontendStaleHandlers = new Set<FrontendStaleHandler>();
let frontendStale = false;

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly payload: unknown
  ) {
    super(message);
  }
}

export interface ApiOptions extends RequestInit {
  authOptional?: boolean;
  bodyJson?: unknown;
}

export function onFrontendStale(handler: FrontendStaleHandler): () => void {
  frontendStaleHandlers.add(handler);
  if (frontendStale) {
    window.queueMicrotask(handler);
  }
  return () => {
    frontendStaleHandlers.delete(handler);
  };
}

export async function api<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const { authOptional, bodyJson, ...requestOptions } = options;
  const headers = new Headers(requestOptions.headers);
  let body = requestOptions.body;
  if (Object.hasOwn(options, 'bodyJson')) {
    headers.set('content-type', 'application/json');
    body = JSON.stringify(bodyJson ?? {});
  }
  if (OPERATOR_CONSOLE_FRONTEND_BUILD_ID) {
    headers.set(FRONTEND_BUILD_REQUEST_HEADER, OPERATOR_CONSOLE_FRONTEND_BUILD_ID);
  }
  if (isMutationMethod(requestOptions.method)) {
    applyCsrfHeader(headers);
  }

  const requestInit: RequestInit = {
    ...requestOptions,
    headers,
    credentials: 'same-origin',
    cache: 'no-store'
  };
  if (body !== undefined) {
    requestInit.body = body;
  }

  const response = await fetch(path, requestInit);
  if (response.headers.get(FRONTEND_STALE_RESPONSE_HEADER) === 'true') {
    notifyFrontendStale();
  }

  if (response.status === 401 || response.status === 403 || (response.ok && isMutationMethod(requestInit.method) && !isDirectoryRead(path))) clearPageReads();
  if (!response.ok) {
    const payload = await readPayload(response);
    if (response.status === 401) {
      const code = payload && typeof payload === 'object' && 'code' in payload ? payload.code : null;
      if (code === 'session_signed_out') window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
      else if (!authOptional) window.dispatchEvent(new Event(AUTH_INVALID_EVENT));
    }
    const message = payload && typeof payload === 'object' && 'error' in payload
      ? String((payload as { error?: unknown }).error)
      : response.statusText || `HTTP ${response.status}`;
    throw new ApiError(message, response.status, payload);
  }

  if (response.status === 204) {
    return undefined as T;
  }
  const payload = await response.json() as T;
  if (isMutationMethod(requestInit.method)) {
    assertMutationCompleted(payload);
  }
  return payload;
}

export function centralLoginUrl(returnTo: string): string {
  const safeReturnTo = returnTo.startsWith('/') && !returnTo.startsWith('//')
    ? returnTo
    : '/';
  const url = new URL('/api/v1/auth/login', window.location.origin);
  url.searchParams.set('returnTo', safeReturnTo);
  url.searchParams.set('locale', authenticationLocale());
  return `${url.pathname}${url.search}`;
}

function notifyFrontendStale(): void {
  if (frontendStale) {
    return;
  }
  frontendStale = true;
  for (const handler of frontendStaleHandlers) {
    handler();
  }
}

export async function download(path: string): Promise<void> {
  window.location.assign(path);
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export function assertMutationCompleted<T>(payload: T): T {
  const failure = mutationCompletionError(payload);
  if (failure) {
    throw new Error(failure);
  }
  return payload;
}

export function mutationCompletionError(payload: unknown): string | null {
  return mutationCompletionErrorFor(payload, new Set<object>());
}

export async function checkSession(): Promise<boolean> {
  try {
    await api('/api/v1/operator-console/session', { authOptional: true });
    return true;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      return false;
    }
    throw error;
  }
}

function readBrowserCookie(name: string): string | null {
  for (const entry of document.cookie.split(';')) {
    const separator = entry.indexOf('=');
    if (separator <= 0 || entry.slice(0, separator).trim() !== name) {
      continue;
    }
    try {
      return decodeURIComponent(entry.slice(separator + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

export async function runOperatorAction<T = unknown>(actionId: string, bodyJson: Record<string, unknown> = {}): Promise<T> {
  const payload = await api<Record<string, unknown>>(`/api/v1/operator-console/actions/${encodeURIComponent(actionId)}`, {
    method: 'POST',
    bodyJson
  });
  return (Object.hasOwn(payload, 'result') ? payload.result : payload) as T;
}

export function withQueryParams(path: string, params: Record<string, string | number | boolean | null | undefined>): string {
  const [base = '', currentQuery = ''] = path.split('?', 2);
  const query = new URLSearchParams(currentQuery);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') {
      query.delete(key);
      continue;
    }
    query.set(key, String(value));
  }
  const queryString = query.toString();
  return queryString ? `${base}?${queryString}` : base;
}

async function readPayload(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function isMutationMethod(method: string | undefined): boolean {
  return ['POST', 'PUT', 'PATCH', 'DELETE'].includes((method ?? 'GET').toUpperCase());
}

function mutationCompletionErrorFor(payload: unknown, seen: Set<object>): string | null {
  if (!isPlainRecord(payload)) {
    return null;
  }
  if (seen.has(payload)) {
    return null;
  }
  seen.add(payload);

  if (payload.ok === false) {
    return mutationFailureMessage(payload, 'Action was not completed.');
  }
  if (payload.completed === false) {
    return mutationFailureMessage(payload, 'Action was not completed.');
  }
  if (payload.deleted === false) {
    return mutationFailureMessage(payload, 'Delete did not complete.');
  }
  if (payload.saved === false) {
    return mutationFailureMessage(payload, 'Save did not complete.');
  }
  if (payload.changed === false) {
    return mutationFailureMessage(payload, 'Change did not complete.');
  }
  if (payload.soakBlocked === true) {
    return mutationFailureMessage(payload, 'Mutation was blocked before changing backend state.');
  }
  if (isFailureStatus(payload.status) && !isNativeControlMutationEnvelope(payload)) {
    return mutationFailureMessage(payload, 'Action failed.');
  }
  if (isNativeControlMutationEnvelope(payload)) {
    return null;
  }
  if (Object.hasOwn(payload, 'result')) {
    return mutationCompletionErrorFor(payload.result, seen);
  }
  return null;
}

function mutationFailureMessage(payload: Record<string, unknown>, fallback: string): string {
  if (payload.deleted === false) {
    const scopeDeleteMessage = scopeDeleteFailureMessage(payload);
    if (scopeDeleteMessage) {
      return scopeDeleteMessage;
    }
  }

  const explicit = stringField(payload, 'error') ??
    stringField(payload, 'message') ??
    stringField(payload, 'reason') ??
    arrayField(payload, 'errors');
  if (explicit) {
    return explicit;
  }
  if (payload.soakBlocked === true) {
    return 'Mutation was blocked before changing backend state.';
  }
  return fallback;
}

function scopeDeleteFailureMessage(payload: Record<string, unknown>): string | null {
  if (!Object.hasOwn(payload, 'scopeId') && !Object.hasOwn(payload, 'blockers')) {
    return null;
  }
  const scopeId = stringField(payload, 'scopeId') ?? 'the selected Bot Profile';
  const blockers = blockerSummary(payload.blockers);
  return blockers
    ? `Could not delete Bot Profile (${scopeId}). Related data remains: ${blockers}.`
    : `Could not delete Bot Profile (${scopeId}).`;
}

function blockerSummary(value: unknown): string {
  if (!isPlainRecord(value)) {
    return '';
  }
  const labels: Array<[string, string]> = [
    ['children', 'children'],
    ['groups', 'groups'],
    ['pluginInstances', 'plugin instances'],
    ['pluginIdentityConfigs', 'plugin identity config'],
    ['pluginDataRecords', 'plugin data'],
    ['roleAssignments', 'role assignments'],
    ['permissionOverrides', 'permission overrides'],
    ['languagePackInstallations', 'language packs'],
    ['localePreferences', 'locale preferences'],
    ['actionRateLimits', 'action rate limits'],
    ['chatArchivePolicies', 'chat archive policies']
  ];
  return labels
    .map(([key, label]) => ({ label, count: numberField(value[key]) }))
    .filter((entry) => entry.count > 0)
    .map((entry) => `${entry.label}=${entry.count}`)
    .join(', ');
}

function stringField(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function arrayField(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  if (!Array.isArray(value) || value.length === 0) {
    return null;
  }
  return value.map((entry) => String(entry)).filter(Boolean).join(', ') || null;
}

function numberField(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isFailureStatus(value: unknown): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  return ['blocked', 'denied', 'error', 'failed', 'failure', 'refused'].includes(value.toLowerCase());
}

function isNativeControlMutationEnvelope(payload: Record<string, unknown>): boolean {
  if (typeof payload.controlId !== 'string') {
    return false;
  }
  const result = payload.result;
  if (!isPlainRecord(result)) {
    return false;
  }
  return Array.isArray(result.results) || typeof result.status === 'string';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

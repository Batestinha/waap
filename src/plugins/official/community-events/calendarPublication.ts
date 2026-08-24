import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AppConfig } from '../../../platform/config/runtimeConfig';
import {
  OidcClientCredentialsTokenProvider,
  type ClientCredentialsTokenProvider
} from '../../../platform/identity/clientCredentialsTokenProvider';
import type { EventsConfig } from './config';

const DEFAULT_PUBLICATION_TIMEOUT_MS = 15_000;
const PUBLISH_EVENT_CALENDAR_METHOD = 'wabp.piwigo.calendar.publish';
const CALENDAR_PUBLICATION_SECRET_FIELD = 'calendar_publication_secret';
const MAX_PUBLICATION_RESPONSE_BYTES = 65_536;

const calendarPublicationResultSchema = z.object({
  scope_id: z.string().min(1).max(191),
  calendar_id: z.string().min(1).max(191),
  label: z.string().min(1).max(191),
  generation: z.number().int().positive().safe(),
  body_sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  calendar_url: z.string().url().refine((value) => new URL(value).protocol === 'https:'),
  updated_on: z.string().min(1).max(64),
  active: z.boolean()
}).strict();

const calendarPublicationEnvelopeSchema = z.object({
  stat: z.literal('ok'),
  result: calendarPublicationResultSchema
}).strict();

type CalendarPublicationAppConfig = Pick<
  AppConfig,
  | 'TOPOMARE_OIDC_ISSUER'
  | 'TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID'
  | 'PIWIGO_CALENDAR_PUBLICATION_INTERNAL_HOST'
  | 'topomareWabpGalleryServiceOidcClientSecret'
  | 'piwigoCalendarPublicationSecret'
>;

export interface CalendarPublicationOutcome {
  generation: number;
  enabled: boolean;
  attempted: boolean;
  ok: boolean;
  endpointUrl: string;
  feedId: string;
  label: string;
  calendarUrl?: string | undefined;
  updatedAt?: string | undefined;
  error?: string | undefined;
}

export async function publishCalendarBody(input: {
  appConfig: CalendarPublicationAppConfig;
  scopeId: string;
  calendar: EventsConfig['calendars'][number];
  icsBody: string;
  generation: number;
  tokenProvider?: ClientCredentialsTokenProvider | undefined;
}): Promise<CalendarPublicationOutcome | undefined> {
  if (!input.calendar.publication.enabled) {
    return undefined;
  }
  const target = calendarPublicationTarget(input.scopeId, input.calendar);
  const configurationError = calendarPublicationRuntimeConfigurationError(
    input.appConfig,
    input.calendar
  );
  if (configurationError) {
    return {
      enabled: true,
      generation: input.generation,
      attempted: false,
      ok: false,
      endpointUrl: target.endpointUrl,
      feedId: target.feedId,
      label: target.label,
      calendarUrl: target.calendarUrl || undefined,
      error: configurationError
    };
  }

  const secret = input.appConfig.piwigoCalendarPublicationSecret;
  const tokens = input.tokenProvider ?? new OidcClientCredentialsTokenProvider({
    issuer: input.appConfig.TOPOMARE_OIDC_ISSUER,
    clientId: input.appConfig.TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID,
    clientSecret: input.appConfig.topomareWabpGalleryServiceOidcClientSecret
  });
  try {
    const bearer = await tokens.accessToken();
    const result = await postCalendarPublication(
      target,
      secret,
      bearer,
      input.icsBody,
      input.generation,
      tokens
    );
    return {
      enabled: true,
      generation: input.generation,
      attempted: true,
      ok: true,
      endpointUrl: target.endpointUrl,
      feedId: target.feedId,
      label: target.label,
      calendarUrl: result.calendarUrl,
      updatedAt: result.updatedAt
    };
  } catch (error) {
    return {
      enabled: true,
      generation: input.generation,
      attempted: true,
      ok: false,
      endpointUrl: target.endpointUrl,
      feedId: target.feedId,
      label: target.label,
      calendarUrl: target.calendarUrl || undefined,
      error: redactCalendarPublicationSecrets(
        error instanceof Error ? error.message : String(error),
        [secret, input.appConfig.topomareWabpGalleryServiceOidcClientSecret]
      )
    };
  }
}

export function assertCalendarPublicationRuntimeReady(
  appConfig: CalendarPublicationAppConfig,
  calendar: EventsConfig['calendars'][number]
): void {
  if (!calendar.publication.enabled) {
    return;
  }
  const error = calendarPublicationRuntimeConfigurationError(appConfig, calendar);
  if (error) {
    throw new Error(error);
  }
  new OidcClientCredentialsTokenProvider({
    issuer: appConfig.TOPOMARE_OIDC_ISSUER,
    clientId: appConfig.TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID,
    clientSecret: appConfig.topomareWabpGalleryServiceOidcClientSecret
  });
}

export function calendarPublicationTarget(
  scopeId: string,
  calendar: EventsConfig['calendars'][number]
): {
  enabled: boolean;
  scopeId: string;
  endpointUrl: string;
  secretFieldName: typeof CALENDAR_PUBLICATION_SECRET_FIELD;
  feedId: string;
  label: string;
  calendarUrl: string;
} {
  return {
    enabled: calendar.publication.enabled === true,
    scopeId,
    endpointUrl: calendar.publication.endpointUrl.trim(),
    secretFieldName: CALENDAR_PUBLICATION_SECRET_FIELD,
    feedId: calendar.publication.feedId.trim() || calendar.id,
    label: calendar.publication.label.trim() || calendar.label,
    calendarUrl: calendar.publication.calendarUrl.trim()
  };
}

function calendarPublicationRuntimeConfigurationError(
  appConfig: CalendarPublicationAppConfig,
  calendar: EventsConfig['calendars'][number]
): string {
  const target = calendarPublicationTarget('', calendar);
  if (!target.endpointUrl) {
    return 'Calendar publication POST URL is not configured.';
  }
  try {
    assertExactCalendarPublicationEndpoint(
      target.endpointUrl,
      appConfig.PIWIGO_CALENDAR_PUBLICATION_INTERNAL_HOST ?? ''
    );
  } catch (error) {
    return error instanceof Error ? error.message : 'Calendar publication endpoint is invalid.';
  }
  if (!appConfig.piwigoCalendarPublicationSecret) {
    return 'PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE is not configured.';
  }
  if (
    !appConfig.TOPOMARE_OIDC_ISSUER
    || !appConfig.TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID
    || !appConfig.topomareWabpGalleryServiceOidcClientSecret
  ) {
    return 'Calendar publication requires the Topomare Gallery service OIDC credential.';
  }
  return '';
}

export function assertExactCalendarPublicationEndpoint(
  endpointUrl: string,
  internalHost: string
): void {
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl);
  } catch {
    throw new Error('Calendar publication endpoint is not a valid URL.');
  }
  const queryKeys = [...parsed.searchParams.keys()].sort();
  if (
    !['http:', 'https:'].includes(parsed.protocol)
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.port !== ''
    || parsed.pathname !== '/ws.php'
    || parsed.hash !== ''
    || queryKeys.length !== 1
    || queryKeys[0] !== 'method'
    || parsed.searchParams.get('method') !== PUBLISH_EVENT_CALENDAR_METHOD
    || !internalHost
    || parsed.hostname !== internalHost
  ) {
    throw new Error(
      'Calendar publication endpoint must be the exact configured internal host /ws.php?method=wabp.piwigo.calendar.publish route.'
    );
  }
}

function redactCalendarPublicationSecrets(message: string, secrets: string[]): string {
  return secrets.reduce(
    (redacted, secret) => secret && redacted.includes(secret)
      ? redacted.split(secret).join('[redacted]')
      : redacted,
    message
  );
}

async function postCalendarPublication(
  target: ReturnType<typeof calendarPublicationTarget>,
  secret: string,
  bearer: string,
  icsBody: string,
  generation: number,
  tokens: ClientCredentialsTokenProvider
): Promise<{ calendarUrl: string; updatedAt: string }> {
  const bodySha256 = createHash('sha256').update(icsBody).digest('hex');
  const body = new URLSearchParams();
  body.set(CALENDAR_PUBLICATION_SECRET_FIELD, secret);
  body.set('format', 'json');
  body.set('scope_id', target.scopeId);
  body.set('calendar_id', target.feedId);
  body.set('label', target.label);
  body.set('ics_body', icsBody);
  body.set('generation', String(generation));
  body.set('body_sha256', bodySha256);
  body.set('activate', '0');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DEFAULT_PUBLICATION_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(target.endpointUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}` },
      body,
      redirect: 'error',
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeout);
  }
  if (response.status === 401) {
    tokens.invalidate();
  }
  const declaredLength = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > MAX_PUBLICATION_RESPONSE_BYTES) {
    throw new Error('Calendar publisher response exceeded the size limit.');
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_PUBLICATION_RESPONSE_BYTES) {
    throw new Error('Calendar publisher response exceeded the size limit.');
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`Calendar publisher returned non-JSON HTTP ${response.status}.`);
  }
  if (!response.ok) {
    throw new Error(`Calendar publisher returned HTTP ${response.status}.`);
  }
  const envelope = calendarPublicationEnvelopeSchema.safeParse(payload);
  if (!envelope.success) {
    throw new Error('Calendar publisher returned an invalid success contract.');
  }
  const result = envelope.data.result;
  if (result.scope_id !== target.scopeId || result.calendar_id !== target.feedId) {
    throw new Error(
      `Calendar publisher did not confirm scoped target ${target.scopeId}/${target.feedId}.`
    );
  }
  if (result.generation !== generation) {
    throw new Error(
      `Calendar publisher did not confirm generation ${generation} for ${target.scopeId}/${target.feedId}.`
    );
  }
  if (result.body_sha256 !== bodySha256) {
    throw new Error(
      `Calendar publisher did not confirm body SHA-256 for generation ${generation} at ${target.scopeId}/${target.feedId}.`
    );
  }
  if (!result.active) {
    throw new Error(
      `Calendar publisher did not confirm an active target for ${target.scopeId}/${target.feedId}.`
    );
  }
  return {
    calendarUrl: result.calendar_url,
    updatedAt: result.updated_on
  };
}

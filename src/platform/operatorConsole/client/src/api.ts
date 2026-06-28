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

export async function api<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const { authOptional, bodyJson, ...requestOptions } = options;
  const headers = new Headers(requestOptions.headers);
  let body = requestOptions.body;
  if (Object.hasOwn(options, 'bodyJson')) {
    headers.set('content-type', 'application/json');
    body = JSON.stringify(bodyJson ?? {});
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

  if (response.status === 401 && authOptional) {
    throw new ApiError('Authentication required.', 401, null);
  }

  if (!response.ok) {
    const payload = await readPayload(response);
    const message = payload && typeof payload === 'object' && 'error' in payload
      ? String((payload as { error?: unknown }).error)
      : response.statusText || `HTTP ${response.status}`;
    throw new ApiError(message, response.status, payload);
  }

  if (response.status === 204) {
    return undefined as T;
  }
  return await response.json() as T;
}

export async function download(path: string): Promise<void> {
  window.location.assign(path);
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

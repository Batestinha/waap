import { extractPiwigoImageId, mapPiwigoCategories } from './piwigoMapper';
import type { PiwigoCategory, PiwigoClientConfig, PiwigoUploadInput, PiwigoUploadResult } from './piwigoTypes';

export class PiwigoClient {
  private readonly fetchImpl: typeof fetch;
  private sessionCookie: string | undefined;

  constructor(private readonly config: PiwigoClientConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async testConnection(): Promise<boolean> {
    const response = await this.callJson('pwg.session.getStatus', {});
    return Boolean(response);
  }

  async getCategories(): Promise<PiwigoCategory[]> {
    const response = await this.callJson('pwg.categories.getList', { recursive: 'true' });
    return mapPiwigoCategories(response);
  }

  async uploadImageSimple(input: PiwigoUploadInput): Promise<PiwigoUploadResult> {
    await this.ensureSession();
    const form = new FormData();
    form.set('method', 'pwg.images.addSimple');
    form.set('format', 'json');
    form.set('category', input.albumId);
    form.set('name', input.title ?? input.filename);
    if (input.description) {
      form.set('comment', input.description);
    }
    if (input.tags?.length) {
      form.set('tags', input.tags.join(','));
    }
    const bytes = new Uint8Array(input.buffer.byteLength);
    bytes.set(input.buffer);
    form.set('image', new Blob([bytes], { type: input.mimeType }), input.filename);

    const response = await this.fetchImpl(this.endpoint(), {
      method: 'POST',
      headers: this.authHeaders(),
      body: form
    });
    const json = await assertJson(response);
    const imageId = extractPiwigoImageId(json);
    if (!imageId) {
      throw new Error('Piwigo upload response did not include an image ID.');
    }
    return { imageId };
  }

  private async callJson(method: string, params: Record<string, string>): Promise<unknown> {
    await this.ensureSession();
    const url = new URL(this.endpoint());
    url.searchParams.set('format', 'json');
    url.searchParams.set('method', method);
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers: this.authHeaders()
    });
    return assertJson(response);
  }

  private async ensureSession(): Promise<void> {
    if (this.config.authMode !== 'session_login' || this.sessionCookie) {
      return;
    }
    if (!this.config.username || !this.config.password) {
      throw new Error('Piwigo session login requires username and password.');
    }
    const form = new URLSearchParams({
      method: 'pwg.session.login',
      format: 'json',
      username: this.config.username,
      password: this.config.password
    });
    const response = await this.fetchImpl(this.endpoint(), {
      method: 'POST',
      body: form
    });
    await assertJson(response);
    this.sessionCookie = response.headers.get('set-cookie') ?? undefined;
  }

  private authHeaders(): HeadersInit {
    const headers: Record<string, string> = {};
    if (this.config.authMode === 'api_key' && this.config.apiKey) {
      headers.Authorization = `Bearer ${this.config.apiKey}`;
      headers['X-API-Key'] = this.config.apiKey;
    }
    if (this.sessionCookie) {
      headers.Cookie = this.sessionCookie;
    }
    return headers;
  }

  private endpoint(): string {
    return new URL('/ws.php', this.config.baseUrl).toString();
  }
}

async function assertJson(response: Response): Promise<unknown> {
  if (!response.ok) {
    throw new Error(`Piwigo request failed with HTTP ${response.status}`);
  }
  const json = (await response.json()) as unknown;
  if (typeof json === 'object' && json !== null && 'stat' in json && (json as { stat?: string }).stat !== 'ok') {
    throw new Error(`Piwigo request failed with stat=${(json as { stat?: string }).stat}`);
  }
  return json;
}

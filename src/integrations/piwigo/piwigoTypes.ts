export type PiwigoAuthMode = 'api_key' | 'session_login';

export interface PiwigoClientConfig {
  baseUrl: string;
  authMode: PiwigoAuthMode;
  apiKey?: string | undefined;
  username?: string | undefined;
  password?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
}

export interface PiwigoCategory {
  id: string;
  name: string;
  uppercats?: string | undefined;
  globalRank?: string | undefined;
}

export interface PiwigoUploadInput {
  buffer: Buffer;
  filename: string;
  mimeType: string;
  albumId: string;
  title?: string | undefined;
  description?: string | undefined;
  tags?: string[] | undefined;
}

export interface PiwigoUploadResult {
  imageId: string;
  url?: string | undefined;
}

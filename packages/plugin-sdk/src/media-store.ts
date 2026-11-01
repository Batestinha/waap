export interface PluginStagedMedia {
  id: string;
  pluginId: string;
  messageId: string;
  filename: string;
  mimeType: string;
  extension?: string | undefined;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
}

export type StagePluginMediaResult =
  | { ok: true; media: PluginStagedMedia }
  | {
      ok: false;
      reason: 'not-found' | 'too-large' | 'extension-not-allowed';
      message: string;
      filename?: string | undefined;
      extension?: string | undefined;
      sizeBytes?: number | undefined;
    };

export interface StagePluginMediaOptions {
  fallbackFilename?: string | undefined;
  maxBytes?: number | undefined;
  allowedExtensions?: readonly string[] | undefined;
}

export interface PluginStoredMedia {
  media: PluginStagedMedia;
  buffer: Buffer;
}

export interface PluginStoredMediaFile {
  media: PluginStagedMedia;
  path: string;
}

export interface PluginMediaStore {
  stageMessage(messageId: string, options?: StagePluginMediaOptions): Promise<StagePluginMediaResult>;
  /** Stages bytes the plugin or host already holds under the same size, extension and hashing rules as a download. */
  stageBuffer?(
    media: { messageId: string; filename?: string | undefined; mimeType: string; buffer: Buffer },
    options?: StagePluginMediaOptions
  ): Promise<StagePluginMediaResult>;
  read(mediaId: string): Promise<PluginStoredMedia | undefined>;
  openFile?(mediaId: string): Promise<PluginStoredMediaFile | undefined>;
  delete(mediaId: string): Promise<void>;
}


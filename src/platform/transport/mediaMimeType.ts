export function whatsappOutboundMimeType(mimeType: string): string {
  return mimeType.split(';', 1)[0]?.trim().toLowerCase() || 'application/octet-stream';
}

export const STICKER_MIME_TYPE = 'image/webp';

/** Rejects sticker sends that WhatsApp would otherwise degrade or refuse. */
export function assertStickerSendable(file: { mimeType: string }, options?: { sticker?: boolean | undefined; caption?: string | undefined }): void {
  if (!options?.sticker) return;
  if (whatsappOutboundMimeType(file.mimeType) !== STICKER_MIME_TYPE) {
    throw new Error(`Stickers must be ${STICKER_MIME_TYPE}; received ${file.mimeType}.`);
  }
  if (options.caption?.trim()) {
    throw new Error('Stickers cannot carry a caption.');
  }
}

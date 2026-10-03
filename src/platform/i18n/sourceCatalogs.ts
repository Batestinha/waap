import { OFFICIAL_PLUGINS } from '../../plugins/official';
import { CORE_EN_MESSAGES, CORE_MESSAGE_NAMESPACE } from './defaultCatalog';
import type { MessageCatalog } from './types';

export function collectDefaultLanguageCatalogs(): Record<string, MessageCatalog> {
  const catalogs: Record<string, MessageCatalog> = {
    [CORE_MESSAGE_NAMESPACE]: CORE_EN_MESSAGES
  };
  for (const { manifest } of OFFICIAL_PLUGINS) {
    if (catalogs[manifest.messageNamespace]) {
      throw new Error(`Duplicate message namespace: ${manifest.messageNamespace}`);
    }
    catalogs[manifest.messageNamespace] = manifest.defaultMessages;
  }
  return catalogs;
}

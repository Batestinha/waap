import { registerAddressBookSyncExternalActions } from './externalActions';
import type { HookPlugin as BotPlugin } from '../../../../packages/plugin-sdk/src/hook-plugin';
import { createAddressBookSyncHooks } from './hooks';
import { addressBookSyncManifest } from './manifest';

export const addressBookSyncPlugin: BotPlugin = {
  manifest: addressBookSyncManifest,
  registerExternalActions: registerAddressBookSyncExternalActions,
  registerHooks: createAddressBookSyncHooks
};

export default addressBookSyncPlugin;

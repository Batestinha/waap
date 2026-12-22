import { withQueryParams } from '../../api/client';
import { asRecord, stringValue, type JsonRecord } from '../../components/value';
import type { OperatorControlBuilderProps } from '../operatorControlBuilderRegistry';

/** A builder endpoint with its :params filled in from the page context (and `extra`); null while one is missing. */
export const endpointUrl = (template: string | undefined, context: JsonRecord, extra: Record<string, string> = {}): string | null => {
  if (!template) return null;
  const values: Record<string, string> = { profileId: stringValue(context.profileId), ...extra };
  const url = template.replace(/:([A-Za-z][A-Za-z0-9_]*)/g, (match, name: string) => Object.hasOwn(values, name) ? encodeURIComponent(values[name]!) : match);
  const extension = stringValue(context.consoleExtension ?? context.consoleTool);
  return /:[A-Za-z]/.test(url.replace(/^[a-z]+:\/\//i, '')) ? null : withQueryParams(url, {
    runtimeBindingId: stringValue(context.runtimeBindingId),
    ...(url.startsWith('/api/v1/plugins/') && extension ? {
      target: stringValue(context.target), targetId: stringValue(context.targetId), consoleExtension: extension,
      contextKey: stringValue(context.contextKey), memberWid: stringValue(context.memberWid)
    } : {})
  });
};

export function controlConfigPath(props: OperatorControlBuilderProps): string {
  const storage = asRecord((props.control.descriptor as unknown as JsonRecord).storage);
  return stringValue(storage.path, stringValue((props.control.descriptor as unknown as JsonRecord).path));
}

/**
 * Core API 0.3.80: the configuration path of the plugin's configurable control that saves a `shared` field (its path is
 * that control's path or inside it), or undefined when no control owns it (the field is then shown, not editable).
 */
export function sharedFieldControlPath(props: OperatorControlBuilderProps, fieldPath: string): string | undefined {
  const pluginId = stringValue(asRecord((props.control.descriptor as unknown as JsonRecord).storage).pluginId);
  for (const control of props.controls) {
    const storage = asRecord((control.descriptor as unknown as JsonRecord).storage);
    if (stringValue(storage.kind) !== 'plugin-profile-config' || stringValue(storage.pluginId) !== pluginId || !control.descriptor.configurable) continue;
    const path = stringValue(storage.path);
    if (path && (fieldPath === path || fieldPath.startsWith(`${path}.`))) return path;
  }
  return undefined;
}

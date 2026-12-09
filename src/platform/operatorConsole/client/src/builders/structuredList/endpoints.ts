import { withQueryParams } from '../../api/client';
import { asRecord, stringValue, type JsonRecord } from '../../components/value';
import type { OperatorControlBuilderProps } from '../operatorControlBuilderRegistry';

/** A builder endpoint with its :params filled in from the page context (and `extra`); null while one is missing. */
export const endpointUrl = (template: string | undefined, context: JsonRecord, extra: Record<string, string> = {}): string | null => {
  if (!template) return null;
  const values: Record<string, string> = { scopeId: stringValue(context.scopeId), ...extra };
  const url = template.replace(/:([A-Za-z][A-Za-z0-9_]*)/g, (match, name: string) => Object.hasOwn(values, name) ? encodeURIComponent(values[name]!) : match);
  return /:[A-Za-z]/.test(url.replace(/^[a-z]+:\/\//i, '')) ? null : withQueryParams(url, { runtimeBindingId: stringValue(context.runtimeBindingId) });
};

export function controlConfigPath(props: OperatorControlBuilderProps): string {
  const storage = asRecord((props.control.descriptor as unknown as JsonRecord).storage);
  return stringValue(storage.path, stringValue((props.control.descriptor as unknown as JsonRecord).path));
}

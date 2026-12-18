import { CheckCheck, Ellipsis } from "./ActionSymbols";
import { RefreshCw } from "#ui/icons";

const icons = {
  'mark-all-read': CheckCheck,
  overflow: Ellipsis,
  refresh: RefreshCw,
};

export function ActionIcon({ name }: { name: keyof typeof icons }) {
  const Icon = icons[name];
  return <Icon size={name === 'refresh' ? 16 : 18} aria-hidden="true" focusable="false" />;
}

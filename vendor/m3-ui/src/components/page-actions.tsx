import type { ReactNode } from "react";
import { Ellipsis } from "lucide-react";
import { useSkin } from "../skin.js";
import { Button } from "./button.js";
import { Dropdown, useMediaQuery, type MenuItem } from "./overlays.js";

export interface PageActionSpec {
  id: string;
  label: string;
  icon: ReactNode;
  run: () => void;
  disabled?: boolean | undefined;
  danger?: boolean | undefined;
}

export function FloatingPageAction({ action, rail = false }: { action: PageActionSpec; rail?: boolean }) {
  const compact = useMediaQuery("(max-width: 760px)");
  return <Button data-ui={rail ? "rail-fab" : "page-fab"} type="primary" icon={action.icon} aria-label={action.label}
    disabled={action.disabled} onClick={action.run}>{!rail && !compact && action.label}</Button>;
}

export function PageActionToolbar({ primary, secondary = [], menu = [], overflowLabel = "More actions" }: {
  primary?: PageActionSpec | undefined;
  secondary?: readonly PageActionSpec[] | undefined;
  menu?: readonly MenuItem[] | undefined;
  overflowLabel?: string | undefined;
}) {
  const { skin } = useSkin();
  const compact = useMediaQuery("(max-width: 760px)");
  const breeze = skin === "breeze";
  const direct = (action: PageActionSpec, active = false) => <Button key={action.id} data-primary-action={active || undefined}
    type={skin === "adwaita" && active ? "primary" : "text"} icon={action.icon} danger={action.danger}
    aria-label={action.label} title={action.label} disabled={action.disabled} onClick={action.run}>{(breeze || skin === "adwaita" && active && !compact) && action.label}</Button>;
  const overflow = [
    ...secondary.slice(compact ? 1 : 2).map(action => ({
      key: action.id, label: action.label, icon: action.icon, disabled: action.disabled, danger: action.danger, onClick: action.run,
    })),
    ...menu,
  ];
  return <div data-ui="page-action-toolbar">
    {primary && direct(primary, true)}
    {secondary.slice(0, compact ? 1 : 2).map(action => direct(action))}
    {overflow.length > 0 && <Dropdown trigger={["click"]} placement="bottomRight" menu={{ items: overflow }}>
      <Button type="text" aria-label={overflowLabel} icon={<Ellipsis size={18} />} />
    </Dropdown>}
  </div>;
}

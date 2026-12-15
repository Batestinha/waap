import type { CSSProperties, ReactNode } from "react";
import { Input, type SearchProps } from "./inputs.js";
import { useSkin, type Skin } from "../skin.js";
import { SkinLabel } from "../lib/title-case.js";

export function ListSearch({ skin, ...props }: SearchProps & { skin?: Skin | undefined }) {
  const appearance = useSkin();
  const active = skin ?? appearance.skin;
  return <div data-ui="list-search" data-list-skin={active}>
    <Input.Search allowClear size={active === "breeze" ? "small" : "middle"} aria-keyshortcuts="/ Control+k" {...props} />
  </div>;
}

export function ListSection({ title, children }: { title: string; children: ReactNode }) {
  return <section data-ui="list-section" role="group" aria-label={title}>
    <h3 data-ui="list-section-title"><SkinLabel>{title}</SkinLabel></h3>
    {children}
  </section>;
}

export function WorkspaceCollection({ children, className }: { children: ReactNode; className?: string | undefined }) {
  return <div data-ui="workspace-collection" className={className}>{children}</div>;
}

export function ListDetail({ list, detail, selected, className, railClassName, detailClassName, style }: {
  list: ReactNode;
  detail?: ReactNode;
  selected?: boolean | undefined;
  className?: string | undefined;
  railClassName?: string | undefined;
  detailClassName?: string | undefined;
  style?: CSSProperties | undefined;
}) {
  const { skin } = useSkin();
  return <div data-ui="list-detail" data-list-skin={skin} data-selected={selected || undefined}
    data-has-detail={Boolean(detail) || undefined} className={className} style={style}>
    <aside data-roving-list data-list-pane="list" className={railClassName}>{list}</aside>
    {detail && <section data-list-pane="detail" className={detailClassName}>{detail}</section>}
  </div>;
}

import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Button } from "./button.js";
import { Modal } from "./overlays.js";
import { SkinLabel } from "../lib/title-case.js";
import { useSkin } from "../skin.js";

export function PreferenceField({ label, help, summary, inline, fullWidth, feedback, children }: {
  label: string;
  help?: ReactNode;
  summary?: ReactNode;
  inline?: boolean | undefined;
  fullWidth?: boolean | undefined;
  feedback?: ReactNode;
  children: ReactNode;
}) {
  const { skin } = useSkin();
  const [editing, setEditing] = useState(false);
  const title = <SkinLabel>{label}</SkinLabel>;
  const description = <>
    <span className="preference-label">{title}</span>
    {help && <span className="preference-help">{help}</span>}
  </>;
  if (skin === "m3" && !inline) {
    return <>
      <button type="button" className="preference-row-button" data-ui="preference-row" aria-haspopup="dialog"
        aria-label={label} onClick={() => setEditing(true)}>
        <span className="preference-copy">{description}</span>
        {summary && <span className="preference-summary">{summary}</span>}
        <ChevronRight className="preference-chevron" size={18} aria-hidden="true" />
      </button>
      {feedback && !editing && <div className="preference-feedback">{feedback}</div>}
      {editing && <Modal open title={title} onCancel={() => setEditing(false)} closable={false}
        footer={<Button type="primary" onClick={() => setEditing(false)}>Done</Button>}>
        {help && <p className="preference-dialog-help">{help}</p>}
        {children}
        {feedback && <div className="preference-feedback">{feedback}</div>}
      </Modal>}
    </>;
  }
  return <div data-ui="preference-row" data-preference-wide={skin === "breeze" && fullWidth || undefined}>
    <span className="preference-copy">{description}</span>
    <div className="preference-editor">
      {children}
      {feedback && <div className="preference-feedback">{feedback}</div>}
    </div>
  </div>;
}

export function PreferencesFooter({ busy, dirty, canDefault, onApply, onReset, onDefaults }: {
  busy: boolean;
  dirty: boolean;
  canDefault: boolean;
  onApply: () => void;
  onReset: () => void;
  onDefaults: () => void;
}) {
  const { skin } = useSkin();
  if (skin !== "breeze") return null;
  return <div data-ui="preferences-footer">
    <span role="status">{busy ? "Saving…" : dirty ? "Changes pending" : "Changes save automatically"}</span>
    <div className="preferences-footer-actions">
      <Button type="text" disabled={busy || !canDefault} onPointerDown={event => event.preventDefault()} onClick={onDefaults}>Defaults</Button>
      <Button disabled={busy || !dirty} onPointerDown={event => event.preventDefault()} onClick={onReset}>Reset</Button>
      <Button type="primary" disabled={busy || !dirty} onPointerDown={event => event.preventDefault()} onClick={onApply}>Apply</Button>
    </div>
  </div>;
}

import { createContext, useContext, useState, type ComponentProps } from 'react';
import { ComboBox, ViewTabs } from '#ui';

const InsidePanel = createContext(false);
type Props = ComponentProps<typeof ViewTabs> & { label: string; externalPicker?: boolean };

/** A single local panel strip. A panel inside it uses a section chooser instead of stacking tab lists. */
export function WorkspaceTabs({ label, externalPicker, ...props }: Props) {
  const nested = useContext(InsidePanel);
  const [picked, setPicked] = useState(props.defaultValue);
  const tabs = props.views.filter((view): view is Exclude<typeof view, false | undefined | null> => Boolean(view));
  const active = tabs.find(view => !view.disabled && view.key === (props.value ?? picked)) ?? tabs.find(view => !view.disabled);
  if (!tabs.length) return null;
  if (tabs.length === 1 || externalPicker) return <>{active?.children}</>;
  if (nested || (tabs.length > 5 && props.orientation !== 'vertical')) {
    return <div className={props.className} data-workspace-section="">
      <ComboBox<string> aria-label={label} value={active?.key}
        options={tabs.map(view => ({ value: view.key, label: view.label ?? view.key, disabled: !!view.disabled }))}
        onChange={key => { setPicked(key); props.onValueChange?.(key); }} />
      <div key={active?.key} role="region" aria-label={label}>{active?.children}</div>
    </div>;
  }
  return <InsidePanel.Provider value>
    <ViewTabs {...props} aria-label={label} />
  </InsidePanel.Provider>;
}

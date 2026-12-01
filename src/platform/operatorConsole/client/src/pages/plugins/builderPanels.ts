/** The part of a control descriptor that decides whether a settings page shows the control's builder panel. */
export interface BuilderPanelDescriptor {
  id: string;
  ui: { builderId?: string | undefined; widget?: string | undefined; builderEndpoints?: Record<string, string> | undefined };
}

/**
 * Whether a settings control shows its builder panel, given the panels already shown on the page (`seen`, updated).
 * A config-path builder edits the whole config once, so its repeats are dropped. A declared panel (it has its own
 * endpoints, e.g. every generic.console-view.v1 panel) is a distinct view, so each one stays (onboarding 0.6.6, 12-01).
 * A declared panel also covers the endpoint-less controls that share its builder: send-group-history declares its
 * history editor on `enabled` and shares it with four config-path controls (formats, exempt groups, history days,
 * intro text). Each of those rendered a second editor that threw for its missing endpoints and blanked the page (12-01).
 */
export function showBuilderPanel(seen: Set<string>, descriptor: BuilderPanelDescriptor, declaredBuilders?: ReadonlySet<string>): boolean {
  const builder = descriptor.ui.builderId;
  if (!builder) return true;
  const declared = isDeclaredPanel(descriptor);
  // Order-independent: an endpoint-less control never shows a builder that some control on the page declares.
  if (!declared && declaredBuilders?.has(builder)) return false;
  const key = declared ? `${builder}#${descriptor.id}` : builder;
  const show = !seen.has(key);
  seen.add(key);
  if (declared) seen.add(builder);
  return show;
}

function isDeclaredPanel(descriptor: BuilderPanelDescriptor): boolean {
  return descriptor.ui.widget === 'builder' && Boolean(descriptor.ui.builderEndpoints);
}

/** The builders that some control on the page declares as a panel (with its own endpoints). */
export function declaredBuilderIds(descriptors: readonly BuilderPanelDescriptor[]): Set<string> {
  return new Set(descriptors.filter(isDeclaredPanel).flatMap(descriptor => descriptor.ui.builderId ? [descriptor.ui.builderId] : []));
}

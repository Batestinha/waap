/** The shell only supplies a root slot when the sidebar or bottom bar has no page navigation.
 * A local view switcher never displaces a title or a parent destination. */
export function viewPlacement(scope: 'workspace' | 'page', labels: readonly string[], rootSlot: boolean) {
  if (labels.length < 2) return 'hidden';
  if (labels.length > 5) return 'chooser';
  if (scope === 'workspace' && rootSlot && labels.length >= 3 && labels.join('').length <= 32) return 'root';
  return 'local';
}

/** One shell-level switcher at most. A page list, context picker or detail view already has a parent. */
export function rootViewSlot(pageCount: number, hasContext: boolean, detail: boolean, wide: boolean) {
  if (pageCount || hasContext || detail) return null;
  return wide ? 'header' : 'bottom';
}

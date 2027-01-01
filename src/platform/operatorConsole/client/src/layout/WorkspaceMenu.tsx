import { Button } from '#ui';
import { GripVertical } from "../components/ActionSymbols";
import { Link } from 'react-router-dom';
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors } from '@dnd-kit/core';
import { restrictToVerticalAxis } from '@dnd-kit/modifiers';
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { OperatorConsoleNavGroup } from '../../../types';
import { navIcon } from '../components/NavigationIcon';

export function orderedWorkspaces(groups: OperatorConsoleNavGroup[], saved: unknown) {
  // The manifest owns visibility and defaults. Preferences can only rearrange visible entries.
  const remaining = new Map([...groups].sort((a, b) => a.order - b.order).map(group => [group.id, group]));
  const result: OperatorConsoleNavGroup[] = [];
  if (Array.isArray(saved)) {
    for (const key of saved) {
      const id = (key === 'bots' || key === 'accounts') && remaining.has('fleet') ? 'fleet'
        : key === 'installation' && remaining.has('ai') ? 'ai' : key;
      const group = remaining.get(id);
      if (group) {
        result.push(group);
        remaining.delete(id);
      }
    }
  }
  return [...result, ...remaining.values()];
}

export function WorkspaceMenu(props: {
  groups: OperatorConsoleNavGroup[];
  /** The operator's own order, or anything else for the default one. */
  editing?: boolean;
  saved: unknown;
  collapsed: boolean;
  selected: string;
  hrefFor: (id: string) => string;
  onNavigate: () => void;
  onReorder: (order: string[]) => void;
}) {
  const editing = Boolean(props.editing);
  const groups = orderedWorkspaces(props.groups, props.saved);
  const ids = groups.map(group => group.id);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));

  return <nav aria-label="Workspaces">
    <DndContext sensors={sensors} modifiers={[restrictToVerticalAxis]} collisionDetection={closestCenter}
      onDragEnd={({ active, over }) => {
        if (!over || active.id === over.id) return;
        const from = ids.indexOf(String(active.id));
        const to = ids.indexOf(String(over.id));
        if (from < 0 || to < 0) return;
        props.onReorder(arrayMove(ids, from, to));
      }}>
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        <ul className={['workspace-navigation', props.collapsed ? 'is-collapsed' : '', editing ? 'is-editing' : ''].filter(Boolean).join(' ')}>
          {groups.map(group => <WorkspaceRow key={group.id} group={group} collapsed={props.collapsed} editing={editing && !props.collapsed}
            selected={group.id === props.selected} href={props.hrefFor(group.id)} onNavigate={props.onNavigate} />)}
        </ul>
      </SortableContext>
    </DndContext>
  </nav>;
}

function WorkspaceRow({ group, collapsed, editing, selected, href, onNavigate }: {
  group: OperatorConsoleNavGroup;
  collapsed: boolean;
  editing: boolean;
  selected: boolean;
  href: string;
  onNavigate: () => void;
}) {
  const { setNodeRef, setActivatorNodeRef, attributes, listeners, transform, isDragging } = useSortable({ id: group.id });
  return <li ref={setNodeRef} className={isDragging ? 'workspace-nav-row is-dragging' : 'workspace-nav-row'}
    style={{ transform: CSS.Transform.toString(transform) }}>
    <Link to={href} aria-label={collapsed ? group.label : undefined} title={collapsed ? group.label : undefined}
      aria-current={selected ? 'page' : undefined}
      onClick={event => {
        if (!event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) onNavigate();
      }}>
      <span className="workspace-nav-icon" aria-hidden="true">{navIcon(group.icon)}</span>
      {!collapsed && <span><>{group.label}</></span>}
    </Link>
    {editing ? <Button ref={setActivatorNodeRef} variant="text" className="workspace-drag-handle" icon={<GripVertical size={17} />}
      {...attributes} {...listeners}
      onKeyDown={event => {
        // The modal drawer consumes arrow keys before the document-level keyboard drag sensor gets them.
        if (isDragging && event.currentTarget.closest('[role="dialog"]') && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
          event.preventDefault();
          event.stopPropagation();
          // The keyboard sensor attaches on the next task. A fast first arrow
          // can arrive before that listener and the sortable measurements.
          const handle = event.currentTarget;
          const { key, code } = event;
          window.requestAnimationFrame(() => {
            if (handle.closest('.is-dragging')) {
              handle.ownerDocument.dispatchEvent(new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true }));
            }
          });
        } else {
          listeners?.onKeyDown?.(event);
        }
      }}
      aria-label={`Drag ${group.label}`} title={`Drag ${group.label}`} /> : null}
  </li>;
}

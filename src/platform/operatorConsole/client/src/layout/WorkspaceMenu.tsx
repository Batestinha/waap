import { useFeedback } from "#ui";
import { useState } from 'react';
import { Button } from '#ui';
import { GripVertical, ListOrdered } from "lucide-react";
import { Check } from "#ui/icons";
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
    for (const id of saved) {
      const group = remaining.get(id);
      if (group) {
        result.push(group);
        remaining.delete(id);
      }
    }
  }
  return [...result, ...remaining.values()];
}

export function readWorkspaceOrder(key: string): unknown {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null'); }
  catch { return null; }
}

export function WorkspaceMenu(props: {
  groups: OperatorConsoleNavGroup[];
  storageKey: string;
  collapsed: boolean;
  selected: string;
  hrefFor: (id: string) => string;
  onNavigate: () => void;
  onOrderChange?: ((order: readonly string[]) => void) | undefined;
}) {
  const { message } = useFeedback();
  const [saved, setSaved] = useState(() => readWorkspaceOrder(props.storageKey));
  // USER 12-14 review: reordering is an occasional task, so the drag handles show only in an explicit edit mode.
  const [editing, setEditing] = useState(false);
  const groups = orderedWorkspaces(props.groups, saved);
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
        const next = arrayMove(ids, from, to);
        setSaved(next);
        props.onOrderChange?.(next);
        try { localStorage.setItem(props.storageKey, JSON.stringify(next)); }
        catch { void message.warning('Browser storage is unavailable. This order is temporary.'); }
      }}>
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        <ul className={['workspace-navigation', props.collapsed ? 'is-collapsed' : '', editing ? 'is-editing' : ''].filter(Boolean).join(' ')}>
          {groups.map(group => <WorkspaceRow key={group.id} group={group} collapsed={props.collapsed} editing={editing && !props.collapsed}
            selected={group.id === props.selected} href={props.hrefFor(group.id)} onNavigate={props.onNavigate} />)}
        </ul>
      </SortableContext>
    </DndContext>
    {props.collapsed ? null : <Button variant="text" size="small" className="workspace-edit-order" aria-pressed={editing}
      icon={editing ? <Check size={16} /> : <ListOrdered size={16} />} onClick={() => setEditing(value => !value)}>
      {editing ? 'Done' : 'Edit order'}</Button>}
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
          event.currentTarget.ownerDocument.dispatchEvent(new KeyboardEvent('keydown', {
            key: event.key, code: event.code, bubbles: true, cancelable: true
          }));
        } else {
          listeners?.onKeyDown?.(event);
        }
      }}
      aria-label={`Drag ${group.label}`} title={`Drag ${group.label}`} /> : null}
  </li>;
}

import { useState } from 'react';
import { Button, Menu, Modal, Typography } from 'antd';
import { ArrowDown, ArrowUp, ArrowUpDown, GripVertical, RotateCcw } from 'lucide-react';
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

function readOrder(key: string): unknown {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null'); }
  catch { return null; }
}

export function WorkspaceMenu(props: {
  groups: OperatorConsoleNavGroup[];
  storageKey: string;
  collapsed: boolean;
  selected: string;
  onSelect: (id: string) => void;
}) {
  const [saved, setSaved] = useState(() => readOrder(props.storageKey));
  const [temporary, setTemporary] = useState(false);
  const [open, setOpen] = useState(false);
  const groups = orderedWorkspaces(props.groups, saved);
  const ids = groups.map(group => group.id);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  function save(next: string[] | null) {
    setSaved(next);
    try {
      if (next) localStorage.setItem(props.storageKey, JSON.stringify(next));
      else localStorage.removeItem(props.storageKey);
      setTemporary(false);
    } catch { setTemporary(true); }
  }
  function move(from: number, to: number) {
    if (from >= 0 && to >= 0 && to < ids.length && from !== to) save(arrayMove(ids, from, to));
  }
  return <>
    <Menu className="operator-nav-menu" theme="dark" mode="inline" inlineCollapsed={props.collapsed}
      selectedKeys={[props.selected]} onClick={({ key }) => props.onSelect(key)}
      items={groups.map(group => ({ key: group.id, icon: navIcon(group.icon), label: group.label }))} />
    {groups.length > 1 && <Button className="workspace-reorder" type="text" icon={<ArrowUpDown size={16} />}
      aria-label="Reorder workspaces" title="Reorder workspaces" onClick={() => setOpen(true)}>
      {props.collapsed ? null : 'Reorder workspaces'}
    </Button>}
    <Modal title="Reorder workspaces" open={open} onCancel={() => setOpen(false)} width={440} centered
      footer={<div className="workspace-order-footer">
        <Button type="text" icon={<RotateCcw size={15} />} onClick={() => save(null)}>Reset to default</Button>
        <Button type="primary" onClick={() => setOpen(false)}>Done</Button>
      </div>}>
      <Typography.Paragraph type={temporary ? 'warning' : 'secondary'} role="status">
        {temporary ? 'Browser storage is unavailable. Changes are temporary.' : 'Drag a handle or use the arrows. Your order is saved in this browser.'}
      </Typography.Paragraph>
      <DndContext sensors={sensors} modifiers={[restrictToVerticalAxis]} collisionDetection={closestCenter}
        onDragEnd={({ active, over }) => { if (over) move(ids.indexOf(String(active.id)), ids.indexOf(String(over.id))); }}>
        <SortableContext items={ids} strategy={verticalListSortingStrategy}>
          <ol className="workspace-order-list">
            {groups.map((group, index) => <WorkspaceRow key={group.id} group={group} first={index === 0}
              last={index === groups.length - 1} move={delta => move(index, index + delta)} />)}
          </ol>
        </SortableContext>
      </DndContext>
    </Modal>
  </>;
}

function WorkspaceRow({ group, first, last, move }: {
  group: OperatorConsoleNavGroup; first: boolean; last: boolean; move: (delta: number) => void;
}) {
  const { setNodeRef, setActivatorNodeRef, attributes, listeners, transform, transition, isDragging } = useSortable({ id: group.id });
  return <li ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition, zIndex: isDragging ? 1 : 0 }}>
    <button type="button" ref={setActivatorNodeRef} {...attributes} {...listeners} aria-label={`Drag ${group.label}`}>
      <GripVertical size={18} />
    </button>
    <span>{group.label}</span>
    <Button type="text" icon={<ArrowUp size={18} />} aria-label={`Move ${group.label} up`} disabled={first} onClick={() => move(-1)} />
    <Button type="text" icon={<ArrowDown size={18} />} aria-label={`Move ${group.label} down`} disabled={last} onClick={() => move(1)} />
  </li>;
}

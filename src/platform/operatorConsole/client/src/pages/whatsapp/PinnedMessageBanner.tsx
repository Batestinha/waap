import { useEffect, useState } from 'react';
import { ActionMenu, Button, useFeedback } from '#ui';
import { Ellipsis, Pin } from '../../components/ActionSymbols';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { formLabel as t } from './InlineFormEditor';

interface PinnedMessage { id: string; senderName: string; text: string; expiresAt: string }

export function PinnedMessageBanner({ chatId, binding, archiveBinding, revision, jump, unpin, menu }: {
  chatId: string; binding: string; archiveBinding: string; revision: number; jump(id: string): void;
  menu(id: string): Promise<{ actions: readonly { id: string }[] }>;
  unpin(id: string): Promise<void>;
}) {
  const { toast } = useFeedback();
  const [pins, setPins] = useState<PinnedMessage[]>([]);
  const [index, setIndex] = useState(0);
  const [canUnpin, setCanUnpin] = useState<string>();
  const [expiry, setExpiry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void api<{ items: PinnedMessage[] }>(withQueryParams('/api/v1/chat/archive/pinned', {
      // Every bot keeps its own copy of a group message. Ask for the copy that the transcript shows.
      chatId, runtimeBindingId: archiveBinding, viewerBindingId: binding
    }), { signal: controller.signal }).then(({ items }) => {
      if (!controller.signal.aborted) {
        setPins(items.slice(0, 3));
        setIndex(previous => items.length ? Math.min(previous, Math.min(3, items.length) - 1) : 0);
      }
    }).catch(() => undefined);
    return () => controller.abort();
  }, [chatId, binding, archiveBinding, revision]);
  const active = pins.filter(pin => Date.parse(pin.expiresAt) > Date.now());
  const pin = active[index % Math.max(1, active.length)];
  useEffect(() => {
    if (!active.length) return;
    const next = Math.min(...active.map(item => Date.parse(item.expiresAt)));
    const timer = setTimeout(() => setExpiry(value => value + 1), Math.min(2_147_483_647, Math.max(0, next - Date.now())));
    return () => clearTimeout(timer);
  }, [pins, expiry]);
  if (!pin) return null;
  return <div className="pinned-message-banner" data-ui="pinned-message-banner">
    <Button variant="text" fullWidth className="pinned-message-preview" icon={<Pin size={16} />}
      aria-label={t(`Pinned message: ${pin.text}`, `Mensagem afixada: ${pin.text}`)}
      onClick={() => { jump(pin.id); setIndex((index + 1) % active.length); }}>
      <span>{pin.text}</span>
    </Button>
    <ActionMenu actions={canUnpin === pin.id
      ? [{ key: 'unpin', label: t('Unpin', 'Desafixar'), onClick: () => void unpin(pin.id).catch(error => toast.error(errorMessage(error))) }]
      : [{ key: 'loading', label: t('Unpin', 'Desafixar'), disabled: true }]}
      onOpenChange={open => {
        if (open) void menu(pin.id).then(result => setCanUnpin(result.actions.some(action => action.id === 'unpin-message') ? pin.id : undefined))
          .catch(error => toast.error(errorMessage(error)));
      }}>
      <Button variant="text" size="small" icon={<Ellipsis size={17} />} aria-label={t('Pinned message menu', 'Menu da mensagem afixada')} />
    </ActionMenu>
  </div>;
}

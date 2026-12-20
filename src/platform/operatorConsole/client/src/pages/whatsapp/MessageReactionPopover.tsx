import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { BodyText, Button, usePopupZ } from '#ui';
import { Plus } from '#ui/icons';
import type { ArchiveReactionRequest } from './conversationDirectory';
import { ComposerPickerPopover } from './ComposerPickerPopover';
import { EmojiPicker } from './emoji/EmojiPicker';
import { formLabel as t } from './InlineFormEditor';

export interface ReactionPopup extends ArchiveReactionRequest { own?: string | undefined; loading: boolean }
const quick = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

export function MessageReactionPopover({ request, close, choose, restoreFocus }: {
  request: ReactionPopup; close(): void; choose(emoji: string): void; restoreFocus(): void;
}) {
  const more = useRef<HTMLButtonElement>(null);
  const [picker, setPicker] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const zIndex = usePopupZ(50);
  useEffect(() => {
    const target = ref.current;
    target?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !target?.contains(event.target) &&
          !(event.target instanceof Element && event.target.closest('.composer-picker-popup'))) close();
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [close]);
  const dismiss = () => { close(); restoreFocus(); };
  return createPortal(<div ref={ref} tabIndex={-1} data-ui="message-reaction-bar" role="group"
    className="ui-popup composer-picker-popup message-reaction-bar" aria-label={t('React to message', 'Reagir à mensagem')}
    style={{ zIndex, left: Math.max(8, Math.min(request.x - 280, window.innerWidth - 296)),
      top: request.y < 80 ? request.y + 8 : Math.min(request.y - 54, window.innerHeight - 60) }}
    onKeyDown={event => {
      if (event.key === 'Escape' && !picker) { event.stopPropagation(); dismiss(); }
    }}>
    {quick.map(emoji => <Button variant="text" key={emoji} disabled={request.loading} aria-pressed={request.own === emoji}
      aria-label={request.own === emoji ? t(`Remove reaction ${emoji}`, `Remover reação ${emoji}`) : t(`React ${emoji}`, `Reagir ${emoji}`)}
      onClick={() => choose(emoji)}>{emoji}</Button>)}
    <ComposerPickerPopover open={picker} onOpenChange={setPicker} onEscape={() => { setPicker(false); more.current?.focus(); }}
      trigger={<Button ref={more} variant="text" disabled={request.loading} icon={<Plus size={19} />} aria-label={t('More reactions', 'Mais reações')} />}>
      <EmojiPicker disabled={request.loading} onClose={() => { setPicker(false); more.current?.focus(); }} onPick={choose} />
    </ComposerPickerPopover>
    {request.loading && <BodyText className="sr-only" role="status">{t('Loading reactions…', 'A carregar reações…')}</BodyText>}
  </div>, document.body);
}

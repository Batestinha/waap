import { describe, expect, it } from 'vitest';
import { planMessageSlot, messageSlotPlacements, type MessageSlotAttachment } from '../packages/plugin-sdk/src/message-slot';

function attachment(overrides: Partial<MessageSlotAttachment> & Pick<MessageSlotAttachment, 'kind' | 'placement'>): MessageSlotAttachment {
  return { id: overrides.id ?? overrides.kind, ...overrides };
}

describe('message slot delivery plan', () => {
  it('offers a caption only for the kinds WhatsApp can carry', () => {
    expect(messageSlotPlacements({ kind: 'image' })).toEqual(['coupled', 'before', 'after']);
    expect(messageSlotPlacements({ kind: 'video' })).toEqual(['coupled', 'before', 'after']);
    expect(messageSlotPlacements({ kind: 'gif' })).toEqual(['coupled', 'before', 'after']);
    expect(messageSlotPlacements({ kind: 'document' })).toEqual(['coupled', 'before', 'after']);
    expect(messageSlotPlacements({ kind: 'live-location' })).toEqual(['coupled', 'before', 'after']);
    expect(messageSlotPlacements({ kind: 'image', viewOnce: true })).toContain('coupled');
    expect(messageSlotPlacements({ kind: 'sticker' })).toEqual(['before', 'after']);
    expect(messageSlotPlacements({ kind: 'sticker-pack' })).toEqual(['before', 'after']);
    expect(messageSlotPlacements({ kind: 'voice' })).toEqual(['before', 'after']);
    expect(messageSlotPlacements({ kind: 'audio' })).toEqual(['before', 'after']);
    expect(messageSlotPlacements({ kind: 'video-note' })).toEqual(['before', 'after']);
    expect(messageSlotPlacements({ kind: 'poll' })).toEqual(['before', 'after']);
    expect(messageSlotPlacements({ kind: 'event' })).toEqual(['before', 'after']);
    expect(messageSlotPlacements({ kind: 'contacts' })).toEqual(['before', 'after']);
    expect(messageSlotPlacements({ kind: 'location' })).toEqual(['before', 'after']);
  });

  it('sends stickers around the text and a photo as the caption', () => {
    const steps = planMessageSlot('Hello', [
      attachment({ kind: 'sticker', placement: 'before' }),
      attachment({ kind: 'image', placement: 'coupled', mediaId: 'photo' }),
      attachment({ kind: 'sticker', placement: 'after', id: 'after' })
    ]);
    expect(steps.map(step => [step.role, step.attachment?.kind, step.caption, step.text])).toEqual([
      ['before', 'sticker', false, undefined],
      ['body', 'image', true, 'Hello'],
      ['after', 'sticker', false, undefined]
    ]);
  });

  it('moves a coupled sticker to after the text', () => {
    const steps = planMessageSlot('Hello', [attachment({ kind: 'sticker', placement: 'coupled' })]);
    expect(steps.map(step => [step.role, step.attachment?.kind ?? 'text'])).toEqual([
      ['body', 'text'],
      ['after', 'sticker']
    ]);
  });

  it('puts the caption on the first of several coupled photos', () => {
    const steps = planMessageSlot('Album', [
      attachment({ id: 'a', kind: 'image', placement: 'coupled' }),
      attachment({ id: 'b', kind: 'video', placement: 'coupled' })
    ]);
    expect(steps.map(step => [step.attachment?.id, step.caption, step.text])).toEqual([
      ['a', true, 'Album'],
      ['b', false, undefined]
    ]);
  });

  it('keeps a long text as its own message and sends the photo after it', () => {
    const steps = planMessageSlot('x'.repeat(1025), [attachment({ kind: 'image', placement: 'coupled' })]);
    expect(steps.map(step => [step.role, step.attachment?.kind ?? 'text', step.caption])).toEqual([
      ['body', 'text', false],
      ['after', 'image', false]
    ]);
  });

  it('lets one document hold the caption and follows it with the other coupled photo', () => {
    const steps = planMessageSlot('Notes', [
      attachment({ id: 'photo', kind: 'image', placement: 'coupled' }),
      attachment({ id: 'file', kind: 'document', placement: 'coupled' })
    ]);
    expect(steps.map(step => [step.attachment?.id, step.caption])).toEqual([
      ['file', true],
      ['photo', false]
    ]);
  });

  it('sends attachments when the text is empty', () => {
    const steps = planMessageSlot('   ', [attachment({ kind: 'sticker', placement: 'before' })]);
    expect(steps).toEqual([{ role: 'before', attachment: expect.objectContaining({ kind: 'sticker' }), caption: false }]);
  });
});

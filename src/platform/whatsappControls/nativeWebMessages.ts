import { z } from 'zod';

const original = z.string().regex(/^(?:true|false)_[0-9-]+@(?:c\.us|g\.us|lid)_[A-Za-z0-9_.@:-]{1,200}$/);
const choice = z
  .object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/), title: z.string().trim().min(1).max(80) })
  .strict();
export const nativeCarouselSchema = z
      .object({
        kind: z.literal('carousel'),
        body: z.string().trim().min(1).max(1024),
        cards: z
          .array(
            z
              .object({
                imageId: original,
                description: z.string().min(1).max(1024),
                choices: z.array(choice).min(1).max(3)
              })
              .strict()
          )
          .min(2)
          .max(10)
      })
      .strict();
export const nativeWebMessageSchema = z
  .discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('event.rsvp'),
        messageId: original,
        response: z.enum(['none', 'going', 'declined', 'maybe'])
      })
      .strict(),
    z.object({ kind: z.literal('event.cancel'), messageId: original }).strict(),
    z
      .object({
        kind: z.literal('event.edit'),
        messageId: original,
        title: z.string().trim().min(1).max(1000),
        startsAt: z.string().datetime(),
        endsAt: z.string().datetime().optional(),
        location: z.string().max(1000).optional(),
        description: z.string().max(5000).optional(),
        /** Absent: leave the event's call link as WhatsApp has it. */
        call: z.enum(['voice', 'video', 'none']).optional(),
        extraGuestsAllowed: z.boolean().optional(),
        reminderOffsetSeconds: z.number().int().min(0).max(7 * 24 * 3600).optional()
      })
      .strict(),
    nativeCarouselSchema
  ])
  .superRefine((op, ctx) => {
    if (op.kind === 'event.edit' && op.endsAt && Date.parse(op.endsAt) <= Date.parse(op.startsAt))
      ctx.addIssue({ code: 'custom', path: ['endsAt'], message: 'The event must end after it starts.' });
    if (op.kind === 'carousel') {
      const ids = op.cards.flatMap((c) => c.choices.map((b) => b.id));
      if (new Set(ids).size !== ids.length)
        ctx.addIssue({ code: 'custom', path: ['cards'], message: 'Use a unique reply ID for every button.' });
    }
  });
export type NativeWebMessage = z.infer<typeof nativeWebMessageSchema>;

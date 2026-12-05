import { z } from 'zod';

const fieldValue = z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.string())]);
export const nativeContentSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('form-response'),
    form: z.enum(['form_message', 'galaxy_message']),
    parentId: z.string().min(1),
    answers: z.record(fieldValue)
  }),
  z.object({
    kind: z.literal('rich-table'),
    tables: z
      .array(
        z
          .array(z.object({ is_header: z.boolean(), cells: z.array(z.string()).min(1).max(50) }))
          .min(1)
          .max(200)
      )
      .min(1)
  })
]);
export type NativeContent = z.infer<typeof nativeContentSchema>;

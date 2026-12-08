import { z } from 'zod';
import { codeExpectSchema, consumerNameSchema, consumerRoleSchema, type CodeExpect, type ConsumerRole } from '../../protocol/src';

/**
 * Who may use the service. Each consumer gets its own socket, and the socket a request comes in on is the only thing
 * that says whose it is. The host lists consumers in a read-only file (TELEPHONY_CONSUMERS):
 *
 *   { "consumers": {
 *       "wabp":  { "role": "admin", "protocol1": true, "watch": [{ "preset": "whatsapp" }] },
 *       "other": { "role": "consumer", "maxLeases": 2, "sendsPerHour": 10 } } }
 *
 * Without that file there is one consumer, `default`: an admin speaking protocol 1 on the run directory's own
 * socket, which watches for WhatsApp codes. That is how the service behaved before consumers existed.
 */
export interface Consumer {
  name: string;
  role: ConsumerRole;
  /** Also serves protocol 1 on its socket. Only an admin: protocol 1 knows no owners. */
  protocol1: boolean;
  /** Codes to look for on its numbers outside any lease: a match is masked and raises `unsolicited-code`. */
  watch: CodeExpect[];
  /** Leases it may hold at once, queued or active. */
  maxLeases: number;
  /** SMS it may send in any hour. */
  sendsPerHour: number;
}

const consumerSchema = z.object({
  role: consumerRoleSchema,
  protocol1: z.boolean().default(false),
  watch: z.array(codeExpectSchema).max(10).default([]),
  maxLeases: z.number().int().min(1).max(10).default(2),
  sendsPerHour: z.number().int().min(0).max(120).default(10)
}).strict().refine((c) => !c.protocol1 || c.role === 'admin', 'Only an admin may speak protocol 1: it knows no owners.');

const consumersFileSchema = z.object({
  consumers: z.record(consumerNameSchema, consumerSchema)
}).strict().refine((f) => Object.values(f.consumers).some((c) => c.role === 'admin'), 'List an admin: only an admin gives numbers owners.');

export const DEFAULT_CONSUMER: Consumer = Object.freeze({
  name: 'default',
  role: 'admin',
  protocol1: true,
  watch: [{ preset: 'whatsapp' }],
  maxLeases: 10,
  sendsPerHour: 10
}) as Consumer;

export function parseConsumers(json: unknown): Consumer[] {
  const file = consumersFileSchema.parse(json);
  return Object.entries(file.consumers).map(([name, c]) => ({ name, ...c }));
}

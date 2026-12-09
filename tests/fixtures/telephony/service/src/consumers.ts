import { z } from 'zod';
import { codeExpectSchema, consumerNameSchema, consumerRoleSchema, type CodeExpect, type ConsumerRole } from '../../protocol/src';

/**
 * Who may use the service. Each consumer gets its own socket, and the socket a request comes in on is the only thing
 * that says whose it is. The host lists consumers in a read-only file (COLUMBARIUM_CONSUMERS), with at least one admin:
 *
 *   { "consumers": {
 *       "me":   { "role": "admin", "fullBodies": true, "readSocket": true },
 *       "shop": { "role": "consumer", "watch": [{ "name": "Shop", "senders": ["SHOP"] }], "maxLeases": 2 } } }
 */
export interface Consumer {
  name: string;
  role: ConsumerRole;
  /** Codes to look for on its numbers outside any lease: a match is masked and raises `unsolicited-code`. */
  watch: CodeExpect[];
  /** Leases it may hold at once, queued or active. */
  maxLeases: number;
  /** SMS it may send in any hour. */
  sendsPerHour: number;
  /**
   * Keeps the full text of SMS reaching its own numbers (an admin: also numbers nobody owns), codes and all, and
   * reads them so; everyone else reads them with codes masked. For a person reading their own numbers' SMS.
   */
  fullBodies: boolean;
  /**
   * Also a read-only socket at /run/columbarium/<name>.read/telephony.sock: protocol 2's GET routes only, as this
   * consumer. For a helper that only reads, such as the mail forwarder, which reaches the internet and so should not
   * be able to change numbers, send SMS or delete profiles.
   */
  readSocket: boolean;
}

const consumerSchema = z.object({
  role: consumerRoleSchema,
  watch: z.array(codeExpectSchema).max(10).default([]),
  maxLeases: z.number().int().min(1).max(10).default(2),
  sendsPerHour: z.number().int().min(0).max(120).default(10),
  fullBodies: z.boolean().default(false),
  readSocket: z.boolean().default(false)
}).strict();

const consumersFileSchema = z.object({
  consumers: z.record(consumerNameSchema, consumerSchema)
}).strict().refine((f) => Object.values(f.consumers).some((c) => c.role === 'admin'), 'List an admin: only an admin gives numbers owners.');

export function parseConsumers(json: unknown): Consumer[] {
  const file = consumersFileSchema.parse(json);
  return Object.entries(file.consumers).map(([name, c]) => ({ name, ...c }));
}

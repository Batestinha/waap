import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { OperatorConsolePrincipal } from './authProvider';

export const WORKSPACE_ORDER_PATH = '/api/v1/operator-console/workspace-order';
export const WORKSPACE_ORDER_BODY_LIMIT = 8 * 1024;

/** Workspace ids in the operator's order. Ids the console no longer has are ignored when the menu is drawn. */
const orderSchema = z.array(z.string().trim().min(1).max(80)).min(1).max(64)
  .refine(ids => new Set(ids).size === ids.length, 'A workspace can appear only once.');
export const workspaceOrderBodySchema = z.object({ order: orderSchema }).strict();

/** Each operator's own workspace order. It is kept here so that it follows them across updates, addresses and devices. */
export class OperatorWorkspaceOrderService {
  constructor(private readonly db: Pick<PrismaClient, 'botSetting'>, private readonly options: { issuer?: string | undefined } = {}) {}

  async get(principal: OperatorConsolePrincipal): Promise<{ order: string[] | null }> {
    const row = await this.db.botSetting.findUnique({ where: { key: this.key(principal) } });
    const order = orderSchema.safeParse(row?.valueJson);
    return { order: order.success ? order.data : null };
  }

  async save(principal: OperatorConsolePrincipal, order: string[]): Promise<{ order: string[] }> {
    const key = this.key(principal);
    await this.db.botSetting.upsert({ where: { key },
      create: { key, valueJson: order, description: 'Operator workspace order' }, update: { valueJson: order } });
    return { order };
  }

  private key(principal: OperatorConsolePrincipal): string {
    const owner = JSON.stringify([principal.provider, principal.provider === 'oidc' ? this.options.issuer ?? null : null, principal.operatorId]);
    return `operator-console.workspace-order.v1.${createHash('sha256').update(owner).digest('hex')}`;
  }
}

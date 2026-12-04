import type { TransportAdapter } from '../../transport/transportTypes';
import type { PluginEventDispatcher } from './pluginEventDispatcher';

/** Place the policy check at the shared transport boundary so native and plugin promotions take the same path. */
export function withPromotionPolicy(dispatcher: () => Pick<PluginEventDispatcher, 'assertParticipantPromotion'> | undefined,
  transport: TransportAdapter): TransportAdapter {
  return new Proxy(transport, {
    get(target, key) {
      if (key === 'promoteParticipant') return async (groupWid: string, participantWid: string) => {
        const policies = dispatcher();
        if (!policies) throw new Error('Group promotion policies are unavailable.');
        await policies.assertParticipantPromotion(groupWid, participantWid);
        return target.promoteParticipant(groupWid, participantWid);
      };
      const member = Reflect.get(target, key, target);
      return typeof member === 'function' ? member.bind(target) : member;
    }
  });
}

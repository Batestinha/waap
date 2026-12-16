import { describe, expect, it, vi } from 'vitest';
import { accountPolicy, decision, parseAccess } from '../src/platform/integrations/accountDelivery';

const owner = 'test.website';
const pin = 'a'.repeat(64);
const facts = { purpose:'login' as const, locale:'en', scopeEnabled:true, eligibleMember:false,
  independentEnabled:false, explicitGrant:false, denied:false, separate:false };
describe('account services', () => {
  it('strips extra fields and requires an independent grant before login', () => {
    const decideAccountOperation = vi.fn(() => ({action:'deny' as const}));
    const input = {...facts, scopeEnabled:false, independentEnabled:true, code:'private'};
    decision({decideAccountOperation},owner,input);
    expect(decideAccountOperation).not.toHaveBeenCalled();
    decision({decideAccountOperation},owner,{...input,explicitGrant:true});
    expect(decideAccountOperation).toHaveBeenCalledWith(expect.not.objectContaining({code:'private'}));
  });
  it('only accepts the requested template, purpose and sequence', () => {
    for (const template of ['other.otp.loginCode', owner+'.otp.recoveryCode', owner+'.otp.loginExplanation']) {
      expect(decision({decideAccountOperation:()=>({action:'combined',template})},owner,facts)).toBeUndefined();
    }
    expect(parseAccess(null).mode).toBe('disabled');
    expect(parseAccess(undefined).mode).toBe('inherit');
  });
  it('checks the live installation, grant, opt-out and artifact before dispatch', async () => {
    const decideAccountOperation = vi.fn(() => ({action:'allow'}));
    const selected = {verifiedDigest:pin, packageDir:'immutable', plugin:{decideAccountOperation,
      manifest:{pluginId:owner,hostContracts:[{contract:'host.account-delivery.v1'}]}}};
    const db = {
      bot:{findUnique:async()=>({id:'bot',units:[{id:'unit'}]})},
      botPluginRecord:{findUnique:vi.fn(async()=>({value:{mode:'enabled',grants:['person']}}))},
      privateChatProfile:{findFirst:vi.fn().mockResolvedValue(null)},
      pluginInstallation:{findFirst:vi.fn().mockResolvedValue({id:'installed'})}
    };
    const plan = {db,owner,pin,accountId:'account',bindingId:'binding',installationId:'workspace',
      records:[selected],scopes:async()=>[],eligible:async()=>[]};
    const check = accountPolicy(plan as never);
    expect(await check('link','person')).toMatchObject({action:'allow',independentScope:{scopeId:'account-unit:unit'}});
    expect(decideAccountOperation).toHaveBeenCalledWith({purpose:'link',locale:'en',scopeEnabled:false,
      eligibleMember:false, independentEnabled:true, explicitGrant:true,denied:false,separate:false,reference:expect.any(String)});
    expect(await check('link','other')).toBeUndefined();
    db.privateChatProfile.findFirst.mockResolvedValueOnce({identityId:'person'});
    expect(await check('link','person')).toBeUndefined();
    db.pluginInstallation.findFirst.mockResolvedValueOnce(null);
    expect(await check('link','person')).toBeUndefined();
    db.botPluginRecord.findUnique.mockResolvedValueOnce({value:{mode:'disabled',grants:['person']}});
    expect(await check('readiness')).toBeUndefined();
    expect(await accountPolicy({...plan,pin:'b'.repeat(64)} as never)('readiness')).toBeUndefined();
    expect(await accountPolicy({...plan,records:[selected,selected]} as never)('readiness')).toBeUndefined();
    expect(decideAccountOperation).toHaveBeenCalledTimes(1);
  });
});

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import { SecretStore } from '../security/secretStore';
import { loadConfig } from '../config/runtimeConfig';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';

const id = z.string().regex(/^\d{1,32}$/);
const phone = z.string().regex(/^\d{6,15}$/);
export const bindingSchema = z
  .object({
    runtimeBindingId: z.string().min(1),
    wabaId: id,
    phoneNumberId: id,
    graphVersion: z.string().regex(/^v\d+\.\d+$/),
    accessToken: z.string().min(1),
    appSecret: z.string().min(1),
    verifyToken: z.string().min(1),
    recipients: z.array(phone).min(1)
  })
  .strict();
export type CloudFlowBinding = z.infer<typeof bindingSchema>;

export async function configuredCloudFile(): Promise<CloudFlowBinding[]> {
  const file = process.env.WABP_CLOUD_FLOWS_BINDINGS_FILE;
  if (!file) return [];
  let entries: CloudFlowBinding[];
  try { entries=z.array(bindingSchema).parse(JSON.parse(await readFile(file,'utf8'))); }
  catch { throw Object.assign(new Error('The server-managed Cloud configuration is invalid.'),{statusCode:503}); }
  if(new Set(entries.map(b=>b.runtimeBindingId)).size!==entries.length || new Set(entries.map(b=>b.phoneNumberId)).size!==entries.length)
    throw Object.assign(new Error('Each server-managed Cloud phone needs a unique binding.'),{statusCode:409});
  return entries;
}

export async function cloudFlowBinding(runtimeBindingId:string, db:PrismaClient=prisma):Promise<CloudFlowBinding> {
  const entries=await configuredCloudFile();
  const file=entries.find(b=>b.runtimeBindingId===runtimeBindingId);
  const saved=await db.whatsAppCloudBinding.findFirst({where:{OR:[{runtimeBindingId},...(file?[{phoneNumberId:file.phoneNumberId}]:[])]}});
  if(file && !saved) return file;
  if(!file && saved && !entries.some(b=>b.phoneNumberId===saved.phoneNumberId)) {
    const secrets=new SecretStore(loadConfig());
    return bindingSchema.parse(JSON.parse(secrets.decryptSecret(saved.encryptedBinding)));
  }
  if(!saved && !file) throw Object.assign(new Error('Meta Cloud is not connected.'),{statusCode:404});
  throw Object.assign(new Error('A unique Cloud phone binding is required.'),{statusCode:409});
}

export async function graphRead(b:Pick<CloudFlowBinding,'graphVersion'|'accessToken'>, path:string) {
  const response=await fetch('https://graph.facebook.com/'+b.graphVersion+'/'+path,{method:'GET',redirect:'error',
    headers:{authorization:'Bearer '+b.accessToken},signal:AbortSignal.timeout(12000)});
  if(!response.ok) throw Object.assign(new Error('Meta could not verify the connection (HTTP '+response.status+').'),{statusCode:422});
  return await response.json() as Record<string,unknown>;
}

export async function verifyCloudPhone(b:CloudFlowBinding, expectedPhone:string) {
  let after:string|undefined;
  const seen=new Set<string>();
  for(let page=0;page<100;page++) {
    const params=new URLSearchParams({fields:'id,display_phone_number',limit:'100',...(after?{after}:{})});
    const result=await graphRead(b,b.wabaId+'/phone_numbers?'+params);
    const parsed=z.object({data:z.array(z.object({id,display_phone_number:z.string()})),paging:z.object({
      next:z.string().optional(),cursors:z.object({after:z.string().max(4096).optional()}).optional()
    }).optional()}).safeParse(result);
    if(!parsed.success) break;
    const match=parsed.data.data.find(p=>p.id===b.phoneNumberId);
    if(match) {
      if(match.display_phone_number.replace(/\D/g,'')===expectedPhone) return;
      break;
    }
    after=parsed.data.paging?.cursors?.after;
    if(!parsed.data.paging?.next || !after || seen.has(after)) break;
    seen.add(after);
  }
  throw Object.assign(new Error('The Business Account ID and phone number ID must belong to this WhatsApp number.'),{statusCode:422});
}

const templateName = z.string().regex(/^[a-z0-9_]{1,512}$/);
const lang = z.string().regex(/^[a-z]{2,3}(?:_[A-Z]{2})?$/);
export const cloudFlowAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('list') }).strict(),
  z.object({ kind: z.literal('inspect'), flowId: id }).strict(),
  z
    .object({
      kind: z.literal('create'),
      name: z.string().min(1).max(200),
      categories: z
        .array(
          z.enum([
            'SIGN_UP',
            'SIGN_IN',
            'APPOINTMENT_BOOKING',
            'LEAD_GENERATION',
            'CONTACT_US',
            'CUSTOMER_SUPPORT',
            'SURVEY',
            'OTHER'
          ])
        )
        .min(1)
    })
    .strict(),
  z
    .object({
      kind: z.literal('upload'),
      flowId: id,
      asset: z
        .object({ version: z.string().min(1), screens: z.array(z.record(z.unknown())).min(1) })
        .passthrough()
    })
    .strict(),
  z.object({ kind: z.literal('publish'), flowId: id }).strict(),
  z
    .object({
      kind: z.literal('template.create'),
      flowId: id,
      name: templateName,
      language: lang,
      category: z.enum(['UTILITY', 'MARKETING']),
      body: z.string().min(1).max(1024),
      label: z.string().min(1).max(25),
      screen: z.string().min(1).max(128)
    })
    .strict(),
  z
    .object({
      kind: z.literal('send'),
      flowId: id,
      recipient: phone,
      mode: z.enum(['draft', 'published']),
      screen: z.string().min(1).max(128),
      body: z.string().min(1).max(1024),
      label: z.string().min(1).max(20)
    })
    .strict(),
  z
    .object({ kind: z.literal('template.send'), name: templateName, language: lang, recipient: phone })
    .strict()
]);
export type CloudFlowAction = z.infer<typeof cloudFlowAction>;

export const flowToken = (b: CloudFlowBinding, requestId: string) =>
  createHmac('sha256', b.appSecret)
    .update(JSON.stringify([b.runtimeBindingId, requestId]))
    .digest('hex');
export const flowRecordId = (kind: 'origin' | 'reply', binding: string, token: string) =>
  'cloud-flow-' +
  kind +
  '-' +
  createHash('sha256')
    .update(JSON.stringify([binding, token]))
    .digest('hex');
export function validSignature(secret: string, raw: Buffer, header: unknown): boolean {
  if (typeof header !== 'string' || !/^sha256=[\da-f]{64}$/.test(header)) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(header.slice(7), 'hex'));
}
export function matchesVerifyToken(actual: unknown, expected: string): boolean {
  if (typeof actual !== 'string') return false;
  const digest = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(digest(actual), digest(expected));
}

export async function callCloudFlow(
  b: CloudFlowBinding,
  a: CloudFlowAction,
  token: string,
  request: typeof fetch = fetch
): Promise<Record<string, unknown>> {
  let path: string;
  let payload: unknown;
  let multipart: FormData | undefined;
  switch (a.kind) {
    case 'list':
      path = b.wabaId + '/flows?fields=id,name,status,categories';
      break;
    case 'inspect':
      path =
        a.flowId + '?fields=id,name,status,validation_errors,preview,health_status,whatsapp_business_account';
      break;
    case 'create':
      path = b.wabaId + '/flows';
      payload = { name: a.name, categories: a.categories };
      break;
    case 'upload':
      path = a.flowId + '/assets';
      multipart = new FormData();
      multipart.set('name', 'flow.json');
      multipart.set('asset_type', 'FLOW_JSON');
      multipart.set('file', new Blob([JSON.stringify(a.asset)], { type: 'application/json' }), 'flow.json');
      break;
    case 'publish':
      path = a.flowId + '/publish';
      payload = {};
      break;
    case 'template.create':
      path = b.wabaId + '/message_templates';
      payload = {
        name: a.name,
        language: a.language,
        category: a.category,
        components: [
          { type: 'BODY', text: a.body },
          {
            type: 'BUTTONS',
            buttons: [
              {
                type: 'FLOW',
                text: a.label,
                flow_id: a.flowId,
                flow_action: 'navigate',
                navigate_screen: a.screen
              }
            ]
          }
        ]
      };
      break;
    case 'send':
    case 'template.send': {
      if (!b.recipients.includes(a.recipient))
        throw Object.assign(new Error('Recipient is outside the configured Cloud fixture audience.'), {
          statusCode: 403
        });
      path = b.phoneNumberId + '/messages';
      const content =
        a.kind === 'send'
          ? {
              type: 'interactive',
              interactive: {
                type: 'flow',
                body: { text: a.body },
                action: {
                  name: 'flow',
                  parameters: {
                    flow_message_version: '3',
                    flow_token: token,
                    flow_id: a.flowId,
                    flow_cta: a.label,
                    mode: a.mode,
                    flow_action: 'navigate',
                    flow_action_payload: { screen: a.screen }
                  }
                }
              }
            }
          : {
              type: 'template',
              template: {
                name: a.name,
                language: { code: a.language },
                components: [
                  {
                    type: 'button',
                    sub_type: 'flow',
                    index: '0',
                    parameters: [{ type: 'action', action: { flow_token: token } }]
                  }
                ]
              }
            };
      payload = { messaging_product: 'whatsapp', to: a.recipient, ...content };
      break;
    }
  }
  const response = await request('https://graph.facebook.com/' + b.graphVersion + '/' + path, {
    method: multipart || payload ? 'POST' : 'GET',
    headers: {
      Authorization: 'Bearer ' + b.accessToken,
      ...(payload ? { 'Content-Type': 'application/json' } : {})
    },
    ...(multipart ? { body: multipart } : payload ? { body: JSON.stringify(payload) } : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(30000)
  });
  if (!response.ok)
    throw Object.assign(new Error('Meta Cloud returned HTTP ' + response.status + '.'), { statusCode: 502 });
  const value = z.record(z.unknown()).parse(await response.json());
  // Meta pagination links may contain access tokens. Expose only opaque cursors.
  if ('paging' in value) value.paging = { cursors: (value.paging as { cursors?: unknown } | null)?.cursors };
  return value;
}

const completionMessage = z.object({
  id: z.string().min(1),
  from: phone,
  type: z.literal('interactive'),
  context: z.object({ id: z.string() }).optional(),
  interactive: z.object({
    type: z.literal('nfm_reply'),
    nfm_reply: z.object({ response_json: z.string().max(131072) })
  })
});
export function cloudCompletions(raw: Buffer, b: CloudFlowBinding) {
  const envelope = z
    .object({
      object: z.literal('whatsapp_business_account'),
      entry: z.array(
        z.object({
          id: z.string(),
          changes: z.array(z.object({ field: z.string(), value: z.unknown() }))
        })
      )
    })
    .parse(JSON.parse(raw.toString('utf8')));
  const replies = [];
  for (const entry of envelope.entry) {
    if (entry.id !== b.wabaId) continue;
    for (const change of entry.changes) {
      if (change.field !== 'messages') continue;
      const v = z
        .object({
          metadata: z.object({ phone_number_id: z.string() }),
          messages: z.array(z.unknown()).optional()
        })
        .safeParse(change.value);
      if (!v.success || v.data.metadata.phone_number_id !== b.phoneNumberId) continue;
      for (const value of v.data.messages ?? []) {
        const m = completionMessage.safeParse(value);
        if (!m.success) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(m.data.interactive.nfm_reply.response_json);
        } catch {
          continue;
        }
        const response = z
          .object({ flow_token: z.string().regex(/^[\da-f]{64}$/) })
          .catchall(z.unknown())
          .safeParse(parsed);
        if (!response.success) continue;
        const { flow_token: token, ...answers } = response.data;
        replies.push({
          token,
          answers,
          from: m.data.from,
          messageId: m.data.id,
          parentId: m.data.context?.id
        });
      }
    }
  }
  return replies;
}

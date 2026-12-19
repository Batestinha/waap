import {createHash} from 'node:crypto';
import {describe,it,expect} from 'vitest';
import {matchesOperatorMessageEcho, operatorAlbumEchoRequests, operatorEchoRequestId} from '../src/platform/outbox/operatorMessageEcho';
const row={runtimeBindingId:'account-a',chatId:'351900000001@c.us',providerMessageId:null,payloadJson:{kind:'operator-message',requestId:'request-1',content:{kind:'text',text:'!danger'}}};
const id=(key:string,chat='351900000001@s.whatsapp.net')=>`3EB0${createHash('sha256').update(`${chat}\0${key}`).digest('hex').slice(0,18).toUpperCase()}`;
describe('manual send echo provenance',()=>{
 it('recognizes a pre-ack canonical provider ID and its Web serialization',()=>{
  const messageId=id('console:account-a:request-1');
  expect(matchesOperatorMessageEcho({chatId:row.chatId,messageId},[row])).toBe(true);
  expect(matchesOperatorMessageEcho({chatId:row.chatId,messageId:`true_${row.chatId}_${messageId}`},[row])).toBe(true);
 });
 it('matches each split message using its transport chunk key',()=>{
  const long={...row,payloadJson:{...row.payloadJson,content:{kind:'text',text:'x'.repeat(8000)}}};
  expect(matchesOperatorMessageEcho({chatId:row.chatId,messageId:id('console:account-a:request-1:chunk:1')},[long])).toBe(true);
 });
 it('distinguishes identical text and matches album parents before the request answers', () => {
  const second = { ...row, payloadJson: { ...row.payloadJson, requestId: 'request-2' } };
  const message = { chatId: row.chatId, messageId: id('console:account-a:request-2') };
  expect(operatorEchoRequestId(message, row)).toBeUndefined();
  expect(operatorEchoRequestId(message, second)).toBe('request-2');
  const album = { ...row, payloadJson: { ...row.payloadJson, content: { kind: 'album', attachmentIds: ['a', 'b'] } } };
  expect(operatorEchoRequestId({ ...message, messageId: id('request-1/album') }, album)).toBe('request-1');
 });
 it.each([
  ['100@g.us', '100@g.us'],
  [row.chatId, '351900000001@s.whatsapp.net']
 ])('matches stored album parents for %s before and after the provider receipt', (sendChat, archiveChat) => {
  const album = { ...row, chatId: sendChat,
   payloadJson: { ...row.payloadJson, content: { kind: 'album', attachmentIds: ['a', 'b'] } } };
  const scope = { runtimeBindingId: row.runtimeBindingId, chatIds: new Set([sendChat, archiveChat]) };
  const parent = id('request-1/album', archiveChat);
  expect(operatorAlbumEchoRequests([album], archiveChat, scope).get(parent)).toBe('request-1');
  const acknowledged = { ...album, providerMessageId: `true_${sendChat}_PROVIDER` };
  expect(operatorAlbumEchoRequests([acknowledged], archiveChat, scope).get('PROVIDER')).toBe('request-1');
  expect(operatorAlbumEchoRequests([{ ...album, runtimeBindingId: 'other' }], archiveChat, scope).size).toBe(0);
  expect(operatorAlbumEchoRequests([{ ...album, chatId: '200@g.us' }], archiveChat, scope).size).toBe(0);
  expect(operatorAlbumEchoRequests([album], '200@g.us', scope).size).toBe(0);
  expect(operatorAlbumEchoRequests([{ ...acknowledged, payloadJson: row.payloadJson }], archiveChat, scope).size).toBe(0);
  expect(operatorAlbumEchoRequests([{ ...acknowledged, payloadJson: { kind: 'plugin-message' } }], archiveChat, scope).size).toBe(0);
 });
 it('recognizes receipts from feature providers but never matches only message text',()=>{
  expect(matchesOperatorMessageEcho({chatId:row.chatId,messageId:'WEB123'},[{...row,providerMessageId:'WEB123'}])).toBe(true);
  expect(matchesOperatorMessageEcho({chatId:row.chatId,messageId:'another-id'},[row])).toBe(false);
  expect(matchesOperatorMessageEcho({chatId:row.chatId,messageId:id('console:account-b:request-1')},[row])).toBe(false);
 });
});

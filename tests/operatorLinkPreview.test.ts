import { EventEmitter } from 'node:events';
import type { RequestOptions } from 'node:https';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createOperatorLinkPreview, fetchOperatorLinkPreview, publicPreviewAddress } from '../src/platform/operatorConsole/operatorLinkPreview';
import { operatorContentSchema } from '../src/platform/operatorConsole/whatsappOperations';

type Response = Readable & { statusCode: number; headers: Record<string, string> };
const network = vi.hoisted(() => ({
  lookup: vi.fn<(host: string, options: { all: true }) => Promise<{ address: string; family: number }[]>>(),
  get: vi.fn<(url: URL, options: RequestOptions, receive: (response: Response) => void) => EventEmitter>()
}));
vi.mock('node:dns/promises', () => ({ lookup: network.lookup }));
vi.mock('node:https', () => ({ get: network.get }));

const publicIp = { address: '93.184.216.34', family: 4 };
const url = 'https://example.test/guide';
const bodyLimit = 1024 * 1024;

function respond(statusCode: number, headers: Response['headers'], ...body: Array<string | Buffer>) {
  return (_url: URL, _options: RequestOptions, receive: (response: Response) => void) => {
    const response = Object.assign(Readable.from(body.map(chunk => Buffer.from(chunk))), { statusCode, headers });
    Promise.resolve().then(() => receive(response));
    return new EventEmitter();
  };
}
const html = (body: string) => respond(200, { 'content-type': 'text/html; charset=utf-8' }, body);

beforeEach(() => {
  network.lookup.mockReset().mockResolvedValue([publicIp]);
  network.get.mockReset().mockImplementation(html('<title>Trail map</title>'));
});
afterEach(() => vi.useRealTimers());

it.each([
  ['0.0.0.0', false], ['10.0.0.1', false], ['100.64.0.1', false], ['100.127.255.255', false], ['100.128.0.1', true],
  ['127.1.2.3', false], ['169.254.169.254', false], ['168.63.129.16', false], ['172.16.0.5', false], ['172.31.0.5', false],
  ['172.32.0.5', true], ['192.168.10.1', false], ['192.0.2.1', false], ['198.18.0.1', false],
  ['224.0.0.1', false], ['240.0.0.1', false], ['255.255.255.255', false], ['8.8.8.8', true],
  ['::', false], ['::1', false], ['::ffff:8.8.8.8', false], ['::ffff:7f00:1', false], ['64:ff9b::a00:1', false],
  ['fc00::1', false], ['fd00:ec2::254', false], ['fe80::1%eth0', false], ['ff02::1', false], ['2002:7f00:1::', false],
  ['2001:db8::1', false], ['3fff::1', false], ['2606:4700:4700::1111', true]
] as const)('checks whether %s is public', (address, allowed) => {
  expect(publicPreviewAddress(address)).toBe(allowed);
});

it.each(['http://example.test', 'https://example.test:444/', 'https://user@example.test/', 'https://@example.test/', 'https:////@example.test/',
  'https://127.1/', 'https://2130706433/', 'https://[::ffff:7f00:1]/'])('refuses %s before opening a socket', async value => {
  await expect(fetchOperatorLinkPreview(value)).resolves.toBeNull();
  expect(network.get).not.toHaveBeenCalled();
});

it('refuses a name if any answer is private', async () => {
  network.lookup.mockResolvedValue([publicIp, { address: 'fd00::7', family: 6 }]);
  await expect(fetchOperatorLinkPreview(url)).resolves.toBeNull();
  expect(network.get).not.toHaveBeenCalled();
});

it('pins the socket to the checked address, keeps TLS and Host for the name, and rechecks DNS on a redirect', async () => {
  network.lookup.mockResolvedValueOnce([publicIp]).mockResolvedValueOnce([{ address: '10.0.0.1', family: 4 }]);
  network.get.mockImplementationOnce(respond(302, { location: '/next' }));
  await expect(fetchOperatorLinkPreview(url)).resolves.toBeNull();
  expect(network.lookup.mock.calls).toEqual([['example.test.', { all: true }], ['example.test.', { all: true }]]);
  expect(network.get).toHaveBeenCalledExactlyOnceWith(new URL(url), expect.objectContaining({
    hostname: publicIp.address, servername: 'example.test', rejectUnauthorized: true, agent: false,
    headers: { Host: 'example.test', Accept: 'text/html', 'Accept-Encoding': 'identity', 'User-Agent': 'LinkPreview/1.0' }
  }), expect.any(Function));
});

it.each(['http://other.test/', 'https://other.test:444/', 'https://user@other.test/', '//[::1]/', '  https://@other.test/'])(
  'refuses a redirect to %s', async location => {
    network.get.mockImplementationOnce(respond(302, { location }));
    await expect(fetchOperatorLinkPreview(url)).resolves.toBeNull();
    expect(network.get).toHaveBeenCalledTimes(1);
  }
);

it('follows three redirects and refuses a fourth', async () => {
  const redirect = respond(302, { location: 'https://other.test/next' });
  network.get.mockImplementationOnce(redirect).mockImplementationOnce(redirect).mockImplementationOnce(redirect);
  await expect(fetchOperatorLinkPreview(url)).resolves.toEqual({ title: 'Trail map', description: '' });
  expect(network.get).toHaveBeenCalledTimes(4);
  network.get.mockClear().mockImplementation(redirect);
  await expect(fetchOperatorLinkPreview(url)).resolves.toBeNull();
  expect(network.get).toHaveBeenCalledTimes(4);
});

it('returns plain text from HTML metadata at the title and description limits', async () => {
  network.get.mockImplementationOnce(html(`<head><!-- <meta name="description" content="bad"> -->
    <script>const text = '<meta property="og:title" content="bad">';</script>
    <title>Old title</title><meta content="A &amp; B ${'t'.repeat(600)}" property="og:title">
    <meta name="description" content='A > B &#x1F30D; ${'d'.repeat(2100)}'></head>`));
  const result = await fetchOperatorLinkPreview(url);
  expect(result?.title).toHaveLength(512);
  expect(result?.title).toMatch(/^A & B /);
  expect(Buffer.byteLength(result?.description ?? '')).toBe(2048);
  expect(result?.description).toMatch(/^A > B 🌍 /);
});

it('keeps Unicode titles sendable and declines metadata without a title', async () => {
  network.get.mockImplementationOnce(html(`<title>${'é'.repeat(255)}🌍</title>`))
    .mockImplementationOnce(html('<meta name="description" content="Description only">'));
  await expect(fetchOperatorLinkPreview(url)).resolves.toEqual({ title: 'é'.repeat(255), description: '' });
  await expect(fetchOperatorLinkPreview(url)).resolves.toBeNull();
});

it('returns metadata from the first MiB despite a larger Content-Length', async () => {
  const body = Buffer.alloc(bodyLimit + 10, 32);
  body.write('<title>Trilho 🌍</title>');
  body.write('🌍', bodyLimit - 1);
  network.get.mockImplementationOnce(respond(200, {
    'content-type': 'text/html', 'content-length': String(body.length)
  }, body));
  await expect(fetchOperatorLinkPreview(url)).resolves.toEqual({ title: 'Trilho 🌍', description: '' });
});

it.each([
  ['', '<title>Late title</title>'],
  ['<title>Cut title', '</title>'],
  ['<meta property="og:title" content="Cut title"', '>'],
  ['<div data-html=\'<meta property="og:title" content="Inside an unfinished attribute">', "'>"]
])('ignores a title or a tag crossing the byte limit (%s)', async (beforeLimit, afterLimit) => {
  network.get.mockImplementationOnce(html(' '.repeat(bodyLimit - Buffer.byteLength(beforeLimit)) + beforeLimit + afterLimit));
  await expect(fetchOperatorLinkPreview(url)).resolves.toBeNull();
});

it('destroys a response at exactly the limit while the body is still open', async () => {
  const body = Buffer.alloc(bodyLimit, 32);
  body.write('<title>Trail map</title>');
  const response = Object.assign(new Readable({ read() {} }), {
    statusCode: 200, headers: { 'content-type': 'text/html' }
  });
  response.push(body);
  network.get.mockImplementationOnce((_url, _options, receive) => {
    queueMicrotask(() => receive(response));
    return new EventEmitter();
  });
  await expect(fetchOperatorLinkPreview(url)).resolves.toEqual({ title: 'Trail map', description: '' });
  expect(response.destroyed).toBe(true);
  expect(response.readableEnded).toBe(false);
});

it('requires an HTML content type', async () => {
  network.get.mockImplementationOnce(respond(200, { 'content-type': 'text/plain' }, '<title>Trail map</title>'));
  await expect(fetchOperatorLinkPreview(url)).resolves.toBeNull();
});

it('includes DNS and redirect time in the same five-second budget', async () => {
  vi.useFakeTimers();
  network.lookup.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve([publicIp]), 4500)));
  let finishDns: (value: [typeof publicIp]) => void = () => {};
  network.lookup.mockImplementationOnce(() => new Promise(resolve => { finishDns = resolve; }));
  network.get.mockImplementationOnce(respond(302, { location: '/next' }));
  const result = fetchOperatorLinkPreview(url);
  await vi.advanceTimersByTimeAsync(5000);
  await expect(result).resolves.toBeNull();
  finishDns([publicIp]);
  await vi.advanceTimersByTimeAsync(0);
  expect(network.get).toHaveBeenCalledTimes(1);
});

it('expires cached results, bounds the cache, and limits each operator independently', async () => {
  vi.useFakeTimers();
  const preview = createOperatorLinkPreview();
  for (let i = 0; i < 20; i++) expect((await preview({ url }, 'a')).preview?.title).toBe('Trail map');
  await expect(preview({ url }, 'a')).resolves.toEqual({ preview: null });
  await expect(preview({ url }, 'b')).resolves.toMatchObject({ preview: { title: 'Trail map' } });
  expect(network.get).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 128; i++) await preview({ url: url + '/' + i }, 'operator-' + i);
  await preview({ url }, 'b');
  expect(network.get).toHaveBeenCalledTimes(130);
  vi.setSystemTime(Date.now() + 5 * 60_000);
  await preview({ url }, 'b');
  expect(network.get).toHaveBeenCalledTimes(131);
});

it('allows a bounded preview only for a URL that occurs in text', () => {
  const urlPreview = { url, title: 'a'.repeat(512), description: 'b'.repeat(2048) };
  const message = { kind: 'text', text: `See (${url}), please`, urlPreview };
  expect(operatorContentSchema.safeParse(message).success).toBe(true);
  for (const patch of [{ title: '' }, { title: 'a'.repeat(513) }, { title: 'é'.repeat(257) },
    { description: 'b'.repeat(2049) }, { url: 'https://example.test/' }]) {
    expect(operatorContentSchema.safeParse({ ...message, urlPreview: { ...urlPreview, ...patch } }).success).toBe(false);
  }
  expect(operatorContentSchema.safeParse({ kind: 'media', attachmentId: crypto.randomUUID(), caption: url, urlPreview }).success).toBe(false);
});

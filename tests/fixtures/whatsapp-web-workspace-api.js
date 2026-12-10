window.fixture = { inputs: [], opens: 0, closes: 0, streams: [], status: { state: 'running', running: true, starting: false, whatsAppSessionId: 'fixture', activeWhatsAppSessionId: 'fixture', viewerCount: 1, controllerViewerId: null, interactiveSurface: null, lastFrameAt: null, lastError: null, url: null, title: null, profilePath: null, identityStatus: 'matched', compactLayout: 'active', chatOpen: true, navAvailable: true, settings: { overlayEnabled: true, defaultMode: 'view_only' } } };
function emitStatus() { for (const stream of fixture.streams)
    stream.emit('status', fixture.status); }
function frame(width, height) { const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width * 2}" height="${height * 2}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#111b21"/><rect width="100%" height="60" fill="#202c33"/><text x="16" y="36" font-family="sans-serif" font-size="18" fill="#e9edef">Weekend walk</text><rect x="16" y="90" width="${Math.max(0, width - 32)}" height="100" rx="12" fill="#005c4b"/><text x="30" y="120" font-family="sans-serif" font-size="16" fill="#e9edef">Meet at the station?</text><text x="30" y="150" font-family="sans-serif" font-size="16" fill="#e9edef">Synthetic browser test</text><rect x="12" y="${height - 62}" width="${Math.max(0, width - 24)}" height="50" rx="8" fill="#202c33"/><text x="24" y="${height - 31}" font-family="sans-serif" font-size="16" fill="#aebac1">Type a message</text></svg>`; return { width, height, seq: 1, receivedAt: new Date().toISOString(), dataUrl: 'data:image/svg+xml;base64,' + btoa(svg) }; }
class FixtureStream {
    constructor(raw) { this.url = new URL(raw, location.origin); this.listeners = {}; fixture.opens++; fixture.streams.push(this); setTimeout(() => { this.emit('connection', {credential:'synthetic-viewer-connection'}); this.emit('status', fixture.status); this.emit('frame', frame(+this.url.searchParams.get('width') || 380, +this.url.searchParams.get('height') || 700)); }, 60); }
    addEventListener(name, fn) { (this.listeners[name] ??= []).push(fn); }
    emit(name, data) { for (const fn of this.listeners[name] || [])
        fn({ data: JSON.stringify(data) }); }
    close() { fixture.closes++; fixture.streams = fixture.streams.filter(s => s !== this); }
}
window.EventSource = FixtureStream;
window.fetch = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : {};
    let result = fixture.status;
    if (String(url).endsWith('/control')) {
        fixture.status.controllerViewerId = body.mode === 'interactive' ? body.viewerId : null;
        emitStatus();
    }
    if (String(url).endsWith('/input')) {
        fixture.inputs.push(body);
        result = { accepted: true };
        if (body.kind === 'resize') {
            fixture.status.compactLayout = body.layout === 'desktop' ? 'desktop' : 'active';
            emitStatus();
            for (const stream of fixture.streams)
                stream.emit('frame', frame(body.width, body.height));
        }
    }
    return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } });
};
const remoteFetch = window.fetch;
window.fetch = async (url, opts) => {
    const path = new URL(String(url), location.origin).pathname;
    if (path === '/api/v1/whatsapp-web/compatibility-target') {
        if (opts?.method === 'PUT') {
            const { enabled, sessionId } = JSON.parse(opts.body);
            fixture.compatibilityTargets = enabled ? [{ sessionId, label: 'Example account' }] : [];
        }
        return Response.json({ targets: fixture.compatibilityTargets || [] });
    }
    if (path === '/api/v1/whatsapp-accounts/fixture/cloud-binding')
        return Response.json({ account: { appType: 'personal' }, source: 'none', revision: 0, callbackPath: '/webhooks/whatsapp/flows/fixture' });
    if (path === '/api/v1/whatsapp/native-capabilities')
        return Response.json({ controls: [] });
    if (path === '/api/v1/scopes/list') return Response.json([]);
    if (path === '/api/v1/accounts') {
        const picture = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAIAAADwyuo0AAAAD0lEQVR4nGNgyPREIGQOAEYiBZHhm6FNAAAAAElFTkSuQmCC';
        const accounts = [['fixture', 'Example account', 'personal'], ['fixture-worker', 'Example worker', 'unknown']].map(([id, name, appType]) => ({
            whatsAppAccountId: id, displayName: name, appType, profilePictureUrl: picture, phoneNumber: '000000000',
            wid: id, formattedPhoneNumber: '+000 000 000', sessionIds: [id], providerLinks: []
        }));
        const runtimes = accounts.map(({ whatsAppAccountId: id }) => ({
            runtimeBindingId: id, whatsAppAccountId: id, whatsAppSessionId: id, whatsAppSessionState: 'READY',
            whatsAppSessionWid: id, whatsAppSessionLastReadyAt: null, settings: { waPrimaryTransportProvider: 'whatsmeow' }, bot: { running: true }
        }));
        return Response.json({ accounts, runtimes, sessions: [], transportProviders: [], launcher: {} });
    }
    if (path.includes('/notifications'))
        return new Response(JSON.stringify({ unread: 0, active: 0, actionable: 0, notifications: [] }), { status: 200 });
    if (path === '/api/v1/container-runtime')
        return new Response(JSON.stringify({ accounts: [], lifecycleActionsAvailable: false }), { status: 200 });
    // The account lives on the install's primary device (the Connection tab shows its panel).
    if (path === '/api/v1/primary-device/accounts/fixture')
        return Response.json({ available: true, slot: { key: 'u0b1', androidUser: 0, app: 'business', index: 1, state: 'registered', checkedAt: '2026-01-01T00:00:00Z', profileName: 'Example account', phoneNumber: '+000 000 000', account: { whatsAppAccountId: 'fixture', whatsAppSessionId: 'fixture', displayName: 'Example account' }, takesAccount: false }, app: 'business', moveTo: ['whatsapp'], job: null, relinks: [{ providerId: 'baileys', attempts: 1, limit: 6, streak: 1, lastResult: 'linked', lastAttemptAt: '2026-01-01T00:00:00Z' }], linkedDevices: null });
    if (path === '/api/v1/whatsapp-sessions/fixture/link')
        return new Response(JSON.stringify({ session: { whatsAppSessionId: 'fixture', displayName: 'Example account', state: 'READY', active: false, wid: 'fixture', providers: [], qrCode: null, pairingCode: null, createdAt: '2026-01-01T00:00:00Z', lastQrAt: null, readyAt: '2026-01-01T00:00:00Z', disconnectedAt: null, lastError: null, logs: '' } }), { status: 200 });
    return remoteFetch(url, opts);
};
const previousFetch = window.fetch;
fixture.resizeStarted = 0;
fixture.resizeActive = 0;
fixture.resizePeak = 0;
fixture.holdResize = false;
window.fetch = async (url, opts = {}) => {
    const data = opts.body ? JSON.parse(opts.body) : {};
    if (data.kind !== 'resize')
        return previousFetch(url, opts);
    fixture.resizeStarted++;
    fixture.resizeActive++;
    fixture.resizePeak = Math.max(fixture.resizePeak, fixture.resizeActive);
    try {
        if (fixture.holdResize) {
            fixture.holdResize = false;
            await new Promise(resolve => { fixture.releaseResize = resolve; });
        }
        return await previousFetch(url, opts);
    }
    finally {
        fixture.resizeActive--;
    }
};

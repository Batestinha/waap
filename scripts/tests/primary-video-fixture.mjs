import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import puppeteer from 'puppeteer';

// A synthetic Weston producer hands the real GStreamer peer sealed shared memory.
// The browser negotiates over loopback and checks decoded pixels. No device or account is used.
const producer = String.raw`
import array, fcntl, json, os, socket, struct, sys, threading, time
sys.path.insert(0, "scripts/whatsapp-web-runtime")
import peer

peer.VIDEO_SOCKET = sys.argv[1]
listener = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
listener.bind(peer.VIDEO_SOCKET)
listener.listen(1)
session = "85ca7035-711d-4000-989b-9a2c6e1d0700"

def produce():
    connection, _ = listener.accept()
    with connection:
        if connection.recv(36).decode() != session:
            return
        left = bytes([0, 0, 255, 0]) * 160
        right = bytes([255, 0, 0, 0]) * 160
        pixels = (left + right) * 240
        header = struct.pack("<HHII", 320, 240, int.from_bytes(b"XR24", "little"), len(pixels))
        for _ in range(450):
            fd = os.memfd_create("test-viewport", os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
            try:
                os.write(fd, pixels)
                fcntl.fcntl(fd, fcntl.F_ADD_SEALS,
                    fcntl.F_SEAL_WRITE | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SEAL)
                connection.sendmsg([header], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [fd]))])
                if connection.recv(1) != b"A":
                    return
            except OSError:
                return
            finally:
                os.close(fd)
            time.sleep(1 / 30)

threading.Thread(target=produce, daemon=True).start()
peer.run({**json.load(sys.stdin), "primarySession": session})
`;
const root = await mkdtemp(path.join(tmpdir(), 'waap-primary-video-test-'));
let browser;
let child;
let exited;
try {
  browser = await puppeteer.launch({
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium',
    headless: true,
    userDataDir: path.join(root, 'chromium'),
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking',
      '--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns']
  });
  const page = await browser.newPage();
  await page.setContent('<video autoplay muted playsinline></video>');
  const offer = await page.evaluate(async () => {
    const rtc = new RTCPeerConnection();
    globalThis.fixtureRtc = rtc;
    const transceiver = rtc.addTransceiver('video', { direction: 'recvonly' });
    transceiver.setCodecPreferences(RTCRtpReceiver.getCapabilities('video').codecs.filter(codec => codec.mimeType === 'video/VP8'));
    rtc.ontrack = event => {
      const video = document.querySelector('video');
      video.srcObject = new MediaStream([event.track]);
      void video.play();
    };
    await rtc.setLocalDescription(await rtc.createOffer());
    if (rtc.iceGatheringState !== 'complete') await new Promise(resolve => {
      const timer = setTimeout(resolve, 3000);
      rtc.addEventListener('icegatheringstatechange', () => {
        if (rtc.iceGatheringState === 'complete') { clearTimeout(timer); resolve(); }
      });
    });
    return rtc.localDescription.sdp;
  });
  child = spawn('python3', ['-B', '-c', producer, path.join(root, 'capture.sock')], {
    stdio: ['pipe', 'pipe', 'inherit']
  });
  exited = once(child, 'close');
  child.stdin.end(JSON.stringify({ kind: 'display', offer, iceServers: [], relayOnly: false }));
  const lines = createInterface({ input: child.stdout });
  const signal = AbortSignal.timeout(16_000);
  const [line] = await once(lines, 'line', { signal });
  const { answer } = JSON.parse(line);
  await page.evaluate(sdp => globalThis.fixtureRtc.setRemoteDescription({ type: 'answer', sdp }), answer);
  assert.ok(await page.waitForFunction(() => {
    const video = document.querySelector('video');
    if (video.videoWidth !== 320 || video.videoHeight !== 240) return false;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 4;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, 4, 4);
    const red = ctx.getImageData(0, 2, 1, 1).data;
    const blue = ctx.getImageData(3, 2, 1, 1).data;
    return red[0] > 170 && red[2] < 80 && blue[0] < 80 && blue[2] > 170;
  }, { timeout: 12_000 }));
  console.log('Primary shared-memory capture decoded as VP8 in Chromium.');
} finally {
  if (child) {
    child.kill('SIGTERM');
    const watchdog = setTimeout(() => child.kill('SIGKILL'), 2000);
    try { await exited; } finally { clearTimeout(watchdog); }
  }
  await browser?.close();
  await rm(root, { force: true, recursive: true });
}

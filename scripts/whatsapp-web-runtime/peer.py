"""One WebRTC peer and one authorized device. Signaling is private stdin/stdout."""
import array
import json
import mmap
import re
import os
import signal
import socket
import struct
import sys
import traceback
from urllib.parse import quote

import gi
for library in ("Gst", "GstWebRTC", "GstSdp"):
    gi.require_version(library, "1.0")
from gi.repository import GLib, Gst, GstSdp, GstWebRTC

Gst.init(None)


def stage(name):
    if os.environ.get("WABP_WEB_QA_TRACE") == "1":
        print("Viewer media stage", name, file=sys.stderr, flush=True)


def set_ice(rtc, config):
    if config["relayOnly"]:
        rtc.set_property("ice-transport-policy", GstWebRTC.WebRTCICETransportPolicy.RELAY)
    for server in config["iceServers"]:
        urls = server["urls"]
        for url in ([urls] if isinstance(urls, str) else urls):
            scheme, _, authority = url.partition(":")
            if scheme == "stun":
                rtc.set_property("stun-server", "stun://" + authority)
            if scheme in ("turn", "turns"):
                credentials = quote(server["username"], safe="") + ":" + quote(server["credential"], safe="")
                rtc.emit("add-turn-server", scheme + "://" + credentials + "@" + authority)


def parse_offer(config, outgoing, medium, codec):
    stage("offer")
    status, sdp = GstSdp.SDPMessage.new_from_text(config["offer"])
    if status != GstSdp.SDPResult.OK or sdp.medias_len() != 1:
        raise ValueError("Expected one media description")
    media = sdp.get_media(0)
    attributes = [media.get_attribute(i) for i in range(media.attributes_len())]
    direction = "recvonly" if outgoing else "sendonly"
    if media.get_media() != medium or direction not in [a.key for a in attributes]:
        raise ValueError("Unexpected media direction")
    for attribute in attributes:
        if attribute.key == "rtpmap":
            number, _, name = attribute.value.partition(" ")
            if name.split("/")[0].upper() == codec and number.isdecimal() and 0 <= int(number) <= 127:
                return GstWebRTC.WebRTCSessionDescription.new(GstWebRTC.WebRTCSDPType.OFFER, sdp), int(number)
    raise ValueError("Required codec unavailable")


VIDEO_SOCKET = "/run/wabp-primary-video/viewport.sock"
VIDEO_HEADER = struct.Struct("<HHII")
VIDEO_FORMATS = {int.from_bytes(name, "little"): fmt for name, fmt in (
    (b"XR24", "BGRx"), (b"AR24", "BGRA"), (b"XB24", "RGBx"), (b"AB24", "RGBA")
)}
VIDEO_MAX_PIXELS = 2304000
ENCODER = ("videoconvert ! vp8enc deadline=1 cpu-used=8 threads=2 lag-in-frames=0 "
           "target-bitrate=1600000 keyframe-max-dist=60 ! rtpvp8pay")


def output_source(kind, region, primary_session):
    if primary_session and kind == "display":
        return ("appsrc name=weston is-live=true do-timestamp=true format=time "
                "max-buffers=1 max-bytes=0 leaky-type=downstream ! "
                "queue max-size-buffers=1 max-size-bytes=0 max-size-time=0 leaky=downstream ! " + ENCODER)
    if kind == "sound":
        return "pulsesrc device=playback.monitor ! queue ! audioconvert ! audioresample ! opusenc bitrate=48000 ! rtpopuspay"
    x, y, width, height = [int(region[key]) for key in ("x", "y", "width", "height")]
    if min(x, y) < 0 or min(width, height) < 2 or x + width > 4096 or y + height > 2304:
        raise ValueError("Invalid display region")
    fps = 40
    convert = "videoconvert"
    pixels = width * height
    damage = "false"
    if pixels > 1_200_000:
        # Bound encoder work on larger displays while keeping the browser's full input viewport.
        ratio = (800_000 / pixels) ** 0.5
        encoded_width = max(2, int(width * ratio) & ~1)
        encoded_height = max(2, int(height * ratio) & ~1)
        interpolation = "bilinear"
        if pixels > 2_000_000:
            fps, damage, interpolation = 32, "true", "nearest-neighbour"
        convert = (f"videoconvertscale n-threads=2 method={interpolation} ! "
                   f"video/x-raw,format=I420,width={encoded_width},height={encoded_height}")
    return (f"ximagesrc use-damage={damage} show-pointer=false startx={x} starty={y} endx={x+width-1} endy={y+height-1} "
            f"! video/x-raw,framerate={fps}/1 ! queue max-size-buffers=1 leaky=downstream ! {convert} "
            f"! vp8enc deadline=1 cpu-used=8 threads=2 lag-in-frames=0 target-bitrate=1600000 keyframe-max-dist={2 * fps} ! rtpvp8pay")


class PrimaryCapture:
    """Receive one immutable shared memory frame at a time from the authorized viewport."""

    def __init__(self, source, session, loop):
        self.source = source
        self.loop = loop
        self.caps = None
        self.client = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        try:
            self.client.settimeout(1)
            self.client.connect(VIDEO_SOCKET)
            self.client.sendall(session.encode("ascii") + (b"A" if source is None else b""))
            if source is None and self.client.recv(1) != b"A":
                raise ValueError("Primary audio is no longer authorized")
            self.client.setblocking(False)
            self.watch = GLib.io_add_watch(
                self.client.fileno(), GLib.PRIORITY_DEFAULT, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, self.receive)
        except Exception:
            self.client.close()
            raise

    def receive(self, _, condition):
        try:
            if condition & (GLib.IO_HUP | GLib.IO_ERR):
                raise EOFError()
            if self.source is None:
                raise EOFError()
            self.read_frame()
            return True
        except BlockingIOError:
            return True
        except Exception:
            self.watch = None
            self.loop.quit()
            return False

    def read_frame(self):
        descriptor_size = array.array("i").itemsize
        header, ancillary, flags, _ = self.client.recvmsg(
            VIDEO_HEADER.size, socket.CMSG_SPACE(descriptor_size), socket.MSG_CMSG_CLOEXEC)
        fds = array.array("i")
        for level, kind, value in ancillary:
            if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
                fds.frombytes(value[:len(value) - len(value) % descriptor_size])
        try:
            if flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC) or len(header) != VIDEO_HEADER.size or len(fds) != 1:
                raise ValueError("Invalid viewport frame")
            width, height, drm_format, length = VIDEO_HEADER.unpack(header)
            fmt = VIDEO_FORMATS.get(drm_format)
            if not fmt or not 1 <= width * height <= VIDEO_MAX_PIXELS or length != width * height * 4:
                raise ValueError("Invalid viewport format")
            if os.fstat(fds[0]).st_size != length:
                raise ValueError("Invalid viewport buffer")
            caps = f"video/x-raw,format={fmt},width={width},height={height},framerate=30/1"
            if caps != self.caps:
                self.caps = caps
                self.source.set_property("caps", Gst.Caps.from_string(caps))
            with mmap.mmap(fds[0], length, access=mmap.ACCESS_READ) as pixels:
                frame = Gst.Buffer.new_allocate(None, length, None)
                frame.fill(0, pixels[:])
            if self.source.emit("push-buffer", frame) != Gst.FlowReturn.OK:
                raise RuntimeError("Viewport encoder stopped")
        finally:
            for fd in fds:
                os.close(fd)
        self.client.sendall(b"A")

    def close(self):
        if self.watch is not None:
            GLib.source_remove(self.watch)
        self.client.close()


def promise_call(rtc, method, argument):
    stage(method)
    promise = Gst.Promise.new()
    rtc.emit(method, argument, promise)
    if promise.wait() != Gst.PromiseResult.REPLIED:
        raise RuntimeError("Negotiation interrupted")
    reply = promise.get_reply()
    if reply and reply.has_field("error"):
        raise RuntimeError("Description rejected")
    return promise


def run(config):
    kind = config["kind"]
    primary_session = config.get("primarySession")
    if primary_session and not re.fullmatch(r"[a-f0-9-]{36}", primary_session):
        raise ValueError("Invalid primary viewport session")
    outgoing = kind in ("sound", "display")
    medium = "audio" if kind in ("sound", "microphone") else "video"
    codec = "OPUS" if medium == "audio" else "VP8"
    offer, payload = parse_offer(config, outgoing, medium, codec)
    caps = f"application/x-rtp,media={medium},encoding-name={codec},payload={payload},clock-rate={48000 if medium == 'audio' else 90000}"
    pipe = Gst.Pipeline.new(None)
    rtc = Gst.ElementFactory.make("webrtcbin")
    rtc.set_property("bundle-policy", GstWebRTC.WebRTCBundlePolicy.MAX_BUNDLE)
    pipe.add(rtc)
    set_ice(rtc, config)
    if outgoing:
        source = Gst.parse_bin_from_description(output_source(kind, config.get("region"), primary_session) + f" pt={payload} ! capsfilter caps=\"{caps}\"", True)
        pipe.add(source)
        pad = rtc.request_pad_simple("sink_%u")
        pad.get_property("transceiver").set_property("direction", GstWebRTC.WebRTCRTPTransceiverDirection.SENDONLY)
        if source.get_static_pad("src").link(pad) != Gst.PadLinkReturn.OK:
            raise RuntimeError("Source unavailable")
    else:
        sink = Gst.parse_bin_from_description("queue ! rtpopusdepay ! opusdec ! audioconvert ! audioresample ! pulsesink device=injection sync=false", True)
        pipe.add(sink)
        rtc.emit("add-transceiver", GstWebRTC.WebRTCRTPTransceiverDirection.RECVONLY, Gst.Caps.from_string(caps))
        def link_input(element, pad):
            if pad.direction == Gst.PadDirection.SRC:
                pad.link(sink.get_static_pad("sink"))
        rtc.connect("pad-added", link_input)

    stage("pipeline")
    loop = GLib.MainLoop()
    sent = False
    capture = None

    def gathered(require_relay=False, deadline=False):
        nonlocal sent
        gathering = rtc.get_property("ice-gathering-state")
        complete = gathering == GstWebRTC.WebRTCICEGatheringState.COMPLETE
        stage("gather-" + gathering.value_nick)
        description = rtc.get_property("local-description")
        if sent or not description or not (complete or require_relay or deadline):
            return
        answer = description.sdp.as_text()
        relay = config["relayOnly"] or (require_relay and not complete)
        pattern = r"^a=candidate:[^\r\n]+ typ relay\b" if relay else r"^a=candidate:"
        if not re.search(pattern, answer, re.M | re.I):
            if complete or deadline:
                loop.quit()
            return
        if not re.search(r"^a=end-of-candidates\r?$", answer, re.M):
            answer = answer.rstrip("\r\n") + "\r\na=end-of-candidates\r\n"
        sent = True
        print(json.dumps({"answer": answer}), flush=True)

    def state_changed(*args):
        if rtc.get_property("connection-state").value_nick in ("failed", "closed", "disconnected"):
            loop.quit()

    bus = pipe.get_bus()
    bus.add_signal_watch()
    def pipeline_error(bus, message):
        error, _ = message.parse_error()
        print("Viewer media pipeline error", error.domain, error.code, file=sys.stderr)
        loop.quit()
    bus.connect("message::error", pipeline_error)
    rtc.connect("notify::ice-gathering-state", lambda *_: GLib.idle_add(gathered))
    rtc.connect("notify::connection-state", state_changed)
    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, lambda: (loop.quit(), False)[1])
    try:
        if primary_session:
            capture = PrimaryCapture(source.get_by_name("weston") if kind == "display" else None, primary_session, loop)
        if pipe.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            raise RuntimeError("Device unavailable")
        promise_call(rtc, "set-remote-description", offer)
        # The native reply structure belongs to the promise. Keep the owner
        # alive through set-local-description (especially on Debian GStreamer 1.22).
        answer_promise = promise_call(rtc, "create-answer", None)
        answer_reply = answer_promise.get_reply()
        answer = answer_reply.get_value("answer")
        promise_call(rtc, "set-local-description", answer)
        GLib.idle_add(gathered)
        # Keep a stalled alternate address from stranding an allocated relay.
        GLib.timeout_add(3000, gathered, True)
        GLib.timeout_add(12000, gathered, False, True)
        stage("main-loop")
        loop.run()
    finally:
        if capture:
            capture.close()
        pipe.set_state(Gst.State.NULL)


if __name__ == "__main__":
    try:
        run(json.loads(sys.stdin.buffer.read(131073)))
    except Exception as error:
        # Record the failing code location, never native strings or signaling data.
        frame = traceback.extract_tb(error.__traceback__)[-1]
        print("Viewer media negotiation failed", type(error).__name__, frame.name, frame.lineno, file=sys.stderr)
        sys.exit(1)

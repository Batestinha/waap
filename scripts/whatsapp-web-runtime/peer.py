"""One WebRTC peer and one authorized device. Signaling is private stdin/stdout."""
import json
import re
import os
import signal
import sys
import traceback
from urllib.parse import quote

import gi
for library in ("Gst", "GstWebRTC", "GstSdp", "GstVideo"):
    gi.require_version(library, "1.0")
from gi.repository import GLib, Gst, GstSdp, GstWebRTC, GstVideo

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


def output_source(kind, region):
    if kind == "sound":
        return "pulsesrc device=playback.monitor ! queue ! audioconvert ! audioresample ! opusenc bitrate=48000 ! rtpopuspay"
    x, y, width, height = [int(region[key]) for key in ("x", "y", "width", "height")]
    if min(x, y) < 0 or min(width, height) < 2 or x + width > 4096 or y + height > 2304:
        raise ValueError("Invalid display region")
    fps = 40 if width * height <= 1_200_000 else 20
    return (f"ximagesrc use-damage=false show-pointer=false startx={x} starty={y} endx={x+width-1} endy={y+height-1} "
            f"! video/x-raw,framerate={fps}/1 ! queue max-size-buffers=1 leaky=downstream ! videoconvert "
            f"! vp8enc deadline=1 cpu-used=8 threads=2 lag-in-frames=0 target-bitrate=1600000 keyframe-max-dist={2 * fps} ! rtpvp8pay")


def input_sink(kind):
    if kind == "microphone":
        return "queue ! rtpopusdepay ! opusdec ! audioconvert ! audioresample ! pulsesink device=injection sync=false"
    decoder = "queue max-size-buffers=3 leaky=downstream ! rtpvp8depay ! vp8dec ! videoconvert ! videoscale"
    if kind == "camera":
        return decoder + " ! videorate ! video/x-raw,format=YUY2,width=640,height=480,framerate=30/1 ! v4l2sink device=/dev/video71 sync=false"
    return decoder + " ! ximagesink name=share sync=false"


def share_window(sink):
    from Xlib import X, display
    connection = display.Display()
    screen = connection.screen()
    window = screen.root.create_window(0, 0, 1280, 720, 0, screen.root_depth,
                                       X.InputOutput, X.CopyFromParent, background_pixel=screen.black_pixel)
    window.set_wm_name(os.environ["WABP_SHARE_WINDOW"])
    window.map()
    window.configure(stack_mode=X.Below)
    connection.sync()
    GstVideo.VideoOverlay.set_window_handle(sink, window.id)
    return connection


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
    share = None
    if outgoing:
        source = Gst.parse_bin_from_description(output_source(kind, config.get("region")) + f" pt={payload} ! capsfilter caps=\"{caps}\"", True)
        pipe.add(source)
        pad = rtc.request_pad_simple("sink_%u")
        pad.get_property("transceiver").set_property("direction", GstWebRTC.WebRTCRTPTransceiverDirection.SENDONLY)
        if source.get_static_pad("src").link(pad) != Gst.PadLinkReturn.OK:
            raise RuntimeError("Source unavailable")
    else:
        sink = Gst.parse_bin_from_description(input_sink(kind), True)
        pipe.add(sink)
        if kind == "share":
            share = share_window(sink.get_by_name("share"))
        rtc.emit("add-transceiver", GstWebRTC.WebRTCRTPTransceiverDirection.RECVONLY, Gst.Caps.from_string(caps))
        def link_input(element, pad):
            if pad.direction == Gst.PadDirection.SRC:
                pad.link(sink.get_static_pad("sink"))
        rtc.connect("pad-added", link_input)

    stage("pipeline")
    loop = GLib.MainLoop()
    sent = False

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
        pipe.set_state(Gst.State.NULL)
        if share:
            share.close()


if __name__ == "__main__":
    try:
        run(json.loads(sys.stdin.buffer.read(131073)))
    except Exception as error:
        # Record the failing code location, never native strings or signaling data.
        frame = traceback.extract_tb(error.__traceback__)[-1]
        print("Viewer media negotiation failed", type(error).__name__, frame.name, frame.lineno, file=sys.stderr)
        sys.exit(1)

/** Each media session exchanges one SDP per side, including the final candidate set. */
export function gatherViewerOffer(pc: RTCPeerConnection, signal: AbortSignal, relayOnly: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(relayTimer);
      clearTimeout(deadline);
      signal.removeEventListener('abort', abort);
      pc.removeEventListener('icegatheringstatechange', changed);
    };
    const abort = () => { cleanup(); reject(new Error('Media negotiation ended.')); };
    const finish = (requireRelay: boolean, final: boolean) => {
      const sdp = pc.localDescription?.sdp ?? '';
      const usable = requireRelay
        ? /^a=candidate:[^\r\n]+ typ relay\b/im.test(sdp)
        : /^a=candidate:/im.test(sdp);
      if (!usable) { if (final) abort(); return; }
      cleanup();
      resolve(/^a=end-of-candidates\r?$/m.test(sdp) ? sdp : sdp.trimEnd() + '\r\na=end-of-candidates\r\n');
    };
    const changed = () => { if (pc.iceGatheringState === 'complete') finish(relayOnly, true); };
    // A filtered interface or an unreachable alternate TURN address can keep
    // Chromium gathering long after a relay allocation is available.
    const relayTimer = setTimeout(() => finish(true, false), 3000);
    const deadline = setTimeout(() => finish(relayOnly, true), 12000);
    pc.addEventListener('icegatheringstatechange', changed);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort(); else changed();
  });
}

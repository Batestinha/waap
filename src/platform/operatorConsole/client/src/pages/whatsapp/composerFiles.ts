import { useEffect, useRef, useState, type RefObject } from 'react';

interface FileTransfer {
  files: FileList;
  items: DataTransferItemList;
  types: readonly string[];
}

function fileTransfer(transfer: FileTransfer | null) {
  return Boolean(transfer?.types.includes('Files') || transfer?.files.length);
}

export function composerFile(transfer: FileTransfer | null) {
  if (!transfer) return null;
  const files = Array.from(transfer.files);
  if (!files.length) {
    for (const item of Array.from(transfer.items)) {
      const file = item.kind === 'file' ? item.getAsFile() : null;
      if (file) files.push(file);
    }
  }
  return files.length ? files : null;
}

export function composerFileKind(file: Pick<File, 'type'>) {
  return /^(image|video)\//iu.test(file.type) ? 'media' : 'document';
}

type FilePick = NonNullable<ReturnType<typeof composerFile>>;
const channel = 'waap.composer-files';

// The archive document has an opaque origin. Its fixed script relays files directly to its parent.
const frameScript = `(() => {
  const post = (type, fields) => parent.postMessage({ channel: '${channel}', type, ...fields }, '*');
  let dragging = false;
  function show(next) {
    if (dragging !== next) post(next ? 'enter' : 'leave');
    dragging = next;
  }
  function relay(transfer) {
    const files = Array.from(transfer.files);
    if (!files.length) {
      for (const item of Array.from(transfer.items)) {
        const file = item.kind === 'file' ? item.getAsFile() : null;
        if (file) files.push(file);
      }
    }
    if (files.length) post('file', { files });
    return files.length > 0;
  }
  window.addEventListener('dragover', event => {
    event.preventDefault();
    show(event.dataTransfer.types.includes('Files'));
  }, true);
  window.addEventListener('dragleave', event => {
    if (!event.relatedTarget) show(false);
  }, true);
  window.addEventListener('drop', event => {
    event.preventDefault();
    show(false);
    if (event.dataTransfer) relay(event.dataTransfer);
  }, true);
  window.addEventListener('paste', event => {
    if (event.clipboardData && relay(event.clipboardData)) event.preventDefault();
  }, true);
})();`;

// The archive's hash-based CSP also authorizes the exact bytes of this script.
const frameScriptHash = 'QZaaomyNZlCFZuuM9zH5/j8lgH4LrDj3nFzCX98AdvY=';

export function enableComposerFileBridge(html: string): string {
  const csp = /(<meta http-equiv="Content-Security-Policy" content="[^"]*?\bscript-src)(\s)/iu;
  let bodyEnd = -1;
  for (const match of html.matchAll(/<\/body>/giu)) bodyEnd = match.index;
  if (bodyEnd < 0 || !csp.test(html)) return html;
  const bridged = `${html.slice(0, bodyEnd)}<script>${frameScript}</script>${html.slice(bodyEnd)}`;
  return bridged.replace(csp, `$1 'sha256-${frameScriptHash}'$2`);
}

export function useComposerFiles(surface: RefObject<HTMLElement | null> | undefined, enabled: boolean, onFile: (pick: FilePick) => void) {
  const latest = useRef({ enabled, onFile });
  latest.current = { enabled, onFile };
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    if (!surface) return;
    const chatSurface = surface;
    if (!enabled) setDragging(false);
    const inside = (event: Event) => event.target instanceof Node && Boolean(chatSurface.current?.contains(event.target));
    function attach(pick: FilePick | null) {
      if (pick && latest.current.enabled) latest.current.onFile(pick);
    }
    function hover(event: DragEvent) {
      if (!fileTransfer(event.dataTransfer)) return;
      event.preventDefault();
      const allowed = inside(event) && latest.current.enabled;
      if (event.dataTransfer) event.dataTransfer.dropEffect = allowed ? 'copy' : 'none';
      setDragging(allowed);
    }
    function leave(event: DragEvent) {
      if (!event.relatedTarget) setDragging(false);
    }
    function drop(event: DragEvent) {
      setDragging(false);
      if (fileTransfer(event.dataTransfer)) {
        event.preventDefault();
        event.stopPropagation();
        if (inside(event)) attach(composerFile(event.dataTransfer));
      } else if (!(event.target instanceof HTMLElement && (event.target.isContentEditable ||
        event.target.closest('input, textarea')))) {
        event.preventDefault();
      }
    }
    function paste(event: ClipboardEvent) {
      if (!inside(event)) return;
      const pick = composerFile(event.clipboardData);
      if (!pick) return;
      event.preventDefault();
      event.stopPropagation();
      attach(pick);
    }
    function frame(event: MessageEvent) {
      const source = chatSurface.current?.querySelector<HTMLIFrameElement>('.conversation-history iframe')?.contentWindow;
      if (!source || event.source !== source || event.origin !== 'null' || event.data?.channel !== channel) return;
      if (event.data.type === 'enter' || event.data.type === 'leave') {
        setDragging(event.data.type === 'enter' && latest.current.enabled);
      } else if (event.data.type === 'file' && Array.isArray(event.data.files) && event.data.files.every((file: unknown) => file instanceof File)) {
        setDragging(false);
        attach(event.data.files);
      }
    }
    window.addEventListener('dragenter', hover, true);
    window.addEventListener('dragover', hover, true);
    window.addEventListener('dragleave', leave, true);
    window.addEventListener('drop', drop, true);
    window.addEventListener('paste', paste, true);
    window.addEventListener('message', frame);
    return () => {
      window.removeEventListener('dragenter', hover, true);
      window.removeEventListener('dragover', hover, true);
      window.removeEventListener('dragleave', leave, true);
      window.removeEventListener('drop', drop, true);
      window.removeEventListener('paste', paste, true);
      window.removeEventListener('message', frame);
    };
  }, [surface, enabled]);
  return dragging;
}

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
  const items = Array.from(transfer.items).filter(item => item.kind === 'file');
  const first = transfer.files[0] ?? items[0]?.getAsFile();
  return first ? { file: first, count: transfer.files.length || items.length } : null;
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
    const items = Array.from(transfer.items).filter(item => item.kind === 'file');
    const file = transfer.files[0] || items[0]?.getAsFile();
    if (file) post('file', { file, count: transfer.files.length || items.length });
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
    if (event.clipboardData) relay(event.clipboardData);
  }, true);
})();`;

// The archive's hash-based CSP also authorizes the exact bytes of this script.
const frameScriptHash = 'Fg9nWj8nLgRTeF4mcMbxgHmiWBdGbaX+hvi5E5Eqaew=';

export function enableComposerFileBridge(html: string): string {
  const csp = /(<meta http-equiv="Content-Security-Policy" content="[^"]*?\bscript-src)(\s)/iu;
  if (!csp.test(html)) return html;
  return html.replace(csp, `$1 'sha256-${frameScriptHash}'$2`).replace(/<\/body>/iu, `<script>${frameScript}</script></body>`);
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
      } else if (event.data.type === 'file' && event.data.file instanceof File) {
        setDragging(false);
        const count = Number.isSafeInteger(event.data.count) && event.data.count > 0 ? event.data.count : 1;
        attach({ file: event.data.file, count });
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

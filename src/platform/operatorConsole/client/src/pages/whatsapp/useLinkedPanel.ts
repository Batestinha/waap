import { useEffect, useRef } from 'react';

// The page header takes focus first. Metadata and permissions can load above the
// requested tool later. Keep it visible until the operator starts navigating.
export function useLinkedPanel(key: string | null, selector: string) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = root.current;
    if (!key || !node) return;
    const pane = node.closest('.conversation-settings');
    const section = node.closest('section') ?? node;
    const target = node.querySelector<HTMLElement>(selector);
    if (!target || target.closest('[hidden]')) return;
    let frame = 0;
    const reveal = () => {
      if (target.closest('[hidden]') || !target.isConnected) return;
      const bounds = target.getBoundingClientRect();
      const clip = pane?.getBoundingClientRect();
      if (pane && clip) {
        // scrollIntoView also scrolls the outer split pane and clips its fixed header.
        if (bounds.top < clip.top + 60 || bounds.bottom > clip.bottom - 48) {
          pane.scrollTop += bounds.top - clip.top - Math.max(0, (clip.height - bounds.height) / 2);
        }
      } else {
        target.scrollIntoView({ block: 'center', inline: 'nearest' });
      }
    };
    const observer = new ResizeObserver(() => {
      if (document.activeElement === target) reveal();
    });
    frame = requestAnimationFrame(() => {
      target.focus({ preventScroll: true });
      reveal();
      observer.observe(section);
    });
    const events = ['pointerdown', 'wheel', 'touchstart', 'keydown'];
    const stop = () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      events.forEach(event => document.removeEventListener(event, stop, true));
    };
    events.forEach(event => document.addEventListener(event, stop, true));
    return stop;
  }, [key, selector]);
  return root;
}

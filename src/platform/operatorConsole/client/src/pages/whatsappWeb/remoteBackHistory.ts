const MARKER = 'wabpRemoteBack';
interface Guard { href: string; baseKey: unknown; baseIndex: number }
interface Owner { id: string; href: string; back: () => void }

/** One same-URL history entry while WhatsApp has somewhere to go back to.
 * The capture listener consumes that entry before BrowserRouter unmounts the
 * viewer. Orphan entries from explicit navigation/reloads are skipped in either
 * direction. No per-chat history or growing callback registry is retained.
 */
export class RemoteBackHistory {
  private owner: Owner | null = null;
  private guard: Guard | null = null;
  private removing = false;
  private restoring: 'back' | 'arm' | null = null;
  private forwardTimer: ReturnType<typeof setTimeout> | undefined;
  private index = 0;

  constructor(private readonly win: Window) {}

  start(): void {
    this.index = this.win.history.state?.idx ?? 0;
    this.win.addEventListener('popstate', this.onPop, true);
    const guard = this.currentGuard();
    if (guard) { this.guard = guard; this.remove(); }
  }

  stop(): void {
    this.owner = null;
    clearTimeout(this.forwardTimer);
    this.win.removeEventListener('popstate', this.onPop, true);
  }

  routeChanged(): void {
    this.index = this.win.history.state?.idx ?? this.index;
    if (this.owner?.href !== this.win.location.href) this.owner = null;
  }

  setOwner(id: string, back: (() => void) | null): void {
    if (back) {
      this.owner = { id, href: this.win.location.href, back };
      if (!this.removing && !this.restoring) this.arm();
    } else if (this.owner?.id === id) {
      this.owner = null;
      if (!this.restoring) {
        if (this.currentGuard()) this.remove();
        else this.guard = null;
      }
    }
  }

  private currentGuard(): Guard | null {
    return this.win.history.state?.[MARKER] ?? null;
  }

  private arm(): void {
    if (this.currentGuard()) { this.guard = this.currentGuard(); return; }
    const state = this.win.history.state ?? {};
    this.guard = { href: this.win.location.href, baseKey: state.key, baseIndex: state.idx ?? 0 };
    this.index = this.guard.baseIndex + 1;
    this.win.history.pushState({ ...state, idx: this.index, [MARKER]: this.guard }, '', this.guard.href);
  }

  private remove(): void {
    if (this.removing) return;
    this.removing = true;
    this.win.history.back();
  }

  private onPop = (event: PopStateEvent): void => {
    clearTimeout(this.forwardTimer);
    const index = event.state?.idx ?? 0;
    const direction = index > this.index ? 1 : -1;
    this.index = index;
    const guard = this.guard;
    if (this.restoring && guard && this.currentGuard()?.baseKey === guard.baseKey && this.win.location.href === guard.href) {
      event.stopImmediatePropagation();
      const action = this.restoring;
      this.restoring = null;
      if (this.owner?.href === this.win.location.href) {
        if (action === 'back') this.owner.back();
      } else this.remove();
      return;
    }
    const atBase = guard && this.win.location.href === guard.href &&
      index === guard.baseIndex && event.state?.key === guard.baseKey;
    if (atBase) {
      event.stopImmediatePropagation();
      if (this.removing) {
        this.removing = false;
        if (this.owner?.href === this.win.location.href) {
          this.restoring = 'arm'; this.win.history.forward();
        } else this.guard = null;
      } else if (this.owner?.href === this.win.location.href) {
        // Reuse the existing entry. A pushState from a Back handler can trigger
        // browsers' anti-history-trapping intervention and skip the whole app.
        this.restoring = 'back';
        this.win.history.forward();
      } else this.guard = null;
      return;
    }
    this.removing = false;
    this.restoring = null;
    this.guard = null;
    if (this.currentGuard()) {
      event.stopImmediatePropagation();
      this.win.history.go(direction);
      if (direction === 1) {
        // A retired guard may be the last forward entry. go(1) emits nothing
        // there; return to its base instead of leaving a phantom Back stop.
        const retired = this.currentGuard();
        this.forwardTimer = setTimeout(() => {
          if (this.currentGuard()?.baseKey !== retired?.baseKey) return;
          this.guard = retired;
          this.remove();
        }, 200);
      }
    }
  };
}

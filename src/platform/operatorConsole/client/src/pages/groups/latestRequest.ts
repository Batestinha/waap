export interface LatestRequestHandle {
  signal: AbortSignal;
  isCurrent(): boolean;
  finish(): void;
}

export class LatestRequestController {
  private active: { controller: AbortController } | undefined;

  begin(): LatestRequestHandle {
    this.cancel();
    const request = {
      controller: new AbortController()
    };
    this.active = request;
    return {
      signal: request.controller.signal,
      isCurrent: () => this.active === request && !request.controller.signal.aborted,
      finish: () => {
        if (this.active === request) {
          this.active = undefined;
        }
      }
    };
  }

  cancel(): void {
    this.active?.controller.abort();
    this.active = undefined;
  }
}

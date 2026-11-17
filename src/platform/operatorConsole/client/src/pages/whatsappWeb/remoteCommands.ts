type Command = Record<string, unknown>;

/** Keep semantic input ordered. Overload is visible and releases control instead
 * of silently losing text or retaining an unlimited backlog. Key pairs are one
 * batch: even a pause/error must attempt the corresponding key-up.
 */
export class RemoteCommands {
  private pending: Command[][] = [];
  private sending = false;
  private paused = false;

  constructor(private readonly send: (command: Command) => Promise<unknown>, private readonly onFailure: () => void) {}

  enqueue(commands: Command[]): void {
    if (this.paused) return;
    // Combine only adjacent unsent text, never across a click or editing key.
    // This also handles fast typing/IME input over a high-latency connection.
    const previous = this.pending.at(-1);
    const move = commands.length === 1 ? commands[0] : undefined;
    const previousMove = previous?.length === 1 ? previous[0] : undefined;
    if (move?.kind === 'mouse' && move.type === 'move' && move.buttons === 0 &&
        previousMove?.kind === 'mouse' && previousMove.type === 'move' && previousMove.buttons === 0) {
      // Hover needs only the latest position. Keep every pressed-button move
      // and never coalesce across clicks, text or keys.
      previous![0] = move;
      return;
    }
    const text = commands.length === 1 && commands[0]?.kind === 'insertText' ? commands[0].text : undefined;
    const tail = previous?.length === 1 && previous[0]?.kind === 'insertText' ? previous[0] : undefined;
    if (tail && typeof tail.text === 'string' && typeof text === 'string' && tail.text.length + text.length <= 2000) {
      tail.text += text;
      return;
    }
    if (this.pending.length >= 32) { this.fail(); return; }
    this.pending.push(commands);
    void this.flush();
  }

  pause(): void { this.paused = true; this.pending = []; }
  resume(): void { this.paused = false; }
  private fail(): void { this.pause(); this.onFailure(); }

  private async flush(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    try {
      while (!this.paused && this.pending.length) {
        const commands = this.pending.shift()!;
        let failed = false;
        for (const command of commands) {
          try { await this.send(command); } catch { failed = true; }
        }
        if (failed) this.fail();
      }
    } finally { this.sending = false; }
  }
}

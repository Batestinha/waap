type Command = Record<string, unknown>;

const QUEUE_LIMIT = 32;

function isHoverMove(commands: Command[]): boolean {
  const move = commands.length === 1 ? commands[0] : undefined;
  return move?.kind === 'mouse' && move.type === 'move' && move.buttons === 0;
}

/** Keep semantic input ordered. A backed-up pointer or a failed send stays in
 * Interact: surplus hover moves are dropped, and a key pair still sends its
 * key-up. Control is not released.
 */
export class RemoteCommands {
  private pending: Command[][] = [];
  private sending = false;
  private paused = false;

  constructor(private readonly send: (command: Command) => Promise<unknown>, _onFailure: () => void) {
    void _onFailure;
  }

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
    if (this.pending.length >= QUEUE_LIMIT) {
      if (isHoverMove(commands)) return;
      this.pending = this.pending.filter((batch) => !isHoverMove(batch));
      while (this.pending.length >= QUEUE_LIMIT) this.pending.shift();
    }
    this.pending.push(commands);
    void this.flush();
  }

  pause(): void { this.paused = true; this.pending = []; }
  resume(): void { this.paused = false; }

  private async flush(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    try {
      while (!this.paused && this.pending.length) {
        const commands = this.pending.shift()!;
        for (const command of commands) {
          try { await this.send(command); } catch { /* Stay in Interact. The rest of the pair, including key-up, still sends. */ }
        }
      }
    } finally {
      this.sending = false;
      if (!this.paused && this.pending.length) void this.flush();
    }
  }
}

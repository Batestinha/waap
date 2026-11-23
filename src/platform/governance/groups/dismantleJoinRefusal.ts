const refusalDepth = new Map<string, number>();

/** While armed, the group administration assistant must refuse join requests for this chat. */
export function armDismantleJoinRefusal(chatId: string): () => void {
  refusalDepth.set(chatId, (refusalDepth.get(chatId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const next = (refusalDepth.get(chatId) ?? 1) - 1;
    if (next <= 0) {
      refusalDepth.delete(chatId);
      return;
    }
    refusalDepth.set(chatId, next);
  };
}

export function dismantleJoinRefusalActive(chatId: string): boolean {
  return (refusalDepth.get(chatId) ?? 0) > 0;
}

/** Only for built-in English UI labels. Preserve acronyms, proper names and user data. */
export function headerLabel(label: string) {
  return label.replace(/\b[a-z]+\b/g, (word, index: number) =>
    index && /^(a|an|and|as|at|by|for|from|in|of|on|or|the|to|with)$/.test(word)
      ? word : word.charAt(0).toUpperCase() + word.slice(1));
}

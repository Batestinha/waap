import * as React from "react";
import { useSkin } from "../skin.js";

/** Words KDE's title case keeps lower case unless they start or end the label (articles, short conjunctions, prepositions). */
const MINOR = new Set(["a", "an", "the", "and", "but", "or", "nor", "for", "so", "yet", "as", "at", "by", "in", "of", "off", "on", "per", "to", "up", "via", "from", "into", "onto", "with", "vs", "than"]);

/**
 * KDE HIG title case for English labels (push buttons, tabs, menu items, tool bar buttons): every word capitalised
 * except minor words in the middle. Words that already carry a capital, a digit or a symbol (WhatsApp, e.g., IDs, URLs)
 * are left as they are.
 */
/** Verbs whose particle is part of the verb ("Sign In", "Log Out", "Set Up"): the particle is capitalised. */
const PHRASAL = new Set(["sign", "log", "set", "look", "check", "pick", "turn", "top", "clean", "start", "sync", "roll", "opt", "zoom", "scroll", "back", "fill", "hand", "carry", "shut", "power", "plug", "write", "read", "type", "lock", "find", "follow", "send", "move", "take", "bring", "pull", "push"]);
const PARTICLES = new Set(["in", "out", "up", "off", "on", "down", "over", "back", "through"]);

export function kdeTitleCase(text: string): string {
  const parts = text.split(/(\s+)/);
  const words = parts.map((part, index) => ({ part, index })).filter(({ part }) => part.trim() !== "");
  const first = words[0]?.index;
  const last = words.at(-1)?.index;
  let afterColon = false;
  let previous = "";
  return parts.map((part, index) => {
    if (part.trim() === "") return part;
    const lead = part.match(/^[("'“‘]*/)?.[0] ?? "";
    const core = part.slice(lead.length);
    const forced = index === first || index === last || afterColon;
    afterColon = /[:–—]$/.test(part);
    const before = previous;
    previous = core.toLowerCase().replace(/[^a-z]/g, "");
    if (!/^[a-z][a-z'’-]*[a-z]?[.,:;!?…)"'”’]*$/.test(core)) return part;
    const bare = core.replace(/[.,:;!?…)"'”’]+$/, "");
    const particle = PARTICLES.has(bare) && PHRASAL.has(before);
    if (!forced && !particle && MINOR.has(bare)) return part;
    return lead + core.charAt(0).toUpperCase() + core.slice(1).replace(/-([a-z])/g, (_m, c: string) => "-" + c.toUpperCase());
  }).join("");
}

function englishDocument(): boolean {
  if (typeof document === "undefined") return true;
  const lang = document.documentElement.lang;
  return !lang || lang.toLowerCase().startsWith("en");
}

/** A label that follows the skin's capitalisation: Breeze uses KDE title case for English; Material keeps sentence case. */
export function SkinLabel({ children }: { children?: React.ReactNode }): React.ReactElement {
  const { skin } = useSkin();
  if (skin !== "breeze" || !englishDocument()) return <>{children}</>;
  return <>{React.Children.map(children, (child) => (typeof child === "string" ? kdeTitleCase(child) : child))}</>;
}

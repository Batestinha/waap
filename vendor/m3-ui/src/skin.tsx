/**
 * A skin controls the visual language (Material 3, Breeze, or Adwaita), and a theme is light or
 * dark. Both live as attributes on <html> (data-skin, data-theme) so plain CSS can follow them; colours always come from
 * the host app's palette. The host sets the attributes before first paint (see `skinBootScript`) and may let the user
 * change them with `setAppearance`.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

import { IconTooltips } from './components/icon-tooltips.js';
import { installRovingFocus } from './components/roving-focus.js';

export type Skin = "m3" | "breeze" | "adwaita";
export type ThemeChoice = "dark" | "light" | "system";
export type Appearance = { skin: Skin; theme: ThemeChoice };

const SKINS: readonly Skin[] = ["m3", "breeze", "adwaita"];
const THEMES: readonly ThemeChoice[] = ["dark", "light", "system"];

/** Storage keys, per host app (e.g. "wabp-console"). */
export function appearanceKeys(app: string) {
  return { skin: `${app}-skin`, theme: `${app}-theme` };
}

export function readAppearance(app: string, fallback: Appearance = { skin: "m3", theme: "dark" }): Appearance {
  const keys = appearanceKeys(app);
  let skin: string | null = null;
  let theme: string | null = null;
  try { skin = localStorage.getItem(keys.skin); theme = localStorage.getItem(keys.theme); } catch { /* storage blocked */ }
  return {
    skin: SKINS.includes(skin as Skin) ? (skin as Skin) : fallback.skin,
    theme: THEMES.includes(theme as ThemeChoice) ? (theme as ThemeChoice) : fallback.theme
  };
}

function resolvedTheme(choice: ThemeChoice): "dark" | "light" {
  if (choice !== "system") return choice;
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

export function applyAppearance(appearance: Appearance, root: HTMLElement = document.documentElement) {
  root.dataset.skin = appearance.skin;
  root.dataset.theme = resolvedTheme(appearance.theme);
}

/**
 * Inline <script> body for the host's index.html, so the first paint already has the right skin and theme.
 * Self-contained (no imports); mirrors readAppearance + applyAppearance.
 */
export function skinBootScript(app: string, fallback: Appearance = { skin: "m3", theme: "dark" }): string {
  const keys = appearanceKeys(app);
  return `(function(){var d=document.documentElement,s=${JSON.stringify(fallback.skin)},t=${JSON.stringify(fallback.theme)};` +
    `try{var a=localStorage.getItem(${JSON.stringify(keys.skin)}),b=localStorage.getItem(${JSON.stringify(keys.theme)});` +
    `if(${JSON.stringify(SKINS)}.includes(a))s=a;if(${JSON.stringify(THEMES)}.includes(b))t=b;}catch(e){}` +
    `if(t==="system")t=window.matchMedia&&matchMedia("(prefers-color-scheme: light)").matches?"light":"dark";` +
    `d.setAttribute("data-skin",s);d.setAttribute("data-theme",t);})();`;
}

type SkinState = Appearance & { resolvedTheme: "dark" | "light"; setAppearance: (next: Partial<Appearance>) => void };
const SkinContext = createContext<SkinState>({ skin: "m3", theme: "dark", resolvedTheme: "dark", setAppearance: () => {} });

export function SkinProvider(props: { app: string; fallback?: Appearance; theme?: ThemeChoice; children: ReactNode }) {
  useEffect(() => installRovingFocus(document), []);
  const [saved, setState] = useState<Appearance>(() => readAppearance(props.app, props.fallback));
  const appearance = useMemo(() => ({ skin: saved.skin, theme: props.theme ?? saved.theme }), [saved, props.theme]);
  const [system, setSystem] = useState(() => resolvedTheme("system"));
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const query = matchMedia("(prefers-color-scheme: light)");
    const changed = () => setSystem(query.matches ? "light" : "dark");
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, []);
  useEffect(() => { applyAppearance(appearance); }, [appearance, system]);
  const setAppearance = useCallback((next: Partial<Appearance>) => {
    setState((current) => {
      const merged = { ...current, ...next };
      const keys = appearanceKeys(props.app);
      try { localStorage.setItem(keys.skin, merged.skin); localStorage.setItem(keys.theme, merged.theme); } catch { /* storage blocked */ }
      return merged;
    });
  }, [props.app]);
  const value = useMemo(() => ({ ...appearance, resolvedTheme: appearance.theme === "system" ? system : appearance.theme, setAppearance }),
    [appearance, system, setAppearance]);
  return <SkinContext.Provider value={value}>{props.children}<IconTooltips /></SkinContext.Provider>;
}

export function useSkin() {
  return useContext(SkinContext);
}

/**
 * A skin controls the visual language (Material 3, Breeze, or Adwaita), and a theme is light or
 * dark. Both live as attributes on <html> (data-skin, data-theme) so plain CSS can follow them; colours always come from
 * the host app's palette. The host sets the attributes before first paint (see `skinBootScript`) and may let the user
 * change them with `setAppearance`.
 */
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";

import { IconTooltips } from './components/icon-tooltips.js';
import { installRovingFocus } from './components/roving-focus.js';

import { SKINS, THEMES, resolvedTheme, type Appearance, type AppearanceDevice, type AppearancePatch,
  type DesktopDensity, type Skin, type ThemeChoice } from "./appearance-profiles.js";
import { useSyncedAppearance, type AppearanceSync } from "./use-synced-appearance.js";

export * from "./appearance-profiles.js";
export type { AppearanceSync } from "./use-synced-appearance.js";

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

export function applyAppearance(appearance: Appearance, root: HTMLElement = document.documentElement) {
  root.dataset.skin = appearance.skin;
  root.dataset.theme = resolvedTheme(appearance.theme);
  root.style.colorScheme = root.dataset.theme;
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

type SkinSettings = Appearance & {
  device?: AppearanceDevice | undefined;
  density?: DesktopDensity | undefined;
  editable: boolean;
  error?: boolean | undefined;
  retry?: (() => Promise<void>) | undefined;
  setAppearance: (next: AppearancePatch) => void;
};
type SkinState = SkinSettings & { resolvedTheme: "dark" | "light" };
const SkinContext = createContext<SkinState>({ skin: "m3", theme: "dark", resolvedTheme: "dark", editable: true, setAppearance: () => {} });

/** fixedSkin limits the host's presentation without rewriting shared user preferences. */
type SkinProviderProps = { app: string; fixedSkin?: Skin | undefined; fallback?: Appearance; theme?: ThemeChoice; sync?: AppearanceSync; children: ReactNode };
export function SkinProvider(props: SkinProviderProps) {
  if (props.sync) return <SyncedSkinProvider app={props.app} fixedSkin={props.fixedSkin} sync={props.sync}>{props.children}</SyncedSkinProvider>;
  return <LocalSkinProvider {...props} />;
}

function SyncedSkinProvider({ app, sync, children, fixedSkin }: { app: string; fixedSkin?: Skin | undefined; sync: AppearanceSync; children: ReactNode }) {
  const { appearance, ...settings } = useSyncedAppearance(app, sync);
  return <SkinRoot settings={{ ...appearance, ...settings, skin: fixedSkin ?? appearance.skin }}>{children}</SkinRoot>;
}

function LocalSkinProvider(props: SkinProviderProps) {
  const [saved, setState] = useState<Appearance>(() => readAppearance(props.app, props.fallback));
  const appearance = useMemo(() => ({ skin: saved.skin, theme: props.theme ?? saved.theme }), [saved, props.theme]);
  const setAppearance = useCallback((next: Partial<Appearance>) => {
    setState((current) => {
      const merged = { ...current, ...next };
      const keys = appearanceKeys(props.app);
      try { localStorage.setItem(keys.skin, merged.skin); localStorage.setItem(keys.theme, merged.theme); } catch { /* storage blocked */ }
      return merged;
    });
  }, [props.app]);
  return <SkinRoot settings={{ ...appearance, skin: props.fixedSkin ?? appearance.skin, setAppearance, editable: true }}>{props.children}</SkinRoot>;
}

function SkinRoot({ settings, children }: { settings: SkinSettings; children: ReactNode }) {
  useEffect(() => installRovingFocus(document), []);
  const [system, setSystem] = useState(() => resolvedTheme("system"));
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const query = matchMedia("(prefers-color-scheme: light)");
    const changed = () => setSystem(query.matches ? "light" : "dark");
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, []);
  const { skin, theme, density } = settings;
  useLayoutEffect(() => {
    const root = document.documentElement;
    applyAppearance({ skin, theme }, root);
    if (density) root.dataset.appearanceDensity = density;
    else delete root.dataset.appearanceDensity;
  }, [skin, theme, density, system]);
  const value = { ...settings, resolvedTheme: theme === "system" ? system : theme };
  return <SkinContext.Provider value={value}>{children}<IconTooltips /></SkinContext.Provider>;
}

export function useSkin() {
  return useContext(SkinContext);
}

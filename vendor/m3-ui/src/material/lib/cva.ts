/**
 * A small stand-in for class-variance-authority's `cva` and `VariantProps`, so the vendored materialcn components
 * need no extra npm dependency. Same call shape: base classes, variants, compound variants, defaults.
 */
import { clsx, type ClassValue } from "clsx";

type VariantShape = Record<string, Record<string, ClassValue>>;
type VariantKey<V> = V extends "true" | "false" ? boolean | V : V;
type VariantSelection<S extends VariantShape> = { [K in keyof S]?: VariantKey<keyof S[K] & string> | null | undefined };

export interface CvaConfig<S extends VariantShape> {
  variants?: S;
  compoundVariants?: Array<{ [K in keyof S]?: VariantKey<keyof S[K] & string> | Array<VariantKey<keyof S[K] & string>> } & { class?: ClassValue; className?: ClassValue }>;
  defaultVariants?: VariantSelection<S>;
}

export type CvaFn<S extends VariantShape> = (props?: VariantSelection<S> & { class?: ClassValue; className?: ClassValue }) => string;

export function cva<S extends VariantShape = {}>(base?: ClassValue, config?: CvaConfig<S>): CvaFn<S> {
  return (props) => {
    const variants = config?.variants;
    if (!variants) return clsx(base, props?.class, props?.className);
    const chosen: Record<string, unknown> = {};
    for (const name of Object.keys(variants)) {
      const given = (props as Record<string, unknown> | undefined)?.[name];
      chosen[name] = given === undefined || given === null ? (config?.defaultVariants as Record<string, unknown> | undefined)?.[name] : given;
    }
    const picked = Object.keys(variants).map((name) => {
      const value = chosen[name];
      if (value === undefined || value === null) return undefined;
      return (variants as Record<string, Record<string, ClassValue>>)[name]?.[String(value)];
    });
    const compound = (config?.compoundVariants ?? []).map(({ class: cls, className, ...when }) =>
      Object.entries(when).every(([name, wanted]) =>
        Array.isArray(wanted) ? wanted.map(String).includes(String(chosen[name])) : String(chosen[name]) === String(wanted))
        ? [cls, className] : undefined);
    return clsx(base, picked, compound, props?.class, props?.className);
  };
}

/** The variant props a `cva` function accepts (class-variance-authority's VariantProps). */
export type VariantProps<F> = F extends CvaFn<infer S> ? VariantSelection<S> : never;

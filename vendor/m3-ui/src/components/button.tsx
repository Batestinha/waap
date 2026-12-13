import * as React from "react";
import { Loader2 } from "lucide-react";
import { cn } from "../lib/cn.js";

export type ButtonType = "primary" | "default" | "dashed" | "text" | "link" | "tonal";
export type ButtonSize = "small" | "middle" | "large";

export interface ButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "type"> {
  type?: ButtonType | undefined;
  size?: ButtonSize | undefined;
  icon?: React.ReactNode | undefined;
  loading?: boolean | undefined;
  danger?: boolean | undefined;
  block?: boolean | undefined;
  ghost?: boolean | undefined;
  /** The HTML button type (antd's htmlType). */
  htmlType?: "button" | "submit" | "reset" | undefined;
  href?: string | undefined;
  target?: string | undefined;
  rel?: string | undefined;
  shape?: "default" | "circle" | "round" | undefined;
}

const base =
  "ui-state inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-full font-medium " +
  "text-label-lg select-none cursor-pointer disabled:cursor-default disabled:opacity-38 " +
  "aria-disabled:cursor-default aria-disabled:opacity-38 no-underline";

const sizes: Record<ButtonSize, string> = {
  small: "h-8 px-3 text-label-lg [&_svg[width='24']]:size-4",
  middle: "h-10 px-6 [&_svg[width='24']]:size-[18px]",
  large: "h-12 px-6 text-title-md [&_svg[width='24']]:size-5",
};
// Icons the app sized itself keep that size (as in antd); lucide's default 24 px icons take the button's M3 size.
const iconOnly: Record<ButtonSize, string> = { small: "w-8 px-0", middle: "w-10 px-0", large: "w-12 px-0" };

function variant(type: ButtonType, danger: boolean, ghost: boolean): string {
  if (type === "primary") {
    if (ghost) return danger ? "border border-error text-error" : "border border-primary text-primary";
    return danger ? "bg-error text-on-primary" : "bg-primary text-on-primary";
  }
  if (type === "tonal") return danger ? "bg-[var(--ui-error-container)] text-error" : "bg-primary-container text-on-primary-container";
  if (type === "text") return danger ? "text-error" : "text-primary";
  if (type === "link") return cn("h-auto px-0 rounded-xs hover:underline", danger ? "text-error" : "text-primary");
  const border = type === "dashed" ? "border border-dashed" : "border";
  return danger ? `${border} border-error text-error` : `${border} border-outline text-primary`;
}

/** M3 button: filled (primary), outlined (default), tonal, text and link. Touch targets grow to 48 px on coarse pointers. */
export const Button = React.forwardRef<HTMLButtonElement | HTMLAnchorElement, ButtonProps>(function Button(
  { type = "default", size = "middle", icon, loading, danger = false, block, ghost = false, htmlType = "button", href, target, rel,
    shape, className, children, disabled, onClick, ...rest },
  ref,
) {
  const onlyIcon = !!icon && (children === undefined || children === null || children === false || children === "");
  const classes = cn(
    base, sizes[size], variant(type, danger, ghost),
    onlyIcon && iconOnly[size], block && "flex w-full",
    shape === "default" && !onlyIcon && "rounded-sm",
    "pointer-coarse:min-h-12", onlyIcon && "pointer-coarse:min-w-12",
    className,
  );
  const content = (
    <>
      {loading ? <Loader2 aria-hidden className="shrink-0" /> : icon}
      {onlyIcon ? null : children}
    </>
  );
  if (href !== undefined) {
    return (
      <a
        ref={ref as React.Ref<HTMLAnchorElement>}
        data-ui="button"
        data-type={type}
        data-danger={danger || undefined}
        href={disabled ? undefined : href}
        target={target}
        rel={rel}
        aria-disabled={disabled || undefined}
        className={classes}
        onClick={onClick as React.MouseEventHandler<HTMLAnchorElement> | undefined}
        {...(rest as React.AnchorHTMLAttributes<HTMLAnchorElement>)}
      >
        {content}
      </a>
    );
  }
  return (
    <button
      ref={ref as React.Ref<HTMLButtonElement>}
      data-ui="button"
      data-type={type}
      data-danger={danger || undefined}
      type={htmlType}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={classes}
      onClick={onClick}
      {...rest}
    >
      {content}
    </button>
  );
});

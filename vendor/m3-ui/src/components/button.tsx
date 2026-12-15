import * as React from "react";
import { SkinLabel } from "../lib/title-case.js";
import { Loader2 } from "lucide-react";
import { cn } from "../lib/cn.js";
import { buttonVariants } from "../material/ui/button-variants.js";

type ButtonVariant = "default" | "tonal" | "secondary" | "elevated" | "outline" | "ghost" | "destructive" | "link";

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

// materialcn's button (M3 Expressive): sizes 32 / 40 / 56, pill at rest, state layer; antd's types map onto its variants.
const sizeOf: Record<ButtonSize, "xs" | "default" | "lg"> = { small: "xs", middle: "default", large: "lg" };
const iconSizeOf: Record<ButtonSize, "icon-xs" | "icon" | "icon-lg"> = { small: "icon-xs", middle: "icon", large: "icon-lg" };

function variant(type: ButtonType, danger: boolean, ghost: boolean): { variant: ButtonVariant; extra?: string | undefined } {
  if (type === "primary") {
    if (ghost) return { variant: "outline", extra: danger ? "border-m3-error text-m3-error" : "border-m3-primary text-m3-primary" };
    return { variant: danger ? "destructive" : "default" };
  }
  if (type === "tonal") return danger ? { variant: "tonal", extra: "bg-m3-error-container text-m3-on-error-container" } : { variant: "tonal" };
  if (type === "text") return { variant: "ghost", extra: danger ? "text-m3-error" : undefined };
  if (type === "link") return { variant: "link", extra: cn("h-auto rounded-m3-xs", danger && "text-m3-error") };
  const dashed = type === "dashed" ? "border-dashed" : undefined;
  return { variant: "outline", extra: cn(dashed, danger && "border-m3-error text-m3-error") };
}

// Icons the app sized itself keep that size (as in antd); lucide's default 24 px icons take the button's M3 size.
// The kit draws one focus ring for all its parts (styles.css), so materialcn's own focus outline is left out.
const appSizedIcons = (classes: string) => classes
  .replaceAll("[&_svg:not([class*='size-'])]", "[&_svg[width='24']]")
  .replace(/\s*focus-visible:outline-(m3-secondary|3|offset-2)/g, "")
  // M3's secondary container is the palette's selected colour (styles.css bridge); say so with the kit's own names.
  .replaceAll("bg-m3-secondary-container text-m3-on-secondary-container", "bg-selected text-on-surface");

/** M3 button: filled (primary), outlined (default), tonal, text and link. Touch targets grow to 48 px on coarse pointers. */
export const Button = React.forwardRef<HTMLButtonElement | HTMLAnchorElement, ButtonProps>(function Button(
  { type = "default", size = "middle", icon, loading, danger = false, block, ghost = false, htmlType = "button", href, target, rel,
    shape, className, children, disabled, onClick, ...rest },
  ref,
) {
  const onlyIcon = !!icon && (children === undefined || children === null || children === false || children === "");
  const look = variant(type, danger, ghost);
  const classes = cn(
    appSizedIcons(buttonVariants({
      variant: look.variant,
      size: onlyIcon ? iconSizeOf[size] : sizeOf[size],
      shape: shape === "default" && !onlyIcon ? "square" : "round",
    })),
    "cursor-pointer no-underline disabled:cursor-default aria-disabled:pointer-events-none aria-disabled:opacity-38",
    look.extra, block && "flex w-full",
    "pointer-coarse:min-h-12", onlyIcon && "pointer-coarse:min-w-12",
    className,
  );
  const content = (
    <>
      {loading ? <Loader2 aria-hidden className="shrink-0" /> : icon}
      {onlyIcon ? null : <SkinLabel>{children}</SkinLabel>}
    </>
  );
  if (href !== undefined) {
    return (
      <a
        ref={ref as React.Ref<HTMLAnchorElement>}
        data-ui="button"
        data-type={type}
        data-danger={danger || undefined}
        data-icon-only={onlyIcon || undefined}
        data-size={size}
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
        data-icon-only={onlyIcon || undefined}
        data-size={size}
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

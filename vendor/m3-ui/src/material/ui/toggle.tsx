import { Toggle as TogglePrimitive } from "@base-ui/react/toggle"
import { type VariantProps } from "../lib/cva.js"

import { cn } from "../lib/utils.js"
import { toggleVariants } from "./toggle-variants.js"

function Toggle({
  className,
  variant = "default",
  size = "default",
  shape = "round",
  ...props
}: TogglePrimitive.Props & VariantProps<typeof toggleVariants>) {
  return (
    <TogglePrimitive
      data-slot="toggle"
      data-shape={shape}
      className={cn(toggleVariants({ variant, size, shape, className }))}
      {...props}
    />
  )
}

export { Toggle, toggleVariants }

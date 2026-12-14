import { createContext } from "react"
import type { VariantProps } from "../lib/cva.js"

import type { buttonVariants } from "./button-variants.js"

type ButtonGroupButtonDefaults = Pick<
  VariantProps<typeof buttonVariants>,
  "shape" | "size" | "variant"
>

const ButtonGroupContext = createContext<ButtonGroupButtonDefaults>({})

export { ButtonGroupContext }
export type { ButtonGroupButtonDefaults }

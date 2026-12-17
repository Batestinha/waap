import * as React from "react";


/** Descendants inherit form or scope disability unless explicitly overridden. */
export const DisabledContext = React.createContext<boolean>(false);


export function useFormItemControl<T extends { disabled?: boolean | undefined }>(
  props: T & { valuePropName?: string | undefined },
): Omit<T, "valuePropName"> & { "aria-invalid"?: boolean | "true" | "false" | "grammar" | "spelling" | undefined } {
  const inherited = React.useContext(DisabledContext);
  const { valuePropName: _ignored, ...rest } = props;
  const disabled = props.disabled ?? (inherited || undefined);
  return { ...(rest as Omit<T, "valuePropName">), disabled } as Omit<T, "valuePropName"> & { "aria-invalid"?: boolean | undefined };
}

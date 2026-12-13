import * as React from "react";

/** Set by <Form disabled> and ConfigProvider componentDisabled: every kit control inside is disabled. */
export const DisabledContext = React.createContext<boolean>(false);

/**
 * Kit controls pass their props through here. Form.Item already injects value and onChange by cloning its child
 * (as antd does), so this only adds the inherited disabled state and drops Form.Item's helper props.
 */
export function useFormItemControl<T extends { disabled?: boolean | undefined }>(
  props: T & { valuePropName?: string | undefined },
): Omit<T, "valuePropName"> & { "aria-invalid"?: boolean | "true" | "false" | "grammar" | "spelling" | undefined } {
  const inherited = React.useContext(DisabledContext);
  const { valuePropName: _ignored, ...rest } = props;
  const disabled = props.disabled ?? (inherited || undefined);
  return { ...(rest as Omit<T, "valuePropName">), disabled } as Omit<T, "valuePropName"> & { "aria-invalid"?: boolean | undefined };
}

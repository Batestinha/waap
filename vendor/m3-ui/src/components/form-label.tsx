import * as React from "react";
import type { FloatingLabel } from "./form-context.js";

/** The label inside an outlined field; it rests on the text line and floats into the outline's notch. */
export function OutlinedFieldLabel({ label }: { label: FloatingLabel }) {
  return (
    <label data-ui="form-item-label" htmlFor={label.htmlFor} className="ui-field-label">
      {label.label}
      {label.required ? <span aria-hidden className="ms-0.5 text-error">*</span> : null}
    </label>
  );
}

import type { SubmitAs } from "./types.js";

export const SUBMIT_AS_VALUES: readonly SubmitAs[] = ["auto", "approve", "comment"];

/** Parses the `submit-as` action input; empty falls back to "auto", invalid values fail fast. */
export function parseSubmitAs(value: string, name = "submit-as"): SubmitAs {
  const normalized = (value || "auto").trim().toLowerCase();
  if (!SUBMIT_AS_VALUES.includes(normalized as SubmitAs)) {
    throw new Error(
      `Invalid value for ${name}: "${value}". Must be one of: ${SUBMIT_AS_VALUES.join(", ")}.`,
    );
  }
  return normalized as SubmitAs;
}

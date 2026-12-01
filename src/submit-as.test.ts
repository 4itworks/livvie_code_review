import { describe, it, expect } from "vitest";
import { parseSubmitAs } from "./submit-as.js";

describe("parseSubmitAs", () => {
  it("defaults to auto when empty", () => {
    expect(parseSubmitAs("")).toBe("auto");
  });

  it.each(["auto", "approve", "comment"])("accepts %s", (v) => {
    expect(parseSubmitAs(v)).toBe(v);
  });

  it("is case- and whitespace-insensitive", () => {
    expect(parseSubmitAs("  COMMENT ")).toBe("comment");
  });

  it("rejects invalid values with a clear error", () => {
    expect(() => parseSubmitAs("merge")).toThrow(/Invalid value for submit-as: "merge"/);
  });
});

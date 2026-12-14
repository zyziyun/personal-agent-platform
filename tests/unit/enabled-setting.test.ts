import { describe, expect, it } from "vitest";
import { parseEnabledSetting } from "../../src/common/enabledSetting.js";

describe("parseEnabledSetting", () => {
  it("reads the on and off spellings in any case", () => {
    for (const on of ["1", "true", "YES", " on "]) expect(parseEnabledSetting(on)).toBe("on");
    for (const off of ["0", "False", "no", "OFF"]) expect(parseEnabledSetting(off)).toBe("off");
  });

  it("treats empty, missing and unknown input as auto", () => {
    for (const raw of ["", "   ", "auto", "enable", null, undefined]) expect(parseEnabledSetting(raw)).toBe("auto");
  });
});

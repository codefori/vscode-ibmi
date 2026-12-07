import { describe, expect, it } from "vitest";
import { Tools } from "../../Tools";

describe("directional intermediate CCSID conversion", () => {
  for (const read of [false, true]) for (const save of [false, true]) {
    it(`keeps reading=${read} independent of saving=${save}`, () => {
      const config = {
        ccsidConversionEnabled: true,
        ccsidConversionReadEnabled: read,
        ccsidConversionSaveEnabled: save,
        ccsidConvertFrom: "424",
        ccsidConvertTo: "62211",
      };
      for (const direction of ["read", "save"] as const) {
        const enabled = direction === "read" ? read : save;
        expect(Tools.determineCcsidConversion(424, config, direction)).toEqual({
          requiresConversion: enabled, targetCcsid: enabled ? 62211 : 0,
        });
        expect(Tools.determineCcsidConversion(273, config, direction).requiresConversion).toBe(false);
        expect(Tools.determineCcsidConversion(424, { ...config, ccsidConvertTo: "" }, direction).requiresConversion).toBe(false);
      }
    });
  }

  it.each([false, true])("inherits the old choice (%s) only when a directional choice is absent", enabled => {
    const config = { ccsidConversionEnabled: enabled, ccsidConvertFrom: "424", ccsidConvertTo: "62211" };
    for (const direction of ["read", "save"] as const) {
      expect(Tools.determineCcsidConversion(424, config, direction).requiresConversion).toBe(enabled);
    }
    expect(Tools.determineCcsidConversion(424, { ...config, ccsidConversionReadEnabled: !enabled }, "read").requiresConversion).toBe(!enabled);
    expect(Tools.determineCcsidConversion(424, { ...config, ccsidConversionSaveEnabled: !enabled }, "save").requiresConversion).toBe(!enabled);
  });
});

import { describe, expect, it, vi } from "vitest";
import type IBMi from "../../IBMi";

vi.mock("../../IBMi", () => ({ default: {} }));
vi.mock("fs", () => ({ default: {
  readFile: vi.fn(),
  writeFile: vi.fn((_path, _content, _encoding, callback) => callback(null)),
} }));
vi.mock("tmp", () => ({ default: {
  file: vi.fn(callback => callback(null, "/virtual/member-save")),
} }));

import IBMiContent from "../../IBMiContent";

describe("stream-file member save encoding", () => {
  it.each([
    { special: true, enabled: true, actualCcsid: 424, target: "62211", expectedCcsid: 62211 },
    { special: false, enabled: true, actualCcsid: 424, target: "62211", expectedCcsid: 62211 },
    { special: true, enabled: false, actualCcsid: 424, target: "62211", expectedCcsid: 1208 },
    { special: false, enabled: false, actualCcsid: 424, target: "62211", expectedCcsid: 1208 },
    { special: true, enabled: true, actualCcsid: 273, target: "62211", expectedCcsid: 1208 },
    { special: true, enabled: true, actualCcsid: 424, target: "", expectedCcsid: 1208 },
  ])("keeps file encoding and copy interpretation consistent: %o", async ({ special, enabled, actualCcsid, target, expectedCcsid }) => {
    const runCL = vi.fn(async (_commands: string[]) => ({ success: true, findMessage: () => undefined }));
    const config = {
      sourceFileCCSID: "*FILE", homeDirectory: "/home/test",
      ccsidConversionReadEnabled: !enabled,
      ccsidConversionSaveEnabled: enabled,
      ccsidConvertFrom: "424", ccsidConvertTo: target,
    };
    const connection = {
      upperCaseName: (name: string) => name,
      getConfig: () => config,
      getLibraryIAsp: vi.fn(async () => undefined),
      getFileCcsid: vi.fn(async () => actualCcsid),
      getTempRemote: () => "/home/test/member-save",
      client: { putFile: vi.fn(async () => {}) },
      sendCommand: vi.fn(async () => ({ code: 0 })),
      dangerousVariants: true, variantChars: { local: "é@$" },
      runCL, clearTempRemote: vi.fn(async () => {}),
    } as unknown as IBMi;

    expect(await new IBMiContent(connection).uploadMemberContent(special ? "LIBé" : "LIB", "SRC", "TEST", "שלום 123")).toBe(true);
    const commands = runCL.mock.calls[0][0];
    const copy = commands.find(command => command.startsWith("QSYS/CPYFRMSTMF"));
    expect(copy).toContain(`STMFCCSID(${expectedCcsid}) DBFCCSID(*FILE)`);
    expect(copy).toContain(special ? "QTEMP.LIB/QTEMPSRC.FILE/TEMPMEMBER.MBR" : "LIB.LIB/SRC.FILE/TEST.MBR");
    const conversion = commands.find(command => command.startsWith("QSYS/CPY "));
    if (expectedCcsid === 1208) expect(conversion).toBeUndefined();
    else {
      expect(conversion).toContain(`TOCCSID(${expectedCcsid})`);
      expect(commands.indexOf(conversion!)).toBeLessThan(commands.indexOf(copy!));
    }
    expect(connection.clearTempRemote).toHaveBeenCalledOnce();
  });
});

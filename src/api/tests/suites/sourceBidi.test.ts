import { beforeEach, describe, expect, it, vi } from "vitest";
import type IBMi from "../../IBMi";
import type { ConnectionConfig, BidiStringType } from "../../configuration/config/types";
import type { SourceDateHandler } from "../../../filesystems/qsys/sourceDateHandler";

const state = vi.hoisted(() => ({ connection: undefined as IBMi | undefined }));
vi.mock("vscode", () => ({ default: { window: {}, workspace: { textDocuments: [] } } }));
vi.mock("../../IBMi", () => ({ default: { CCSID_NOCONVERSION: 65535 } }));
vi.mock("../../../instantiate", () => ({ instance: { getConnection: () => state.connection } }));
vi.mock("../../../filesystems/qsys/sourceDateHandler", () => ({ getAliasName: (uri: { toString(): string }) => uri.toString() }));

import { getSourceBidiOptions, withSourceBidiSQL } from "../../../filesystems/qsys/sourceBidi";
import { ExtendedIBMiContent } from "../../../filesystems/qsys/extendedContent";
import { restoreSourceMbrToHost, saveSourceMbrToHost } from "../../../filesystems/qsys/sourceMemberSave";

const uri = { path: "/LIB/SRC/TEST.RPGLE", toString: () => "member:/LIB/SRC/TEST.RPGLE" } as any;
const body = "שלום 123; العربية 456";
function setup(enabled = true) {
  const config = {
    sourceBidiEnabled: enabled,
    sourceBidiStringType: "5",
    sourceBidiImplicitReordering: true,
    sourceBidiNumericOrdering: false,
    ccsidConversionEnabled: false,
    sourceMemberSaveArchiveEnabled: false,
  } as ConnectionConfig;
  const job = { close: vi.fn(async () => {}) };
  const newJob = vi.fn(async () => job);
  const content = { overDBFile: vi.fn(async () => "OVRTEST"), deleteOVRDBFile: vi.fn(async () => {}) };
  const runSQL = vi.fn(async (sql: string, _options?: unknown, _job?: unknown): Promise<any[]> => {
    if (/^(select CCSID, LENGTH|SELECT LENGTH)/.test(sql)) return [{ CCSID: 424, LENGTH: 120 }];
    if (sql.startsWith("select case when")) return [{ SRCDAT: 261205, SRCSEQ: 1, SRCDTA: body }];
    if (sql.startsWith("Select count(*)")) return [{ C: 1 }];
    return [];
  });
  const connection = {
    currentConnectionName: "bidi-test",
    getConfig: () => config,
    getComponent: vi.fn(async () => ({ newJob })),
    getCurrentASP: vi.fn(() => undefined as string | undefined),
    getContent: () => content,
    getCcsid: () => 273,
    parserMemberPath: () => ({ library: "LIB", file: "SRC", name: "TEST" }),
    appendOutput: vi.fn(), runSQL,
  } as unknown as IBMi;
  const handler = {
    baseSource: new Map([[uri.toString(), body]]),
    baseDates: new Map([[uri.toString(), ["261205"]]]),
    baseSequences: new Map(), recordLengths: new Map([[uri.toString(), 120]]),
    calcNewSourceDates: () => ["261205"],
  } as unknown as SourceDateHandler;
  state.connection = connection;
  return { config, job, newJob, connection, content, runSQL, handler };
}

beforeEach(() => { state.connection = undefined; });

describe("JDBC BiDi option mapping", () => {
  it("supplies no overrides when disabled", () => {
    const { config } = setup(false);
    expect(getSourceBidiOptions(config)).toBeUndefined();
  });
  it.each(["4", "5", "6", "7", "8", "9", "10", "11"] as BidiStringType[])("passes string type %s and independent checkbox values", type => {
    const { config } = setup();
    config.sourceBidiStringType = type;
    for (const implicit of [false, true]) for (const numeric of [false, true]) {
      config.sourceBidiImplicitReordering = implicit;
      config.sourceBidiNumericOrdering = numeric;
      expect(getSourceBidiOptions(config)).toEqual({
        "bidi string type": type,
        "bidi implicit reordering": implicit,
        "bidi numeric ordering": numeric,
      });
    }
  });
});

describe("source JDBC job lifecycle", () => {
  it("uses the existing SQL job when disabled", async () => {
    const { connection, runSQL, newJob } = setup(false);
    await withSourceBidiSQL(connection, session => session.runSQL("select 1 from SYSIBM.SYSDUMMY1"));
    expect(runSQL).toHaveBeenCalledWith("select 1 from SYSIBM.SYSDUMMY1");
    expect(newJob).not.toHaveBeenCalled();
  });
  it("uses fresh settings on each operation and keeps the active ASP", async () => {
    const { config, connection, runSQL, job, newJob } = setup();
    vi.mocked(connection.getCurrentASP).mockReturnValue("IASP1");
    await withSourceBidiSQL(connection, session => session.runSQL("select 1"));
    config.sourceBidiStringType = "11";
    await withSourceBidiSQL(connection, session => session.runSQL("select 2"));
    expect(newJob.mock.calls[0]).toEqual([connection, { jdbc: { "bidi string type": "5", "bidi implicit reordering": true, "bidi numeric ordering": false } }]);
    expect(newJob.mock.calls[1]).toEqual([connection, { jdbc: { "bidi string type": "11", "bidi implicit reordering": true, "bidi numeric ordering": false } }]);
    expect(runSQL.mock.calls.map(call => call[0])).toEqual(["connect to IASP1", "select 1", "connect to IASP1", "select 2"]);
    expect(runSQL.mock.calls.every(call => call[2] === job)).toBe(true);
    expect(job.close).toHaveBeenCalledTimes(2);
  });
  it("closes the source job when an operation fails", async () => {
    const { connection, job } = setup();
    await expect(withSourceBidiSQL(connection, async () => { throw new Error("read failed"); })).rejects.toThrow("read failed");
    expect(job.close).toHaveBeenCalledOnce();
  });
  it("closes the source job if selecting the ASP fails", async () => {
    const { connection, runSQL, job } = setup();
    vi.mocked(connection.getCurrentASP).mockReturnValue("IASP1");
    runSQL.mockRejectedValueOnce(new Error("ASP unavailable"));
    const operation = vi.fn();
    await expect(withSourceBidiSQL(connection, operation)).rejects.toThrow("ASP unavailable");
    expect(operation).not.toHaveBeenCalled();
    expect(job.close).toHaveBeenCalledOnce();
  });
});

describe.each([false, true])("source operations with JDBC BiDi enabled=%s", enabled => {
  it("reads source text, dates, and sequences in the appropriate job", async () => {
    const { connection, content, runSQL, handler, newJob, job } = setup(enabled);
    const result = await new ExtendedIBMiContent(handler).downloadMemberContentWithDates(uri);
    expect(result).toBe(body);
    expect(handler.baseDates.get(uri.toString())).toEqual(["261205"]);
    expect(handler.baseSequences.get(uri.toString())).toEqual([1]);
    if (enabled) {
      expect(newJob).toHaveBeenCalledOnce();
      expect(content.overDBFile).not.toHaveBeenCalled();
      expect(runSQL.mock.calls[0][0]).toMatch(/^create alias QTEMP\./);
      expect(runSQL.mock.calls.at(-1)?.[0]).toMatch(/^drop alias QTEMP\./);
      expect(runSQL.mock.calls.every(call => call[2] === job)).toBe(true);
      expect(job.close).toHaveBeenCalledOnce();
    } else {
      expect(newJob).not.toHaveBeenCalled();
      expect(content.overDBFile).toHaveBeenCalledWith("LIB", "SRC", "TEST");
      expect(content.deleteOVRDBFile).toHaveBeenCalledWith("OVRTEST");
      expect(runSQL.mock.calls.every(call => call[2] === undefined)).toBe(true);
    }
    expect(connection.getConfig().ccsidConversionEnabled).toBe(false);
  });
  it.each(["save", "restore"])("keeps staging, backup, verification, and cleanup together during %s", async action => {
    const { connection, runSQL, handler, newJob, job } = setup(enabled);
    if (action === "save") {
      await saveSourceMbrToHost({ connection, uri, body, sourceDateHandler: handler, ensureBaseSourceLoaded: vi.fn() });
    } else {
      await restoreSourceMbrToHost({ connection, uri, body, sourceDates: ["261205"] });
    }
    const insert = runSQL.mock.calls.find(call => call[0].startsWith("insert into"));
    expect(insert?.[1]).toEqual({ bindings: [[1, 261205, body]] });
    const writes = runSQL.mock.calls.filter(call => !call[0].startsWith("SELECT LENGTH"));
    expect(writes.every(call => call[2] === (enabled ? job : undefined))).toBe(true);
    expect(writes.at(-3)?.[0]).toMatch(/^Drop alias/);
    expect(writes.at(-2)?.[0]).toMatch(/^Drop table/);
    expect(writes.at(-1)?.[0]).toMatch(/^Drop table/);
    expect(newJob).toHaveBeenCalledTimes(enabled ? 1 : 0);
    expect(job.close).toHaveBeenCalledTimes(enabled ? 1 : 0);
  });
});

it("drops the source alias and closes its job when reading fails", async () => {
  const { connection, runSQL, job, handler } = setup();
  runSQL.mockImplementation(async sql => {
    if (sql.startsWith("select case when")) throw new Error("read failed");
    return [{ CCSID: 424, LENGTH: 120 }];
  });
  await expect(new ExtendedIBMiContent(handler).downloadMemberContentWithDates(uri)).rejects.toThrow("read failed");
  expect(runSQL.mock.calls.at(-1)?.[0]).toMatch(/^drop alias/);
  expect(job.close).toHaveBeenCalledOnce();
  expect(connection.getCcsid()).toBe(273);
});

it("keeps backup restoration and cleanup in the BiDi job after a write fails", async () => {
  const { connection, runSQL, job } = setup();
  runSQL.mockImplementation(async sql => {
    if (sql.includes("Substr(SRCDTA")) throw new Error("write failed");
    if (sql.startsWith("SELECT LENGTH")) return [{ LENGTH: 120 }];
    if (sql.startsWith("Select count(*)")) return [{ C: 1 }];
    return [];
  });
  await expect(restoreSourceMbrToHost({ connection, uri, body, sourceDates: ["261205"] })).rejects.toThrow("write failed");
  expect(runSQL.mock.calls.some(call => call[0].includes("From QTEMP.C4I_BACKUP"))).toBe(true);
  expect(runSQL.mock.calls.filter(call => !call[0].startsWith("SELECT LENGTH")).every(call => call[2] === job)).toBe(true);
  expect(job.close).toHaveBeenCalledOnce();
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import type IBMi from "../../IBMi";
import type { ConnectionConfig, BidiStringType } from "../../configuration/config/types";
import type { SourceDateHandler } from "../../../filesystems/qsys/sourceDateHandler";

const state = vi.hoisted(() => ({ connection: undefined as IBMi | undefined }));
vi.mock("vscode", () => ({ default: { window: {}, workspace: { textDocuments: [] }, l10n: { t: (message: string, ...args: unknown[]) => message.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)])) } } }));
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
    enableSourceDates: true,
    sourceBidiEnabled: enabled,
    sourceBidiStringType: "5",
    sourceBidiImplicitReordering: true,
    sourceBidiNumericOrdering: false,
    archiveRestoreBidiEnabled: enabled,
    archiveRestoreBidiStringType: "5",
    archiveRestoreBidiImplicitReordering: true,
    archiveRestoreBidiNumericOrdering: false,
    ccsidConversionEnabled: false,
    sourceMemberSaveArchiveEnabled: false,
  } as ConnectionConfig;
  const job = { close: vi.fn(async () => {}) };
  const newJob = vi.fn(async () => job);
  const content = { overDBFile: vi.fn(async () => "OVRTEST"), deleteOVRDBFile: vi.fn(async () => {}) };
  const runSQL = vi.fn(async (sql: string, _options?: unknown, _job?: unknown): Promise<any[]> => {
    if (/^(select CCSID|SELECT LENGTH)/.test(sql)) return [{ CCSID: 424, LENGTH: 120 }];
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

describe("separate source and archive restore JDBC options", () => {
  for (const dates of [false, true]) for (const source of [false, true]) for (const restore of [false, true]) {
    it(`keeps dates=${dates}, source=${source}, restore=${restore} independent`, async () => {
      const { config, connection, runSQL, newJob, job } = setup();
      Object.assign(config, {
        enableSourceDates: dates, sourceBidiEnabled: source,
        archiveRestoreBidiEnabled: restore, archiveRestoreBidiStringType: "11",
        archiveRestoreBidiImplicitReordering: false, archiveRestoreBidiNumericOrdering: true,
      });
      await withSourceBidiSQL(connection, session => session.runSQL("select source"));
      expect(runSQL.mock.calls[0][2]).toBe(dates && source ? job : undefined);
      expect(newJob).toHaveBeenCalledTimes(dates && source ? 1 : 0);
      runSQL.mockClear(); newJob.mockClear(); job.close.mockClear();
      await restoreSourceMbrToHost({ connection, uri, body, sourceDates: ["261205"] });
      const insert = runSQL.mock.calls.find(([sql]) => sql.startsWith("insert into"));
      expect(insert?.[2]).toBe(restore ? job : undefined);
      expect(insert?.[1]).toEqual({ bindings: [[1, 261205, body]] });
      expect(newJob).toHaveBeenCalledTimes(restore ? 1 : 0);
      expect(job.close).toHaveBeenCalledTimes(restore ? 1 : 0);
      if (restore) expect(newJob).toHaveBeenCalledWith(connection, { jdbc: {
        "bidi string type": "11", "bidi implicit reordering": false, "bidi numeric ordering": true,
      } });
    });
  }

  it.each(["4", "5", "6", "7", "8", "9", "10", "11"] as BidiStringType[])("maps restore string type %s independently", type => {
    const { config } = setup(false);
    config.enableSourceDates = false;
    config.archiveRestoreBidiEnabled = true;
    config.archiveRestoreBidiStringType = type;
    for (const implicit of [false, true]) for (const numeric of [false, true]) {
      config.archiveRestoreBidiImplicitReordering = implicit;
      config.archiveRestoreBidiNumericOrdering = numeric;
      expect(getSourceBidiOptions(config, "restore")).toEqual({
        "bidi string type": type, "bidi implicit reordering": implicit, "bidi numeric ordering": numeric,
      });
      expect(getSourceBidiOptions(config)).toBeUndefined();
    }
  });
});

describe.each([false, true])("intermediate conversion for dated reads, JDBC BiDi=%s", bidi => {
  it.each([
    { read: true, save: false, source: "424", target: "62211", cast: true },
    { read: false, save: true, source: "424", target: "62211", cast: false },
    { read: true, save: true, source: "273", target: "62211", cast: false },
    { read: true, save: false, source: "424", target: "", cast: false },
  ])("uses only the read choice and matching CCSIDs: %o", async ({ read, save, source, target, cast }) => {
    const { config, handler, runSQL } = setup(bidi);
    Object.assign(config, {
      ccsidConversionEnabled: !read,
      ccsidConversionReadEnabled: read,
      ccsidConversionSaveEnabled: save,
      ccsidConvertFrom: source,
      ccsidConvertTo: target,
    });
    expect(await new ExtendedIBMiContent(handler).downloadMemberContentWithDates(uri)).toBe(body);
    const select = runSQL.mock.calls.find(([sql]) => sql.startsWith("select case when"))?.[0];
    expect(select).toContain(cast && !bidi
      ? "translate(cast(srcdta as varchar(120) ccsid 62211), ' ', x'00') as srcdta"
      : "translate(srcdta, ' ', x'00') as srcdta");
    expect(handler.baseDates.get(uri.toString())).toEqual(["261205"]);
    expect(handler.baseSequences.get(uri.toString())).toEqual([1]);
  });

  it("preserves the existing CCSID 65535 fallback", async () => {
    const { config, handler, runSQL } = setup(bidi);
    Object.assign(config, { ccsidConversionReadEnabled: true, ccsidConvertFrom: "424", ccsidConvertTo: "62211" });
    runSQL.mockImplementation(async sql => {
      if (sql.startsWith("select CCSID, LENGTH")) return [{ CCSID: 65535, LENGTH: 120 }];
      if (sql.startsWith("select case when")) return [{ SRCDAT: 261205, SRCSEQ: 1, SRCDTA: body }];
      return [];
    });
    await new ExtendedIBMiContent(handler).downloadMemberContentWithDates(uri);
    expect(runSQL.mock.calls.find(([sql]) => sql.startsWith("select case when"))?.[0])
      .toContain("cast(srcdta as varchar(120) CCSID 273)");
  });
});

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
    if (sql.startsWith("select CCSID from")) return [{ CCSID: 424 }];
    if (sql.startsWith("Select count(*)")) return [{ C: 1 }];
    return [];
  });
  await expect(restoreSourceMbrToHost({ connection, uri, body, sourceDates: ["261205"] })).rejects.toThrow("write failed");
  expect(runSQL.mock.calls.some(call => call[0].includes("From QTEMP.C4I_BACKUP"))).toBe(true);
  expect(runSQL.mock.calls.filter(call => !call[0].startsWith("SELECT LENGTH")).every(call => call[2] === job)).toBe(true);
  expect(job.close).toHaveBeenCalledOnce();
});

it("fails before staging if the JDBC parameter CCSID cannot be determined", async () => {
  const { connection, runSQL, job } = setup();
  runSQL.mockImplementation(async sql => sql.startsWith("SELECT LENGTH") ? [{ LENGTH: 120 }] : []);
  await expect(restoreSourceMbrToHost({ connection, uri, body, sourceDates: ["261207"] }))
    .rejects.toThrow("Cannot determine SRCDTA CCSID");
  expect(runSQL.mock.calls.some(([sql]) => /^(CREATE|Delete|insert into)/i.test(sql))).toBe(false);
  expect(job.close).toHaveBeenCalledOnce();
});


describe("experimental word break job", () => {
  function setupWordBreak() {
    const setupState = setup();
    const events: string[] = [];
    const putFile = vi.fn(async () => { events.push("upload"); });
    Object.assign(setupState.connection, {
      client: { putFile },
      withTempDirectory: async (operation: (directory: string) => Promise<unknown>) => {
        try { return await operation("/tmp/bidi-test"); }
        finally { events.push("remove temp"); }
      },
    });
    setupState.job.close.mockImplementation(async () => { events.push("close"); });
    return { ...setupState, events, putFile };
  }

  it("uploads the helper, forces a private SSH process and closes it before temporary cleanup", async () => {
    const { config, connection, newJob, job, events, putFile } = setupWordBreak();
    config.sourceBidiWordBreak = true;
    config.mapepireUseServer = true;
    const result = await withSourceBidiSQL(connection, async session => {
      events.push("read");
      await session.runSQL("select source");
      return "text";
    });
    expect(result).toBe("text");
    expect(putFile).toHaveBeenCalledWith(expect.stringMatching(/bidi-word-break-agent\.jar$/), "/tmp/bidi-test/bidi-word-break-agent.jar");
    expect(newJob).toHaveBeenCalledWith(connection, {
      jdbc: getSourceBidiOptions(config), forceSshSingle: true,
      jvmArgs: ["-javaagent:/tmp/bidi-test/bidi-word-break-agent.jar"],
    });
    expect(events).toEqual(["upload", "read", "close", "remove temp"]);
    expect(job.close).toHaveBeenCalledOnce();
  });

  it("does not start a job after a failed upload", async () => {
    const { config, connection, newJob, events, putFile } = setupWordBreak();
    config.sourceBidiWordBreak = true;
    putFile.mockRejectedValue(new Error("upload failed"));
    await expect(withSourceBidiSQL(connection, async () => {})).rejects.toThrow("upload failed");
    expect(newJob).not.toHaveBeenCalled();
    expect(events).toEqual(["remove temp"]);
  });

  it("removes the helper if starting the JVM fails", async () => {
    const { config, connection, newJob, events } = setupWordBreak();
    config.sourceBidiWordBreak = true;
    newJob.mockRejectedValue(new Error("agent startup failed"));
    await expect(withSourceBidiSQL(connection, async () => {})).rejects.toThrow("agent startup failed");
    expect(events).toEqual(["upload", "remove temp"]);
  });

  it("closes the job and removes the helper after an operation fails", async () => {
    const { config, connection, events } = setupWordBreak();
    config.sourceBidiWordBreak = true;
    await expect(withSourceBidiSQL(connection, async () => { throw new Error("save failed"); })).rejects.toThrow("save failed");
    expect(events).toEqual(["upload", "close", "remove temp"]);
  });

  it("uses independent archive restore choices, even with Source Dates off", async () => {
    const { config, connection, newJob, putFile } = setupWordBreak();
    config.enableSourceDates = false;
    config.sourceBidiWordBreak = true;
    config.archiveRestoreBidiWordBreak = false;
    await withSourceBidiSQL(connection, async () => {}, "restore");
    expect(putFile).not.toHaveBeenCalled();
    expect(newJob).toHaveBeenLastCalledWith(connection, { jdbc: getSourceBidiOptions(config, "restore") });
    config.archiveRestoreBidiWordBreak = true;
    config.sourceBidiWordBreak = false;
    await withSourceBidiSQL(connection, async () => {}, "restore");
    expect(putFile).toHaveBeenCalledOnce();
    expect(newJob).toHaveBeenLastCalledWith(connection, expect.objectContaining({ forceSshSingle: true }));
  });

  it("does not activate without the parent BiDi setting", async () => {
    const { config, connection, newJob, putFile } = setupWordBreak();
    config.sourceBidiEnabled = false;
    config.sourceBidiWordBreak = true;
    await withSourceBidiSQL(connection, async () => {});
    expect(putFile).not.toHaveBeenCalled();
    expect(newJob).not.toHaveBeenCalled();
  });
});

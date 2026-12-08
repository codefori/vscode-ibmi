import { describe, expect, it, vi } from "vitest";
import type IBMi from "../../IBMi";
import type { SourceDateHandler } from "../../../filesystems/qsys/sourceDateHandler";

vi.mock("vscode", () => ({
    default: { window: {}, workspace: { textDocuments: [] }, l10n: { t: (message: string, ...args: unknown[]) => message.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)])) } },
}));

import { restoreSourceMbrToHost, saveSourceMbrToHost } from "../../../filesystems/qsys/sourceMemberSave";

describe.each(["save", "restore"])("source member %s conversion", (operation) => {
    it.each([
        { label: "disabled", enabled: false, actualCcsid: 424, target: "62211", suffix: "" },
        { label: "matching", enabled: true, actualCcsid: 424, target: "62211", suffix: " CCSID 62211" },
        { label: "nonmatching", enabled: true, actualCcsid: 273, target: "62211", suffix: "" },
        { label: "unconfigured target", enabled: true, actualCcsid: 424, target: "", suffix: "" },
    ])("uses the expected text cast when conversion is $label", async ({ enabled, actualCcsid, target, suffix }) => {
        const body = "שלום 123";
        const uri = {
            path: "/JBIR1/JONSRC/TEST1.RPGLE",
            toString: () => "member:/JBIR1/JONSRC/TEST1.RPGLE",
        } as any;
        const runSQL = vi.fn(async (statement: string, _options?: unknown) => {
            if (statement.startsWith("select CCSID from")) return [{ CCSID: actualCcsid }];
            if (statement.startsWith("SELECT LENGTH FROM")) return [{ LENGTH: 120 }];
            if (statement.startsWith("Select count(*)")) return [{ C: 1 }];
            return [];
        });
        const connection = {
            currentConnectionName: "conversion-test",
            getConfig: () => ({
                ccsidConversionEnabled: !enabled,
                ccsidConversionReadEnabled: !enabled,
                ccsidConversionSaveEnabled: enabled,
                ccsidConvertFrom: "424",
                ccsidConvertTo: target,
                sourceMemberSaveArchiveEnabled: false,
            }),
            parserMemberPath: () => ({ library: "JBIR1", file: "JONSRC", name: "TEST1" }),
            appendOutput: vi.fn(),
            runSQL,
        } as unknown as IBMi;

        if (operation === "restore") {
            await restoreSourceMbrToHost({ connection, uri, body, sourceDates: ["261204"] });
        } else {
            const sourceDateHandler = {
                baseSource: new Map([[uri.toString(), body]]),
                baseDates: new Map([[uri.toString(), ["261204"]]]),
                baseSequences: new Map(),
                recordLengths: new Map([[uri.toString(), 120]]),
                calcNewSourceDates: () => ["261204"],
            } as unknown as SourceDateHandler;
            await saveSourceMbrToHost({
                connection, uri, body, sourceDateHandler,
                ensureBaseSourceLoaded: vi.fn(),
            });
        }

        const insert = runSQL.mock.calls.find(([sql]) => sql.startsWith("insert into"));
        expect(insert?.[0]).toContain(`cast(? as varchar(120)${suffix})`);
        expect(insert?.[1]).toEqual({ bindings: [[1, 261204, body]] });
        expect(runSQL.mock.calls.some(([sql]) => sql.startsWith("select CCSID from"))).toBe(enabled);
    });
});

describe.each(["save", "restore"])("JDBC conversion during %s", operation => {
    for (const enabled of [false, true]) for (const intermediate of [false, true]) {
        it.each([424, 420, 273])(`keeps the column CCSID with JDBC=${enabled}, intermediate=${intermediate}, CCSID=%s`, async actualCcsid => {
            const body = "// Brackets: ABC [שלום 123] {עולם 456} DEF";
            const uri = { path: "/LIB/SRC/TEST.TXT", toString: () => "member:/LIB/SRC/TEST.TXT" } as any;
            const job = { close: vi.fn(async () => {}) };
            const newJob = vi.fn(async () => job);
            const runSQL = vi.fn(async (sql: string, _options?: unknown, _job?: unknown) => {
                if (sql.startsWith("select CCSID from")) return [{ CCSID: actualCcsid }];
                if (sql.startsWith("SELECT LENGTH")) return [{ LENGTH: 120 }];
                if (sql.startsWith("Select count(*)")) return [{ C: 1 }];
                return [];
            });
            const config = {
                enableSourceDates: operation === "save",
                sourceBidiEnabled: operation === "save" ? enabled : !enabled,
                sourceBidiStringType: "5", sourceBidiImplicitReordering: true, sourceBidiNumericOrdering: true,
                archiveRestoreBidiEnabled: operation === "restore" ? enabled : !enabled,
                archiveRestoreBidiStringType: "5", archiveRestoreBidiImplicitReordering: true, archiveRestoreBidiNumericOrdering: true,
                ccsidConversionReadEnabled: !intermediate, ccsidConversionSaveEnabled: intermediate,
                ccsidConvertFrom: String(actualCcsid), ccsidConvertTo: "62211",
                sourceMemberSaveArchiveEnabled: false,
            };
            const connection = {
                currentConnectionName: "jdbc-conversion-test", getConfig: () => config,
                parserMemberPath: () => ({ library: "LIB", file: "SRC", name: "TEST" }),
                getComponent: async () => ({ newJob }), getCurrentASP: () => undefined,
                appendOutput: vi.fn(), runSQL,
            } as unknown as IBMi;
            if (operation === "restore") {
                await restoreSourceMbrToHost({ connection, uri, body, sourceDates: ["261207"] });
            } else {
                const sourceDateHandler = {
                    baseSource: new Map([[uri.toString(), body]]), baseDates: new Map([[uri.toString(), ["261207"]]]),
                    baseSequences: new Map(), recordLengths: new Map([[uri.toString(), 120]]), calcNewSourceDates: () => ["261207"],
                } as unknown as SourceDateHandler;
                await saveSourceMbrToHost({ connection, uri, body, sourceDateHandler, ensureBaseSourceLoaded: vi.fn() });
            }
            const insert = runSQL.mock.calls.find(([sql]) => sql.startsWith("insert into"));
            const suffix = enabled ? ` CCSID ${actualCcsid}` : intermediate ? " CCSID 62211" : "";
            expect(insert?.[0]).toContain(`cast(? as varchar(120)${suffix})`);
            expect(insert?.[1]).toEqual({ bindings: [[1, 261207, body]] });
            expect(insert?.[2]).toBe(enabled ? job : undefined);
            const metadata = runSQL.mock.calls.find(([sql]) => sql.startsWith("select CCSID from"));
            expect(!!metadata).toBe(enabled || intermediate);
            if (metadata) expect(metadata[2]).toBe(enabled ? job : undefined);
            if (enabled) expect(newJob).toHaveBeenCalledWith(connection, { jdbc: {
                "bidi string type": "5", "bidi implicit reordering": true, "bidi numeric ordering": true,
            } });
            expect(job.close).toHaveBeenCalledTimes(enabled ? 1 : 0);
        });
    }
});

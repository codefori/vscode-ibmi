import { describe, expect, it, vi } from "vitest";
import type IBMi from "../../IBMi";
import type { SourceDateHandler } from "../../../filesystems/qsys/sourceDateHandler";

vi.mock("vscode", () => ({
    default: { window: {}, workspace: { textDocuments: [] } },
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

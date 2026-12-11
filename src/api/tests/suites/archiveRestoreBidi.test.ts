import { describe, expect, it } from "vitest";
import { ConnectionManager } from "../../configuration/config/ConnectionManager";
import type { ConnectionConfig } from "../../configuration/config/types";

describe("archive restore JDBC settings migration", () => {
  it.each([false, true])("inherits existing source choices once, including enabled=%s", async enabled => {
    const manager = new ConnectionManager();
    await manager.updateAll([{
      name: "migration", enableSourceDates: false,
      sourceBidiEnabled: enabled, sourceBidiStringType: "11",
      sourceBidiImplicitReordering: false, sourceBidiNumericOrdering: true, sourceBidiWordBreak: enabled,
    } as ConnectionConfig]);
    const config = await manager.load("migration");
    expect(config.archiveRestoreBidiEnabled).toBe(enabled);
    expect(config.archiveRestoreBidiStringType).toBe("11");
    expect(config.archiveRestoreBidiImplicitReordering).toBe(false);
    expect(config.archiveRestoreBidiNumericOrdering).toBe(true);
    expect(config.archiveRestoreBidiWordBreak).toBe(enabled);

    Object.assign(config, {
      sourceBidiEnabled: !enabled, sourceBidiStringType: "4",
      sourceBidiImplicitReordering: true, sourceBidiNumericOrdering: false, sourceBidiWordBreak: !enabled,
    });
    await manager.update(config);
    const reloaded = await manager.load("migration");
    expect(reloaded.archiveRestoreBidiEnabled).toBe(enabled);
    expect(reloaded.archiveRestoreBidiStringType).toBe("11");
    expect(reloaded.archiveRestoreBidiImplicitReordering).toBe(false);
    expect(reloaded.archiveRestoreBidiNumericOrdering).toBe(true);
    expect(reloaded.archiveRestoreBidiWordBreak).toBe(enabled);

    reloaded.archiveRestoreBidiStringType = "8";
    await manager.update(reloaded);
    expect((await manager.load("migration")).sourceBidiStringType).toBe("4");
  });

  it("keeps explicitly disabled restore choices despite enabled source choices", async () => {
    const manager = new ConnectionManager();
    await manager.updateAll([{
      name: "explicit", sourceBidiEnabled: true, sourceBidiStringType: "11",
      sourceBidiImplicitReordering: true, sourceBidiNumericOrdering: true,
      archiveRestoreBidiEnabled: false, archiveRestoreBidiStringType: "5",
      archiveRestoreBidiImplicitReordering: false, archiveRestoreBidiNumericOrdering: false,
    } as ConnectionConfig]);
    const config = await manager.load("explicit");
    expect(config.archiveRestoreBidiEnabled).toBe(false);
    expect(config.archiveRestoreBidiStringType).toBe("5");
    expect(config.archiveRestoreBidiImplicitReordering).toBe(false);
    expect(config.archiveRestoreBidiNumericOrdering).toBe(false);
  });
});


it("leaves experimental word break off for existing connections", async () => {
  const manager = new ConnectionManager();
  await manager.updateAll([{ name: "existing" } as ConnectionConfig]);
  const config = await manager.load("existing");
  expect(config.sourceBidiWordBreak).toBe(false);
  expect(config.archiveRestoreBidiWordBreak).toBe(false);
});

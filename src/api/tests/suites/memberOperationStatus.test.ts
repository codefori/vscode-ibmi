import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  item: { text: "", tooltip: undefined as string | undefined, show: vi.fn(), hide: vi.fn(), dispose: vi.fn() },
  download: vi.fn(), upload: vi.fn(), downloadWithDates: vi.fn(), uploadWithDates: vi.fn(),
  reconnect: vi.fn(), connection: undefined as any,
}));
vi.mock("vscode", () => {
  const vscode = {
    window: { createStatusBarItem: vi.fn(() => api.item) },
    StatusBarAlignment: { Left: 1 },
    l10n: { t: (text: string, ...args: unknown[]) => text.replace(/\{(\d+)\}/g, (_match, index) => String(args[Number(index)])) },
    EventEmitter: class { event = vi.fn(); dispose() {} },
    FileSystemError: Error,
  };
  return { default: vscode, ...vscode };
});
vi.mock("../../IBMi", () => ({ default: {} }));
vi.mock("../../components/objAttr", () => ({ ObjAttr: {} }));
vi.mock("../../../config/Configuration", () => ({ onCodeForIBMiConfigurationChange: () => ({ dispose() {} }) }));
vi.mock("../../../instantiate", () => ({ instance: {
  getConnection: () => api.connection,
  getStorage: () => ({ hasMessageBeenShown: () => true }),
  subscribe: vi.fn(),
} }));
vi.mock("../../../filesystems/qsys/FSUtils", () => ({ waitOnReconnect: api.reconnect }));
vi.mock("../../../filesystems/qsys/sourceDateHandler", () => ({
  SourceDateHandler: class { setEnabled = vi.fn(); },
  getAliasName: (uri: { toString(): string }) => uri.toString(),
}));
vi.mock("../../../filesystems/qsys/extendedContent", () => ({
  ExtendedIBMiContent: class { downloadMemberContentWithDates = api.downloadWithDates; uploadMemberContentWithDates = api.uploadWithDates; },
}));
vi.mock("../../../filesystems/qsys/sourceMemberSave", () => ({ consumeSourceMemberSaveAs: () => undefined, prepareNativeSaveAsSourceDates: vi.fn() }));

import { MemberOperationStatus } from "../../../filesystems/qsys/memberOperationStatus";
import { QSysFS } from "../../../filesystems/qsys/QSysFs";

const uri = { path: "/LIB/SRC/TEST.TXT", toString: () => "member:/LIB/SRC/TEST.TXT" } as any;
const disposables: { dispose(): void }[] = [];
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function status() {
  const value = new MemberOperationStatus();
  disposables.push(value);
  return value;
}
function provider() {
  api.connection = {
    getConfig: () => ({ readOnlyMode: false, enableSourceDates: false }),
    getContent: () => ({ downloadMemberContent: api.download, uploadMemberContent: api.upload }),
    parserMemberPath: () => ({ library: "LIB", file: "SRC", name: "TEST", extension: "TXT" }),
    getLibraryIAsp: vi.fn(async () => undefined),
  };
  const context = { subscriptions: [] as { dispose(): void }[] };
  const fs = new QSysFS(context as any);
  disposables.push(...context.subscriptions);
  return fs;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  api.item.text = "";
  api.item.tooltip = undefined;
  api.download.mockReset().mockResolvedValue("hello שלום");
  api.upload.mockReset().mockResolvedValue(undefined);
  api.downloadWithDates.mockReset().mockResolvedValue("hello שלום");
  api.uploadWithDates.mockReset().mockResolvedValue(undefined);
  api.reconnect.mockReset().mockResolvedValue(false);
  api.connection = undefined;
});
afterEach(() => {
  disposables.splice(0).forEach(disposable => disposable.dispose());
  vi.useRealTimers();
});

describe("member operation status", () => {
  it("runs operations and propagates errors while disabled without showing status", async () => {
    const indicator = status();
    indicator.setEnabled(false);
    const operation = vi.fn(async () => "result");
    expect(await indicator.run("load", uri, operation)).toBe("result");
    expect(operation).toHaveBeenCalledOnce();
    await expect(indicator.run("save", uri, async () => { throw new Error("write failed"); })).rejects.toThrow("write failed");
    expect(api.item.show).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("hides pending status when disabled and ignores its late completion after re-enabling", async () => {
    const indicator = status();
    const write = deferred<void>();
    const pending = indicator.run("save", uri, () => write.promise);
    indicator.setEnabled(false);
    expect(api.item.hide).toHaveBeenCalledOnce();
    indicator.setEnabled(true);
    await indicator.run("load", uri, async () => "text");
    expect(api.item.text).toContain("Loaded TEST.TXT");
    const shows = api.item.show.mock.calls.length;
    write.resolve();
    await pending;
    expect(api.item.show).toHaveBeenCalledTimes(shows);
    expect(api.item.text).toContain("Loaded TEST.TXT");
    indicator.setEnabled(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows saving until the write resolves, then briefly shows completion", async () => {
    const indicator = status();
    const write = deferred<void>();
    const pending = indicator.run("save", uri, () => write.promise);
    expect(api.item.text).toBe("$(sync~spin) IBM i: Saving TEST.TXT");
    await vi.advanceTimersByTimeAsync(8000);
    expect(api.item.hide).not.toHaveBeenCalled();
    write.resolve();
    await pending;
    expect(api.item.text).toBe("$(check) IBM i: Saved TEST.TXT");
    expect(api.item.tooltip).toContain("/LIB/SRC/TEST.TXT");
    await vi.advanceTimersByTimeAsync(3999);
    expect(api.item.hide).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(api.item.hide).toHaveBeenCalledOnce();
  });
  it("keeps failures visible and propagates the original error", async () => {
    const error = new Error("host write failed");
    await expect(status().run("save", uri, async () => { throw error; })).rejects.toBe(error);
    expect(api.item.text).toBe("$(error) IBM i: Save failed — TEST.TXT");
    await vi.advanceTimersByTimeAsync(8000);
    expect(api.item.hide).not.toHaveBeenCalled();
  });
  it("stays busy until all overlapping operations finish and prioritizes saves", async () => {
    const indicator = status();
    const write = deferred<void>(), read = deferred<string>();
    const save = indicator.run("save", uri, () => write.promise);
    const load = indicator.run("load", { path: "/LIB/SRC/OTHER.TXT" } as any, () => read.promise);
    expect(api.item.text).toBe("$(sync~spin) IBM i: Saving TEST.TXT (2 active)");
    expect(api.item.tooltip).toContain("OTHER.TXT");
    write.resolve();
    await save;
    expect(api.item.text).toBe("$(sync~spin) IBM i: Loading OTHER.TXT");
    await vi.advanceTimersByTimeAsync(8000);
    expect(api.item.hide).not.toHaveBeenCalled();
    read.resolve("text");
    expect(await load).toBe("text");
    expect(api.item.text).toBe("$(check) IBM i: Loaded OTHER.TXT");
  });
  it("cancels the previous completion timer when a new operation starts", async () => {
    const indicator = status();
    await indicator.run("save", uri, async () => {});
    await vi.advanceTimersByTimeAsync(3000);
    const read = deferred<string>();
    const pending = indicator.run("load", uri, () => read.promise);
    await vi.advanceTimersByTimeAsync(5000);
    expect(api.item.hide).not.toHaveBeenCalled();
    expect(api.item.text).toContain("Loading");
    read.resolve("text");
    await pending;
  });
  it("disposes timers and does not update the UI after disposal", async () => {
    const indicator = status();
    const read = deferred<string>();
    const pending = indicator.run("load", uri, () => read.promise);
    indicator.dispose();
    api.item.show.mockClear();
    read.resolve("text");
    await pending;
    expect(api.item.show).not.toHaveBeenCalled();
    expect(api.item.dispose).toHaveBeenCalledOnce();
    disposables.pop();
  });
});

describe("filesystem progress boundaries", () => {
  it("uses the current preference for reads and writes without restarting the provider", async () => {
    const fs = provider();
    const config = { ...api.connection.getConfig(), showMemberOperationStatus: false };
    api.connection.getConfig = () => config;
    expect(Buffer.from(await fs.readFile(uri)).toString("utf8")).toBe("hello שלום");
    await fs.writeFile(uri, Buffer.from("text"), { create: false, overwrite: true });
    expect(api.download).toHaveBeenCalledOnce();
    expect(api.upload).toHaveBeenCalledOnce();
    expect(api.item.show).not.toHaveBeenCalled();
    config.showMemberOperationStatus = true;
    await fs.readFile(uri);
    expect(api.item.text).toContain("Loaded TEST.TXT");
    await fs.writeFile(uri, Buffer.from("text"), { create: false, overwrite: true });
    expect(api.item.text).toContain("Saved TEST.TXT");
  });

  it("does not report loaded until member contents arrive", async () => {
    const fs = provider();
    const read = deferred<string>();
    api.download.mockReturnValue(read.promise);
    const pending = fs.readFile(uri);
    expect(api.item.text).toContain("Loading TEST.TXT");
    await vi.waitFor(() => expect(api.download).toHaveBeenCalledOnce());
    expect(api.item.text).not.toContain("Loaded");
    read.resolve("hello שלום");
    const data = await pending;
    expect(Buffer.from(data).toString()).toBe("hello שלום");
    expect(api.item.text).toContain("Loaded TEST.TXT");
  });
  it("keeps a Source Dates save busy until the complete upload resolves", async () => {
    const fs = provider();
    (fs as any).extendedMemberSupport = true;
    const write = deferred<void>();
    api.uploadWithDates.mockReturnValue(write.promise);
    const pending = fs.writeFile(uri, Buffer.from("text"), { create: false, overwrite: true });
    await vi.waitFor(() => expect(api.uploadWithDates).toHaveBeenCalledOnce());
    expect(api.item.text).toContain("Saving TEST.TXT");
    write.resolve();
    await pending;
    expect(api.item.text).toContain("Saved TEST.TXT");
  });
  it("reports a failed Source Dates save without claiming success", async () => {
    const fs = provider();
    (fs as any).extendedMemberSupport = true;
    api.uploadWithDates.mockRejectedValue(new Error("write failed"));
    await expect(fs.writeFile(uri, Buffer.from("text"), { create: false, overwrite: true })).rejects.toThrow("write failed");
    expect(api.item.text).toContain("Save failed");
    expect(api.item.text).not.toContain("Saved");
  });
  it("keeps the same load indicator active during an ASP retry", async () => {
    const fs = provider();
    const retry = deferred<string>();
    api.download.mockRejectedValueOnce(new Error("retry on ASP")).mockReturnValueOnce(retry.promise);
    vi.spyOn(fs, "stat").mockResolvedValue({ type: 1, ctime: 0, mtime: 0, size: 10 });
    const pending = fs.readFile(uri);
    await vi.waitFor(() => expect(api.download).toHaveBeenCalledTimes(2));
    expect(api.item.text).toBe("$(sync~spin) IBM i: Loading TEST.TXT");
    retry.resolve("text");
    await pending;
    expect(api.item.text).toBe("$(check) IBM i: Loaded TEST.TXT");
  });
  it("does not claim a member was loaded when reconnection was cancelled", async () => {
    const fs = provider();
    api.connection = undefined;
    expect(await fs.readFile(uri)).toHaveLength(0);
    expect(api.reconnect).toHaveBeenCalledOnce();
    expect(api.item.show).not.toHaveBeenCalled();
  });
});

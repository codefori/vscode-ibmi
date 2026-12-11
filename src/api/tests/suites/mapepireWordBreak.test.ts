import { describe, expect, it, vi } from "vitest";
import type IBMi from "../../IBMi";

const state = vi.hoisted(() => ({
  withConfig: vi.fn(), constructor: vi.fn(), connect: vi.fn(async () => {}), close: vi.fn(async () => {}),
}));
vi.mock("@ibm/mapepire-js", () => {
  class SQLJob {
    options = {};
    connect = state.connect;
    close = state.close;
    getUniqueId = () => "word-break-test";
    constructor(options: unknown) { state.constructor(options); }
    static withConfig(config: unknown, options: unknown) {
      state.withConfig(config, options);
      return new SQLJob(options);
    }
  }
  return { SQLJob, createNodeSSHConnection: () => ({ exec: "ssh" }), VERSION: "test", JAR_SHA256: "test" };
});
vi.mock("../../configuration/DebugConfiguration", () => ({ getJavaHome: () => undefined }));

import { Mapepire } from "../../components/mapepire";

describe("Mapepire word break process launch", () => {
  it.each([false, true])("forwards JVM arguments into SSH single with server configured=%s", async server => {
    vi.clearAllMocks();
    const connection = {
      client: {}, getConfig: () => ({ mapepireUseServer: server, mapepireJavaVersion: "default" }),
    } as unknown as IBMi;
    const component = new Mapepire("test");
    const jdbc = { "bidi string type": "5" } as const;
    const jvmArgs = ["-javaagent:/tmp/private helper/word-break.jar"];
    const job = await component.newJob(connection, { jdbc, jvmArgs, forceSshSingle: true });
    expect(state.withConfig).toHaveBeenCalledWith({
      transport: "ssh-single",
      sshSingle: { exec: "ssh", javaPath: undefined, jvmArgs, privateInstallDir: "" },
      sshSingleTechnique: "tcp",
    }, jdbc);
    expect(state.connect).toHaveBeenCalledWith(undefined, "test");
    await job.close();
    expect(state.close).toHaveBeenCalledOnce();
  });

  it("keeps the normal server route when the experimental helper is not requested", async () => {
    vi.clearAllMocks();
    const connection = {
      currentHost: "example", currentUser: "test", appendOutput: vi.fn(),
      getConfig: () => ({ mapepireUseServer: true, mapepireServerPort: 8076, mapepireAllowSelfCert: false }),
    } as unknown as IBMi;
    const component = new Mapepire("test", async () => "test-only");
    const job = await component.newJob(connection, { jdbc: {} });
    expect(state.withConfig).not.toHaveBeenCalled();
    expect(state.connect).toHaveBeenCalledWith({ host: "example", user: "test", password: "test-only", rejectUnauthorized: true, port: 8076 }, "test");
    await job.close();
  });
});

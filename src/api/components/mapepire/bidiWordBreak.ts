import path from "path";
import vscode from "vscode";
import type IBMi from "../../IBMi";

const AGENT_FILE = "bidi-word-break-agent.jar";

export async function withBidiWordBreak<T>(connection: IBMi, operation: (jvmArgs: string[]) => Promise<T>): Promise<T> {
  if (!connection.client) throw new Error(vscode.l10n.t("Word break requires an active IBM i SSH connection."));
  return connection.withTempDirectory(async directory => {
    const remoteAgent = path.posix.join(directory, AGENT_FILE);
    await connection.client!.putFile(path.join(__dirname, AGENT_FILE), remoteAgent);
    return operation([`-javaagent:${remoteAgent}`]);
  });
}

import vscode from "vscode";
import type { JDBCOptions } from "@ibm/mapepire-js";
import type IBMi from "../../api/IBMi";
import type { ConnectionConfig } from "../../api/configuration/config/types";
import type { Mapepire } from "../../api/components/mapepire";
import { withBidiWordBreak } from "../../api/components/mapepire/bidiWordBreak";

type SourceBidiConfig = Pick<ConnectionConfig,
  "enableSourceDates" | "sourceBidiEnabled" | "sourceBidiStringType" | "sourceBidiImplicitReordering" | "sourceBidiNumericOrdering" | "sourceBidiWordBreak" |
  "archiveRestoreBidiEnabled" | "archiveRestoreBidiStringType" | "archiveRestoreBidiImplicitReordering" | "archiveRestoreBidiNumericOrdering" | "archiveRestoreBidiWordBreak">;

export type SourceBidiPurpose = "source" | "restore";

export function getSourceBidiOptions(config: SourceBidiConfig, purpose: SourceBidiPurpose = "source"): JDBCOptions | undefined {
  if (purpose === "restore") {
    if (!(config.archiveRestoreBidiEnabled ?? config.sourceBidiEnabled)) return undefined;
    return {
      "bidi string type": config.archiveRestoreBidiStringType ?? config.sourceBidiStringType,
      "bidi implicit reordering": config.archiveRestoreBidiImplicitReordering ?? config.sourceBidiImplicitReordering,
      "bidi numeric ordering": config.archiveRestoreBidiNumericOrdering ?? config.sourceBidiNumericOrdering,
    };
  }
  if (!config.enableSourceDates || !config.sourceBidiEnabled) return undefined;

  return {
    "bidi string type": config.sourceBidiStringType,
    "bidi implicit reordering": config.sourceBidiImplicitReordering,
    "bidi numeric ordering": config.sourceBidiNumericOrdering,
  };
}

interface SourceSQLSession {
  runSQL: IBMi["runSQL"];
  usesBidi: boolean;
}

/** Keep all statements, including QTEMP objects, in one source operation's job. */
export async function withSourceBidiSQL<T>(connection: IBMi, operation: (session: SourceSQLSession) => Promise<T>, purpose: SourceBidiPurpose = "source"): Promise<T> {
  const jdbc = getSourceBidiOptions(connection.getConfig(), purpose);
  if (!jdbc) {
    return operation({ runSQL: connection.runSQL.bind(connection), usesBidi: false });
  }

  const mapepire = await connection.getComponent<Mapepire>(`mapepire`);
  if (!mapepire) throw new Error(vscode.l10n.t(`Mapepire component is not available for JDBC BiDi conversion.`));

  const runInJob = async (jvmArgs?: string[]) => {
    const job = await mapepire.newJob(connection, {
      jdbc,
      ...(jvmArgs ? { jvmArgs, forceSshSingle: true } : {}),
    });
    try {
      if (jvmArgs) connection.appendOutput(`[Source BiDi] Experimental word break enabled in a dedicated SSH Mapepire process.\n`);
      const runSQL: IBMi["runSQL"] = (statements, options) => connection.runSQL(statements, options, job);
      const asp = connection.getCurrentASP();
      if (asp) await runSQL(`connect to ${asp}`);
      return await operation({ runSQL, usesBidi: true });
    } finally {
      await job.close();
    }
  };

  const config = connection.getConfig();
  const wordBreak = purpose === "restore"
    ? config.archiveRestoreBidiWordBreak ?? config.sourceBidiWordBreak
    : config.sourceBidiWordBreak;
  return wordBreak ? withBidiWordBreak(connection, runInJob) : runInJob();
}

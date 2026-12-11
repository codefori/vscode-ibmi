import { CLCommandResult } from "@ibm/mapepire-js";
import fs from "fs";
import tmp from "tmp";
import util from "util";
import vscode from "vscode";
import IBMi from "../../api/IBMi";
import { Tools } from "../../api/Tools";
import { instance } from "../../instantiate";
import { getAliasName, SourceDateHandler } from "./sourceDateHandler";
import { saveSourceMbrToHost } from "./sourceMemberSave";
import { withSourceBidiSQL } from "./sourceBidi";

const tmpFile = util.promisify(tmp.file);
const writeFileAsync = util.promisify(fs.writeFile);

const DEFAULT_RECORD_LENGTH = 80;

export class ExtendedIBMiContent {
  constructor(readonly sourceDateHandler: SourceDateHandler) {

  }

  /**
   * Download the contents of a source member using SQL.
   * This option also stores the source dates internally.
   * @param {vscode.Uri} uri
   */
  async downloadMemberContentWithDates(uri: vscode.Uri) {
    const connection = instance.getConnection();
    if (connection) {
      const alias = getAliasName(uri);
      const { library, file, name } = connection.parserMemberPath(uri.path);
      return withSourceBidiSQL(connection, async ({ runSQL, usesBidi }) => {
        const overFile = usesBidi
          ? `QTEMP.${Tools.makeid().toUpperCase()}`
          : await connection.getContent().overDBFile(library, file, name);
        try {
          if (usesBidi) {
            await runSQL(`create alias ${overFile} for ${library}.${file}(${name})`);
          }
          // Query the column-specific CCSID and LENGTH for SRCDTA from SYSCOLUMNS
          // Mapepire SQL cannot read columns with CCSID 65535, so we must cast to the job CCSID
          const [columnInfo] = await runSQL(
            `select CCSID, LENGTH from QSYS2.SYSCOLUMNS where (TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME) = ('${library}', '${file}', 'SRCDTA')`
          ) as { CCSID: number, LENGTH: number }[];

          const columnCcsid = columnInfo?.CCSID || 0;
          const columnLength = columnInfo?.LENGTH || DEFAULT_RECORD_LENGTH;

          // Cache the record length for later use (e.g., in upload operations)
          if (!this.sourceDateHandler.recordLengths.has(alias)) {
            this.sourceDateHandler.recordLengths.set(alias, columnLength);
          }

          // getCcsid() returns the job's DEFAULT_CCSID (from ACTIVE_JOB_INFO at connect time),
          // which IBM i guarantees is never 65535 even when the job CCSID is *HEX.
          const jobCcsid = connection.getCcsid();
          const { requiresConversion, targetCcsid } = Tools.determineCcsidConversion(columnCcsid, connection.getConfig(), "read");

          // Build the SELECT statement with conditional CAST for CCSID 65535
          // TRANSLATE maps x'00' to blank: legacy members can contain NUL bytes (e.g. old
          // tooling wrote NUL-terminated strings into full-length CHAR fields), and a single
          // NUL makes VS Code treat the downloaded document as binary and refuse to display it.
          let srcdtaColumn: string;
          if (columnCcsid === IBMi.CCSID_NOCONVERSION) {
            console.log(`[downloadMemberContentWithDates] CCSID 65535 detected for ${library}/${file}, using CAST to CCSID ${jobCcsid}`);
            srcdtaColumn = `translate(cast(srcdta as varchar(${columnLength}) CCSID ${jobCcsid}), ' ', x'00') as srcdta`;
          } else if (requiresConversion && !usesBidi) {
            srcdtaColumn = `translate(cast(srcdta as varchar(${columnLength}) ccsid ${targetCcsid}), ' ', x'00') as srcdta`;
          } else {
            srcdtaColumn = `translate(srcdta, ' ', x'00') as srcdta`;
          }

          const rows = await runSQL(
            `select case when locate('40',hex(srcdat)) > 0 then 0 else srcdat end as srcdat, srcseq, ${srcdtaColumn} from ${overFile}`
          ) as { SRCDAT: number, SRCDTA: string, SRCSEQ: number }[];

          if (rows.length === 0) {
            rows.push({
              SRCDAT: 0,
              SRCDTA: ``,
              SRCSEQ: 0
            });
          }

          const sourceDates = rows.map(row => String(row.SRCDAT).padStart(6, `0`));
          const body = rows
            .map(row => row.SRCDTA.includes(`\\\t`) ? row.SRCDTA.replaceAll(`\\\t`, `\t`) : row.SRCDTA)
            .join(`\n`);
          const sequences = rows.map(row => Number(row.SRCSEQ));

          this.sourceDateHandler.baseDates.set(alias, sourceDates);
          this.sourceDateHandler.baseSource.set(alias, body);
          this.sourceDateHandler.baseSequences.set(alias, sequences);

          return body;
        }
        finally {
          if (usesBidi) {
            await runSQL(`drop alias ${overFile}`).catch(() => { });
          } else {
            await connection.getContent().deleteOVRDBFile(overFile);
          }
        }
      });
    }
  }

  /**
   * Determine the member record length
   */
  private async readRecordLength(connection: IBMi, alias: string, overFile: string): Promise<number> {
    let recordLenth = this.sourceDateHandler.recordLengths.get(alias);
    if (!recordLenth) {
      const [result] = await connection.runSQL(`select length(SRCDTA) as LENGTH from ${overFile} limit 1`);
      if (result) {
        recordLenth = Number(result.LENGTH);
      }
      else {
        recordLenth = DEFAULT_RECORD_LENGTH;
      }
      this.sourceDateHandler.recordLengths.set(alias, recordLenth);
    }

    return recordLenth;
  }

  /**
   * Upload to a member with source dates
   * @param {vscode.Uri} uri
   * @param {string} body
   */
  async uploadMemberContentWithDates(uri: vscode.Uri, body: string) {
    const connection = instance.getConnection();
    if (connection) {
      const config = connection.getConfig();
      const useMapepireForSourceMemberSaves = config.useMapepireForSourceMemberSaves === true;

      if (useMapepireForSourceMemberSaves) {
        connection.appendOutput(`[Source save] Using Mapepire SQL path.\n`);
        await this.saveSourceMbrToHost(connection, uri, body);
        return;
      }

      connection.appendOutput(`[Source save] Using legacy RUNSQLSTM path.\n`);

      const setccsid = connection.remoteFeatures.setccsid;

      const alias = getAliasName(uri);

      let sourceDates;

      if (!this.sourceDateHandler.baseSource.has(alias)) {
        await this.downloadMemberContentWithDates(uri);
      }
      sourceDates = this.sourceDateHandler.calcNewSourceDates(alias, body);

      const client = connection.client!;

      const { library, file, name } = connection.parserMemberPath(uri.path);
      const tempKey = library + file + name;
      const tempRemote = connection.getTempRemote(tempKey);
      if (!tempRemote) {
        throw new Error(`Could not compute temporary remote location for ${tempKey}`);
      }
      const tempRmt = Tools.ensureFullPath(tempRemote, config.homeDirectory);
      if (tempRmt) {
        const tmpobj = await tmpFile();

        const overFile = await connection.getContent().overDBFile(library, file, name);
        try {
          const sourceData = body.split(`\n`);
          const recordLength = await this.readRecordLength(connection, alias, overFile);

          const decimalSequence = sourceData.length >= 10000;
          const tabSize = (vscode.window.activeTextEditor?.options.tabSize as number) || 4;

          let rows = [],
            sequence = 0;
          for (let i = 0; i < sourceData.length; i++) {
            sequence = decimalSequence ? ((i + 1) / 100) : i + 1;
            // Convert tabs to spaces to avoid escaping issues with special characters
            sourceData[i] = sourceData[i].replace(/\t/g, (_, offset) => ' '.repeat(tabSize - (offset % tabSize))).trimEnd();
            if (sourceData[i].length > recordLength) {
              sourceData[i] = sourceData[i].substring(0, recordLength);
            }

            rows.push(
              `(${sequence}, ${sourceDates[i] ? sourceDates[i].padEnd(6, `0`) : `0`}, '${escapeString(sourceData[i])}')`,
            );
          }

          //We assume the alias still exists....
          const tempTable = `QTEMP.NEWMEMBER`;
          const query: string[] = [
            `CREATE OR REPLACE TABLE ${tempTable} LIKE "${library}"."${file}" ON REPLACE DELETE ROWS;`,
          ];

          // Row length is the length of the SQL string used to insert each row
          const rowLength = recordLength + 55;
          // 450000 is just below the maxiumu length for each insert.
          const perInsert = Math.floor(400000 / rowLength);

          const rowGroups = sliceUp(rows, perInsert);
          rowGroups.forEach(rowGroup => {
            query.push(`insert into ${tempTable} values ${rowGroup.join(`,`)};`);
          });

          query.push(
            `CALL QSYS2.QCMDEXC('CLRPFM FILE(${library}/${file}) MBR(${name})');`,
            `insert into ${overFile} (select * from ${tempTable});`
          )

          await writeFileAsync(tmpobj, query.join(`\n`), `utf8`);
          await client.putFile(tmpobj, tempRmt);

          if (setccsid) {
            await connection.sendCommand({ command: `${setccsid} 1208 ${tempRmt}` });
          }

          // Fetch source file CCSID and determine if conversion is needed
          const asp = await connection.getLibraryIAsp(library);
          const memberPath = { library, name: file, member: name, asp };
          const sourceCcsid = await connection.getFileCcsid(memberPath);
          const { requiresConversion, targetCcsid } = Tools.determineCcsidConversion(sourceCcsid, config, "save");

          let insertResult: undefined | CLCommandResult;
          if (requiresConversion) {
            insertResult = await connection.runCL(`QSYS/CPY OBJ('${tempRmt}') TOOBJ('${tempRmt}') TOCCSID(${targetCcsid}) DTAFMT(*TEXT) REPLACE(*YES)`);
          }

          if (!insertResult || insertResult.success) {
            insertResult = await connection.runCL(`QSYS/RUNSQLSTM SRCSTMF('${tempRmt}') COMMIT(*NONE) NAMING(*SQL) OPTION(*ERRLIST)`, true);
          }

          if (!insertResult.success) {
            throw new Error(`Failed to save member: ` + insertResult.error);
          }

          this.sourceDateHandler.baseSource.set(alias, body);
          this.sourceDateHandler.baseDates.set(alias, sourceDates);
          this.sourceDateHandler.baseSequences.delete(alias);
        } finally {
          await connection.getContent().deleteOVRDBFile(overFile);
          // Clean up temporary file
          await connection.clearTempRemote(tempKey);
        }
      }
    }
  }

  private async saveSourceMbrToHost(connection: IBMi, uri: vscode.Uri, body: string) {
    await saveSourceMbrToHost({
      connection,
      uri,
      body,
      sourceDateHandler: this.sourceDateHandler,
      ensureBaseSourceLoaded: async () => {
        await this.downloadMemberContentWithDates(uri);
      }
    });
  }
}

function sliceUp(arr: any[], size: number): any[] {
  const result = [];
  for (let i = 0; i < arr.length; i += size) {
    result.push(arr.slice(i, i + size));
  }
  return result;
}

function escapeString(val: string): string {
  // Note: Tabs are converted to spaces before this function is called (in uploadMemberContentWithDates),
  // so we don't need to handle them here. This prevents the backslash artifacts in #2463 and #3086.
  val = val.replace(/[\0\n\r\b'\x1a]/g, function (s) {
    switch (s) {
      case `\0`:
        return `\\0`;
      case `\n`:
        return `\\n`;
      case `\r`:
        return ``;
      case `\b`:
        return `\\b`;
      case `\x1a`:
        return `\\Z`;
      case `'`:
        return `''`;
      default:
        return `\\` + s;
    }
  });

  return val;
}

import assert from "assert";
import tmp from 'tmp';
import util, { TextDecoder } from 'util';
import { Uri, workspace } from "vscode";
import { TestSuite } from ".";
import { getMemberUri } from "../filesystems/qsys/QSysFs";
import { SourceDateHandler } from "../filesystems/qsys/sourceDateHandler";
import { instance } from "../instantiate";

const OLD_DATE = `200101`;

function todayStamp() {
  const today = new Date();
  return [
    String(today.getFullYear()).substring(2),
    String(today.getMonth() + 1).padStart(2, `0`),
    String(today.getDate()).padStart(2, `0`),
  ].join(``);
}

/**
 * Runs SourceDateHandler.calcNewSourceDates on a member whose base source is `baseSource`,
 * with every line dated OLD_DATE, and returns the dates computed for `body`.
 */
function calcDates(baseSource: string, body: string) {
  const alias = `SRCDATE_TEST`;
  // Object.create skips the constructor: a real handler already exists and registers
  // commands and listeners, so a second one cannot be constructed.
  const handler = Object.create(SourceDateHandler.prototype) as SourceDateHandler;
  Object.assign(handler, {
    baseDates: new Map([[alias, baseSource.split(`\n`).map(() => OLD_DATE)]]),
    baseSource: new Map([[alias, baseSource]]),
  });
  return handler.calcNewSourceDates(alias, body);
}

export const ContentSuite: TestSuite = {
  name: `Content FileSystem API tests`,
  tests: [
    {
      name: `Test downloadMemberContent`, test: async () => {
        const content = instance.getConnection()?.getContent();

        const tmpFile = await util.promisify(tmp.file)();
        const memberContent = await content?.downloadMemberContent('QSYSINC', 'H', 'MATH', tmpFile);
        const tmpFileContent = (await workspace.fs.readFile(Uri.file(tmpFile))).toString();

        assert.strictEqual(tmpFileContent, memberContent);
      }
    },

    {
      name: `Test downloadMemberContentWithDates SRCDTA`, test: async () => {
        // Note: This is a known failure.
        const lines = [
          `+123 C* Unaffected`,
          `     C* Next line must be unaffected`,
          `+123`,
          `** DATA`,
          `0123`,
          `+123`,
          `-123`
        ].join(`\n`);
        const connection = instance.getConnection()!;
        const config = connection.getConfig();

        assert.ok(config.enableSourceDates, `Source dates must be enabled for this test.`);

        const testLib = config!.tempLibrary;
        const testFile = `SRCDTATEST`;
        const testMember = `MEMBER`;
        const testExt = `RPGLE`;

        await connection!.runCommand({ command: `QSYS/DLTF FILE(${testLib}/${testFile})`, noLibList: true });
        await connection!.runCommand({ command: `QSYS/CRTSRCPF FILE(${testLib}/${testFile}) RCDLEN(112)`, noLibList: true });
        await connection!.runCommand({ command: `QSYS/ADDPFM FILE(${testLib}/${testFile}) MBR(${testMember}) SRCTYPE(${testExt})` });

        const testMemberRui = getMemberUri({ library: testLib, file: testFile, name: testMember, extension: testExt });

        await workspace.fs.writeFile(testMemberRui, Buffer.from(lines, `utf8`));

        const memberContentBuf = await workspace.fs.readFile(testMemberRui);
        await connection!.runCommand({ command: `QSYS/DLTF FILE(${testLib}/${testFile})`, noLibList: true }); // Cleanup...!

        const fileContent = new TextDecoder().decode(memberContentBuf)

        assert.strictEqual(fileContent, lines);
      }
    },

    {
      name: `Write tab to member using SQL`, test: async () => {
        // Note: This is a known failure.
        let lines = [
          `if (a) {`,
          `\tcoolstuff();\t`,
          `}`
        ].join(`\n`);

        const connection = instance.getConnection()!;
        const config = connection.getConfig();

        assert.ok(config.enableSourceDates, `Source dates must be enabled for this test.`);

        const tempLib = config!.tempLibrary;

        await connection!.runCommand({ command: `QSYS/CRTSRCPF FILE(${tempLib}/TABTEST) RCDLEN(112)`, noLibList: true });
        await connection!.runCommand({ command: `QSYS/ADDPFM FILE(${tempLib}/TABTEST) MBR(THEBADONE) SRCTYPE(HELLO)` });

        const theBadOneUri = getMemberUri({ library: tempLib, file: `TABTEST`, name: `THEBADONE`, extension: `HELLO` });

        // We have to read it first to create the alias!
        await workspace.fs.readFile(theBadOneUri);

        await workspace.fs.writeFile(theBadOneUri, Buffer.from(lines, `utf8`));

        const memberContentBuf = await workspace.fs.readFile(theBadOneUri);
        await connection!.runCommand({ command: `QSYS/DLTF FILE(${tempLib}/TABTEST)`, noLibList: true }); // Cleanup...!

        const fileContent = new TextDecoder().decode(memberContentBuf)

        // Match how the SQL returns the lines
        lines = lines.split(`\n`).map(l => l.trimEnd()).join(`\n`);

        assert.strictEqual(fileContent, lines);

      }
    },

    {
      name: `Source dates: leading blank change dates the line`, test: async () => {
        // Taken before the call, so a run across midnight cannot fail
        const today = todayStamp();
        const dates = calcDates(
          [`     C   A   ADD   B`, `     C   X   ADD   Y`, `     C   Z   ADD   W`].join(`\n`),
          [`     C   A   ADD   B`, `      C   X   ADD   Y`, `     C   Z   ADD   W`].join(`\n`)
        );

        assert.deepStrictEqual(dates, [OLD_DATE, today, OLD_DATE]);
      }
    },

    {
      name: `Source dates: trailing blank change does not date the line`, test: async () => {
        const dates = calcDates(
          [`line one`, `line two`, `line three`].join(`\n`),
          [`line one`, `line two    `, `line three`].join(`\n`)
        );

        assert.deepStrictEqual(dates, [OLD_DATE, OLD_DATE, OLD_DATE]);
      }
    },

    {
      name: `Source dates: CRLF line ends do not date unchanged lines`, test: async () => {
        const dates = calcDates(
          [`line one`, `line two`, `line three`].join(`\n`),
          [`line one`, `line two`, `line three`].join(`\r\n`)
        );

        assert.deepStrictEqual(dates, [OLD_DATE, OLD_DATE, OLD_DATE]);
      }
    },
  ]
};

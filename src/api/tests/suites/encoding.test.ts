import path from "path";
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import IBMi from "../../IBMi";
import { Tools } from "../../Tools";
import { IBMiObject } from "../../types";
import { disposeConnection, envVars, newConnection } from "../setup/connection";

const contents = {
  '37': [`Hello world`],
  '273': [`Hello world`, `àáãÄÜö£øß`],
  '277': [`Hello world`, `çñßØ¢åæ`],
  '297': [`Hello world`, `âÑéè¥ýÝÞã`],
  '290': [`ｦｯ!ﾓﾄｴﾜﾈﾁｾ`, `Hello world`, `ｦｯ!ﾓﾄｴﾜﾈﾁｾ`],
  '420': [`Hello world`, `ص ث ب`],
}

const SHELL_CHARS = [`$`, `#`];

async function convertToUTF8WithCCSID(
  connection: IBMi,
  text: string,
  originalCcsid: string,
  sourceCcsid: string | undefined,
  bidiCcsid: string
): Promise<string> {
  const content = connection.getContent();
  const config = connection.getConfig();

  const tempLib = config.tempLibrary;
  const tempSPF = Tools.makeid(8);
  const tempMbr = Tools.makeid(4);

  // Create source file with the original CCSID
  await connection!.runCommand({
    command: `CRTSRCPF ${tempLib}/${tempSPF} MBR(${tempMbr}) CCSID(${originalCcsid})`,
    environment: `ile`,
  });

  try {
    // Upload and download WITH CCSID conversion enabled
    config.ccsidConversionEnabled = true;
    config.ccsidConvertFrom = sourceCcsid || originalCcsid;
    config.ccsidConvertTo = bidiCcsid;

    const uploadResult = await content.uploadMemberContent(tempLib, tempSPF, tempMbr, text);
    expect(uploadResult).toBeTruthy();

    const memberContent = await content.downloadMemberContent(tempLib, tempSPF, tempMbr);
    
    return memberContent;
  } finally {
    // Cleanup
    await connection!.runCommand({
      command: `DLTF ${tempLib}/${tempSPF}`,
      environment: `ile`,
    });
  }
}

async function uploadWithoutBidiDownloadWithBidi(
  connection: IBMi,
  text: string,
  originalCcsid: string,
  sourceCcsid: string | undefined,
  bidiCcsid: string
): Promise<string> {
  const content = connection.getContent();
  const config = connection.getConfig();

  const tempLib = config.tempLibrary;
  const tempSPF = Tools.makeid(8);
  const tempMbr = Tools.makeid(4);

  // Create source file with the original CCSID (the file's actual CCSID)
  await connection!.runCommand({
    command: `CRTSRCPF ${tempLib}/${tempSPF} MBR(${tempMbr}) CCSID(${originalCcsid})`,
    environment: `ile`,
  });

  try {
    // Upload WITHOUT CCSID conversion (so content uploads correctly)
    config.ccsidConversionEnabled = false;
    const uploadResult = await content.uploadMemberContent(tempLib, tempSPF, tempMbr, text);
    expect(uploadResult).toBeTruthy();

    // Download WITH CCSID conversion enabled
    // If sourceCcsid is provided, use it as the "from" CCSID (what we're looking for)
    // Otherwise, use originalCcsid (the file's actual CCSID)
    config.ccsidConversionEnabled = true;
    config.ccsidConvertFrom = sourceCcsid || originalCcsid;
    config.ccsidConvertTo = bidiCcsid;
    const memberContent = await content.downloadMemberContent(tempLib, tempSPF, tempMbr);
    
    return memberContent;
  } finally {
    // Cleanup
    await connection.runCommand({ command: `DLTF ${tempLib}/${tempSPF}`, noLibList: true });
    // Reset config
    config.ccsidConversionEnabled = false;
  }
}

describe('Encoding tests', { concurrent: true }, () => {
  let connection: IBMi
  beforeAll(async () => {
    connection = await newConnection();
  }, envVars.VITE_CONNECTION_TIMEOUT)

  afterAll(async () => {
    await disposeConnection(connection);
  });

  it('Prove that input strings are NOT messed up by CCSID', async () => {
    for (const strCcsid in contents) {
      const data = contents[strCcsid as keyof typeof contents].join(``);

      const sql = `select '${data}' as THEDATA from sysibm.sysdummy1`;
      const result = await connection?.runSQL(sql);
      
      expect(result.length).toBeTruthy();
      expect(result[0].THEDATA).toBe(data);
    }
  });

  it('Compare Unicode to EBCDIC successfully', async () => {
    const sql = `select table_name, table_owner from qsys2.systables where table_schema = ? and table_name = ?`;
    const result = await connection?.runSQL(sql, { bindings: [`QSYS2`, `SYSCOLUMNS`] });
    expect(result?.length).toBeTruthy();
  });

  it('Run variants through shells', async () => {
    const text = `Hello${connection?.variantChars.local}world`;
    const basicCommandA = `echo "${Tools.escapeForShell(text)}"`;
    const basicCommandB = `echo '${text}'`;
    const basicCommandC = `echo 'abc'\\''123'`;
    const printEscapeChar = `echo "\\\\"`;
    const setCommand = `set`;

    const setResult = await connection?.sendQsh({ command: setCommand });

    const qshEscapeResult = await connection?.sendQsh({ command: printEscapeChar });
    const paseEscapeResult = await connection?.sendCommand({ command: printEscapeChar });

    console.log(qshEscapeResult?.stdout);
    console.log(paseEscapeResult?.stdout);

    const qshTextResultA = await connection?.sendQsh({ command: basicCommandA });
    const paseTextResultA = await connection?.sendCommand({ command: basicCommandA });

    const qshTextResultB = await connection?.sendQsh({ command: basicCommandB });
    const paseTextResultB = await connection?.sendCommand({ command: basicCommandB });

    const qshTextResultC = await connection?.sendQsh({ command: basicCommandC });
    const paseTextResultC = await connection?.sendCommand({ command: basicCommandC });

    expect(paseEscapeResult?.stdout).toBe(`\\`);
    expect(qshTextResultA?.stdout).toBe(text);
    expect(paseTextResultA?.stdout).toBe(text);
    expect(qshTextResultB?.stdout).toBe(text);
    expect(paseTextResultB?.stdout).toBe(text);
  });

  it('QShell keeps the job locale', async () => {
    // IBMi.locale is meant for the PASE side of qsh. QShell expects a *LOCALE object path,
    // cannot resolve EN_US.UTF-8 and would fall back to the C locale (CCSID 37).
    const result = await connection.sendQsh({ command: `echo "[$LC_ALL]"` });

    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`[]`);
  });

  it('Search patterns through QShell', async () => {
    // | [ ] move between EBCDIC code pages. When QShell parses a pattern in a locale whose
    // code page differs from the job CCSID, grep matches nothing and reports no error.
    await connection.withTempDirectory(async tempDir => {
      const file = path.posix.join(tempDir, `patterns.txt`);
      const grep = (options: string) => connection.runCommand({
        command: `/usr/bin/grep -c ${options} ${file}`,
        environment: `qsh`,
        noLibList: true
      });

      await connection.sendQsh({ command: `echo alpha > ${file} && echo beta >> ${file}` });

      expect((await grep(`-e alpha -e beta`)).stdout).toBe(`2`);
      expect((await grep(`'[ab]lpha'`)).stdout).toBe(`1`);
    });
  });

  it('streamfileResolve with dollar', async () => {
    await connection.withTempDirectory(async tempDir => {
      const tempFile = path.posix.join(tempDir, `$hello`);
      await connection.getContent().createStreamFile(tempFile);

      const resolved = await connection.getContent().streamfileResolve([tempFile], [`/`]);

      expect(resolved).toBe(tempFile);
    });
  });

  SHELL_CHARS.forEach(char => {
    it(`Test streamfiles with shell character ${char}`, async () => {
      const nameCombos = [`${char}ABC`, `ABC${char}`, `${char}ABC${char}`, `A${char}C`];

      await connection.withTempDirectory(async tempDir => {
        for (const name of nameCombos) {
          const tempFile = path.posix.join(tempDir, `${name}.txt`);
          await connection.getContent().createStreamFile(tempFile);

          const resolved = await connection.getContent().streamfileResolve([tempFile], [`/`]);
          expect(resolved).toBe(tempFile);

          const attributes = await connection.getContent().getAttributes(resolved!, `CCSID`);
          expect(attributes).toBeTruthy();
        }
      });
    });

    it(`Test members with shell character ${char}`, async () => {
      const content = connection.getContent();
      const config = connection.getConfig()

      if (!connection.variantChars.local.includes(char)) {
        return;
      }

      const tempLib = config.tempLibrary;
      const tempSPF = Tools.makeid(8);
      const tempMbr = char + Tools.makeid(4);

      await connection!.runCommand({
        command: `QSYS/CRTSRCPF ${tempLib}/${tempSPF} MBR(*NONE)`,
        environment: `ile`
      });

      await connection!.runCommand({
        command: `QSYS/ADDPFM FILE(${tempLib}/${tempSPF}) MBR(${tempMbr}) `,
        environment: `ile`
      });

      try {
        const baseContent = `Hello world\r\n`;

        const attributes = await content.getAttributes({ library: tempLib, name: tempSPF, member: tempMbr }, `CCSID`);
        expect(attributes).toBeTruthy();

        const uploadResult = await content.uploadMemberContent(tempLib, tempSPF, tempMbr, baseContent);
        expect(uploadResult).toBeTruthy();

        const memberContentA = await content.downloadMemberContent(tempLib, tempSPF, tempMbr);
        expect(memberContentA).toBe(baseContent);
      }
      finally {
        await connection.runCommand({ command: `QSYS/DLTF ${tempLib}/${tempSPF}`, noLibList: true });
      }
    });
  });

  it('Listing objects with variants', async () => {
    const content = connection.getContent();
    if (connection && content) {
      const tempLib = connection.getConfig().tempLibrary;

      let library = `TESTLIB${connection.variantChars.local}`;
      let skipLibrary = false;
      const sourceFile = `${connection.variantChars.local}TESTFIL`;
      const dataArea = `TSTDTA${connection.variantChars.local}`;
      const members: string[] = [];

      for (let i = 0; i < 5; i++) {
        members.push(`TSTMBR${connection.variantChars.local}${i}`);
      }

      await connection.runCommand({ command: `QSYS/DLTLIB LIB(${library})`, noLibList: true });
      try {
        const crtLib = await connection.runCommand({ command: `QSYS/CRTLIB LIB(${library}) TYPE(*PROD)`, noLibList: true });
        if (Tools.parseMessages(crtLib.stderr).findId("CPD0032")) {
          library = tempLib;
          skipLibrary = true;
        }

        let result = await connection.runCommand({ command: `CRTSRCPF FILE(${library}/${sourceFile}) RCDLEN(112)` });
        expect(result.code).toBe(0);

        for (const member of members) {
          result = await connection.runCommand({ command: `ADDPFM FILE(${library}/${sourceFile}) MBR(${member}) SRCTYPE(TXT) TEXT('Test ${member}')` });
          expect(result.code).toBe(0);
        }

        result = await connection.runCommand({ command: `CRTDTAARA DTAARA(${library}/${dataArea}) TYPE(*CHAR) LEN(50) VALUE('hi')` });
        expect(result.code).toBe(0);

        if (!skipLibrary) {
          const [expectedLibrary] = await content.getLibraries({ library });
          expect(expectedLibrary).toBeTruthy();
          expect(library).toBe(expectedLibrary.name);

          const validated = await connection.getContent().validateLibraryList([tempLib, library]);
          expect(validated.length).toBe(0);

          const libl = await content.getLibraryList([library]);
          expect(libl.length).toBe(1);
          expect(libl[0].name).toBe(library);
        }

        const checkFile = (expectedObject: IBMiObject) => {
          expect(expectedObject).toBeTruthy();
          expect(expectedObject.sourceFile).toBeTruthy();
          expect(expectedObject.name).toBe(sourceFile);
          expect(expectedObject.library).toBe(library);
        };

        const nameFilter = await content.getObjectList({ library, types: ["*ALL"], object: `${connection.variantChars.local[0]}*` });
        expect(nameFilter.length).toBe(1);
        expect(nameFilter.some(obj => obj.library === library && obj.type === `*FILE` && obj.name === sourceFile)).toBeTruthy();

        const objectList = await content.getObjectList({ library, types: ["*ALL"] });
        expect(objectList.some(obj => obj.library === library && obj.type === `*FILE` && obj.name === sourceFile && obj.sourceFile === true)).toBeTruthy();
        expect(objectList.some(obj => obj.library === library && obj.type === `*DTAARA` && obj.name === dataArea)).toBeTruthy();

        const expectedMembers = await content.getMemberList({ library, sourceFile });
        expect(expectedMembers).toBeTruthy();
        expect(expectedMembers.every(member => members.find(m => m === member.name && member.text?.includes(m)))).toBeTruthy();

        const sourceFilter = await content.getObjectList({ library, types: ["*SRCPF"], object: `${connection.variantChars.local[0]}*` });
        expect(sourceFilter.length).toBe(1);
        expect(sourceFilter.some(obj => obj.library === library && obj.type === `*FILE` && obj.name === sourceFile)).toBeTruthy();

        const [expectDataArea] = await content.getObjectList({ library, object: dataArea, types: ["*DTAARA"] });
        expect(expectDataArea.name).toBe(dataArea);
        expect(expectDataArea.library).toBe(library);
        expect(expectDataArea.type).toBe(`*DTAARA`);

        const [expectedSourceFile] = await content.getObjectList({ library, object: sourceFile, types: ["*SRCPF"] });
        checkFile(expectedSourceFile);
      }
      finally {
        if (skipLibrary) {
          await connection.runCommand({ command: `QSYS/DLTF FILE(${library}/${sourceFile})`, noLibList: true });
          await connection.runCommand({ command: `QSYS/DLTDTAARA DTAARA(${library}/${dataArea})`, noLibList: true });
        }
        else {
          await connection.runCommand({ command: `QSYS/DLTLIB LIB(${library})`, noLibList: true });
        }
      }
    }
  });

  it('Library list supports dollar sign variant', async () => {
    const library = `TEST${connection.variantChars.local}LIB`;
    const sourceFile = `TEST${connection.variantChars.local}FIL`;
    const member = `TEST${connection.variantChars.local}MBR`;

    if (library.includes(`$`)) {
      await connection.runCommand({ command: `QSYS/DLTLIB LIB(${library})`, noLibList: true });

      const crtLib = await connection.runCommand({ command: `QSYS/CRTLIB LIB(${library}) TYPE(*PROD)`, noLibList: true });
      if (Tools.parseMessages(crtLib.stderr).findId("CPD0032")) {
        return;
      }

      try {
        const createSourceFileCommand = await connection.runCommand({ command: `QSYS/CRTSRCPF FILE(${library}/${sourceFile}) RCDLEN(112)`, noLibList: true });
        expect(createSourceFileCommand.code).toBe(0);

        const addPf = await connection.runCommand({ command: `QSYS/ADDPFM FILE(${library}/${sourceFile}) MBR(${member}) SRCTYPE(TXT)`, noLibList: true });
        expect(addPf.code).toBe(0);

        await connection.getContent().uploadMemberContent(library, sourceFile, member, [`**free`, `dsply 'Hello world';`, `return;`].join(`\n`));

        const compileResultA = await connection.runCommand({ command: `QSYS/CRTBNDRPG PGM(${library}/${member}) SRCFILE(${library}/${sourceFile}) SRCMBR(${member})`, env: { '&CURLIB': library } });
        expect(compileResultA.code).toBe(0);

        const compileResultB = await connection.runCommand({ command: `QSYS/CRTBNDRPG PGM(${library}/${member}) SRCFILE(${library}/${sourceFile}) SRCMBR(${member})`, env: { '&LIBL': library } });
        expect(compileResultB.code).toBe(0);
      }
      finally {
        await connection.runCommand({ command: `QSYS/DLTLIB LIB(${library})`, noLibList: true });
      }
    }
  });

  it('Variant character in source names and commands', async () => {
    const config = connection.getConfig();
    const tempLib = config.tempLibrary;

    async function testSingleVariant(varChar: string) {
      const testFile = connection.upperCaseName(`${varChar}${Tools.makeid(4)}`);
      const testMember = connection.upperCaseName(`${varChar}${Tools.makeid(4)}`);
      const variantMember = connection.upperCaseName(`${connection.variantChars.local}MBR`);

      await connection.runCommand({ command: `QSYS/DLTF FILE(${tempLib}/${testFile})`, noLibList: true });

      const createResult = await connection.runCommand({ command: `QSYS/CRTSRCPF FILE(${tempLib}/${testFile}) RCDLEN(112)` });
      expect(createResult.code).toBe(0);
      try {
        const addPf = await connection.runCommand({ command: `QSYS/ADDPFM FILE(${tempLib}/${testFile}) MBR(${testMember}) SRCTYPE(TXT)`, noLibList: true });
        expect(addPf.code).toBe(0);

        const addPfB = await connection.runCommand({ command: `QSYS/ADDPFM FILE(${tempLib}/${testFile}) MBR(${variantMember}) SRCTYPE(TXT)`, noLibList: true });
        expect(addPfB.code).toBe(0);

        const objects = await connection.getContent().getObjectList({ library: tempLib, types: [`*SRCPF`] });
        expect(objects.length).toBeTruthy();
        expect(objects.some(obj => obj.name === testFile)).toBeTruthy();

        const members = await connection.getContent().getMemberList({ library: tempLib, sourceFile: testFile });
        expect(members.length).toBeTruthy();
        expect(members.some(m => m.name === testMember)).toBeTruthy();
        expect(members.some(m => m.file === testFile)).toBeTruthy();

        const smallFilter = await connection.getContent().getMemberList({ library: tempLib, sourceFile: testFile, members: `${varChar}*` });
        expect(smallFilter.length).toBeTruthy();

        const files = await connection.getContent().getFileList(`/QSYS.LIB/${tempLib}.LIB/${connection.sysNameInAmerican(testFile)}.FILE`);
        expect(files.length).toBeTruthy();
        expect(files.some(f => f.name === connection.sysNameInAmerican(variantMember) + `.MBR`)).toBeTruthy();
        expect(files.some(f => f.name === connection.sysNameInAmerican(testMember) + `.MBR`)).toBeTruthy();

        await connection.getContent().uploadMemberContent(tempLib, testFile, testMember, [`**free`, `dsply 'Hello world';`, `   `, `   `, `return;`].join(`\n`));

        const compileResult = await connection.runCommand({ command: `QSYS/CRTBNDRPG PGM(${tempLib}/${testMember}) SRCFILE(${tempLib}/${testFile}) SRCMBR(${testMember})`, noLibList: true });
        expect(compileResult.code).toBe(0);

        await connection.runCommand({ command: `QSYS/DLTOBJ OBJ(${tempLib}/${testMember}) OBJTYPE(*PGM)`, noLibList: true });
      }
      finally {
        await connection.runCommand({ command: `QSYS/DLTF FILE(${tempLib}/${testFile})`, noLibList: true });
      }
    }

    for (const varChar of connection.variantChars.local) {
      await testSingleVariant(varChar);
    }
  });
});

// separate suite for tests that require synchronous execution
// as global variables are modified in each test
describe('BiDi encoding tests', () => {
  let connection: IBMi
  beforeAll(async () => {
    connection = await newConnection();
  }, envVars.VITE_CONNECTION_TIMEOUT);

  afterAll(async () => {
    await disposeConnection(connection);
  });

  // Test data for BiDi conversions
  const bidiTests = [
    {
      originalCcsid: "420",
      sourceCcsid: "420",
      bidiCcsid: "8612",
      text: [
        "مرحبا بالعالم",
        "Welcome to البرمجة",
        "if a = 'با';",
        "code then comment // مرحبا بالعالم",
      ],
      description: "Valid conversion of CCSID 420 (Arabic) with BiDi 8612"
    },
    {
      originalCcsid: "424",
      sourceCcsid: "424",
      bidiCcsid: "62211",
      text: [
        "שלום עולם",
        "English and Hebrew - עברית",
        "if a = 'אר';",
        "code then comment // הערה כלשהי",
      ],
      description: "Valid conversion of CCSID 424 (Hebrew) with BiDi 62211"
    },
    {
      originalCcsid: "420",
      sourceCcsid: "420",
      bidiCcsid: "273",
      text: [
        "مرحبا بالعالم",
        "Welcome to البرمجة",
        "if a = 'با';",
        "code then comment // مرحبا بالعالم",
      ],
      description: "Invalid conversion of CCSID 420 (Arabic) with incompatible CCSID 273",
      shouldFail: true
    },
    {
      originalCcsid: "424",
      sourceCcsid: "424",
      bidiCcsid: "273",
      text: [
        "שלום עולם",
        "English and Hebrew - עברית",
        "if a = 'אר';",
        "code then comment // הערה כלשהי",
      ],
      description: "Invalid conversion of CCSID 424 (Hebrew) with incompatible CCSID 273",
      shouldFail: true
    },
  ];

  bidiTests.forEach(({ originalCcsid, sourceCcsid, bidiCcsid, text, description, shouldFail }) => {
    it(description, async () => {
      const baseContent = text.join("\r\n") + "\r\n";
      const converted = await convertToUTF8WithCCSID(connection, baseContent, originalCcsid, sourceCcsid, bidiCcsid);
      if (shouldFail) {
        expect(converted).not.toBe(baseContent);
      } else {
        expect(converted).toBe(baseContent);
      }
    });
  });
});

// Separate synchronous suite because autoConvertIFSccsid is modified on the shared config
describe('IFS streamfile encoding tests', () => {
  let connection: IBMi
  beforeAll(async () => {
    connection = await newConnection();
  }, envVars.VITE_CONNECTION_TIMEOUT);

  afterAll(async () => {
    await disposeConnection(connection);
  });

  it('EBCDIC streamfile round-trips with autoConvertIFSccsid enabled', async () => {
    const content = connection.getContent();
    const config = connection.getConfig();
    const ccsid = `273`;
    const baseContent = [`Hello world`, `Umlaute ä ö ü ß`, `dcl-s straße char(10);`].join(`\n`);

    await connection.withTempDirectory(async tempDir => {
      const tempFile = path.posix.join(tempDir, `ebcdic_roundtrip.rpgle`);
      const create = await connection.sendCommand({ command: `touch ${Tools.escapePath(tempFile)} && attr ${Tools.escapePath(tempFile)} CCSID=${ccsid}` });
      expect(create.code).toBe(0);

      const previousSetting = config.autoConvertIFSccsid;
      config.autoConvertIFSccsid = true;
      try {
        await content.writeStreamfileRaw(tempFile, Buffer.from(baseContent, `utf8`));

        // the file must keep its CCSID and its content must really be EBCDIC on the host
        const attributes = await content.getAttributes(tempFile, `CCSID`);
        expect(attributes?.CCSID).toBe(ccsid);

        config.autoConvertIFSccsid = false;
        const raw = await content.downloadStreamfileRaw(tempFile);
        expect(raw.toString(`utf8`)).not.toBe(baseContent);

        // downloading with conversion must return the original content
        config.autoConvertIFSccsid = true;
        const roundTripped = await content.downloadStreamfileRaw(tempFile);
        expect(roundTripped.toString(`utf8`)).toBe(baseContent);
      } finally {
        config.autoConvertIFSccsid = previousSetting;
      }
    });
  });
});

// Separate suite for non-BiDi tests to avoid connection issues when filtering
describe('Non-BiDi encoding tests', () => {
  let connection: IBMi
  beforeAll(async () => {
    connection = await newConnection();
  }, envVars.VITE_CONNECTION_TIMEOUT);

  afterAll(async () => {
    await disposeConnection(connection);
  });

  // Test that non-BiDi source files are not corrupted when BiDi support is enabled
  const nonBidiTests = [
    {
      originalCcsid: "37",
      sourceCcsid: undefined,
      bidiCcsid: "8612",
      text: ["Hello world", "This is a test", "DSPLY 'Test message';"],
      description: "CCSID 37 (English) should not be corrupted with BiDi 8612"
    },
    {
      originalCcsid: "273",
      sourceCcsid: "420",
      bidiCcsid: "8612",
      text: [
        "Hello world",
        "This is a test msg.Das ist ein Test mit Umlauten wie ä ö ü und dem Wort Straße",
        "German sentence with special chars",
      ],
      description: "CCSID 273 (German) should not be corrupted with BiDi 8612"
    },
    {
      originalCcsid: "37",
      sourceCcsid: undefined,
      bidiCcsid: "62211",
      text: ["Hello world", "Simple ASCII text", "No special chars"],
      description: "CCSID 37 (English) should not be corrupted with BiDi 62211"
    },
    {
      originalCcsid: "273",
      sourceCcsid: "424",
      bidiCcsid: "62211",
      text: [
        "Hello world",
        "This is a test msg.Das ist ein Test mit Umlauten wie ä ö ü und dem Wort Straße",
        "German sentence with special chars",
      ],
      description: "CCSID 273 (German) uploaded normally, downloaded with BiDi settings 424→62211 should not convert (273≠424)"
    },
  ];

  nonBidiTests.forEach(({ originalCcsid, sourceCcsid, bidiCcsid, text, description }) => {
    it(description, async () => {
      const baseContent = text.join("\r\n") + "\r\n";
      // Upload without bidi, download with bidi enabled
      const converted = await uploadWithoutBidiDownloadWithBidi(connection, baseContent, originalCcsid, sourceCcsid, bidiCcsid);
      expect(converted).toBe(baseContent);
    });
  });
});


import { posix } from 'path';
import tmp from 'tmp';
import util from 'util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import IBMi from '../../IBMi';
import { Tools } from '../../Tools';
import { ModuleExport, ProgramExportImportInfo } from '../../types';
import { disposeConnection, envVars, newConnection } from '../setup/connection';

describe('Content Tests', { concurrent: true }, () => {
  let connection: IBMi
  beforeAll(async () => {
    connection = await newConnection();
  }, envVars.VITE_CONNECTION_TIMEOUT)

  afterAll(async () => {
    await disposeConnection(connection);
  });

  it('memberResolve', async () => {
    const content = connection.getContent();

    const member = await content?.memberResolve('MATH', [
      { library: 'QSYSINC', name: 'MIH' }, // Doesn't exist here
      { library: 'QSYSINC', name: 'H' } // Does exist
    ]);

    expect(member).toEqual({
      asp: undefined,
      library: 'QSYSINC',
      file: 'H',
      name: 'MATH',
      extension: 'MBR',
      basename: 'MATH.MBR'
    });
  });

  it('memberResolve (with invalid ASP)', async () => {
    const content = connection.getContent();

    const member = await content?.memberResolve('MATH', [
      { library: 'QSYSINC', name: 'MIH' }, // Doesn't exist here
      { library: 'QSYSINC', name: 'H', asp: 'myasp' } // Does exist, but not in the ASP
    ]);

    expect(member).toEqual({
      asp: undefined,
      library: 'QSYSINC',
      file: 'H',
      name: 'MATH',
      extension: 'MBR',
      basename: 'MATH.MBR'
    });
  });

  it('memberResolve with variants', async () => {
    const content = connection.getContent();
    const tempLib = connection.getConfig().tempLibrary;
    const tempSPF = `O_ABC`.concat(connection!.variantChars.local);
    const tempMbr = `O_ABC`.concat(connection!.variantChars.local);

    try {
      const result = await connection!.runCommand({
        command: `QSYS/CRTSRCPF ${tempLib}/${tempSPF} MBR(${tempMbr})`,
        environment: 'ile'
      });

      const member = await content?.memberResolve(tempMbr, [
        { library: 'QSYSINC', name: 'MIH' }, // Doesn't exist here
        { library: 'NOEXIST', name: 'SUP' }, // Doesn't exist here
        { library: tempLib, name: tempSPF } // Does exist here
      ]);

      expect(member).toEqual({
        asp: undefined,
        library: tempLib,
        file: tempSPF,
        name: tempMbr,
        extension: 'MBR',
        basename: `${tempMbr}.MBR`
      });
    }
    finally {
      // Cleanup...
      await connection!.runCommand({
        command: `QSYS/DLTF ${tempLib}/${tempSPF}`,
        environment: 'ile'
      });
    }
  });

  it.each(['$', '#', '#$'])('memberResolve with %s', async (prefix) => {
    const content = connection.getContent();
    const tempLib = connection.getConfig().tempLibrary;
    const tempSPF = connection.sysNameInLocal(`${prefix}ABCD`).concat(connection.variantChars.local);
    const tempMbr = tempSPF;

    try {
      const result = await connection.runCommand({
        command: `QSYS/CRTSRCPF ${tempLib}/${tempSPF} MBR(${tempMbr})`,
        environment: 'ile'
      });
      expect(result.code).toBe(0);

      const member = await content.memberResolve(tempMbr, [
        { library: 'QSYSINC', name: 'MIH' }, // Doesn't exist here
        { library: 'NOEXIST', name: 'SUP' }, // Doesn't exist here
        { library: tempLib, name: tempSPF } // Does exist here
      ]);

      expect(member).toEqual({
        asp: undefined,
        library: tempLib,
        file: tempSPF,
        name: tempMbr,
        extension: 'MBR',
        basename: `${tempMbr}.MBR`
      });
    }
    finally {
      await connection.runCommand({
        command: `QSYS/DLTF ${tempLib}/${tempSPF}`,
        environment: 'ile'
      })
    }
  });

  it('memberResolve with bad name', async () => {
    const content = connection.getContent();

    const member = await content?.memberResolve('BOOOP', [
      { library: 'QSYSINC', name: 'MIH' }, // Doesn't exist here
      { library: 'NOEXIST', name: 'SUP' }, // Doesn't exist here
      { library: 'QSYSINC', name: 'H' } // Doesn't exist here
    ]);

    expect(member).toBeUndefined();
  });

  it('objectResolve .FILE', async () => {
    const content = connection.getContent();

    const lib = await content?.objectResolve('MIH', [
      'QSYS2', // Doesn't exist here
      'QSYSINC' // Does exist
    ]);

    expect(lib).toBe('QSYSINC');
  });

  it('objectResolve .PGM', async () => {
    const content = connection.getContent();

    const lib = await content?.objectResolve('CMRCV', [
      'QSYSINC', // Doesn't exist here
      'QSYS2' // Does exist
    ]);

    expect(lib).toBe('QSYS2');
  });

  it('objectResolve .DTAARA with variants', async () => {
    const content = connection.getContent();
    const tempLib = connection.getConfig().tempLibrary;
    const tempObj = `O_ABC`.concat(connection!.variantChars.local);

    try {
      await connection!.runCommand({
        command: `QSYS/CRTDTAARA ${tempLib}/${tempObj} TYPE(*CHAR)`,
        environment: 'ile'
      });

      const lib = await content?.objectResolve(tempObj, [
        'QSYSINC', // Doesn't exist here
        'QSYS2', // Doesn't exist here
        tempLib // Does exist here
      ]);

      expect(lib).toBe(tempLib);
    }
    finally {
      // Cleanup...
      await connection!.runCommand({
        command: `QSYS/DLTDTAARA ${tempLib}/${tempObj}`,
        environment: 'ile'
      });
    }
  });

  it.each(['$', '#', '#$'])('objectResolve with %s', async (prefix) => {
    const content = connection.getContent();
    const tempLib = connection.getConfig().tempLibrary;
    const tempObj = connection.sysNameInLocal(`${prefix}ABCD`).concat(connection.variantChars.local);

    try {
      const result = await connection.runCommand({
        command: `QSYS/CRTDTAARA ${tempLib}/${tempObj} TYPE(*CHAR)`,
        environment: 'ile'
      });
      expect(result.code).toBe(0);

      const lib = await content.objectResolve(tempObj, [
        'QSYSINC', // Doesn't exist here
        'QSYS2', // Doesn't exist here
        tempLib // Does exist here
      ]);

      expect(lib).toBe(tempLib);
    }
    finally {
      // Cleanup...
      await connection.runCommand({
        command: `QSYS/DLTDTAARA ${tempLib}/${tempObj}`,
        environment: 'ile'
      })
    }
  });

  it('objectResolve with bad name', async () => {
    const content = connection.getContent();

    const lib = await content?.objectResolve('BOOOP', [
      'BADLIB', // Doesn't exist here
      'QSYS2', // Doesn't exist here
      'QSYSINC', // Doesn't exist here
    ]);

    expect(lib).toBeUndefined();
  });

  it('streamfileResolve', async () => {
    const content = connection.getContent();

    const streamfilePath = await content?.streamfileResolve(['git'], ['/QOpenSys/pkgs/sbin', '/QOpenSys/pkgs/bin']);

    expect(streamfilePath).toBe('/QOpenSys/pkgs/bin/git');
  });

  it('streamfileResolve with bad name', async () => {
    const content = connection.getContent();

    const streamfilePath = await content?.streamfileResolve(['sup'], ['/QOpenSys/pkgs/sbin', '/QOpenSys/pkgs/bin']);

    expect(streamfilePath).toBeUndefined();
  });

  it('streamfileResolve with multiple names', async () => {
    const content = connection.getContent();

    const streamfilePath = await content?.streamfileResolve(['sup', 'sup2', 'git'], ['/QOpenSys/pkgs/sbin', '/QOpenSys/pkgs/bin']);

    expect(streamfilePath).toBe('/QOpenSys/pkgs/bin/git');
  });

  it('streamfileResolve with blanks in names', async () => {
    const content = connection.getContent();
    const files = ['normalname', 'name with blank', 'name_with_quote\'', 'name_with_dollar$'];
    const dir = `/tmp/${Date.now()}`;
    const dirWithSubdir = `${dir}/${files[0]}`;

    let result;

    result = await connection?.sendCommand({ command: `mkdir -p "${dir}"` });
    expect(result?.code).toBe(0);
    try {
      for (const file of files) {
        result = await connection?.sendCommand({ command: `touch "${dir}/${file}"` });
        expect(result?.code).toBe(0);
      };

      for (const file of files) {
        let result = await content?.streamfileResolve([`${Date.now()}`, file], [`${Date.now()}`, dir]);
        expect(result).toBe(`${dir}/${file}`);
      }
    }
    finally {
      result = await connection?.sendCommand({ command: `rm -r "${dir}"` });
      expect(result?.code).toBe(0);
    }
  });

  it('Test downloadMemberContent', async () => {
    const content = connection.getContent();

    const tmpFile = await util.promisify(tmp.file)();
    const memberContent = await content?.downloadMemberContent('QSYSINC', 'H', 'MATH', tmpFile);

    expect(memberContent).toBeTruthy();
  });

  it('Test runSQL (basic select)', async () => {

    const rows = await connection.runSQL('select * from qiws.qcustcdt');
    expect(rows?.length).not.toBe(0);

    const firstRow = rows![0];
    expect(typeof firstRow['BALDUE']).toBe('number');
    expect(typeof firstRow['CITY']).toBe('string');
  });

  it('Test runSQL (bad basic select)', async () => {

    try {
      await connection.runSQL('select from qiws.qcustcdt');
      expect.fail('Should have thrown an error');
    } catch (e: any) {
      expect(e.message.endsWith(': , FROM INTO., 42601, -104')).toBeTruthy();
      expect(e.sqlstate).toBe('42601');
    }
  });

  it('Test runSQL (column not found)', async () => {
    try {
      await connection.runSQL(`SELECT DOES_NOT_EXIST FROM QSYS2.PROGRAM_INFO WHERE PROGRAM_LIBRARY = 'RPGUNIT' AND PROGRAM_NAME = 'RUTESTCASE' AND OBJECT_TYPE = '*SRVPGM'`);
      expect.fail('Should have thrown an error');
    } catch (e: any) {
      expect(e.message.endsWith('42703, -206')).toBeTruthy();
      expect(e.sqlstate).toBe('42703');
    }
  });

  it('Test runSQL (with comments)', async () => {

    const rows = await connection.runSQL([
      '-- myselect',
      'select *',
      'from qiws.qcustcdt --my table',
      'limit 1',
    ].join('\n'));

    expect(rows?.length).toBe(1);
  });

  it('Test runSQL (with rows parameter)', async () => {
    // First, get all rows to know the total count
    const allRows = await connection.runSQL('select * from qiws.qcustcdt');
    expect(allRows?.length).toBeGreaterThan(5);

    // Test with rows parameter set to 3
    const limitedRows = await connection.runSQL('select * from qiws.qcustcdt', { rows: 3 });
    expect(limitedRows?.length).toBe(3);

    // Verify row structure is still correct
    const firstRow = limitedRows[0];
    expect(typeof firstRow['BALDUE']).toBe('number');
    expect(typeof firstRow['CITY']).toBe('string');

    // Test with rows parameter set to 1
    const singleRow = await connection.runSQL('select * from qiws.qcustcdt', { rows: 1 });
    expect(singleRow?.length).toBe(1);

    // Test without rows parameter (should default to 99999)
    const defaultRows = await connection.runSQL('select * from qiws.qcustcdt');
    expect(defaultRows?.length).toBe(allRows.length);

    // // Test with rows parameter greater than actual row count
    const moreRowsThanAvailable = await connection.runSQL('select * from qiws.qcustcdt', { rows: 99999 });
    expect(moreRowsThanAvailable?.length).toBe(allRows.length);
  });

  it('Test validateLibraryList', async () => {
    const content = connection.getContent();

    const badLibs = await content.validateLibraryList(['SCOOBY', 'QSYSINC', 'BEEPBOOP']);

    expect(badLibs?.includes('BEEPBOOP')).toBe(true);
    expect(badLibs?.includes('QSYSINC')).toBe(false);
    expect(badLibs?.includes('SCOOBY')).toBe(true);
  });

  it('Test getFileList', async () => {
    const content = connection.getContent();

    const objects = await content?.getFileList('/');

    const qsysLib = objects?.find(obj => obj.name === 'QSYS.LIB');

    expect(qsysLib?.name).toBe('QSYS.LIB');
    expect(qsysLib?.path).toBe('/QSYS.LIB');
    expect(qsysLib?.type).toBe('directory');
    expect(qsysLib?.owner).toBe('qsys');
  });

  it('Test getFileList (non-existing file)', async () => {
    const content = connection.getContent();

    const objects = await content?.getFileList(`/tmp/${Date.now()}`);

    expect(objects?.length).toBe(0);
  });

  it('Test getFileList (special chars)', async () => {
    const content = connection.getContent();
    const files = ['name with blank', 'name_with_quote\'', 'name_with_dollar$'];
    const dir = `/tmp/${Date.now()}`;
    const dirWithSubdir = `${dir}/${files[0]}`;

    let result;

    result = await connection?.sendCommand({ command: `mkdir -p "${dirWithSubdir}"` });
    expect(result?.code).toBe(0);
    try {
      for (const file of files) {
        result = await connection?.sendCommand({ command: `touch "${dirWithSubdir}/${file}"` });
        expect(result?.code).toBe(0);
      };

      const objects = await content?.getFileList(`${dirWithSubdir}`);
      expect(objects?.length).toBe(files.length);
      expect(objects?.map(a => a.name).sort()).toEqual(files.sort());
    }
    finally {
      result = await connection?.sendCommand({ command: `rm -r "${dir}"` });
      expect(result?.code).toBe(0);
    }
  });

  it('Test getFileList (with symlink)', async () => {
    const content = connection.getContent();
    const dir = `/tmp/${Date.now()}`;
    const targetFileName = `targetfile.txt`;
    const targetDirName = `targetdir`;
    const linkFileName = `linktofile`;
    const linkDirName = `linktodir`;

    let result;
    result = await connection?.sendCommand({ command: `mkdir -p "${dir}/${targetDirName}" && touch "${dir}/${targetFileName}"` });
    expect(result?.code).toBe(0);
    try {
      result = await connection?.sendCommand({ command: `ln -s "${dir}/${targetFileName}" "${dir}/${linkFileName}" && ln -s "${dir}/${targetDirName}" "${dir}/${linkDirName}"` });
      expect(result?.code).toBe(0);

      const objects = await content?.getFileList(dir);

      const targetFile = objects?.find(obj => obj.name === targetFileName);
      expect(targetFile).toBeDefined();
      expect(targetFile?.type).toBe('streamfile');
      expect(targetFile?.symlink).toBeUndefined();

      const targetDir = objects?.find(obj => obj.name === targetDirName);
      expect(targetDir).toBeDefined();
      expect(targetDir?.type).toBe('directory');
      expect(targetDir?.symlink).toBeUndefined();

      const linkFile = objects?.find(obj => obj.name === linkFileName);
      expect(linkFile).toBeDefined();
      expect(linkFile?.type).toBe('streamfile');
      expect(linkFile?.symlink).toBe(`${dir}/${targetFileName}`);

      const linkDir = objects?.find(obj => obj.name === linkDirName);
      expect(linkDir).toBeDefined();
      expect(linkDir?.type).toBe('directory');
      expect(linkDir?.symlink).toBe(`${dir}/${targetDirName}`);
    }
    finally {
      result = await connection?.sendCommand({ command: `rm -r "${dir}"` });
      expect(result?.code).toBe(0);
    }
  });

  it('Test getObjectList (all objects)', async () => {
    const content = connection.getContent();

    const objects = await content?.getObjectList({ library: 'QSYSINC' });

    expect(objects?.length).not.toBe(0);
  });

  it('Test getObjectList (pgm filter)', async () => {
    const content = connection.getContent();

    const objects = await content?.getObjectList({ library: 'QSYSINC', types: ['*PGM'] });

    expect(objects?.length).not.toBe(0);

    const containsNonPgms = objects?.some(obj => obj.type !== '*PGM');

    expect(containsNonPgms).toBe(false);
  });

  it('Test getObjectList (source files only)', async () => {
    const content = connection.getContent();

    const objects = await content?.getObjectList({ library: 'QSYSINC', types: ['*SRCPF'] });

    expect(objects?.length).not.toBe(0);

    const containsNonFiles = objects?.some(obj => obj.type !== '*FILE');

    expect(containsNonFiles).toBe(false);
  });

  it('Test getObjectList (single source file only, detailed)', async () => {
    const content = connection.getContent();

    const objectsA = await content?.getObjectList({ library: 'QSYSINC', types: ['*SRCPF'], object: 'MIH' });

    expect(objectsA?.length).toBe(1);
  });

  it('Test getObjectList (source files only, named filter)', async () => {
    const content = connection.getContent();

    const objects = await content?.getObjectList({ library: 'QSYSINC', types: ['*SRCPF'], object: 'MIH' });

    expect(objects?.length).toBe(1);

    expect(objects[0].type).toBe('*FILE');
    expect(objects[0].text).toBe('DATA BASE FILE FOR C INCLUDES FOR MI');
  });

  it('getLibraries (simple filters)', async () => {
    const content = connection.getContent();

    const qsysLibraries = await content?.getLibraries({ library: 'QSYS*' });
    expect(qsysLibraries?.length).not.toBe(0);
    expect(qsysLibraries?.every(l => l.name.startsWith('QSYS'))).toBe(true);

    const includeSYSLibraries = await content?.getLibraries({ library: '*SYS*' });
    expect(includeSYSLibraries?.length).not.toBe(0);
    expect(includeSYSLibraries?.every(l => l.name.includes('SYS'))).toBe(true);

    const libraries = ['QSYSINC', 'QGPL', 'QTEMP'];
    const multipleLibraries = await content?.getLibraries({ library: libraries.join(',') });
    expect(multipleLibraries?.length).toBe(libraries.length);
    expect(libraries.every(l => multipleLibraries.some(o => o.name === l))).toBe(true);
  });

  it('getLibraries (regexp filters)', async () => {
    const content = connection.getContent();

    const qsysLibraries = await content?.getLibraries({ library: '^.*SYS[^0-9]*$', filterType: 'regex' });
    expect(qsysLibraries?.length).not.toBe(0);
    expect(qsysLibraries?.every(l => /^.*SYS[^0-9]*$/.test(l.name))).toBe(true);
  });

  it('getObjectList (advanced filtering)', async () => {
    const content = connection.getContent();
    const objects = await content?.getObjectList({ library: 'QSYSINC', object: 'L*OU*' });

    expect(objects?.length).not.toBe(0);
    expect(objects?.map(o => o.name).every(n => n.startsWith('L') && n.includes('OU'))).toBe(true);
  });

  it('getMemberList (SQL, no filter)', async () => {
    const content = connection.getContent();

    let members = await content?.getMemberList({ library: 'qsysinc', sourceFile: 'mih', members: '*inxen' });

    for (const member of members) {
      expect(member.name.endsWith(`INXEN`)).toBeTruthy();
    }

    members = await content?.getMemberList({ library: 'qsysinc', sourceFile: 'mih' });

    const actbpgm = members?.find(mbr => mbr.name === 'ACTBPGM');

    expect(actbpgm?.name).toBe('ACTBPGM');
    expect(actbpgm?.extension).toBe('C');
    expect(actbpgm?.text).toBe('ACTIVATE BOUND PROGRAM');
    expect(actbpgm?.library).toBe('QSYSINC');
    expect(actbpgm?.file).toBe('MIH');
  });

  it('getMemberList (advanced filtering)', async () => {
    const content = connection.getContent();

    const members = await content?.getMemberList({ library: 'QSYSINC', sourceFile: 'QRPGLESRC', members: 'SYS*,I*,*EX' });
    expect(members?.length).not.toBe(0);
    expect(members!.map(m => m.name).every(n => n.startsWith('SYS') || n.startsWith('I') || n.endsWith('EX'))).toBe(true);

    const membersRegex = await content?.getMemberList({ library: 'QSYSINC', sourceFile: 'QRPGLESRC', members: '^QSY(?!RTV).*$', filterType: 'regex' });
    expect(membersRegex?.length).not.toBe(0);
    expect(membersRegex!.map(m => m.name).every(n => n.startsWith('QSY') && !n.includes('RTV'))).toBe(true);
  });

  it('getMemberList (member text filtering)', async () => {
    const content = connection.getContent();

    // QSYSINC/H/MATH has member text "STANDARD HEADER FILE MATH"

    // Simple filter type
    const membersGlob = await content?.getMemberList({ library: 'QSYSINC', sourceFile: 'H', members: ['MATH'], memberText: '*HEADER*' });
    expect(membersGlob?.length).not.toBe(0);
    expect(membersGlob!.every(m => m.text?.toUpperCase().includes('HEADER'))).toBe(true);

    // Regex filter type
    const membersRegex = await content?.getMemberList({ library: 'QSYSINC', sourceFile: 'H', members: ['MATH'], memberText: 'STANDARD.*MATH', filterType: 'regex' });
    expect(membersRegex?.length).not.toBe(0);
    expect(membersRegex!.every(m => /STANDARD.*MATH/i.test(m.text || ''))).toBe(true);
  });

  it('getMemberList (date filtering)', async () => {
    const content = connection.getContent();
    const tempLib = connection.getConfig().tempLibrary;
    const sourceFile = Tools.makeid(8);

    const toDateString = (d: Date) => d.toISOString().slice(0, 10);
    const currentDate = new Date();
    const pastDate = toDateString(new Date(currentDate.getFullYear() - 1, currentDate.getMonth(), currentDate.getDate()));
    const futureDate = toDateString(new Date(currentDate.getFullYear() + 1, currentDate.getMonth(), currentDate.getDate()));

    try {
      const createSPF = await connection.runCommand({ command: `QSYS/CRTSRCPF FILE(${tempLib}/${sourceFile}) RCDLEN(112)`, noLibList: true });
      expect(createSPF.code).toBe(0);

      const addMbr = await connection.runCommand({ command: `QSYS/ADDPFM FILE(${tempLib}/${sourceFile}) MBR(MBRTEST) SRCTYPE(TXT) TEXT('Test member')` });
      expect(addMbr.code).toBe(0);

      // Past created date
      const createdPast = await content?.getMemberList({ library: tempLib, sourceFile, memberCreated: pastDate });
      expect(createdPast?.length).not.toBe(0);

      // Future created date
      const createdFuture = await content?.getMemberList({ library: tempLib, sourceFile, memberCreated: futureDate });
      expect(createdFuture?.length).toBe(0);

      // Past changed date
      const changedPast = await content?.getMemberList({ library: tempLib, sourceFile, memberChanged: pastDate });
      expect(changedPast?.length).not.toBe(0);

      // Future changed date
      const changedFuture = await content?.getMemberList({ library: tempLib, sourceFile, memberChanged: futureDate });
      expect(changedFuture?.length).toBe(0);

      // Both past created and changed date
      const bothPast = await content?.getMemberList({ library: tempLib, sourceFile, memberCreated: pastDate, memberChanged: pastDate });
      expect(bothPast?.length).not.toBe(0);

      // Both future created and changed date
      const bothFuture = await content?.getMemberList({ library: tempLib, sourceFile, memberCreated: futureDate, memberChanged: futureDate });
      expect(bothFuture?.length).toBe(0);
    }
    finally {
      await connection.runCommand({ command: `QSYS/DLTF FILE(${tempLib}/${sourceFile})`, noLibList: true });
    }
  });

  it('toCl', () => {
    const command = connection.getContent().toCl("TEST", {
      ZERO: 0,
      NONE: '*NONE',
      EMPTY: `''`,
      OBJNAME: `OBJECT`,
      OBJCHAR: `ObJect`,
      IFSPATH: `/hello/world`
    });

    expect(command).toBe("TEST ZERO(0) NONE(*NONE) EMPTY('') OBJNAME(OBJECT) OBJCHAR('ObJect') IFSPATH('/hello/world')");
  });

  it('Check object (no exist)', async () => {
    const content = connection.getContent();

    const exists = await content?.checkObject({ library: 'QSYSINC', name: 'BOOOP', type: '*FILE' });
    expect(exists).toBe(false);
  });

  it('Check object (source member)', async () => {
    const content = connection.getContent();

    const exists = await content?.checkObject({ library: 'QSYSINC', name: 'H', type: '*FILE', member: 'MATH' });
    expect(exists).toBeTruthy();
  });

  it('Test member details', async () => {
    const content = connection.getContent()
    const [memberInfoA] = await content.getMemberList({ library: `QSYSINC`, sourceFile: `H`, members: `MATH` });
    expect(memberInfoA).toBeTruthy();
    expect(memberInfoA.library).toBe(`QSYSINC`);
    expect(memberInfoA.file).toBe(`H`);
    expect(memberInfoA.name).toBe(`MATH`);
    expect(memberInfoA.extension).toBe(`C`);
    expect(memberInfoA.text).toBe(`STANDARD HEADER FILE MATH`);

    const [memberInfoB] = await content.getMemberList({ library: `QSYSINC`, sourceFile: `H`, members: `MEMORY` });
    expect(memberInfoB).toBeTruthy();
    expect(memberInfoB.library).toBe(`QSYSINC`);
    expect(memberInfoB.file).toBe(`H`);
    expect(memberInfoB.name).toBe(`MEMORY`);
    expect(memberInfoB.extension).toBe(`CPP`);
    expect(memberInfoB.text).toBe(`C++ HEADER`);

    const [ohnono] = await content.getMemberList({ library: `QSYSINC`, sourceFile: `H`, members: `OH_NONO` });
    expect(ohnono).toBe(undefined);

    // Check getMemberInfo for empty member.
    const library = "QTEMP";
    const sourceFile = `O_ABC`.concat(connection!.variantChars.local);
    const member = `O_ABC`.concat(connection!.variantChars.local);

    const result = await connection.runCL(`QSYS/CRTSRCPF ${library}/${sourceFile} MBR(${member})`, true);
    if (result.success) {
      const [memberInfoC] = await content.getMemberList({ library, sourceFile, members: member });
      expect(memberInfoC).toBeTruthy();
      expect(memberInfoC.library).toBe(library);
      expect(memberInfoC.file).toBe(sourceFile);
      expect(memberInfoC.name).toBe(member);
      expect(memberInfoC.created).toBeTypeOf('object');
      expect(memberInfoC.changed).toBeTypeOf('object');
    }
  });

  it('Test @clCommand + select statement', async () => {
    const [resultA] = await connection.runSQL(`@QSYS/CRTSAVF FILE(QTEMP/UNITTESTA) TEXT('Code for i test');\nSelect * From Table(QSYS2.OBJECT_STATISTICS('QTEMP', '*FILE')) Where OBJATTRIBUTE = 'SAVF';`);

    expect(resultA.OBJNAME).toBe('UNITTESTA');
    expect(resultA.OBJTEXT).toBe('Code for i test');
  });

  it('Test @clCommand with error', async () => {
    try {
      const [resultA] = await connection.runSQL(`@QSYS/CRTBNDRPG BOOP('hello world');\nSelect * From Table(QSYS2.OBJECT_STATISTICS('QTEMP', '*FILE')) Where OBJATTRIBUTE = 'SAVF';`);
      expect(resultA).toBeDefined(); // Never reaches here
    } catch (e: any) {
      expect(e).toBeInstanceOf(Tools.SqlError);
      expect(e.cause).toBeDefined();
      expect(e.cause.command).toBe(`QSYS/CRTBNDRPG BOOP('hello world')`);
      expect(e.cause.jobLog).toBeDefined();
    }
  });

  it('should get attributes', async () => {
    const content = connection.getContent()
    await connection.withTempDirectory(async directory => {
      expect((await connection.sendCommand({ command: 'echo "I am a test file" > test.txt', directory })).code).toBe(0);
      const fileAttributes = await content.getAttributes(posix.join(directory, 'test.txt'), 'DATA_SIZE', 'OBJTYPE');
      expect(fileAttributes).toBeTruthy();
      expect(fileAttributes!.OBJTYPE).toBe('*STMF');
      expect(fileAttributes!.DATA_SIZE).toBe('17');

      const directoryAttributes = await content.getAttributes(directory, 'DATA_SIZE', 'OBJTYPE');
      expect(directoryAttributes).toBeTruthy();
      expect(directoryAttributes!.OBJTYPE).toBe('*DIR');
      expect(directoryAttributes!.DATA_SIZE).toBe('8192');
    });

    const qsysLibraryAttributes = await content.getAttributes('/QSYS.LIB/QSYSINC.LIB', 'ASP', 'OBJTYPE');
    expect(qsysLibraryAttributes).toBeTruthy();
    expect(qsysLibraryAttributes!.OBJTYPE).toBe('*LIB');
    expect(qsysLibraryAttributes!.ASP).toBe('1');

    const qsysFileAttributes = await content.getAttributes({ library: "QSYSINC", name: "H" }, 'ASP', 'OBJTYPE');
    expect(qsysFileAttributes).toBeTruthy();
    expect(qsysFileAttributes!.OBJTYPE).toBe('*FILE');
    expect(qsysFileAttributes!.ASP).toBe('1');

    const qsysMemberAttributes = await content.getAttributes({ library: "QSYSINC", name: "H", member: "MATH" }, 'ASP', 'OBJTYPE');
    expect(qsysMemberAttributes).toBeTruthy();
    expect(qsysMemberAttributes!.OBJTYPE).toBe('*MBR');
    expect(qsysMemberAttributes!.ASP).toBe('1');
  });

  it('should count members', async () => {
    const content = connection.getContent()
    const tempLib = connection.getConfig().tempLibrary;
    if (tempLib) {
      const file = Tools.makeid(8);
      const deleteSPF = async () => await connection.runCommand({ command: `QSYS/DLTF FILE(${tempLib}/${file})`, noLibList: true });
      await deleteSPF();
      const createSPF = await connection.runCommand({ command: `QSYS/CRTSRCPF FILE(${tempLib}/${file}) RCDLEN(112)`, noLibList: true });
      if (createSPF.code === 0) {
        try {
          const expectedCount = Math.floor(Math.random() * (10 - 5 + 1)) + 5;
          for (let i = 0; i < expectedCount; i++) {
            const createMember = await connection.runCommand({ command: `QSYS/ADDPFM FILE(${tempLib}/${file}) MBR(MEMBER${i}) SRCTYPE(TXT)` });
            if (createMember.code) {
              throw new Error(`Failed to create member ${tempLib}/${file},MEMBER${i}: ${createMember.stderr}`);
            }
          }

          const count = await content.countMembers({ library: tempLib, name: file });
          expect(count).toBe(expectedCount);
        } finally {
          await deleteSPF();
        }
      } else {
        throw new Error(`Failed to create source physical file ${tempLib}/${file}: ${createSPF.stderr}`);
      }
    } else {
      throw new Error("No temporary library defined in configuration");
    }
  });

  it('isDirectory', async () => {
    const content = connection.getContent();
    await connection.withTempDirectory(async tempDir => {
      const subDir = `${tempDir}/sub dir`;
      const file = `${tempDir}/file`;
      const missing = `${tempDir}/${Tools.makeid(20)}`;
      expect((await connection.sendCommand({ command: `mkdir "${subDir}" && touch "${file}"` })).code).toBe(0);

      expect(await content.isDirectory(tempDir)).toBe(true);
      expect(await content.isDirectory(subDir)).toBe(true);
      expect(await content.isDirectory(file)).toBe(false);
      expect(await content.isDirectory(missing)).toBe(false);

      // Several paths at once, in the same order
      expect(await content.isDirectory([tempDir, missing, subDir, file])).toEqual([true, false, true, false]);
      expect(await content.isDirectory([])).toEqual([]);
    });
  });

  it('should create streamfile', async () => {
    const content = connection.getContent()
    await connection.withTempDirectory(async dir => {
      const file = posix.join(dir, Tools.makeid());
      const fileExists = async () => content.testStreamFile(file, "f");
      expect(await fileExists()).toBe(false);
      await content.createStreamFile(file);
      expect(await fileExists()).toBe(true);
      const attributes = await content.getAttributes(file, "CCSID");
      expect(attributes).toBeTruthy();
      expect(attributes!.CCSID).toBe("1208");
    });
  });

  it('should handle long library name', async () => {
    const content = connection.getContent()
    const longName = Tools.makeid(18);
    const shortName = Tools.makeid(8);
    const createLib = await connection.runCommand({ command: `QSYS/RUNSQL 'create schema "${longName}" for ${shortName}' commit(*none)`, noLibList: true });
    if (createLib.code === 0) {
      try {
        const asp = await connection.getLibraryIAsp(shortName);
        await connection.runCommand({ command: `QSYS/CRTSRCPF FILE(${shortName}/SFILE) MBR(MBR) TEXT('Test long library name')` });

        const libraries = await content.getLibraries({ library: `${shortName}` });
        expect(libraries?.length).toBe(1);

        const objects = await content.getObjectList({ library: `${shortName}`, types: [`*SRCPF`], object: `SFILE` });
        expect(objects?.length).toBe(1);
        expect(objects[0].type).toBe(`*FILE`);
        expect(objects[0].text).toBe(`Test long library name`);

        const memberCount = await content.countMembers({ library: `${shortName}`, name: `SFILE`, asp });
        expect(memberCount).toBe(1);
        const members = await content.getMemberList({ library: `${shortName}`, sourceFile: `SFILE` });

        expect(members?.length).toBe(1);
      }
      finally {
        // The job goes into MSGW (message waiting) status with message CPA7025 "Receiver QSQJRN0001 in <name> never fully saved. (I C)"
        // We need to add a reply list entry and change the job to use the system reply list

        // Add reply list entry to automatically reply to CPA7025 with 'I'
        await connection.runCommand({
          command: `QSYS/ADDRPYLE SEQNBR(9999) MSGID(CPA7025) RPY('I')`,
        });

        // Change job to use system reply list
        await connection.runCommand({
          command: `QSYS/CHGJOB INQMSGRPY(*SYSRPYL)`,
        });

        try {
          // Now drop the schema - it will automatically reply to CPA7025
          await connection.runCommand({
            command: `QSYS/RUNSQL 'drop schema "${longName}"' commit(*none)`,
            noLibList: true
          });
        } finally {
          // Restore job to default inquiry message reply
          await connection.runCommand({
            command: `QSYS/CHGJOB INQMSGRPY(*RQD)`,
          });

          // Clean up the reply list entry
          await connection.runCommand({
            command: `QSYS/RMVRPYLE SEQNBR(9999)`,
          });
        }
      }
    } else {
      throw new Error(`Failed to create schema "${longName}"`);
    }
  });

  it('getModuleExport', async () => {
    const content = connection.getContent();
    const tempLib = "QTEMP";
    const id = `${Tools.makeid().toUpperCase()}`;
    await connection.withTempDirectory(async directory => {
      const source = `${directory}/vscodetemp-${id}.clle`;
      try {
        await content.runStatements(/* sql */
          `CALL QSYS2.IFS_WRITE(PATH_NAME =>'${source}', 
                           LINE => 'PGM', 
                           OVERWRITE => 'NONE', 
                           END_OF_LINE => 'CRLF')`,
          /* sql */
          `CALL QSYS2.IFS_WRITE(PATH_NAME =>'${source}', 
                           LINE => 'ENDPGM', 
                           OVERWRITE => 'APPEND', 
                           END_OF_LINE => 'CRLF')`,
        );

        await connection.runCL(`QSYS/CRTCLMOD MODULE(${tempLib}/${id}) SRCSTMF('${source}')`, true);

        const exports: ModuleExport[] = await content.getModuleExports(tempLib, id);
        expect(exports.length).toBe(1);
        expect(exports.at(0)?.symbolName).toBe(id);
      } finally {
        await connection!.runCommand({
          command: `QSYS/DLTMOD MODULE(${tempLib}/${id})`,
          environment: 'ile'
        });
      }
    });
  });

  it('getProgramExportImportInfo', async () => {
    const content = connection.getContent();
    const tempLib = "QTEMP";
    const id = `${Tools.makeid().toUpperCase()}`;
    await connection.withTempDirectory(async directory => {
      const source = `${directory}/vscodetemp-${id}.clle`;
      const createSRVPGM = await connection.runSQL([
        `CALL QSYS2.IFS_WRITE(PATH_NAME =>'${source}', 
                           LINE => 'PGM', 
                           OVERWRITE => 'NONE', 
                           END_OF_LINE => 'CRLF')`,
        `CALL QSYS2.IFS_WRITE(PATH_NAME =>'${source}', 
                           LINE => 'ENDPGM', 
                           OVERWRITE => 'APPEND', 
                           END_OF_LINE => 'CRLF')`,
        `@QSYS/CRTCLMOD MODULE(${tempLib}/${id}) SRCSTMF('${source}')`,
        `@QSYS/CRTSRVPGM SRVPGM(${tempLib}/${id}) MODULE(${tempLib}/${id}) EXPORT(*ALL)`
      ]);

      const info: ProgramExportImportInfo[] = (await content.getProgramExportImportInfo(tempLib, id, '*SRVPGM'))
        .filter(info => info.symbolUsage === '*PROCEXP');

      expect(info.length).toBe(1);
      expect(info.at(0)?.symbolName).toBe(id);
    });
  });

  it('Copy and move streamfiles', async () => {
    const content = connection.getContent();
    await connection.withTempDirectory(async directory => {
      const checkFile = async (path: string, ccsid: number) => {
        expect(await content.testStreamFile(path, "w")).toBe(true);
        const attributes = await content.getAttributes(path, "CCSID");
        expect(attributes).toBeDefined();
        expect(attributes!["CCSID"]).toBe(String(ccsid));
      }

      const unicodeFile = "unicode";
      const ccsid37File = "ccsid37";

      await content.createStreamFile(`${directory}/${unicodeFile}`);
      await checkFile(`${directory}/${unicodeFile}`, 1208);
      await content.createStreamFile(`${directory}/${ccsid37File}`);
      await connection.sendCommand({ command: `${connection.remoteFeatures.attr} ${directory}/${ccsid37File} CCSID=37` });
      await checkFile(`${directory}/${ccsid37File}`, 37);
      const files = [`${directory}/${unicodeFile}`, `${directory}/${ccsid37File}`];

      expect((await connection.sendCommand({ command: `mkdir ${directory}/copy` })).code).toBe(0);
      expect((await content.copy(files, `${directory}/copy`)).code).toBe(0);
      expect(await content.testStreamFile(`${directory}/${unicodeFile}`, "f")).toBe(true);
      expect(await content.testStreamFile(`${directory}/${ccsid37File}`, "f")).toBe(true);
      await checkFile(`${directory}/copy/${unicodeFile}`, 1208);
      await checkFile(`${directory}/copy/${ccsid37File}`, 37);

      expect((await connection.sendCommand({ command: `mkdir ${directory}/move` })).code).toBe(0);
      expect((await content.move(files, `${directory}/move`)).code).toBe(0);
      expect(await content.testStreamFile(`${directory}/${unicodeFile}`, "f")).toBe(false);
      expect(await content.testStreamFile(`${directory}/${ccsid37File}`, "f")).toBe(false);
      await checkFile(`${directory}/move/${unicodeFile}`, 1208);
      await checkFile(`${directory}/move/${ccsid37File}`, 37);
    });
  });

  it('Get new libl', async () => {
    const newLibl = await connection.getContent().getLibraryListFromCommand(`CHGLIBL CURLIB(SYSTOOLS)`);
    expect(newLibl?.currentLibrary).toBe(`SYSTOOLS`);
  });

  it('uploadMemberContent on non-existent member', async () => {
    const content = connection.getContent();
    const tempLib = connection.getConfig().tempLibrary;
    const sourceFile = Tools.makeid(8);
    const member = Tools.makeid(8);

    try {
      const createSPF = await connection.runCommand({ command: `QSYS/CRTSRCPF FILE(${tempLib}/${sourceFile}) RCDLEN(112)`, noLibList: true });
      expect(createSPF.code).toBe(0);

      const uploaded = await content.uploadMemberContent(tempLib, sourceFile, member, `CONTENT`, `RPGLE`);
      expect(uploaded).toBe(true);

      const [memberInfo] = await content.getMemberList({ library: tempLib, sourceFile, members: member });
      expect(memberInfo).toBeDefined();
      expect(memberInfo.name).toBe(member.toUpperCase());
      expect(memberInfo.extension).toBe(`RPGLE`);
    } finally {
      await connection.runCommand({ command: `QSYS/DLTF FILE(${tempLib}/${sourceFile})`, noLibList: true });
    }
  });

  enum Protection {
    Protected = 'protected',
    NotProtected = 'not-protected'
  }

  it.each([
    // protectedPath without a wildcard: exact path and everything beneath it
  { protectedPath: '/home/USERNAME/docs/a', path: '/home/USERNAME/docs/a', expected: Protection.Protected },
  { protectedPath: '/home/USERNAME/docs/a', path: '/home/USERNAME/docs/a/x/y', expected: Protection.Protected },
  { protectedPath: '/home/USERNAME/docs/a', path: '/home/USERNAME/docs/A', expected: Protection.Protected },    
  { protectedPath: '/home/USERNAME/docs/a', path: '/home/USERNAME/docs/abc', expected: Protection.NotProtected }, 
  { protectedPath: '/home/USERNAME/docs/a', path: '/home/USERNAME/docs/a.txt', expected: Protection.NotProtected },
  { protectedPath: '/home/USERNAME/docs/a', path: '/home/USERNAME/docs/b', expected: Protection.NotProtected },
  { protectedPath: '/home/USERNAME/docs/a', path: '/home/USERNAME/docs', expected: Protection.NotProtected }, 
  // Trailing slash in the protectedPath behaves the same as without
  { protectedPath: '/home/USERNAME/docs/a/', path: '/home/USERNAME/docs/a', expected: Protection.Protected },
  { protectedPath: '/home/USERNAME/docs/a/', path: '/home/USERNAME/docs/abc', expected: Protection.NotProtected },
  // Explicit * wildcard: stays within one segment, plus everything beneath
  { protectedPath: '/home/USERNAME/docs/a*', path: '/home/USERNAME/docs/a', expected: Protection.Protected },
  { protectedPath: '/home/USERNAME/docs/a*', path: '/home/USERNAME/docs/abc', expected: Protection.Protected },
  { protectedPath: '/home/USERNAME/docs/a*', path: '/home/USERNAME/docs/a.txt', expected: Protection.Protected },
  { protectedPath: '/home/USERNAME/docs/a*', path: '/home/USERNAME/docs/abc/deep/file', expected: Protection.Protected },
  { protectedPath: '/home/USERNAME/docs/a*', path: '/home/USERNAME/docs/b', expected: Protection.NotProtected },
  { protectedPath: '/home/USERNAME/docs/a*', path: '/home/USERNAME/docs/ba', expected: Protection.NotProtected },
  // Explicit ? wildcard: exactly one character
  { protectedPath: '/tmp/file?', path: '/tmp/file1', expected: Protection.Protected },
  { protectedPath: '/tmp/file?', path: '/tmp/file1/x', expected: Protection.Protected },
  { protectedPath: '/tmp/file?', path: '/tmp/file', expected: Protection.NotProtected },
  { protectedPath: '/tmp/file?', path: '/tmp/file12', expected: Protection.NotProtected },
  // /QOpenSys paths are case-sensitive
  { protectedPath: '/QOpenSys/secret', path: '/QOpenSys/secret', expected: Protection.Protected },
  { protectedPath: '/QOpenSys/secret', path: '/QOpenSys/secret/x', expected: Protection.Protected },
  { protectedPath: '/QOpenSys/secret', path: '/QOpenSys/Secret', expected: Protection.NotProtected },
  { protectedPath: '/qopensys/secret', path: '/QOpenSys/secret', expected: Protection.Protected },
  { protectedPath: '/QOpenSys/secret', path: '/QOpenSys/secretary', expected: Protection.NotProtected },
  // ...but not the QOpenSys name itself
  { protectedPath: '/QOpenSys/secret', path: '/qopensys/secret', expected: Protection.Protected },
  { protectedPath: '/QOpenSys/secret', path: '/QOPENSYS/secret/x', expected: Protection.Protected },
  { protectedPath: '/qopensys/secret', path: '/qopensys/Secret', expected: Protection.NotProtected },
  { protectedPath: '/qopensysdata/secret', path: '/QOpenSysData/Secret/x', expected: Protection.Protected },
  // Root protects everything
  { protectedPath: '/', path: '/anything/at/all', expected: Protection.Protected },
  // No wildcards for libraries
  { protectedPath: 'MYLIB', path: 'MYLIB', expected: Protection.Protected },
  { protectedPath: 'PROD*', path: 'PRODLIB', expected: Protection.NotProtected },
  { protectedPath: '*', path: '/home/USERNAME', expected: Protection.NotProtected }
  ])
  ('if $protectedPath, then $path is $expected', async ({protectedPath, path, expected}) => {
    const content = connection.getContent();
    const config = connection.getConfig();
    const savedProtectedPaths = config.protectedPaths;
    config.protectedPaths = [protectedPath];
    try {      
      const result = content.isProtectedPath(path) ? Protection.Protected : Protection.NotProtected;
      expect(result).toBe(expected);
    }
    finally {
      config.protectedPaths = savedProtectedPaths;
    }
  });

  it('isProtectedPath picks up changes to the protected paths', () => {
    const content = connection.getContent();
    const config = connection.getConfig();
    const savedProtectedPaths = config.protectedPaths;
    try {
      config.protectedPaths = ['/home/a'];
      expect(content.isProtectedPath('/home/a/x')).toBe(true);
      expect(content.isProtectedPath('/home/b/x')).toBe(false);

      config.protectedPaths.push('/home/b');
      expect(content.isProtectedPath('/home/b/x')).toBe(true);

      config.protectedPaths = [];
      expect(content.isProtectedPath('/home/a/x')).toBe(false);
    }
    finally {
      config.protectedPaths = savedProtectedPaths;
    }
  });
});

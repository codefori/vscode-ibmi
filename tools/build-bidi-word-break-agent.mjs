import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';
import mapepire from '@ibm/mapepire-js';
const { SERVER_FILE_PREFIX, VERSION } = mapepire;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const build = fs.mkdtempSync(path.join(root, '.bidi-agent-build-'));
try {
  const server = path.join(root, `node_modules/@ibm/mapepire-js/dist/${SERVER_FILE_PREFIX}${VERSION}.jar`);
  execFileSync('java', ['-m', 'jdk.compiler/com.sun.tools.javac.Main', '-source', '8', '-target', '8', '-Xlint:-options', '-g:none',
    '-cp', server, '-d', build, path.join(root, 'tools/bidi-word-break/BidiWordBreakAgent.java')], { stdio: 'inherit' });
  const jar = new AdmZip();
  jar.addFile('META-INF/MANIFEST.MF', Buffer.from('Manifest-Version: 1.0\r\nPremain-Class: codefori.bidi.BidiWordBreakAgent\r\n\r\n'));
  for (const name of fs.readdirSync(path.join(build, 'codefori/bidi')).sort()) {
    jar.addFile(`codefori/bidi/${name}`, fs.readFileSync(path.join(build, 'codefori/bidi', name)));
  }
  for (const entry of jar.getEntries()) entry.header.time = new Date('1980-01-01T00:00:00Z');
  const target = path.join(root, 'resources/bidi-word-break-agent.jar');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  jar.writeZip(target);
  console.log(`Built ${target}`);
} finally {
  fs.rmSync(build, { recursive: true, force: true });
}

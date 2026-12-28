import IBMi from './IBMi';
import { Tools } from './Tools';
import { CommandResult, IBMiMember, SearchHit, SearchResults } from './types';

export namespace SearchTools {

  function parseHitPath(hit: SearchHit): IBMiMember {
    const parts = hit.path.split('/');
    if (parts.length == 4) {
      parts.shift();
    }
    return {
      library: parts[0],
      file: parts[1],
      name: parts[2],
      extension: ''
    };
  }

  export async function searchMembers(connection: IBMi, library: string, sourceFile: string, searchTerm: string, members: string | IBMiMember[], readOnly?: boolean,): Promise<SearchResults> {
    const config = connection.getConfig();
    const content = connection.getContent();

    if (connection && config && content) {
      let detailedMembers: IBMiMember[] | undefined;
      let memberFilter: string | undefined;

      const pfgrep = connection.remoteFeatures.pfgrep;

      if (typeof members === `string`) {
        memberFilter = quoteGlob(connection.upperCaseName(
          connection.sysNameInAmerican(`${members}.MBR`)
        ));
      } else
        if (Array.isArray(members)) {
          if (!members.length) {
            // Without files, grep would read stdin
            return { term: searchTerm, hits: [] };
          }

          detailedMembers = members;
          memberFilter = members.map(member => quoteGlob(connection.sysNameInAmerican(`${member.name}.MBR`))).join(` `);
          if (Buffer.byteLength(memberFilter) > connection.maximumArgsLength) {
            memberFilter = "*.MBR";
          }
        }

      // First, let's fetch the ASP info
      const asp = await connection.getLibraryIAsp(library);

      // Then search the members
      var result: CommandResult | undefined = undefined;
      if (pfgrep) {
        // pfgrep vs. qshell grep difference: uses -r for recursion instead of -R
        // (GNU/BSD grep treat them the same); we don't use recursion yet though...
        // older versions before 0.4 need -t to trim whitespace, 0.4 inverts the flag
        const command = `${pfgrep} -insHr -F ${singleQuote(searchTerm)} ${memberFilter}`;
        result = await connection.sendCommand({
          command: command,
          directory: connection.sysNameInAmerican(`${asp ? `/${asp}` : ``}/QSYS.LIB/${library}.LIB/${sourceFile}.FILE`)
        });
      } else {
        // QShell must expand the glob: passing the expanded member list from PASE makes qsh abort (#3562)
        const script = `/usr/bin/grep -insHR -F ${singleQuote(searchTerm)} ${memberFilter}`;
        const command = `/QOpenSys/usr/bin/qsh -c ${singleQuote(script)}`;
        result = await connection.sendCommand({
          command: command,
          directory: connection.sysNameInAmerican(`${asp ? `/${asp}` : ``}/QSYS.LIB/${library}.LIB/${sourceFile}.FILE`)
        });
      }

      if (!result.stderr) {
        let hits = parseGrepOutput(
          result.stdout || '', readOnly || content.isProtectedPath(library),
          path => connection.sysNameInLocal(`${library}/${sourceFile}/${path.replace(/\.MBR$/, '')}`)
        );

        if (detailedMembers) {
          // If the user provided a list of members, we need to filter the results to only include those members
          hits = hits.filter(hit => {
            const hitMember = parseHitPath(hit);
            return detailedMembers!.some(member => member.name === hitMember.name && member.library === hitMember.library && member.file === hitMember.file);
          });

        } else if (hits.length) {
          // Else, we need to fetch the member info for each hit so we can display the correct extension
          detailedMembers = await connection.getContent().getMemberList({ library, sourceFile, members: hits.map(parseHitPath).map(m => m.name) });
        }

        // Then fix the extensions in the hit
        for (const hit of hits) {
          const hitMember = parseHitPath(hit);
          const foundMember = detailedMembers?.find(member => member.name === hitMember.name && member.library === hitMember.library && member.file === hitMember.file);

          if (foundMember) {
            hit.path = connection.sysNameInLocal(`${asp ? `${asp}/` : ``}${foundMember.library}/${foundMember.file}/${foundMember.name}.${foundMember.extension}`);
          }
        }

        return {
          term: searchTerm,
          hits
        }
      }
      else {
        throw new Error(result.stderr);
      }
    }
    else {
      throw new Error("Please connect to an IBM i");
    }
  }

  function ignoredDirsExpression() {
    const dirsToIgnore = IBMi.connectionManager.get<string[]>(`grepIgnoreDirs`) || [];
    return dirsToIgnore.map(dir => `-type d -path ${singleQuote(`*/${dir}`)} -prune -o`).join(` `);
  }

  // `Ab*` -> `[aA][bB]\*`: PASE's find has no -iname
  function toCaseInsensitiveGlob(term: string) {
    return [...term].map(char => {
      const lower = char.toLowerCase();
      const upper = char.toUpperCase();
      if (lower !== upper) {
        return `[${lower}${upper}]`;
      }
      return `*?[]\\`.includes(char) ? `\\${char}` : char;
    }).join(``);
  }

  function checkForErrors(result: CommandResult) {
    const errors = result.stderr.trim().split(`\n`).filter(Boolean);
    if (!result.stdout.trim() && errors.length) {
      throw new Error(errors.length > 3 ? [...errors.slice(0, 3), `...`].join(`\n`) : errors.join(`\n`));
    }
  }

  export async function searchIFS(connection: IBMi, path: string, searchTerm: string): Promise<SearchResults | undefined> {
    if (connection) {
      const grep = connection.remoteFeatures.grep;

      if (grep) {
        //PASE's find: GNU find and grep -r fail on some systems with `Invalid argument`
        const grepRes = await connection.sendCommand({
          command: `/QOpenSys/usr/bin/find ${Tools.escapePath(path)} ${ignoredDirsExpression()} -type f -exec ${grep} -inH -F -e ${singleQuote(searchTerm)} {} +`
        });

        checkForErrors(grepRes);
        if (grepRes.stdout) {
          return {
            term: searchTerm,
            hits: parseGrepOutput(grepRes.stdout)
          }
        }

      } else {
        throw new Error(`Grep must be installed on the remote system.`);
      }
    }
    else {
      throw new Error("Please connect to an IBM i");
    }
  }

  export async function findIFS(connection: IBMi, path: string, findTerm: string): Promise<SearchResults | undefined> {
    if (connection) {
      //PASE's find: GNU find fails on some systems with `Invalid argument`
      const findRes = await connection.sendCommand({
        command: `/QOpenSys/usr/bin/find ${Tools.escapePath(path)} ${ignoredDirsExpression()} -type f -name ${singleQuote(`*${toCaseInsensitiveGlob(findTerm)}*`)} -print`
      });

      checkForErrors(findRes);
      if (findRes.stdout) {
        return {
          term: findTerm,
          hits: parseFindOutput(findRes.stdout),
          ...(findRes.stderr ? { warnings: parseFindOutput(findRes.stderr) } : {})
        }
      }
    }
    else {
      throw new Error("Please connect to an IBM i");
    }
  }

  function parseFindOutput(output: string, readonly?: boolean, pathTransformer?: (path: string) => string): SearchHit[] {
    const results: SearchHit[] = [];
    for (const line of output.split('\n')) {
      const path = pathTransformer?.(line) || line;
      results.push(results.find(r => r.path === path) || { path, readonly, lines: [] });
    }
    return results;
  }

  function parseGrepOutput(output: string, readonly?: boolean, pathTransformer?: (path: string) => string): SearchHit[] {
    const results: SearchHit[] = [];
    for (const line of output.split('\n')) {
      if (line && !line.startsWith(`Binary`)) {
        const parts = line.split(`:`); //path:line
        const path = pathTransformer?.(parts[0]) || parts[0];
        let result = results.find(r => r.path === path);
        if (!result) {
          result = {
            path,
            lines: [],
            readonly,
          };
          results.push(result);
        }

        const contentIndex = nthIndex(line, `:`, 2);
        if (contentIndex >= 0) {
          const curContent = line.substring(contentIndex + 1);
          result.lines.push({
            number: Number(parts[1]),
            content: curContent
          })
        }
      }
    }

    return results;
  }

  function singleQuote(value: string): string {
    return `'${value.replaceAll(`'`, `'\\''`)}'`;
  }

  // $AB*.MBR -> '$AB'*'.MBR'
  function quoteGlob(pattern: string): string {
    return pattern.split(`*`).map(singleQuote).join(`*`);
  }

  function nthIndex(aString: string, pattern: string, n: number) {
    let index = -1;
    while (n-- && index++ < aString.length) {
      index = aString.indexOf(pattern, index);
      if (index < 0) break;
    }
    return index;
  }
}

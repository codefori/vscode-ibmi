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
        // Escape shell special characters, but not wildcards
        memberFilter = connection.upperCaseName(
          connection.sysNameInAmerican(`${members}.MBR`)
        ).replace(/[$#]/g, c => `\\${c}`);
      } else
        if (Array.isArray(members)) {
          if (!members.length) {
            // Without files, grep would read stdin
            return { term: searchTerm, hits: [] };
          }

          detailedMembers = members;
          memberFilter = members.map(member => `'${connection.sysNameInAmerican(member.name).replaceAll("'", "'\\''")}.MBR'`).join(` `);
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
        const command = `${pfgrep} -insHr -F "${sanitizeSearchTerm(searchTerm)}" ${memberFilter}`;
        result = await connection.sendCommand({
          command: command,
          directory: connection.sysNameInAmerican(`${asp ? `/${asp}` : ``}/QSYS.LIB/${library}.LIB/${sourceFile}.FILE`)
        });
      } else {
        //create a symlink of qsh named grep so we can invoke grep and use " and ' in the search term
        //(why use a symlink: https://kadler.io/blog/2018-05-29-calling-qsh-utilities-from-pase/#diving-under-the-hood)
        const grep = `${config.tempDir}/grep`;
        const command = `ln -sf /QOpenSys/usr/bin/qsh ${grep} && ${grep} -insHR -F "${sanitizeSearchTerm(searchTerm)}" ${memberFilter}`;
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

  export async function searchIFS(connection: IBMi, path: string, searchTerm: string): Promise<SearchResults | undefined> {
    if (connection) {
      const grep = connection.remoteFeatures.grep;

      if (grep) {
        const dirsToIgnore = IBMi.connectionManager.get<string[]>(`grepIgnoreDirs`) || [];
        let ignoreString = ``;

        if (dirsToIgnore.length > 0) {
          ignoreString = dirsToIgnore.map(dir => `--exclude-dir=${dir}`).join(` `);
        }

        const grepRes = await connection.sendCommand({
          command: `${grep} -inr -F -f - ${ignoreString} ${Tools.escapePath(path)}`,
          stdin: searchTerm
        });

        if (grepRes.code == 0 || grepRes.stdout) {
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
      const find = connection.remoteFeatures.find;

      if (find) {
        const dirsToIgnore = IBMi.connectionManager.get<string[]>(`grepIgnoreDirs`) || [];
        let ignoreString = ``;

        if (dirsToIgnore.length > 0) {
          ignoreString = dirsToIgnore.map(dir => `-type d -path '*/${dir}' -prune -o`).join(` `);
        }

        const findRes = await connection.sendCommand({
          command: `${find} ${Tools.escapePath(path)} ${ignoreString} -type f -iname '*${findTerm}*' -print`
        });

        if (findRes.stdout) {
          return {
            term: findTerm,
            hits: parseFindOutput(findRes.stdout),
            ...(findRes.stderr ? { warnings: parseFindOutput(findRes.stderr) } : {})
          }
        }
      } else {
        throw new Error(`Find must be installed on the remote system.`);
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

  function sanitizeSearchTerm(searchTerm: string): string {
    return searchTerm.replaceAll(/\\|\$|"/g, c => `\\${c}`);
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

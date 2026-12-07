
import os from "os";
import path from "path";
import { EditorPath, IBMiMessage, IBMiMessages, QsysPath } from './types';

export namespace Tools {
  export class SqlError extends Error {
    public sqlstate: string = "0";
    constructor(message: string) {
      super(message);
    }
  }

  export interface DB2Row extends Record<string, string | number | null> { }

  export function makeid(length: number = 8) {
    let text = `O_`;
    const possible =
      `ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789`;

    for (let i = 0; i < length; i++)
      text += possible.charAt(Math.floor(Math.random() * possible.length));

    return text;
  }

  /**
   * Build the IFS path string to an object or member
   * @param library
   * @param object
   * @param member Optional
   * @param iasp Optional: an iASP name
   */
  export function qualifyPath(library: string, object: string, member?: string, iasp?: string, noEscape?: boolean) {
    [library, object] = Tools.sanitizeObjNamesForPase(library, object);
    member = member ? Tools.sanitizeObjNamesForPase(member)[0] : undefined;
    iasp = iasp ? Tools.sanitizeObjNamesForPase(iasp)[0] : undefined;

    const libraryPath = library === `QSYS` ? `QSYS.LIB` : `QSYS.LIB/${library}.LIB`;
    const filePath = object ? `${object}.FILE` : '';
    const memberPath = member ? `/${member}.MBR` : '';
    const fullPath = `${libraryPath}/${filePath}${memberPath}`;

    const result = (iasp && iasp.length > 0 ? `/${iasp}` : ``) + `/${noEscape ? fullPath : Tools.escapePath(fullPath)}`;
    return result;
  }

  /**
   * Unqualify member path from root
   */
  export function unqualifyPath(memberPath: string) {
    const pathInfo = path.posix.parse(memberPath);
    let splitPath = pathInfo.dir.split(path.posix.sep);

    // Remove use of `QSYS.LIB` two libraries in the path aren't value
    const isInQsys = splitPath.filter(part => part.endsWith(`.LIB`)).length === 2;
    if (isInQsys) {
      splitPath = splitPath.filter(part => part !== `QSYS.LIB`);
    }

    const correctedDir = splitPath.map(part => {
      const partInfo = path.posix.parse(part);
      if ([`.FILE`, `.LIB`].includes(partInfo.ext)) {
        return partInfo.name
      } else {
        return part
      }
    })
      .join(path.posix.sep);

    return path.posix.join(correctedDir, pathInfo.base);
  }

  /**
   * @param Path
   * @returns the escaped path
   */
  export function escapePath(Path: string, alreadyQuoted = false): string {
    if (alreadyQuoted) {
      return Path.replace(/"|\$|\\/g, matched => `\\`.concat(matched));
    } else {
      return Path.replace(/'|"|\$|&|\\| /g, matched => `\\`.concat(matched));
    }
  }

  export function distinct(value: any, index: number, array: any[]) {
    return array.indexOf(value) === index;
  }

  export function capitalize(text: string) {
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  export function sanitizeObjNamesForPase(...libraries: string[]): string[] {
    return libraries
      .map(library => {
        // Quote libraries starting with #
        return library.startsWith(`#`) ? `"${library}"` : library;
      });
  }

  export function parseMessages(output: string): IBMiMessages {
    const messages = output.split("\n").map(line => ({
      id: line.substring(0, line.indexOf(':')).trim(),
      text: line.substring(line.indexOf(':') + 1).trim()
    }) as IBMiMessage);
    return {
      messages,
      findId: id => messages.find(m => m.id === id)
    }
  }

  export function parseQSysPath(path: string): QsysPath {
    const parts = path.split('/').filter(Boolean);
    if (parts.length > 3) {
      return {
        asp: parts[0],
        library: parts[1],
        name: parts[2]
      }
    }
    else {
      return {
        library: parts[0],
        name: parts[1]
      }
    }
  }

  export function fileToPath(file: EditorPath): string {
    if (typeof file === "string") {
      return Tools.fixWindowsPath(file);
    }
    else {
      return file.fsPath;
    }
  }

  export function fixWindowsPath(path: string) {
    if (process.platform === `win32` && path[0] === `/`) {
      //Issue with getFile not working properly on Windows
      //when there was a / at the start.
      return path.substring(1);
    } else {
      return path;
    }
  }

  /**
   * Converts a timestamp from the attr command (in the form `Thu Dec 21 21:47:02 2023`) into a Date object
   * @param timestamp an attr timestamp string
   * @returns a Date object
   */
  export function parseAttrDate(timestamp: string) {
    const parts = /^([\w]{3}) ([\w]{3}) +([\d]+) ([\d]+:[\d]+:[\d]+) ([\d]+)$/.exec(timestamp);
    if (parts) {
      return Date.parse(`${parts[3].padStart(2, "0")} ${parts[2]} ${parts[5]} ${parts[4]} GMT`);
    }
    return 0;
  }

  /**
   * Validates a date used in a filter and returns it in its `YYYY-MM-DD` canonical form.
   * @param date a date string, expected to be in the `YYYY-MM-DD` format
   * @returns the validated date, or `undefined` if it's blank or invalid
   */
  export function parseFilterDate(date?: string) {
    const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec((date || ``).trim());
    if (parts) {
      const [year, month, day] = parts.slice(1).map(Number);
      const parsed = new Date(Date.UTC(year, month - 1, day));
      if (parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day) {
        return parts[0];
      }
    }
    return undefined;
  }

  /**
   * Transforms a file path into an OS agnostic path.
   * - Replaces full home directory path by ~
   * - Replaces all \ into / on Windows
   * 
   * @param filePath 
   * @returns 
   */
  export function normalizePath(filePath: string) {
    //Test path in lowercase since os.homedir doesn't always has the same case as filePath on Windows
    if (filePath.toLowerCase().startsWith(os.homedir().toLowerCase())) {
      filePath = path.join(`~`, filePath.substring(os.homedir().length));
    }

    return process.platform === "win32" ? filePath.replaceAll('\\', '/') : filePath;
  }

  /**
   * Transforms a normalized path into an OS specific path.
   * - Replaces ~ with the current home directory
   * - Changes all / to \ on Windows
   * @param path
   * @returns
   */
  export function resolvePath(path: string) {
    path = path.replace("~", os.homedir());
    return process.platform === "win32" ? path.replaceAll('/', '\\') : path;
  }

  /**
   * Determines if CCSID conversion should be applied based on configuration and source file CCSID.
   * @param sourceCcsid The CCSID of the source file
   * @param config Connection configuration containing conversion settings
   * @param direction Whether the member is being read or saved
   * @returns {requiresConversion, targetCcsid} - whether conversion is required and the target CCSID to use
   */
  export function determineCcsidConversion(sourceCcsid: number, config: { ccsidConversionEnabled?: boolean, ccsidConversionReadEnabled?: boolean, ccsidConversionSaveEnabled?: boolean, ccsidConvertFrom?: string, ccsidConvertTo?: string }, direction: "read" | "save"): { requiresConversion: boolean, targetCcsid: number } {
    const noConversion = { requiresConversion: false, targetCcsid: 0 };

    // conversion must be enabled
    const enabled = (direction === "read" ? config.ccsidConversionReadEnabled : config.ccsidConversionSaveEnabled)
      ?? config.ccsidConversionEnabled;
    if (!enabled) {
      return noConversion;
    }

    const configuredSourceCcsid = Number(config.ccsidConvertFrom) || 0;
    const configuredTargetCcsid = Number(config.ccsidConvertTo) || 0;

    // both source and target must be configured
    if (configuredSourceCcsid === 0 || configuredTargetCcsid === 0) {
      return noConversion;
    }

    // source CCSID must match configured value
    if (sourceCcsid != configuredSourceCcsid) {
      return noConversion;
    }

    return { requiresConversion: true, targetCcsid: configuredTargetCcsid };
  }

  export function ensureFullPath(inputPath: string, remoteHomeDirectory: string | undefined): string {
    // Handle ~ expansion with remote home directory
    // Only expand ~ when it's followed by / or is the entire path
    if (inputPath === '~' || inputPath.startsWith('~/')) {
      if (remoteHomeDirectory) {
        inputPath = inputPath.replace('~', remoteHomeDirectory);
      } else {
        // If no home directory is provided, just remove the ~ and treat as relative
        inputPath = inputPath.substring(1);
        // Remove leading slash if present after removing ~
        if (inputPath.startsWith('/')) {
          inputPath = inputPath.substring(1);
        }
      }
    }

    // Check if the path is already absolute (starts with /)
    if (inputPath.startsWith('/')) {
      return inputPath;
    }

    // If not absolute, prepend the remote home directory if available
    if (remoteHomeDirectory) {
      // Use path.posix.join to ensure forward slashes for IFS paths
      return path.posix.join(remoteHomeDirectory, inputPath);
    }

    // If no home directory is provided, return the path as-is
    // (it will remain relative)
    return inputPath;
  }

  /**
   * Parses the leading mode field of an `ls -l`/`ls -ld` listing into an octal
   * permission string (e.g. `drwxr-x---` -> `"750"`).
   *
   * The first character is the file type (`-dlbcps`) and is ignored; the next
   * nine characters are the owner/group/other `rwx` triplets. The execute slot
   * also encodes the special bits, which are treated as execute being present:
   * `s`/`S` (setuid/setgid) and `t`/`T` (sticky). Any trailing content, such as
   * the `+`/`.` ACL marker that `ls` may append, is ignored.
   *
   * @param lsOutput raw (trimmed or untrimmed) stdout from `ls -l`/`ls -ld`
   * @returns the 3-digit octal permission string, or `undefined` when the input
   * does not start with a valid mode field (empty output, `ls` error, banner noise)
   */
  export function parseLsPermissions(lsOutput: string): string | undefined {
    // type char + 9 perm chars (s/S = setuid/setgid, t/T = sticky; trailing ACL marker ignored)
    const match = lsOutput.trim().match(/^[-dlbcps]([-r][-w][-xsS][-r][-w][-xsS][-r][-w][-xtT])/);
    if (!match) {
      return undefined;
    }

    const field = match[1];
    const permissions: number[] = [];
    for (let i = 0; i < 9; i += 3) {
      permissions.push((field[i] === "r" ? 4 : 0) + (field[i + 1] === "w" ? 2 : 0) + (["x", "s", "t"].includes(field[i + 2]) ? 1 : 0));
    }
    return permissions.map(String).join("");
  }

  /**
   * Helper function to deal with *CRTDFT special value 
   * @returns `*CURLIB` if `value` is falsy or equal to *CRTDFT; returns `value` otherwise
   */
  export function getCurLib(value?: string) {
    return !value || /\*CRTDFT/i.test(value) ? "*CURLIB" : value;
  }

  export function escapeForShell(command: string) {
    return command.replace(/\$/g, `\\$`)
  }

  export function getCurrentTimestamp() {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    const hour = String(now.getHours()).padStart(2, '0');
    const minute = String(now.getMinutes()).padStart(2, '0');
    const second = String(now.getSeconds()).padStart(2, '0');
    const millisecond = String(now.getMilliseconds()).padStart(3, '0');
    return `${year}-${month}-${day} ${hour}:${minute}:${second}.${millisecond}`;
  }
}

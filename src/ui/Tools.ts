
import Crypto from 'crypto';
import { readFileSync } from "fs";
import { mkdtemp, rm } from "fs/promises";
import os from "os";
import path from "path";
import vscode, { MarkdownString } from "vscode";
import IBMi from '../api/IBMi';
import { Tools } from '../api/Tools';
import { API, GitExtension } from "../filesystems/local/gitApi";
import { ConnectionProfile, IBMiMember, IBMiObject, IFSFile, ObjectFilters } from '../typings';

let gitLookedUp: boolean;
let gitAPI: API | undefined;

const HEX_COLOR = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

/** The colour picker has no empty state, so black is what it reports when no colour was ever picked. */
const NO_COLOR = `#000000`;

export namespace VscodeTools {
  export function getGitAPI(): API | undefined {
    if (!gitLookedUp) {
      try {
        gitAPI = vscode.extensions.getExtension<GitExtension>(`vscode.git`)?.exports.getAPI(1);
      }
      catch (error) {
        console.log(`Git extension issue.`, error);
      }
      finally {
        gitLookedUp = true;
      }
    }
    return gitAPI;
  }

  /**
   * Normalizes a status bar colour into `#rrggbb`; returns undefined when it's empty, invalid or black,
   * which leaves the status bar item with the colour of the current theme. Exposed so extensions (FS, DB2, ...)
   * can colour their own status bar items to match the one picked in the connection settings.
   */
  export function parseStatusBarColor(color?: string) {
    const trimmed = (color || ``).trim();
    if (!HEX_COLOR.test(trimmed)) {
      return undefined;
    }

    const hex = trimmed.substring(1);
    const normalized = `#${hex.length === 3 ? hex.split(``).map(channel => channel + channel).join(``) : hex}`.toLowerCase();
    return normalized === NO_COLOR ? undefined : normalized;
  }

  export function md5Hash(file: vscode.Uri): string {
    const bytes = readFileSync(file.fsPath);
    return Crypto.createHash("md5")
      .update(bytes)
      .digest("hex")
      .toLowerCase();
  }

  /**
   * Check whether two given uris point to the same file/member
   */
  export function areEquivalentUris(uriA: vscode.Uri, uriB: vscode.Uri) {
    return uriStringWithoutFragment(uriA) === uriStringWithoutFragment(uriB);
  }

  /**
   * We do this to find previously opened files with the same path, but different case OR readonly flags.
   * Without this, it's possible for the same document to be opened twice simply due to the readonly flag.
   */
  export function findExistingDocumentUri(uri: vscode.Uri) {
    const possibleDoc = findExistingDocument(uri);
    return possibleDoc?.uri || uri;
  }

  export function findExistingDocument(uri: vscode.Uri) {
    const baseUriString = uriStringWithoutFragment(uri);
    const possibleDoc = vscode.workspace.textDocuments.find(document => uriStringWithoutFragment(document.uri) === baseUriString);
    return possibleDoc;
  }

  export function findExistingDocumentByName(nameAndExt: string) {
    const possibleDoc = vscode.workspace.textDocuments.find(document => document.fileName.toLowerCase().endsWith(nameAndExt.toLowerCase()));
    return possibleDoc ? possibleDoc.uri : undefined;
  }

  /**
   * We convert member to lowercase as members are case insensitive.
   */
  function uriStringWithoutFragment(uri: vscode.Uri) {
    // To lowercase because the URI path is case-insensitive
    const baseUri = uri.scheme + `:` + uri.path;
    const isCaseSensitive = (uri.scheme === `streamfile` && /^\/QOpenSys\//i.test(uri.path));
    return (isCaseSensitive ? baseUri : baseUri.toLowerCase());
  }

  /**
   * Given the uri of a member or other resource, find all
   * (if any) open tabs where that resource is being edited.
  */
  export function findUriTabs(uriToFind: vscode.Uri | string): vscode.Tab[] {
    let resourceTabs: vscode.Tab[] = [];
    for (const group of vscode.window.tabGroups.all) {
      group.tabs.filter(tab =>
        (tab.input instanceof vscode.TabInputText)
        && (uriToFind instanceof vscode.Uri ? areEquivalentUris(tab.input.uri, uriToFind) : tab.input.uri.path.startsWith(`${uriToFind}/`))
      ).forEach(tab => {
        resourceTabs.push(tab);
      });
    }
    return resourceTabs;
  }



  export function generateTooltipHtmlTable(header: string, rows: Record<string, any>) {
    return `<table>`
      .concat(`${header ? `<thead>${header}</thead>` : ``}`)
      .concat(`${Object.entries(rows)
        .filter(([key, value]) => value !== undefined && value !== '')
        .map(([key, value]) => `<tr><td>${vscode.l10n.t(key)}:</td><td>&nbsp;${value}</td></tr>`)
        .join(``)}`
      )
      .concat(`</table>`);
  }


  export function escapeHtml(html: string) {
    return html
      .replaceAll("&", '&amp;')
      .replaceAll("<", '&lt;')
      .replaceAll(">", '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }


  const activeContexts: Map<string, number> = new Map;
  /**
   * Runs a function while a context value is set to true.
   *
   * If multiple callers call this function with the same context, only the last one returning will unset the context value.
   *
   * @param context the context value that will be set to `true` during `task` execution
   * @param task the function to run while the context value is `true`
   */
  export async function withContext<T>(context: string, task: () => Promise<T>) {
    try {
      let stack = activeContexts.get(context);
      if (stack === undefined) {
        await vscode.commands.executeCommand(`setContext`, context, true);
        activeContexts.set(context, 0);
      }
      else {
        stack++;
        activeContexts.set(context, stack);
      }
      return await task();
    }
    finally {
      let stack = activeContexts.get(context);
      if (stack !== undefined) {
        if (stack) {
          stack--;
          activeContexts.set(context, stack);
        }
        else {
          await vscode.commands.executeCommand(`setContext`, context, undefined);
          activeContexts.delete(context);
        }
      }
    }
  }

  export function objectToToolTip(path: string, object: IBMiObject) {
    const tooltip = new MarkdownString(generateTooltipHtmlTable(path, {
      "Type": object.type,
      "Attribute": object.attribute,
      "Text": object.text,
      "Size": object.size,
      "Created": safeIsoValue(object.created),
      "Changed": safeIsoValue(object.changed),
      "Created by": object.created_by,
      "Owner": object.owner,
      "IASP": object.asp
    }));
    tooltip.supportHtml = true;
    return tooltip;
  }

  export async function sourcePhysicalFileToToolTip(connection: IBMi, path: string, object: IBMiObject) {
    const content = connection.getContent();
    const tooltip = new MarkdownString(generateTooltipHtmlTable(path, {
      "Text": object.text,
      "Members": await content.countMembers(object),
      "Length": object.sourceLength,
      "CCSID": (await content.getAttributes(object, "CCSID"))?.CCSID || '?',
      "IASP": object.asp
    }));
    tooltip.supportHtml = true;
    return tooltip;
  }

  export function memberToToolTip(path: string, member: IBMiMember) {
    const tooltip = new MarkdownString(generateTooltipHtmlTable(path, {
      "Text": member.text,
      "Lines": member.lines,
      "Created": safeIsoValue(member.created),
      "Changed": safeIsoValue(member.changed)
    }));
    tooltip.supportHtml = true;
    return tooltip;
  }

  export function ifsFileToToolTip(path: string, ifsFile: IFSFile) {
    const tooltip = new MarkdownString(generateTooltipHtmlTable(path, {
      "Symbolic link": ifsFile.symlink ? escapeHtml(ifsFile.symlink) : ifsFile.symlink === `` ? `?` : undefined,
      "Size": ifsFile.size,
      "Modified": ifsFile.modified ? safeIsoValue(new Date(ifsFile.modified.getTime() - ifsFile.modified.getTimezoneOffset() * 60 * 1000)) : ``,
      "Owner": ifsFile.owner ? ifsFile.owner.toUpperCase() : ``
    }));
    tooltip.supportHtml = true;
    return tooltip;
  }

  export function filterToToolTip(filter: ObjectFilters) {
    const tooltip = new MarkdownString(generateTooltipHtmlTable(escapeHtml(filter.name), {
      "Filtering type": filter.filterType === `regex` ? vscode.l10n.t(`Regex`) : vscode.l10n.t(`Simple`),
      "Libraries": escapeHtml(filter.library),
      "Objects": escapeHtml(filter.object),
      "Object types": escapeHtml(filter.types.join(`, `)),
      "Members": escapeHtml(filter.member),
      "Member type": escapeHtml(filter.memberType || `*`),
      "Member text": filter.memberText ? escapeHtml(filter.memberText) : undefined,
      "Member created from": filter.memberCreated ? escapeHtml(filter.memberCreated) : undefined,
      "Member changed from": filter.memberChanged ? escapeHtml(filter.memberChanged) : undefined,
      "Protected": filter.protected ? vscode.l10n.t(`Yes`) : undefined
    }));
    tooltip.supportHtml = true;
    return tooltip;
  }

  export function profileToToolTip(profile: ConnectionProfile) {
    const tooltip = new MarkdownString(generateTooltipHtmlTable('', {
      "Home Directory": profile.homeDirectory,
      "Current Library": profile.currentLibrary,
      "Library List": profile.libraryList,
      "ASP": profile.iasp || "*SYSBAS",
      "Library List Command": profile.setLibraryListCommand,
      "Object Filters": profile.objectFilters.length,
      "IFS Shortcuts": profile.ifsShortcuts.length,
      "Custom Variables": profile.customVariables.length,
      "Status Bar Color": parseStatusBarColor(profile.statusBarColor),
    }));
    tooltip.supportHtml = true;
    return tooltip;
  }

  export function filterToDescription(filter: ObjectFilters) {
    const memberTextSuffix = filter.memberText && !/^\*(?:ALL)?$/.test(filter.memberText.trim()) ? ` [${filter.memberText}]` : ``;
    const dateSuffix = [
      filter.memberCreated ? `created ≥ ${filter.memberCreated}` : ``,
      filter.memberChanged ? `changed ≥ ${filter.memberChanged}` : ``
    ].filter(Boolean).join(`, `);
    return `${filter.library}/${filter.object}/${filter.member}.${filter.memberType || `*`} (${filter.types.join(`, `)})${memberTextSuffix}${dateSuffix ? ` {${dateSuffix}}` : ``}`
  }

  export function includesCaseInsensitive(haystack: string[], needle: string) {
    return haystack.map(s => s.toLocaleUpperCase()).includes(needle.toLocaleUpperCase());
  }

  function safeIsoValue(date: Date | undefined) {
    try {
      return date ? date.toISOString().slice(0, 19).replace(`T`, ` `) : ``;
    } catch (e) {
      return `Unknown`;
    }
  }

  /**
   * Runs `download` against a `file:` URI the extension host can write to, and makes sure the result ends up in `target`.
   * Save/open dialogs can return a URI on another file system (e.g. `vscode-local:` with "Show Local" in VS Code for the Web):
   * node's fs and SFTP would then write on the extension host instead, so the download goes to a temporary folder
   * and is copied to `target` through `vscode.workspace.fs`.
   */
  export async function downloadTo(target: vscode.Uri, isFolder: boolean, download: (localTarget: vscode.Uri) => Promise<unknown>) {
    if (target.scheme === `file`) {
      return download(target);
    }

    const tempFolder = vscode.Uri.file(await mkdtemp(path.join(os.tmpdir(), `code-for-ibmi-`)));
    try {
      if (isFolder) {
        await download(tempFolder);
        await copyFolderContent(tempFolder, target, { overwriteAll: false, skipAll: false });
      }
      else {
        const localTarget = vscode.Uri.joinPath(tempFolder, path.posix.basename(target.path));
        await download(localTarget);
        // The save dialog already asked to replace an existing file
        await writeLocalCopy(localTarget, target);
      }
    }
    finally {
      await rm(tempFolder.fsPath, { recursive: true, force: true });
    }
  }

  /** Merges `source` into `target`, asking before replacing files: copying a folder with `overwrite` would delete the existing one first. */
  async function copyFolderContent(source: vscode.Uri, target: vscode.Uri, answers: { overwriteAll: boolean, skipAll: boolean }) {
    await vscode.workspace.fs.createDirectory(target);
    for (const [name, type] of await vscode.workspace.fs.readDirectory(source)) {
      const from = vscode.Uri.joinPath(source, name);
      const to = vscode.Uri.joinPath(target, name);
      if (type === vscode.FileType.Directory) {
        await copyFolderContent(from, to, answers);
        continue;
      }

      const exists = await vscode.workspace.fs.stat(to).then(() => true, () => false);
      if (exists && !answers.overwriteAll) {
        if (answers.skipAll) {
          continue;
        }
        const overwrite = vscode.l10n.t(`Overwrite`);
        const overwriteAll = vscode.l10n.t(`Overwrite all`);
        const skipAll = vscode.l10n.t(`Skip all`);
        const answer = await vscode.window.showWarningMessage(vscode.l10n.t(`{0} already exists.\nDo you want to replace it?`, name), { modal: true }, skipAll, overwrite, overwriteAll);
        answers.overwriteAll = answer === overwriteAll;
        answers.skipAll = answer === skipAll;
        if (answer !== overwrite && answer !== overwriteAll) {
          continue;
        }
      }
      await writeLocalCopy(from, to);
    }
  }

  /**
   * Not `workspace.fs.copy`: with `overwrite` it deletes the target first, which needs a handle on the parent folder,
   * and the browser save dialog only grants one on the file ("No file system handle registered").
   */
  async function writeLocalCopy(source: vscode.Uri, target: vscode.Uri) {
    await vscode.workspace.fs.writeFile(target, await vscode.workspace.fs.readFile(source));
  }

  // These are exported to not break the API from 'the great re-write'.
  export const qualifyPath = Tools.qualifyPath;
  export const unqualifyPath = Tools.unqualifyPath;
  export const escapePath = Tools.escapePath;
  export const distinct = Tools.distinct;
  export const capitalize = Tools.capitalize;
  export const sanitizeObjNamesForPase = Tools.sanitizeObjNamesForPase;
  export const parseMessages = Tools.parseMessages;
  export const parseQSysPath = Tools.parseQSysPath;
  export const fileToPath = Tools.fileToPath;
  export const fixWindowsPath = Tools.fixWindowsPath;
  export const parseAttrDate = Tools.parseAttrDate;
  export const normalizePath = Tools.normalizePath;
  export const resolvePath = Tools.resolvePath;
  export const makeid = Tools.makeid;
  export const ensureFullPath = Tools.ensureFullPath;
}
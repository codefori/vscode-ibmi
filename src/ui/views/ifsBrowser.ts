import os from "os";
import path, { dirname, extname } from "path";
import vscode, { CancellationToken, FileDecorationProvider, FileType, l10n, ThemeColor, Uri, window } from "vscode";

import { existsSync, mkdirSync, readdirSync, rmdirSync, statSync } from "fs";
import IBMi from "../../api/IBMi";
import { SortOptions } from "../../api/IBMiContent";
import { parseFileNamePattern } from "../../api/Filter";
import { SearchTools } from "../../api/SearchTools";
import { Tools } from "../../api/Tools";
import { instance } from "../../instantiate";
import { ConnectionConfig, FocusOptions, IFS_BROWSER_MIMETYPE, IFSFile, OBJECT_BROWSER_MIMETYPE, SearchHit, SearchResults, URI_LIST_MIMETYPE, URI_LIST_SEPARATOR, WithPath } from "../../typings";
import { VscodeTools } from "../Tools";
import { BrowserItem, BrowserItemParameters } from "../types";

const PROTECTED_DIRS = /^(\/|\/QOpenSys|\/QSYS\.LIB|\/QDLS|\/QOPT|\/QNTC|\/QFileSvr\.400|\/QIBM|\/QSR|\/QTCPTMM|\/bin|\/dev|\/home|\/tmp|\/usr|\/var)$/i;
const ALWAYS_SHOW_FILES = /^(\.gitignore|\.vscode|\.deployignore)$/i;
type DragNDropAction = "move" | "copy";
type DragNDropBehavior = DragNDropAction | "ask";
const getDragDropBehavior = () => IBMi.connectionManager.get<DragNDropBehavior>(`IfsBrowser.DragAndDropDefaultBehavior`) || "ask";

function isProtected(path: string) {
  return PROTECTED_DIRS.test(path) || instance.getConnection()?.getContent().isProtectedPath(path) || false;
}

function checkProtected(path: string): boolean {
  if (isProtected(path)) {
    vscode.window.showWarningMessage(l10n.t(`{0} is a protected directory and cannot be modified.`, path));
    return true;
  }
  return false;
}

function alwaysShow(name: string) {
  return ALWAYS_SHOW_FILES.test(name);
}

function trimPath(path: string) {
  return path.length > 1 && path.endsWith(`/`) ? path.substring(0, path.length - 1) : path;
}

/**
 * Normalizes an IFS directory path entered by the user (removes duplicate and trailing slashes)
 */
function normalizeDirectoryPath(directory: string) {
  return trimPath(path.posix.normalize(directory.trim()));
}

/**
 * Checks whether copying or moving `sources` to `target` would overwrite existing items and asks confirmation
 */
async function confirmOverwrite(connection: IBMi, sources: string[], target: string) {
  const content = connection.getContent();
  target = trimPath(target);
  //When the target is an existing directory, the sources are put inside of it
  const targetIsDirectory = await content.testStreamFile(target, "d");

  const overwritten: string[] = [];
  for (const source of sources.map(trimPath)) {
    const finalPath = targetIsDirectory ? path.posix.join(target, path.posix.basename(source)) : target;
    if (finalPath !== source && await content.testStreamFile(finalPath, "e")) {
      overwritten.push(finalPath);
    }
  }

  if (overwritten.length) {
    return await vscode.window.showWarningMessage(
      overwritten.length > 1 ?
        l10n.t(`{0} items already exist in {1} and will be overwritten. Do you want to continue?`, overwritten.length, target) :
        l10n.t(`{0} already exists and will be overwritten. Do you want to continue?`, overwritten[0]),
      { modal: true, detail: overwritten.length > 1 ? overwritten.join(`\n`) : undefined },
      l10n.t(`Overwrite`)) !== undefined;
  }

  return true;
}

class IFSBrowser implements vscode.TreeDataProvider<BrowserItem> {
  private readonly emitter = new vscode.EventEmitter<BrowserItem | BrowserItem[] | undefined | null | void>();
  readonly onDidChangeTreeData = this.emitter.event;

  refresh(target?: BrowserItem) {
    this.emitter.fire(target);
  }

  getTreeItem(element: BrowserItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: BrowserItem): vscode.ProviderResult<BrowserItem[]> {
    return element?.getChildren?.() || this.getShortCuts();
  }

  getShortCuts() {
    const config = instance.getConnection()?.getConfig();
    return config?.ifsShortcuts.map(directory => new IFSShortcutItem(directory, config.ifsShortcutPatterns?.[directory])) || [];
  }

  getParent(item: BrowserItem) {
    return item.parent;
  }

  async moveShortcut(shortcut: IFSShortcutItem, direction: "top" | "up" | "down" | "bottom") {
    const connection = instance.getConnection();
    if (connection) {
      const config = connection.getConfig();
      const shortcuts = config.ifsShortcuts;

      const moveDir = shortcut?.path?.trim();
      if (moveDir) {
        try {
          const inx = shortcuts.indexOf(moveDir);

          if (inx >= 0 && inx < shortcuts.length) {
            shortcuts.splice(inx, 1);
            let newPosition
            switch (direction) {
              case "up":
                newPosition = inx - 1;
                break;
              case "down":
                newPosition = inx + 1;
                break;
              case "top":
                newPosition = 0;
                break;
              case "bottom":
                newPosition = shortcuts.length;
                break;
            }
            shortcuts.splice(newPosition, 0, moveDir);
            config.ifsShortcuts = shortcuts;
            await IBMi.connectionManager.update(config);
            if (IBMi.connectionManager.get(`autoRefresh`)) {
              this.refresh();
            }
          }
        } catch (e) {
          console.log(e);
        }
      }
    }
  }
}

class IFSItem extends BrowserItem implements WithPath {
  readonly sort: SortOptions = { order: "name", ascending: true };
  readonly path: string;

  constructor(readonly file: IFSFile, parameters: BrowserItemParameters) {
    super(file.name, parameters);
    this.path = file.path;
    this.tooltip = VscodeTools.ifsFileToToolTip(this.path, file);
  }

  isProtected(): boolean {
    return this.file.type === "directory" ? isProtected(this.path) : this.parent?.isProtected() || false;
  }

  sortBy(sort: SortOptions) {
    if (this.sort.order !== sort.order) {
      this.sort.order = sort.order;
      this.sort.ascending = true;
    }
    else {
      this.sort.ascending = !this.sort.ascending
    }
    this.description = `(sort: ${this.sort.order} ${this.sort.ascending ? `🔼` : `🔽`})`;
    this.reveal({ expand: true });
    this.refresh();
  }

  async refresh() {
    vscode.commands.executeCommand(`code-for-ibmi.refreshIFSBrowserItem`, this);
  }

  reveal(options?: FocusOptions) {
    return vscode.commands.executeCommand<void>(`code-for-ibmi.revealInIFSBrowser`, this, options);
  }
}

class IFSFileItem extends IFSItem {
  constructor(file: IFSFile, readonly ifsParent: IFSDirectoryItem) {
    super(file, { parent: ifsParent });

    this.contextValue = `streamfile${this.isProtected() ? `_protected` : ``}`;
    this.iconPath = file.symlink !== undefined ? new vscode.ThemeIcon("file-symlink-file") : vscode.ThemeIcon.File;

    this.resourceUri = vscode.Uri.parse(this.path).with({ scheme: `streamfile` });

    this.command = {
      command: "code-for-ibmi.openWithDefaultMode",
      title: `Open Streamfile`,
      arguments: [{ path: this.path }]
    };
  }

  sortBy(sort: SortOptions): void {
    this.ifsParent.sortBy(sort);
  }
}

class IFSDirectoryItem extends IFSItem {
  /** Filename pattern applied to the streamfiles of this directory and its subdirectories (inherited from the shortcut) */
  readonly fileNamePattern?: string;

  constructor(file: IFSFile, parent?: IFSDirectoryItem, fileNamePattern?: string) {
    super(file, { state: vscode.TreeItemCollapsibleState.Collapsed, parent })
    this.fileNamePattern = fileNamePattern ?? parent?.fileNamePattern;
    if (this.fileNamePattern && this.tooltip instanceof vscode.MarkdownString) {
      //Show the inherited filename pattern, as it is not visible in subdirectories
      this.tooltip.appendMarkdown(`\n\n`);
      this.tooltip.appendText(l10n.t(`Filename pattern: {0}`, this.fileNamePattern));
    }
    const protectedDir = this.isProtected();
    this.contextValue = `directory${protectedDir ? `_protected` : ``}`;
    this.iconPath = protectedDir ? new vscode.ThemeIcon("lock-small") :
      file.symlink !== undefined ? new vscode.ThemeIcon("file-symlink-directory") : vscode.ThemeIcon.Folder;
    // Lets file decoration providers (e.g. Git extensions) decorate directories and propagate decorations from their children
    this.resourceUri = vscode.Uri.parse(this.path).with({ scheme: `streamfile` });
  }

  async getChildren(): Promise<BrowserItem[]> {
    const connection = instance.getConnection();
    if (connection) {
      ;
      const content = connection.getContent();
      const config = connection.getConfig();
      try {
        const showHidden = config.showHiddenFiles;
        const fileNameFilter = parseFileNamePattern(this.fileNamePattern);
        const filterIFSFile = (file: IFSFile, type: "directory" | "streamfile") => file.type === type && (showHidden || !file.name.startsWith(`.`) || alwaysShow(file.name));
        const objects = await content.getFileList(this.path, this.sort, handleFileListErrors);
        const directories = objects.filter(f => filterIFSFile(f, "directory"));
        const allStreamFiles = objects.filter(f => filterIFSFile(f, "streamfile"));
        const streamFiles = allStreamFiles.filter(f => fileNameFilter.test(f.name));
        //The filename pattern only filters what is displayed: the stored source list remains complete
        await storeIFSList(this.path, allStreamFiles.map(o => o.name));
        return [...directories.map(directory => new IFSDirectoryItem(directory, this)),
        ...streamFiles.map(file => new IFSFileItem(file, this))];
      } catch (e: any) {
        console.log(e);
        vscode.window.showErrorMessage(e.message || String(e));
        return [new ErrorItem(e)];
      }
    }
    return [];
  }
}

class IFSShortcutItem extends IFSDirectoryItem {
  constructor(readonly shortcut: string, fileNamePattern?: string) {
    //A pattern matching every file (e.g. `*`) is no filter at all
    super({ name: shortcut, path: shortcut, type: "directory" }, undefined, parseFileNamePattern(fileNamePattern).noFilter ? undefined : fileNamePattern?.trim())

    const protectedDir = this.isProtected();
    this.contextValue = `shortcut${protectedDir ? `_protected` : ``}`;
    this.iconPath = new vscode.ThemeIcon(protectedDir ? "lock-small" : "folder-library");
    this.description = this.fileNamePattern;
    this.tooltip = this.fileNamePattern ? l10n.t(`Filename pattern: {0}`, this.fileNamePattern) : ``;
    this.resourceUri = Uri.parse(`shortcut:${shortcut}`);
  }

  sortBy(sort: SortOptions) {
    super.sortBy(sort);
    //Keep the filename pattern visible next to the sort indicator
    if (this.fileNamePattern) {
      this.description = `${this.fileNamePattern} ${this.description}`;
    }
  }
}

class ErrorItem extends BrowserItem {
  constructor(error: Error) {
    super(l10n.t(`Error loading objects.`))
    this.description = error.message;
  }
}

class IFSBrowserDragAndDrop implements vscode.TreeDragAndDropController<IFSItem> {
  readonly dragMimeTypes = [URI_LIST_MIMETYPE, IFS_BROWSER_MIMETYPE];
  readonly dropMimeTypes = [URI_LIST_MIMETYPE, IFS_BROWSER_MIMETYPE, OBJECT_BROWSER_MIMETYPE];

  handleDrag(source: readonly IFSItem[], dataTransfer: vscode.DataTransfer, token: vscode.CancellationToken) {
    dataTransfer.set(IFS_BROWSER_MIMETYPE, new vscode.DataTransferItem(source));
    dataTransfer.set(URI_LIST_MIMETYPE, new vscode.DataTransferItem(source.filter(item => item.file.type === "streamfile")
      .map(item => item.resourceUri)
      .join(URI_LIST_SEPARATOR)));
  }

  handleDrop(target: IFSItem | undefined, dataTransfer: vscode.DataTransfer, token: vscode.CancellationToken) {
    if (target) {
      const toDirectory = (target.file.type === "streamfile" ? target.parent : target) as IFSDirectoryItem;
      if (checkProtected(toDirectory.path)) {
        return;
      }
      const ifsBrowserItems = dataTransfer.get(IFS_BROWSER_MIMETYPE);
      if (ifsBrowserItems) {
        this.moveOrCopyItems(ifsBrowserItems.value as IFSItem[], toDirectory)
      }
      else {
        const explorerItems = dataTransfer.get(URI_LIST_MIMETYPE);
        if (explorerItems?.value) {
          //URI_LIST_MIMETYPE Mime type is a string with `toString()`ed Uris separated by `\r\n`.
          const uris = String(explorerItems.value).split(URI_LIST_SEPARATOR).map(uri => vscode.Uri.parse(uri));
          if (uris.at(0)?.scheme === "member") {
            this.copyMembers(uris, toDirectory)
          }
          else {
            vscode.commands.executeCommand(`code-for-ibmi.uploadStreamfile`, toDirectory, uris);
          }
        }
      }
    }
  }

  private async moveOrCopyItems(ifsBrowserItems: IFSItem[], toDirectory: IFSDirectoryItem) {
    const connection = instance.getConnection();
    ifsBrowserItems = ifsBrowserItems.filter(item => item.path !== toDirectory.path && (item.parent && item.parent instanceof IFSItem && item.parent.path !== toDirectory.path));
    if (connection && ifsBrowserItems.length) {
      const dndBehavior = getDragDropBehavior();
      let action: DragNDropAction | undefined;
      if (dndBehavior === "ask") {
        const copy = l10n.t(`Copy`);
        const move = l10n.t(`Move`);
        const answer = await vscode.window.showInformationMessage(l10n.t(`Do you want to copy or move the selection to {0}?`, toDirectory.path), { modal: true }, copy, move);
        if (answer) {
          action = answer === copy ? "copy" : "move";
        }
      }
      else {
        action = dndBehavior;
      }

      if (action) {
        let result;
        const froms = ifsBrowserItems.map(item => item.path);
        const to = toDirectory.path;
        if (!await confirmOverwrite(connection, froms, to)) {
          return;
        }

        switch (action) {
          case "copy":
            result = await connection.getContent().copy(froms, to);
            break;

          case "move":
            result = await await connection.getContent().move(froms, to);
            ifsBrowserItems.map(item => item.parent)
              .filter(Tools.distinct)
              .forEach(folder => folder?.refresh?.());
            toDirectory.reveal({ focus: true })
            break;
        }

        if (result.code === 0) {
          toDirectory.refresh();
        } else {
          const error = action === "copy" ? l10n.t("Failed to copy selection to {0}: {1}", toDirectory.path, result.stderr) :
            l10n.t("Failed to move selection to {0}: {1}", toDirectory.path, result.stderr);
          vscode.window.showErrorMessage(error);
        }
      }
    }
  }

  private async copyMembers(uris: vscode.Uri[], toDirectory: IFSDirectoryItem) {
    const connection = instance.getConnection();
    if (connection && uris?.length) {
      try {
        for (const uri of uris) {
          const member = connection.parserMemberPath(uri.path);
          const command: string = `QSYS/CPYTOSTMF FROMMBR('${Tools.qualifyPath(member.library, member.file, member.name, member.asp)}') TOSTMF('${toDirectory.path}/${member.basename.toLocaleLowerCase()}') STMFCCSID(1208) ENDLINFMT(*LF)`;
          const result = await connection.runCL(command);
          if (!result.success) {
            throw (l10n.t(`Error copying member(s) to {0}: {1}`, toDirectory.path, result.error ?? l10n.t("unkown error")));
          }
        };

        vscode.window.showInformationMessage(l10n.t(`{0} member(s) copied to streamfile(s) in {1}.`, uris.length, toDirectory.path));
        toDirectory.refresh();
      } catch (e: any) {
        vscode.window.showErrorMessage(e || e.text);
      }
    }
  }
}

export function initializeIFSBrowser(context: vscode.ExtensionContext) {
  const ifsBrowser = new IFSBrowser();
  const ifsTreeViewer = vscode.window.createTreeView(
    `ifsBrowser`, {
    treeDataProvider: ifsBrowser,
    showCollapseAll: true,
    canSelectMany: true,
    dragAndDropController: new IFSBrowserDragAndDrop()
  });
  const shortcutDecorationProvider = new ShortcutDecorationProvider();

  const getSelectedItems = <T>(node?: T | T[]) => node ? Array.isArray(node) ? node : [node] : ifsTreeViewer.selection as T[];

  context.subscriptions.push(
    ifsTreeViewer,
    window.registerFileDecorationProvider(shortcutDecorationProvider),
    vscode.commands.registerCommand(`code-for-ibmi.refreshIFSBrowser`, () => {
      ifsBrowser.refresh();
      shortcutDecorationProvider.refresh();
    }),
    vscode.commands.registerCommand(`code-for-ibmi.refreshIFSBrowserItem`, (item?: BrowserItem) => ifsBrowser.refresh(item)),

    vscode.commands.registerCommand(`code-for-ibmi.revealInIFSBrowser`, async (item: BrowserItem, options?: FocusOptions) => {
      ifsTreeViewer.reveal(item, options);
    }),

    vscode.commands.registerCommand(`code-for-ibmi.sortIFSFilesByName`, (item: IFSItem) => item.sortBy({ order: "name" })),
    vscode.commands.registerCommand(`code-for-ibmi.sortIFSFilesByDate`, (item: IFSItem) => item.sortBy({ order: "date" })),

    vscode.commands.registerCommand(`code-for-ibmi.changeWorkingDirectory`, async (node?: IFSDirectoryItem) => {
      const connection = instance.getConnection();
      if (connection) {
        const config = connection.getConfig();
        const homeDirectory = config.homeDirectory;

        const input = node?.path || await vscode.window.showInputBox({
          prompt: l10n.t(`Changing working directory`),
          value: homeDirectory
        });
        const newDirectory = input?.trim() ? normalizeDirectoryPath(input) : undefined;

        try {
          if (newDirectory && newDirectory !== homeDirectory) {
            config.homeDirectory = newDirectory;
            await IBMi.connectionManager.update(config);
            vscode.window.showInformationMessage(l10n.t(`Working directory changed to {0}.`, newDirectory));
          }
        } catch (e) {
          console.log(e);
        }
      }
    }),

    vscode.commands.registerCommand(`code-for-ibmi.addIFSShortcut`, async (node?: IFSDirectoryItem) => {
      const connection = instance.getConnection();
      if (connection) {
        const config = connection.getConfig();
        const content = connection.getContent();
        const input = (await vscode.window.showInputBox({
          prompt: l10n.t(`Path to IFS directory`),
          value: node ? node.path : undefined
        }))?.trim();

        try {
          if (input) {
            const newDirectory = normalizeDirectoryPath(input);
            const shortcuts = config.ifsShortcuts;
            if (await content.isDirectory(newDirectory) !== true) {
              throw (l10n.t(`{0} is not a directory.`, newDirectory));
            } else if (!shortcuts.includes(newDirectory)) {
              shortcuts.push(newDirectory);
              config.ifsShortcuts = shortcuts;
              await IBMi.connectionManager.update(config);
              if (config.autoSortIFSShortcuts) {
                vscode.commands.executeCommand(`code-for-ibmi.sortIFSShortcuts`);
              }
              if (IBMi.connectionManager.get(`autoRefresh`)) {
                ifsBrowser.refresh();
              }
            }
          }
        } catch (e: any) {
          vscode.window.showErrorMessage(l10n.t(`Error creating IFS shortcut! {0}`, e));
        }
      }
    }),

    vscode.commands.registerCommand(`code-for-ibmi.removeIFSShortcut`, async (node: IFSShortcutItem, nodes?: IFSShortcutItem[]) => {
      const connection = instance.getConnection();
      if (connection) {
        const config = connection.getConfig();
        const shortcuts = config.ifsShortcuts;
        const toBeRemoved = (nodes || [node]).map(n => n.path);

        try {
          if (toBeRemoved.length) {
            config.ifsShortcuts = shortcuts.filter(path => !toBeRemoved.includes(path));
            removeShortcutPatterns(config, toBeRemoved);
            await IBMi.connectionManager.update(config);
            if (IBMi.connectionManager.get(`autoRefresh`)) {
              ifsBrowser.refresh();
            }
          }
        } catch (e) {
          console.log(e);
        }
      }
    }),

    vscode.commands.registerCommand(`code-for-ibmi.setIFSShortcutPattern`, async (node: IFSShortcutItem) => {
      const connection = instance.getConnection();
      if (connection && node) {
        const config = connection.getConfig();
        const pattern = await vscode.window.showInputBox({
          title: l10n.t(`Filename pattern for {0}`, node.path),
          prompt: l10n.t(`Comma-separated filename patterns. Use * for any characters and ? for a single character (e.g. *.rpgle, *.sqlrpgle). Leave empty to show all files.`),
          placeHolder: `*.rpgle, *.sqlrpgle`,
          value: node.fileNamePattern
        });

        if (pattern !== undefined) {
          try {
            const patterns = { ...config.ifsShortcutPatterns };
            const cleanPattern = pattern.split(`,`).map(p => p.trim()).filter(Boolean).join(`, `);
            if (parseFileNamePattern(cleanPattern).noFilter) {
              //Empty or matching every file (e.g. `*`): no pattern
              delete patterns[node.path];
            }
            else {
              patterns[node.path] = cleanPattern;
            }
            config.ifsShortcutPatterns = patterns;
            await IBMi.connectionManager.update(config);
            ifsBrowser.refresh();
          } catch (e: any) {
            vscode.window.showErrorMessage(l10n.t(`Error setting filename pattern! {0}`, e));
          }
        }
      }
    }),

    vscode.commands.registerCommand(`code-for-ibmi.sortIFSShortcuts`, async () => {
      const config = instance.getConnection()?.getConfig();

      if (config) {
        try {
          config.ifsShortcuts.sort((a, b) => a.toLocaleLowerCase().localeCompare(b.toLocaleLowerCase()));
          await IBMi.connectionManager.update(config);
          if (IBMi.connectionManager.get(`autoRefresh`)) {
            ifsBrowser.refresh();
          }
        } catch (e) {
          console.log(e);
        }
      }
    }),

    vscode.commands.registerCommand(`code-for-ibmi.moveIFSShortcutDown`, (node: IFSShortcutItem) => ifsBrowser.moveShortcut(node, "down")),
    vscode.commands.registerCommand(`code-for-ibmi.moveIFSShortcutUp`, (node: IFSShortcutItem) => ifsBrowser.moveShortcut(node, "up")),
    vscode.commands.registerCommand(`code-for-ibmi.moveIFSShortcutToTop`, (node: IFSShortcutItem) => ifsBrowser.moveShortcut(node, "top")),
    vscode.commands.registerCommand(`code-for-ibmi.moveIFSShortcutToBottom`, (node: IFSShortcutItem) => ifsBrowser.moveShortcut(node, "bottom")),

    vscode.commands.registerCommand(`code-for-ibmi.createDirectory`, async (node?: IFSDirectoryItem) => {
      const connection = instance.getConnection();
      if (connection) {
        const config = connection.getConfig();
        const parent = node?.path || config.homeDirectory;
        if (checkProtected(parent)) {
          return;
        }

        const value = `${parent}/`;
        const selectStart = value.length + 1;
        const fullName = await vscode.window.showInputBox({
          prompt: l10n.t(`Path of new folder`),
          value: value,
          valueSelection: [selectStart, selectStart]
        });

        if (fullName) {
          if (checkProtected(path.posix.dirname(trimPath(fullName)))) {
            return;
          }

          try {
            await connection.sendCommand({ command: `mkdir ${Tools.escapePath(fullName)}` });

            if (IBMi.connectionManager.get(`autoRefresh`)) {
              ifsBrowser.refresh(node);
              vscode.commands.executeCommand(`code-for-ibmi.refreshIFSBrowser`);
            }

          } catch (e: any) {
            vscode.window.showErrorMessage(l10n.t(`Error creating new directory! {0}`, e));
          }
        }
      }
    }),

    vscode.commands.registerCommand(`code-for-ibmi.createStreamfile`, async (node?: IFSDirectoryItem) => {
      const connection = instance.getConnection();
      if (connection) {
        const config = connection.getConfig();
        const content = connection.getContent();
        const parent = node?.path || config.homeDirectory;
        if (checkProtected(parent)) {
          return;
        }

        const value = `${parent}/`;
        const selectStart = value.length + 1;
        const fullName = await vscode.window.showInputBox({
          prompt: l10n.t(`Name of new streamfile`),
          value: value,
          valueSelection: [selectStart, selectStart]
        });

        if (fullName) {
          if (checkProtected(path.posix.dirname(trimPath(fullName)))) {
            return;
          }

          if (!await content.testStreamFile(fullName, "e") || await vscode.window.showWarningMessage(l10n.t("Streamfile {0} already exists. Do you want to overwrite it?", fullName), { modal: true }, l10n.t("Overwrite"))) {
            try {
              await content.createStreamFile(fullName);
              vscode.commands.executeCommand(`code-for-ibmi.openEditable`, fullName);
              vscode.window.showInformationMessage(l10n.t(`Created streamfile {0}.`, fullName));
              notifyHiddenByPattern(node, [fullName]);
              if (IBMi.connectionManager.get(`autoRefresh`)) {
                ifsBrowser.refresh(node);
              }
            } catch (e: any) {
              vscode.window.showErrorMessage(l10n.t(`Error creating new streamfile! {0}`, e));
            }
          }
        }
      }
    }),

    vscode.commands.registerCommand(`code-for-ibmi.uploadStreamfile`, async (node: IFSDirectoryItem, files?: vscode.Uri[]) => {
      const connection = instance.getConnection();

      if (connection) {
        const config = connection.getConfig();
        const root = node?.path || config.homeDirectory;
        if (checkProtected(root)) {
          return;
        }

        const chosenFiles = files || await showOpenDialog();

        const filesToUpload: { local: string; remote: string; }[] = [];
        const directoriesToUpload: vscode.Uri[] = [];
        if (chosenFiles) {
          for (const uri of chosenFiles) {
            if ((await vscode.workspace.fs.stat(uri)).type === FileType.Directory) {
              directoriesToUpload.push(uri);
            }
            else {
              filesToUpload.push({
                local: uri.fsPath,
                remote: path.posix.join(root, path.basename(uri.fsPath))
              })
            }
          }
        }

        if (filesToUpload.length || directoriesToUpload.length) {
          await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: l10n.t(`Upload`),
            cancellable: false
          }, async (progress) => {
            try {
              if (filesToUpload.length) {
                progress.report({ message: l10n.t(`Calculating file upload size...`) });
                const totalBytes = filesToUpload.reduce((sum, f) => sum + statSync(f.local).size, 0);

                const formatBytes = (bytes: number): string => {
                  const KB = 1024;
                  const MB = 1024 * KB;
                  const GB = 1024 * MB;
                  if (totalBytes >= GB) {
                    return `${(bytes / GB).toFixed(1)} GB`;
                  } else if (totalBytes >= MB) {
                    return `${(bytes / MB).toFixed(1)} MB`;
                  } else {
                    return `${(bytes / KB).toFixed(1)} KB`;
                  }
                };

                progress.report({ message: l10n.t(`Total Files: {0}. Total Bytes: {1}. Starting upload...`, filesToUpload.length, formatBytes(totalBytes)) });
                let bytesTransferred = 0;
                let filesCompleted = 0;
                await connection.getContent().uploadFiles(filesToUpload, {
                  concurrency: 5,
                  transferOptions: {
                    step: (total: number, nb: number, fsize: number) => {

                      bytesTransferred += nb;

                      // A file is complete when its transferred bytes equal its size
                      if (total === fsize) {
                        filesCompleted++;
                      }

                      const filePercentage = Math.round((filesCompleted / filesToUpload.length) * 100);
                      const bytePercentage = totalBytes > 0 ? Math.round((bytesTransferred / totalBytes) * 100) : 0;
                      progress.report({
                        increment: totalBytes > 0 ? (nb / totalBytes) * 100 : 0,
                        message: l10n.t(`Total Files: {0}/{1} ({2}%). Total Bytes: {3}/{4} ({5}%).`,
                          filesCompleted, filesToUpload.length, filePercentage,
                          formatBytes(bytesTransferred), formatBytes(totalBytes), bytePercentage)
                      });
                    }
                  }
                });
              }

              if (directoriesToUpload.length) {
                progress.report({ message: l10n.t(`Calculating file count...`) });
                const dirFileCounts = await Promise.all(
                  directoriesToUpload.map(directory =>
                    Promise.resolve(
                      // node-ssh by default ignores hidden files: https://github.com/steelbrain/node-ssh/blob/fca27faedee85736403cb6b46f15e5677302f8a8/src/index.ts#L97
                      readdirSync(directory.fsPath, { recursive: true, withFileTypes: true })
                        .filter(f => {
                          // Exclude sub-directories and hidden files
                          if (!f.isFile() || f.name.startsWith('.')) {
                            return false;
                          }

                          // Exclude files in hidden sub-directories
                          const relativeParent = path.relative(directory.fsPath, f.parentPath);
                          return !relativeParent.split(path.sep).some(segment => segment.startsWith('.'));
                        }).length
                    )
                  )
                );
                const totalFilesAcrossDirs = dirFileCounts.reduce((sum, n) => sum + n, 0);

                progress.report({ message: l10n.t(`Total Folders: {0}. Total Files: {1}. Starting upload...`, directoriesToUpload.length, totalFilesAcrossDirs) });
                let directoriesCompleted = 0;
                let totalFilesCompleted = 0;
                for (let i = 0; i < directoriesToUpload.length; i++) {
                  const directory = directoriesToUpload[i];
                  const name = path.basename(directory.fsPath);

                  await connection.getContent().uploadDirectory(directory, path.posix.join(root, name), {
                    concurrency: 5,
                    transferOptions: {
                      step: (total: number, nb: number, fsize: number) => {
                        // A file is complete when its transferred bytes equal its size
                        if (total === fsize) {
                          totalFilesCompleted++;
                        }

                        const folderPercentage = Math.round((directoriesCompleted / directoriesToUpload.length) * 100);
                        const filePercentage = totalFilesAcrossDirs > 0 ? Math.round((totalFilesCompleted / totalFilesAcrossDirs) * 100) : 0;
                        progress.report({
                          increment: totalFilesAcrossDirs > 0 ? (nb / fsize) * (1 / totalFilesAcrossDirs) * 100 : 0,
                          message: l10n.t(`Total Folders: {0}/{1} ({2}%). Total Files: {3}/{4} ({5}%).`,
                            directoriesCompleted, directoriesToUpload.length, folderPercentage,
                            totalFilesCompleted, totalFilesAcrossDirs, filePercentage)
                        });
                      }
                    }
                  });

                  directoriesCompleted++;
                }
              }

              if (IBMi.connectionManager.get(`autoRefresh`)) {
                ifsBrowser.refresh(node);
              }
              vscode.window.showInformationMessage(l10n.t(`Upload completed.`));
              notifyHiddenByPattern(node, filesToUpload.map(file => file.remote));
            } catch (err: any) {
              vscode.window.showErrorMessage(l10n.t(`Error uploading files! {0}`, err));
            }
          });
        }
        else {
          vscode.window.showInformationMessage(l10n.t(`No files or folders selected for upload.`));
        }
      }
    }),

    vscode.commands.registerCommand(`code-for-ibmi.deleteIFS`, async (singleItem: IFSItem, items?: IFSItem[]) => {
      const connection = instance.getConnection();
      if (connection) {
        const config = connection.getConfig();
        const shortcuts = config.ifsShortcuts;
        if (items || singleItem) {
          items = (items || [singleItem]).filter(reduceIFSPath);
        }
        else {
          items = getSelectedItems(singleItem).filter(reduceIFSPath);
        }

        // Shortcuts point to real directories: make the user choose between removing the shortcut and deleting the directory
        const selectedShortcuts = items.filter((item): item is IFSShortcutItem => item instanceof IFSShortcutItem);
        if (selectedShortcuts.length) {
          const removeShortcut = l10n.t(`Remove shortcut`);
          const deleteDirectory = l10n.t(`Delete directory`);
          let choice;
          if (selectedShortcuts.some(shortcut => isProtected(shortcut.path))) {
            // Protected directories can't be deleted: removing the shortcuts is the only option, so there is nothing to ask
            choice = removeShortcut;
          }
          else {
            const message = selectedShortcuts.length === 1 ?
              l10n.t(`{0} is an IFS shortcut. Do you want to remove the shortcut or delete the directory and all its contents?`, selectedShortcuts[0].path) :
              l10n.t(`{0} of the selected items are IFS shortcuts. Do you want to remove the shortcuts or delete the directories and all their contents?`, selectedShortcuts.length);
            const detail = selectedShortcuts.length === 1 ? undefined : selectedShortcuts.map(i => `- ${i.path}`).join("\n");
            choice = await vscode.window.showWarningMessage(message, { modal: true, detail }, removeShortcut, deleteDirectory);
          }

          if (choice === removeShortcut) {
            await vscode.commands.executeCommand(`code-for-ibmi.removeIFSShortcut`, selectedShortcuts[0], selectedShortcuts);
            items = items.filter(item => !(item instanceof IFSShortcutItem));
          }
          else if (choice !== deleteDirectory) {
            vscode.window.showInformationMessage(l10n.t(`Deletion canceled.`));
            return;
          }
        }

        if (items && items.length) {
          if (!items.find(n => isProtected(n.path))) {
            let deletionConfirmed = false;

            // Count the entries of each directory, so the user knows when content will be deleted too
            const contentCounts = new Map<string, number>();
            const directories = items.filter(item => item.file.type === `directory`);
            if (directories.length) {
              const counts = await connection.getContent().countFiles(directories.map(directory => directory.path));
              directories.forEach((directory, index) => {
                if (counts[index] > 0) {
                  contentCounts.set(directory.path, counts[index]);
                }
              });
            }

            let message;
            let detail;
            if (items.length === 1) {
              const item = items[0];
              message = item.file.type === `directory` ? l10n.t(`Are you sure you want to delete the directory {0}?`, item.path) : l10n.t(`Are you sure you want to delete {0}?`, item.path);
              const count = contentCounts.get(item.path);
              detail = count ? l10n.t(`It contains {0} item(s), which will be permanently deleted with it.`, count) : undefined;
            }
            else {
              message = l10n.t(`Are you sure you want to delete these {0} elements?`, items.length);
              detail = items.map(item => {
                const count = contentCounts.get(item.path);
                return `- ${item.path}${count ? ` ${l10n.t(`(contains {0} item(s))`, count)}` : ``}`;
              }).join("\n");
            }

            if (await vscode.window.showWarningMessage(message, { modal: true, detail }, l10n.t(`Yes`))) {
              const toBeDeleted: string[] = [];
              for (const item of items) {
                if ((IBMi.connectionManager.get(`safeDeleteMode`)) && item.file.type === `directory`) { //Check if path is directory
                  const dirName = path.basename(item.path)  //Get the name of the directory to be deleted

                  const deletionPrompt = l10n.t(`Once you delete the directory, it cannot be restored.
Please type "{0}" to confirm deletion.`, dirName);
                  const input = await vscode.window.showInputBox({
                    placeHolder: dirName,
                    prompt: deletionPrompt,
                    validateInput: text => {
                      return (text === dirName) ? null : deletionPrompt + l10n.t(` (Press "Escape" to cancel)`);
                    }
                  });
                  deletionConfirmed = (input === dirName);
                }
                else {
                  // If deleting a file rather than a directory, skip the name entry
                  // Do not delete a file if one of its parent directory is going to be deleted
                  deletionConfirmed = true;
                }

                if (deletionConfirmed) {
                  toBeDeleted.push(item.path);
                }
              }

              if (!toBeDeleted.length) {
                vscode.window.showInformationMessage(l10n.t(`Deletion canceled.`));
                return;
              }

              try {
                const removeResult = await vscode.window.withProgress({ title: l10n.t(`Deleting {0} element(s)...`, toBeDeleted.length), location: vscode.ProgressLocation.Notification }, async () => {
                  return await connection.sendCommand({ command: `rm -rf ${toBeDeleted.map(path => Tools.escapePath(path)).join(" ")}` });
                });

                if (removeResult.code !== 0) {
                  throw removeResult.stderr;
                }

                const deletedShortcuts = shortcuts.filter(path => toBeDeleted.includes(path));
                if (deletedShortcuts.length) {
                  const message = deletedShortcuts.length === 1 ? l10n.t(`Do you also want to remove the IFS shortcut to the folder {0}?`, deletedShortcuts[0]) : l10n.t("Do you also want to remove the IFS shortcuts to the folders {0}?", deletedShortcuts.length);
                  const detail = deletedShortcuts.length === 1 ? undefined : deletedShortcuts.map(i => `- ${i}`).join("\n");
                  if (await vscode.window.showWarningMessage(message, { modal: true, detail }, l10n.t(`Yes`))) {
                    config.ifsShortcuts = shortcuts.filter(path => !deletedShortcuts.includes(path));
                    removeShortcutPatterns(config, deletedShortcuts);
                    await IBMi.connectionManager.update(config);
                  }
                }

                if (IBMi.connectionManager.get(`autoRefresh`)) {
                  items.map(item => item.parent)
                    .filter(Tools.distinct)
                    .forEach(async parent => parent?.refresh?.());
                  vscode.commands.executeCommand(`code-for-ibmi.refreshIFSBrowser`);
                }
              } catch (e: any) {
                vscode.window.showErrorMessage(l10n.t(`Error deleting streamfile! {0}`, e));
              }
            }
            else {
              vscode.window.showInformationMessage(l10n.t(`Deletion canceled.`));
            }
          }
          else {
            vscode.window.showErrorMessage(l10n.t(`Unable to delete protected directories from the IFS Browser!
{0}`, items.filter(n => isProtected(n.path)).map(n => n.path).join(`\n`)));
          }
        }
      }
    }),

    vscode.commands.registerCommand(`code-for-ibmi.moveIFS`, async (node?: IFSItem) => {
      const oldFileTabs: vscode.Tab[] = [];
      node = getSelectedItems(node).at(0);
      if (node) {
        const typeLabel = node.file.type === "streamfile" ? l10n.t("streamfile") : l10n.t("directory");
        if (node.file.type === "streamfile") {
          // Ensure that the file has a defined uri
          if (!node.resourceUri) {
            vscode.window.showErrorMessage(l10n.t(`Error renaming/moving {0}! {1}`, typeLabel, l10n.t("The file path could not be parsed.")));
            return;
          }
          // Check if the streamfile is currently open in an editor tab
          oldFileTabs.push(...VscodeTools.findUriTabs(node.resourceUri));
          if (oldFileTabs.find(tab => tab.isDirty)) {
            vscode.window.showErrorMessage(l10n.t(`Error renaming/moving {0}! {1}`, typeLabel, l10n.t("The file has unsaved changes.")));
            return;
          }
        } else {
          // Check if there are streamfiles in the directory which are currently open in an editor tab
          oldFileTabs.push(...VscodeTools.findUriTabs(node.file.path));
          if (oldFileTabs.find(tab => tab.isDirty)) {
            vscode.window.showErrorMessage(l10n.t(`Error renaming/moving {0}! {1}`, typeLabel, l10n.t("The directory has file(s) with unsaved changes.")));
            return;
          }
        }
        const connection = instance.getConnection();
        if (connection) {
          const config = connection.getConfig();
          const homeDirectory = config.homeDirectory;
          const target = await vscode.window.showInputBox({
            prompt: l10n.t(`Name of new path`),
            value: node.path,
            valueSelection: [path.posix.dirname(node.path).length + 1, node.path.length]
          });

          if (target) {
            const targetPath = path.posix.isAbsolute(target) ? target : path.posix.join(homeDirectory, target);
            if (checkProtected(path.posix.dirname(trimPath(targetPath)))) {
              return;
            }

            if (!await confirmOverwrite(connection, [node.path], targetPath)) {
              return;
            }

            try {
              const moveResult = await connection.runCommand({ command: `mv ${Tools.escapePath(node.path)} ${Tools.escapePath(targetPath)}`, environment: "qsh", noLibList: true });
              if (moveResult.code !== 0) {
                throw moveResult.stderr;
              }

              if (IBMi.connectionManager.get(`autoRefresh`)) {
                ifsBrowser.refresh();
              }
              let label;
              if (path.posix.dirname(node.path) === path.posix.dirname(targetPath)) {
                label = l10n.t("{0} was renamed to {1}.", Tools.escapePath(node.path), Tools.escapePath(targetPath));
              }
              else {
                label = l10n.t("{0} was moved to {1}.", Tools.escapePath(node.path), Tools.escapePath(targetPath));
              }

              vscode.window.showInformationMessage(label);
              // If the file was open in any editor tabs prior to the renaming/movement,
              // refresh those tabs to reflect the new file path/name.
              // (Directly modifying the label or uri of an open tab is apparently not
              // possible with the current VS Code API, so refresh the tab by closing
              // it and then opening a new one at the new uri.)
              oldFileTabs.forEach((tab) => {
                vscode.window.tabGroups.close(tab).then(() => {
                  const newTargetPath = (tab.input as vscode.TabInputText).uri.path.replace(node.file.path, targetPath);
                  vscode.commands.executeCommand(`code-for-ibmi.openEditable`, newTargetPath);
                })
              })

            } catch (e: any) {
              vscode.window.showErrorMessage(l10n.t(`Error renaming/moving {0}! {1}`, typeLabel, e));
            }
          }
        }
      }
    }),
    vscode.commands.registerCommand(`code-for-ibmi.copyIFS`, async (node: IFSItem) => {
      const connection = instance.getConnection();

      const oldFile = node.file;
      const oldUri = node.resourceUri as Uri;

      const oldIfsTabs = VscodeTools.findUriTabs(oldUri);
      if (oldIfsTabs.find(tab => tab.isDirty)) {
        const result = await vscode.window.showWarningMessage(vscode.l10n.t(`The stream file {0} has unsaved changes. The copied stream file will not include these changes. Do you want to continue?`, oldFile.name), { modal: true }, vscode.l10n.t("Yes"), vscode.l10n.t("No"));
        if (result === vscode.l10n.t("No")) {
          return;
        }
      }

      if (connection) {
        const config = connection.getConfig();
        const homeDirectory = config.homeDirectory;
        const target = await vscode.window.showInputBox({
          prompt: l10n.t(`Name of new path`),
          value: node.path.endsWith(`/`) ? node.path.substring(0, node.path.length - 1) : node.path,
          valueSelection: [path.posix.dirname(node.path).length + 1, node.path.length]
        });

        if (target) {
          const targetPath = target.startsWith(`/`) ? target : homeDirectory + `/` + target;
          if (checkProtected(path.posix.dirname(trimPath(targetPath)))) {
            return;
          }

          if (!await confirmOverwrite(connection, [node.path], targetPath)) {
            return;
          }

          try {
            const result = await connection.getContent().copy(node.path, targetPath);
            if (result.code !== 0) {
              throw result.stderr;
            }
            if (IBMi.connectionManager.get(`autoRefresh`)) {
              ifsBrowser.refresh();
            }
            vscode.window.showInformationMessage(l10n.t(`{0} was copied to {1}.`, Tools.escapePath(node.path), Tools.escapePath(targetPath)));

          } catch (e: any) {
            const typeLabel = node.file.type === "streamfile" ? l10n.t("streamfile") : l10n.t("directory");
            vscode.window.showErrorMessage(l10n.t(`Error copying {0}! {1}`, typeLabel, e));
          }
        }
      }
    }),

    vscode.commands.registerCommand(`code-for-ibmi.searchIFS`, async (node?: IFSItem, nodes?: IFSItem[]) => {
      const connection = instance.getConnection();

      if (connection && connection.remoteFeatures.grep) {
        const config = connection.getConfig();
        const searchPaths: SearchPath[] = [];
        if (node) {
          (nodes || [node]).forEach(n => searchPaths.push(toSearchPath(n)));
        }
        else {
          const path = await vscode.window.showInputBox({
            value: config.homeDirectory,
            prompt: l10n.t(`Enter IFS directory to search`),
            title: l10n.t(`Search directory`)
          });

          if (path) {
            searchPaths.push({ path });
          }
        }

        if (searchPaths.length) {
          const list = IBMi.GlobalStorage.getPreviousSearchTerms();
          const items: vscode.QuickPickItem[] = list.map(term => ({ label: term }));
          const listHeader = [
            { label: l10n.t(`Previous search terms`), kind: vscode.QuickPickItemKind.Separator }
          ];
          const clearList = l10n.t(`$(trash) Clear list`);
          const clearListArray: vscode.QuickPickItem[] = [{ label: ``, kind: vscode.QuickPickItemKind.Separator }, { label: clearList }];

          const quickPick = vscode.window.createQuickPick();
          quickPick.items = items.length ? [...items, ...clearListArray] : [];
          quickPick.placeholder = items.length ? l10n.t(`Enter search term or select one of the previous search terms.`) : l10n.t("Enter search term.");
          quickPick.title = l10n.t(`Search`);

          quickPick.onDidChangeValue(() => {
            if (!quickPick.value) {
              quickPick.items = [...listHeader, ...items, ...clearListArray];
            } else if (!list.includes(quickPick.value)) {
              quickPick.items = [{ label: quickPick.value },
              ...listHeader,
              ...items]
            }
          })

          quickPick.onDidAccept(async () => {
            const searchTerm = quickPick.activeItems[0].label;
            if (searchTerm) {
              if (searchTerm === clearList) {
                IBMi.GlobalStorage.clearPreviousSearchTerms();
                quickPick.items = [];
                quickPick.placeholder = l10n.t(`Enter search term.`);
                vscode.window.showInformationMessage(l10n.t(`Cleared list.`));
                quickPick.show();
              } else {
                quickPick.hide();
                IBMi.GlobalStorage.addPreviousSearchTerm(searchTerm);
                await doSearchInStreamfiles(searchTerm, searchPaths);
              }
            }
          });

          quickPick.onDidHide(() => quickPick.dispose());
          quickPick.show();
        }
      } else {
        vscode.window.showErrorMessage(l10n.t(`grep must be installed on the remote system for the IFS search.`));
      }
    }),

    vscode.commands.registerCommand(`code-for-ibmi.ifs.find`, async (node?: IFSItem, nodes?: IFSItem[]) => {
      const connection = instance.getConnection();

      if (connection && connection.remoteFeatures.find) {
        const config = connection.getConfig();
        const findPaths: SearchPath[] = [];
        if (node) {
          (nodes || [node]).forEach(n => findPaths.push(toSearchPath(n)));
        }
        else {
          const path = await vscode.window.showInputBox({
            value: config.homeDirectory,
            prompt: l10n.t(`Enter IFS directory to find files in`),
            title: l10n.t(`Find in directory`)
          });
          if (path) {
            findPaths.push({ path });
          }
        }

        if (findPaths.length) {
          const list = IBMi.GlobalStorage.getPreviousFindTerms();
          const items: vscode.QuickPickItem[] = list.map(term => ({ label: term }));
          const listHeader = [
            { label: l10n.t("Previous find terms"), kind: vscode.QuickPickItemKind.Separator }
          ];
          const clearList = l10n.t(`$(trash) Clear list`);
          const clearListArray: vscode.QuickPickItem[] = [{ label: ``, kind: vscode.QuickPickItemKind.Separator }, { label: clearList }];

          const quickPick = vscode.window.createQuickPick();
          quickPick.items = items.length ? [...items, ...clearListArray] : [];
          quickPick.placeholder = items.length ? l10n.t(`Enter find term or select one of the previous find terms.`) : l10n.t("Enter find term.");
          quickPick.title = l10n.t(`Find {0}`, findPaths.map(findPath => findPath.path).join(', '));

          quickPick.onDidChangeValue(() => {
            if (!quickPick.value) {
              quickPick.items = [...listHeader, ...items, ...clearListArray];
            } else if (!list.includes(quickPick.value)) {
              quickPick.items = [{ label: quickPick.value },
              ...listHeader,
              ...items]
            }
          })

          quickPick.onDidAccept(async () => {
            const findTerm = quickPick.activeItems[0].label;
            if (findTerm) {
              if (findTerm === clearList) {
                IBMi.GlobalStorage.clearPreviousFindTerms();
                quickPick.items = [];
                quickPick.placeholder = l10n.t(`Enter find term.`);
                vscode.window.showInformationMessage(l10n.t(`Cleared list.`));
                quickPick.show();
              } else {
                quickPick.hide();
                IBMi.GlobalStorage.addPreviousFindTerm(findTerm);
                await doFindStreamfiles(findTerm, findPaths);
              }
            }
          });

          quickPick.onDidHide(() => quickPick.dispose());
          quickPick.show();
        }
      } else {
        vscode.window.showErrorMessage(l10n.t(`"findutils" must be installed on the remote system.`));
      }
    }),

    vscode.commands.registerCommand(`code-for-ibmi.downloadStreamfile`, async (node: IFSItem, nodes?: IFSItem[]) => {
      const ibmi = instance.getConnection();
      if (ibmi) {
        const items = (nodes || [node]).filter(reduceIFSPath);
        const saveIntoDirectory = items.length > 1 || items[0].file.type === "directory";
        let downloadLocationURI: vscode.Uri | undefined;
        if (saveIntoDirectory) {
          downloadLocationURI = (await vscode.window.showOpenDialog({
            canSelectMany: false,
            canSelectFiles: false,
            canSelectFolders: true,
            defaultUri: vscode.Uri.file(IBMi.GlobalStorage.getLastDownloadLocation())
          }))?.[0];
        }
        else {
          const remoteFilepath = path.join(IBMi.GlobalStorage.getLastDownloadLocation(), path.basename(node.path));
          downloadLocationURI = (await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file(remoteFilepath),
            filters: { 'Streamfile': [extname(node.path).substring(1) || '*'] }
          }));
        }

        if (downloadLocationURI) {
          const downloadLocation = downloadLocationURI.path;
          await IBMi.GlobalStorage.setLastDownloadLocation(saveIntoDirectory ? downloadLocation : dirname(downloadLocation));
          const increment = 100 / items.length;
          window.withProgress({ title: l10n.t(`Downloading`), location: vscode.ProgressLocation.Notification }, async (task) => {
            try {
              for (const item of items) {
                const targetPath = item.path;
                task.report({ message: targetPath, increment });
                if (saveIntoDirectory) {
                  const target = path.join(Tools.fixWindowsPath(downloadLocation!), path.basename(targetPath));
                  if (item.file.type === "directory") {
                    let proceed = !existsSync(target);
                    if (!proceed) {
                      if (await vscode.window.showWarningMessage(l10n.t("{0} already exists.\nDo you want to replace it?", target), { modal: true }, l10n.t(`Yes`))) {
                        rmdirSync(target, { recursive: true });
                        proceed = true;
                      }
                    }

                    if (proceed) {
                      mkdirSync(target, { recursive: true });
                      await ibmi.getContent().downloadDirectory(target, targetPath, { concurrency: 5 });
                    }
                  }
                  else {
                    if (!existsSync(target) || await vscode.window.showWarningMessage(l10n.t(`{0} already exists.
Do you want to replace it?`, target), { modal: true }, l10n.t(`Yes`))) {
                      await ibmi.getContent().downloadFile(target, targetPath);
                    }
                  }
                }
                else {
                  await ibmi.getContent().downloadFile(downloadLocation!, targetPath);
                }
              }
              vscode.window.showInformationMessage(l10n.t(`Download complete`), l10n.t(`Open`))
                .then(open => open ? vscode.commands.executeCommand('revealFileInOS', saveIntoDirectory ? vscode.Uri.joinPath(downloadLocationURI, path.basename(items[0].path)) : downloadLocationURI) : undefined);
            }
            catch (e: any) {
              vscode.window.showErrorMessage(l10n.t(`Error downloading file(s): {0}`, String(e)));
            }
          });
        }
      }
    }),

    vscode.commands.registerCommand(`code-for-ibmi.ifs.copyPath`, async (node: IFSItem) => {
      await vscode.env.clipboard.writeText(node.path);
    }),

    vscode.commands.registerCommand(`code-for-ibmi.searchIFSBrowser`, async () => {
      vscode.commands.executeCommand('ifsBrowser.focus');
      vscode.commands.executeCommand('list.find');
    }),
    vscode.commands.registerCommand(`code-for-ibmi.ifsBrowser.selection`, getSelectedItems)
  )
}

vscode.commands.registerCommand(`code-for-ibmi.ifs.toggleShowHiddenFiles`, async function () {
  const config = instance.getConnection()?.getConfig();
  if (config) {
    config.showHiddenFiles = !config.showHiddenFiles;
    await IBMi.connectionManager.update(config);
    vscode.commands.executeCommand("code-for-ibmi.refreshIFSBrowser");
  }
});

function handleFileListErrors(errors: string[]) {
  errors.forEach(error => vscode.window.showErrorMessage(error));
  vscode.window.showErrorMessage(l10n.t(`{0} {1} occurred while listing files.`, errors.length, errors.length > 1 ? l10n.t(`errors`) : l10n.t(`error`)));
}

/**
 * Tells the user when new streamfiles under `node` will not show in the IFS Browser because of its filename pattern
 */
function notifyHiddenByPattern(node: IFSDirectoryItem | undefined, filePaths: string[]) {
  if (node?.fileNamePattern) {
    const filter = parseFileNamePattern(node.fileNamePattern);
    const hidden = filePaths.filter(filePath => {
      const relative = path.posix.relative(node.path, filePath);
      return relative && !relative.startsWith(`..`) && !path.posix.isAbsolute(relative) && !filter.test(path.posix.basename(filePath));
    });

    if (hidden.length === 1) {
      vscode.window.showInformationMessage(l10n.t(`{0} is not shown in the IFS Browser because it does not match the filename pattern {1}.`, path.posix.basename(hidden[0]), node.fileNamePattern));
    }
    else if (hidden.length > 1) {
      vscode.window.showInformationMessage(l10n.t(`{0} files are not shown in the IFS Browser because they do not match the filename pattern {1}.`, hidden.length, node.fileNamePattern));
    }
  }
}

function removeShortcutPatterns(config: ConnectionConfig, shortcuts: string[]) {
  if (config.ifsShortcutPatterns) {
    const patterns = { ...config.ifsShortcutPatterns };
    shortcuts.forEach(shortcut => delete patterns[shortcut]);
    config.ifsShortcutPatterns = patterns;
  }
}

function storeIFSList(path: string, list: string[]) {
  const storage = instance.getStorage();
  if (storage) {
    const existingDirs = storage.getSourceList();
    existingDirs[path] = list;
    return storage.setSourceList(existingDirs);
  }
}

/** A directory to search in, with the filename pattern of the shortcut it belongs to */
type SearchPath = { path: string, fileNamePattern?: string };

function toSearchPath(item: IFSItem): SearchPath {
  return { path: item.path, fileNamePattern: item instanceof IFSDirectoryItem ? item.fileNamePattern : undefined };
}

/**
 * Keeps only the hits whose filename matches the pattern, so the results are consistent with the IFS Browser.
 * Filtering is done here rather than with `grep --include`/`find -name` to keep the case-insensitive matching of the tree.
 */
function applyFileNamePattern(results: SearchResults, fileNamePattern?: string) {
  const filter = parseFileNamePattern(fileNamePattern);
  if (!filter.noFilter) {
    results.hits = results.hits.filter(hit => filter.test(path.posix.basename(hit.path)));
  }
  return results;
}

async function doSearchInStreamfiles(searchTerm: string, searchPaths: SearchPath[]) {
  try {
    const total = await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: l10n.t(`Searching "{0}" in `, searchTerm),
    }, async (progress, cancel) => {
      const increment = 100 / searchPaths.length;
      let total = 0;
      let append = false;
      for (const searchPath of searchPaths) {
        if (cancel.isCancellationRequested) {
          return total;
        }
        progress.report({
          message: searchPath.path,
          increment
        });
        const results = await SearchTools.searchIFS(instance.getConnection()!, searchPath.path, searchTerm);
        if (results) {
          applyFileNamePattern(results, searchPath.fileNamePattern);
          total += results.hits.length;
          openIFSSearchResults(searchPath.path, results, append);
          append = true;
        }
      }

      return total;
    });

    if (!total) {
      vscode.window.showInformationMessage(l10n.t(`No results found searching for "{0}".`, searchTerm));
    }
  } catch (e) {
    vscode.window.showErrorMessage(l10n.t(`Error searching streamfiles: {0}`, String(e)));
  }
}

async function doFindStreamfiles(findTerm: string, findPaths: SearchPath[]) {
  try {
    const total = await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: l10n.t(`Finding filenames with "{0}" in`, findTerm),
    }, async (progress, cancel) => {
      const increment = 100 / findPaths.length;
      let total = 0;
      let append = false;
      for (const findPath of findPaths) {
        if (cancel.isCancellationRequested) {
          return total;
        }
        progress.report({
          message: findPath.path,
          increment
        });
        const results = (await SearchTools.findIFS(instance.getConnection()!, findPath.path, findTerm));
        if (results) {
          applyFileNamePattern(results, findPath.fileNamePattern);
          total += results.hits.length;
          openIFSSearchResults(findPath.path, results, append);
          append = true;
        }
      }

      return total;
    });

    if (!total) {
      vscode.window.showInformationMessage(l10n.t(`No results found finding filenames with "{0}".`, findTerm));
    }
  } catch (e) {
    vscode.window.showErrorMessage(l10n.t(`Error finding filenames.`));
  }
}

function openIFSSearchResults(searchPath: string, searchResults: SearchResults, appendResults: boolean) {
  searchResults.hits =
    searchResults.hits.map(a => ({ ...a, label: path.posix.relative(searchPath, a.path) }) as SearchHit)
      .sort((a, b) => a.path.localeCompare(b.path));
  vscode.commands.executeCommand(`code-for-ibmi.setSearchResults`, searchResults, appendResults);
}

async function showOpenDialog() {
  const openType = (await vscode.window.showQuickPick([l10n.t(`Folders`), l10n.t(`Files`)], { title: l10n.t(`What do you want to upload?`) }));
  if (openType) {
    return vscode.window.showOpenDialog({
      defaultUri: vscode.Uri.file(os.homedir()),
      canSelectMany: true,
      ...openType === l10n.t(`Folders`) ? {
        canSelectFolders: true,
        canSelectFiles: false
      } : {
        canSelectFolders: false,
        canSelectFiles: true
      }
    })
  }
}

/**
 * Filters the content of an IFSItem array to keep only items whose parent are not in the array
 */
function reduceIFSPath(item: IFSItem, index: number, array: IFSItem[]) {
  return !array.filter(i => i.file.type === "directory" && i !== item).some(folder => item.file.path.startsWith(`${folder.file.path}/`));
}
export class ShortcutDecorationProvider implements FileDecorationProvider {
  private readonly _onDidChangeFileDecorations = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this._onDidChangeFileDecorations.event;

  private missingShortcuts?: Promise<string[]>;

  async provideFileDecoration(uri: Uri, token: CancellationToken) {
    if (uri.scheme === 'shortcut' && (await (this.missingShortcuts ??= this.findMissingShortcuts())).includes(uri.path)) {
      return {
        badge: '⚠',
        color: new ThemeColor('errorForeground'),
        tooltip: l10n.t(`Directory does not exist.`)
      };
    }
  }

  /** Checks all the shortcuts at once, in a single command: one command per shortcut opens more SSH channels than the server allows */
  private async findMissingShortcuts() {
    const connection = instance.getConnection();
    const shortcuts = connection?.getConfig().ifsShortcuts || [];
    const directories = await connection?.getContent().isDirectory(shortcuts) || [];
    return shortcuts.filter((_, index) => !directories[index]);
  }

  refresh(uri?: vscode.Uri | vscode.Uri[]) {
    this.missingShortcuts = undefined;
    this._onDidChangeFileDecorations.fire(uri);
  }
}

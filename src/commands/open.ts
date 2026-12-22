import path from "path";
import { commands, Disposable, l10n, QuickInputButton, QuickPickItem, QuickPickItemButtonEvent, QuickPickItemKind, Range, TextDocument, TextDocumentShowOptions, ThemeIcon, Uri, window } from "vscode";
import Instance from "../Instance";
import IBMi from "../api/IBMi";
import { Tools } from "../api/Tools";
import { getUriFromPath, parseFSOptions } from "../filesystems/qsys/QSysFs";
import { BrowserItem, DefaultOpenMode, MemberItem, QsysFsOptions, WithPath } from "../typings";
import { VscodeTools } from "../ui/Tools";
import { MemberLocks, MemberLocksByUser } from "../filesystems/qsys/memberLocks";

const CLEAR_RECENT = `$(trash) ${l10n.t('Clear recently opened')}`;
const CLEAR_CACHED = `$(trash) ${l10n.t('Clear cached')}`;
const GO_TO_FILE_ACTIVE_CONTEXT = `code-for-ibmi:goToFileActive`;

/** Edits the path of the active item of the Go To quick pick, if it is open */
let editActiveGoToItem: (() => void) | undefined;

export type OpenEditableOptions = QsysFsOptions & { position?: Range };

export function registerOpenCommands(instance: Instance): Disposable[] {

  return [
    commands.registerCommand(`code-for-ibmi.goToFile.editActivePath`, () => editActiveGoToItem?.()),
    commands.registerCommand(`code-for-ibmi.openEditable`, async (path: string, options?: OpenEditableOptions) => {
      const connection = instance.getConnection()!;
      //console.log(path);
      options = options || {};
      options.readonly = options.readonly || connection.getContent().isProtectedPath(path);
      if (!options.readonly) {
        if (path.startsWith('/')) {
          options.readonly = !await connection.getContent().testStreamFile(path, "w");
        }
        else {
          const qsysObject = Tools.parseQSysPath(path);
          const writable = await connection.getContent().checkObject({ library: qsysObject.library, name: qsysObject.name, type: '*FILE' }, ["*UPD"]);
          if (!writable) {
            options.readonly = true;
          }
        }
      }

      const uri = getUriFromPath(path, options);

      const existingUri = VscodeTools.findExistingDocumentUri(uri);

      if (existingUri) {
        const existingOptions = parseFSOptions(existingUri);
        if (existingOptions.readonly !== options.readonly) {
          window.showWarningMessage(l10n.t(`The file is already opened in another mode.`));
          window.showTextDocument(existingUri);
          return false;
        }
      }

      let lockAcquired = false;
      let documentOpened = false;
      const config = connection.getConfig();
      const shouldLockMembers = config.lockMembers
        && uri.scheme === `member`;

      const memberLocks = new MemberLocks();
      try {
        if (shouldLockMembers) {
          await memberLocks.allocate(connection, uri);
          lockAcquired = true;
        }

        if (options.position) {
          await commands.executeCommand(`vscode.openWith`, uri, 'default', { selection: options.position } as TextDocumentShowOptions);
        } else {
          await commands.executeCommand(`vscode.open`, uri);
        }
        documentOpened = true;

        // Add file to front of recently opened files list.
        const recentLimit = IBMi.connectionManager.get<number>(`recentlyOpenedFilesLimit`);
        const storage = instance.getStorage();
        if (recentLimit) {
          const recent = storage!.getRecentlyOpenedFiles();
          storage!.setRecentlyOpenedFiles([path, ...recent.filter((file) => file !== path).slice(0, recentLimit - 1)]);
        } else {
          storage!.clearRecentlyOpenedFiles();
        }

        return true;
      } catch (e: any) {
        if (lockAcquired) {
          await memberLocks.deallocate(connection, uri);
        }

        if (documentOpened) {
          const tabs = VscodeTools.findUriTabs(uri);
          for await (const tab of tabs) {
            await window.tabGroups.close(tab);
          }
        }

        if (shouldLockMembers && !documentOpened) {
          if (e.message.includes(`CPF1002`)) {
            const openReadOnly = l10n.t(`Open read only`);
            const endJobs = l10n.t(`End job(s)`);
            let locks: MemberLocksByUser = new Map();
            let lockList = ``;
            try {
              locks = await memberLocks.getLocks(connection, uri);
              lockList = [...locks].map(([user, locksByJob]) => [
                user,
                ...[...locksByJob].flatMap(([jobName, jobLocks]) => [
                  `  • ${jobName}${jobLocks[0]?.applicationName ? ` (${l10n.t(`used in {0}`, jobLocks[0].applicationName)})` : ``}`,
                  ...jobLocks.map(lock => `    • ${lock.lockType} - ${lock.lockState} - ${lock.lockStatus}`)
                ])
              ].join(`\n`)).join(`\n\n`);
            } catch (e) { }

            const detail = locks.size
              ? `${l10n.t(`To browse the content of this member, you can open it in read only mode. To edit this member, remove all locks on the member or end the jobs(s) that hold these locks.`)}\n\n${lockList}`
              : l10n.t(`To browse the content of this member, you can open it in read only mode.`);
            const selection = await window.showWarningMessage(
              l10n.t(`This member is currently locked by other job(s).`),
              { modal: true, detail },
              openReadOnly,
              ...(locks.size ? [endJobs] : [])
            );
            if (selection === openReadOnly) {
              return commands.executeCommand<boolean>(`code-for-ibmi.openEditable`, path, { ...options, readonly: true });
            } else if (selection === endJobs) {
              const yes = l10n.t(`Yes`);
              const no = l10n.t(`No`);
              const jobNames = [...new Set([...locks.values()].flatMap(locksByJob => [...locksByJob.keys()]))];
              const confirmation = await window.showWarningMessage(
                l10n.t(`Are you sure you want to end the following job(s)?`),
                { modal: true, detail: jobNames.map(jobName => `• ${jobName}`).join(`\n`) },
                yes,
                no
              );
              if (confirmation !== yes) {
                return false;
              }

              const errors = await memberLocks.endJobsWithLocks(connection, locks);
              if (errors.length) {
                window.showErrorMessage(
                  l10n.t(`Failed to end all jobs locking this member.`),
                  { modal: true, detail: errors.join(`\n`) }
                );
                return false;
              }
              return commands.executeCommand<boolean>(`code-for-ibmi.openEditable`, path, options);
            }
            return false;
          } else {
            window.showErrorMessage(
              l10n.t(`Unable to open the member for editing.`),
              { modal: true, detail: e.message }
            );
            return false;
          }
        } else {
          console.log(e);
          return false;
        }
      }
    }),

    commands.registerCommand("code-for-ibmi.browse", (item: WithPath | MemberItem, items?: WithPath | MemberItem) => {
      return commands.executeCommand("code-for-ibmi.openWithDefaultMode", items || item, "browse" as DefaultOpenMode);
    }),

    commands.registerCommand("code-for-ibmi.edit", (item: WithPath | MemberItem, items?: WithPath | MemberItem) => {
      return commands.executeCommand("code-for-ibmi.openWithDefaultMode", items || item, "edit" as DefaultOpenMode);
    }),

    commands.registerCommand("code-for-ibmi.openWithDefaultMode", (items: WithPath | WithPath[], overrideMode?: DefaultOpenMode, position?: Range) => {
      const readonly = (overrideMode || IBMi.connectionManager.get<DefaultOpenMode>("defaultOpenMode")) === "browse";
      (Array.isArray(items) ? items : [items]).forEach(item => commands.executeCommand(`code-for-ibmi.openEditable`, item.path, { readonly, position } as OpenEditableOptions));
    }),


    commands.registerCommand("code-for-ibmi.refreshFile", async (uri?: Uri) => {
      let doc: TextDocument | undefined;
      if (uri) {
        doc = VscodeTools.findExistingDocument(uri);
      } else {
        const editor = window.activeTextEditor;
        doc = editor?.document;
      }

      if (doc?.isDirty) {
        window
          .showWarningMessage(
            l10n.t(`Your changes will be discarded`),
            { modal: true },
            l10n.t(`Continue`))
          .then(result => {
            if (result === l10n.t(`Continue`)) {
              commands.executeCommand(`workbench.action.files.revert`);
            }
          });
      } else {
        commands.executeCommand(`workbench.action.files.revert`);
      }
    }),

    commands.registerCommand(`code-for-ibmi.goToFileReadOnly`, async () => commands.executeCommand(`code-for-ibmi.goToFile`, undefined, true)),
    commands.registerCommand(`code-for-ibmi.goToFile`, async (_item: BrowserItem, readonly?: boolean) => {
      const compareIcon = new ThemeIcon('split-horizontal');
      const compareButton: QuickInputButton = {
        iconPath: compareIcon,
        tooltip: l10n.t(`Compare with Active File`)
      };

      const editIcon = new ThemeIcon('edit');
      const editButton: QuickInputButton = {
        iconPath: editIcon,
        tooltip: l10n.t(`Edit path`)
      };

      const LOADING_LABEL = l10n.t(`Please wait`);
      const connection = instance.getConnection();
      const storage = instance.getStorage();
      const content = connection?.getContent();
      let starRemoved: boolean = false;

      if (!storage || !content || !connection) return;
      let list: string[] = [];

      // Get recently opened files - cut if limit has been reduced.
      const recentLimit = IBMi.connectionManager.get(`recentlyOpenedFilesLimit`) as number;
      const recent = storage.getRecentlyOpenedFiles();
      if (recent.length > recentLimit) {
        recent.splice(recentLimit);
        storage.setRecentlyOpenedFiles(recent);
      }

      const sources = storage.getSourceList();
      const dirs = Object.keys(sources);

      let schemaItems: QuickPickItem[] = [];

      dirs.forEach(dir => {
        sources[dir].forEach(source => {
          list.push(`${dir}${dir.endsWith(`/`) ? `` : `/`}${source}`);
        });
      });

      const protectedIcon = new ThemeIcon(`lock-small`);

      const recentItems: QuickPickItem[] = recent.map(item => ({
        label: item,
        iconPath: content.isProtectedPath(item) ? protectedIcon : undefined,
        buttons: [editButton, compareButton]
      }));
      const listItems: QuickPickItem[] = list.map(item => ({
        label: item,
        iconPath: content.isProtectedPath(item) ? protectedIcon : undefined,
        buttons: [editButton, compareButton]
      }));

      const quickPick = window.createQuickPick();
      quickPick.title = readonly ? l10n.t("Go To (read only)...") : l10n.t("Go To...");
      quickPick.items = await createQuickPickItemsList(
        ``,
        [],
        l10n.t(`Recent`),
        recentItems,
        l10n.t(`Cached`),
        listItems
      );
      quickPick.canSelectMany = false;
      (quickPick as any).sortByLabel = false; // https://github.com/microsoft/vscode/issues/73904#issuecomment-680298036
      quickPick.placeholder = l10n.t(`Enter file path (format: LIB/SPF/NAME.ext (type '*' to search server) or /home/xx/file.txt)`);

      quickPick.show();

      // Create a cache for Schema if autosuggest enabled
      const libraryLoading = connection.runSQL(/* sql */`
          select OBJNAME NAME, ifNull(OBJTEXT, '') TEXT
          from table(QSYS2.object_statistics(OBJECT_SCHEMA => '*ALL', OBJTYPELIST => '*LIB'))
          order by OBJNAME`
      ).then(resultSetLibrary => {
        schemaItems = resultSetLibrary.map(row => ({
          label: String(row.NAME),
          description: String(row.TEXT),
          iconPath: content!.isProtectedPath(String(row.NAME)) ? protectedIcon : undefined
        }))
      });

      let filteredItems: QuickPickItem[] = [];

      quickPick.onDidChangeValue(async () => {
        if (quickPick.value === ``) {
          quickPick.items = await createQuickPickItemsList(
            ``,
            [],
            l10n.t(`Recent`),
            recentItems,
            l10n.t(`Cached`),
            listItems
          );
          filteredItems = [];
        } else {
          if (!starRemoved && !list.includes(connection.upperCaseName(quickPick.value))) {
            quickPick.items = [connection.upperCaseName(quickPick.value), ...list].map(label => ({
              label: label,
              buttons: [editButton, compareButton]
            }));
          }
        }

        // autosuggest
        if (connection && connection.enableSQL && (!quickPick.value.startsWith(`/`)) && quickPick.value.endsWith(`*`)) {
          const selectionSplit = connection.upperCaseName(quickPick.value).split('/');
          const lastPart = selectionSplit[selectionSplit.length - 1];
          let filterText = lastPart.substring(0, lastPart.indexOf(`*`));

          let resultSet: Tools.DB2Row[] = [];

          switch (selectionSplit.length) {
            case 1:
              if (!schemaItems.length) {
                quickPick.busy = true;
                quickPick.items = [
                  {
                    label: LOADING_LABEL,
                    alwaysShow: true,
                    description: l10n.t('Loading libraries...')
                  },
                ]
                await libraryLoading;
                quickPick.busy = false;
              }

              filteredItems = schemaItems.filter(schema => schema.label.startsWith(filterText));

              // Using `kind` didn't make any difference because it's sorted alphabetically on label
              quickPick.items = await createQuickPickItemsList(
                l10n.t(`Libraries`),
                filteredItems,
                l10n.t(`Recent`),
                recentItems,
                l10n.t(`Cached`),
                listItems
              );

              break;

            case 2:
              // Create cache
              quickPick.busy = true;
              quickPick.items = [
                {
                  label: LOADING_LABEL,
                  alwaysShow: true,
                  description: l10n.t('Searching files..'),
                },
              ]

              resultSet = await connection.runSQL(/* sql */`
                select SYSTEM_TABLE_NAME NAME, ifNull(TEXT_DESCRIPTION, '') TEXT
                from QSYS2.SYSFILES
                where SYSTEM_TABLE_SCHEMA = '${selectionSplit[0]}' and
                      ${filterText ? ` SYSTEM_TABLE_NAME like '${filterText}%' and` : ''}
                      FILE_TYPE = 'SOURCE'
                order by 1
              `);

              const libraryProtected = content!.isProtectedPath(selectionSplit[0]);
              const listFile: QuickPickItem[] = resultSet.map(row => ({
                label: selectionSplit[0] + '/' + connection.sysNameInLocal(String(row.NAME)),
                description: String(row.TEXT),
                iconPath: libraryProtected ? protectedIcon : undefined
              }))

              filteredItems = listFile.filter(file => file.label.startsWith(selectionSplit[0] + '/' + filterText));

              quickPick.items = await createQuickPickItemsList(
                l10n.t(`Source files`),
                filteredItems,
                l10n.t(`Recent`),
                recentItems,
                l10n.t(`Cached`),
                listItems
              );
              quickPick.busy = false;

              break;

            case 3:
              // Create cache
              quickPick.busy = true;
              quickPick.items = [
                {
                  label: LOADING_LABEL,
                  alwaysShow: true,
                  description: l10n.t('Searching members..'),
                },
              ]

              filterText = filterText.endsWith(`.`) ? filterText.substring(0, filterText.length - 1) : filterText;

              resultSet = await connection.runSQL(/* sql */`
                select trim(cast( SYSTEM_TABLE_MEMBER as char( 10 ) )) as SYSTEM_TABLE_MEMBER
                     , ifnull( TEXT, '' ) as PARTITION_TEXT
                     , ifnull( SOURCE_TYPE, '' ) as SOURCE_TYPE
                  from TABLE(qsys2.PARTITION_STATISTICS(RPAD('${selectionSplit[0]}', 10), RPAD('${selectionSplit[1]}', 10)))
                  ${filterText ? `where SYSTEM_TABLE_MEMBER like '${filterText.replaceAll('_', '+_')}%' escape '+'` : ``}
                 order by 1
              `);

              const memberLibraryProtected = content!.isProtectedPath(selectionSplit[0]);
              const listMember = resultSet.map(row => ({
                label: selectionSplit[0] + '/' + selectionSplit[1] + '/' + String(row.SYSTEM_TABLE_MEMBER) + '.' + String(row.SOURCE_TYPE),
                description: String(row.PARTITION_TEXT),
                iconPath: memberLibraryProtected ? protectedIcon : undefined,
                buttons: [editButton]
              }))

              filteredItems = listMember.filter(member => member.label.startsWith(selectionSplit[0] + '/' + selectionSplit[1] + '/' + filterText));

              quickPick.items = await createQuickPickItemsList(
                l10n.t(`Members`),
                filteredItems,
                l10n.t(`Recent`),
                recentItems,
                l10n.t(`Cached`),
                listItems
              );
              quickPick.busy = false;

              break;

            default:
              break;
          }

          // We remove the asterisk from the value so that the user can continue typing
          quickPick.value = quickPick.value.substring(0, quickPick.value.indexOf(`*`));
          starRemoved = true;

        } else {

          if (filteredItems.length > 0 && !starRemoved) {
            quickPick.items = await createQuickPickItemsList(
              `Filter`,
              filteredItems,
              `Recent`,
              recentItems,
              `Cached`,
              listItems
            );
          }
        }
        starRemoved = false;
      });

      quickPick.onDidAccept(async () => {
        let selection = quickPick.selectedItems.length === 1 ? quickPick.selectedItems[0].label : undefined;
        if (selection && selection !== LOADING_LABEL) {
          if (selection === CLEAR_RECENT) {
            recentItems.length = 0;
            storage.clearRecentlyOpenedFiles();
            quickPick.items = await createQuickPickItemsList(
              l10n.t(`Filter`),
              filteredItems,
              ``,
              [],
              l10n.t(`Cached`),
              listItems
            );
            window.showInformationMessage(l10n.t(`Cleared previously opened files.`));
          } else if (selection === CLEAR_CACHED) {
            listItems.length = 0;
            storage.setSourceList({});
            quickPick.items = await createQuickPickItemsList(
              l10n.t(`Filter`),
              filteredItems,
              l10n.t(`Recent`),
              recentItems,
            );
            window.showInformationMessage(l10n.t(`Cleared cached files.`));
          } else {
            const selectionSplit = connection.upperCaseName(selection).split('/')
            if ([3, 4].includes(selectionSplit.length) || selection.startsWith(`/`)) {

              // When selection is QSYS path
              if (!selection.startsWith(`/`) && connection) {
                if (selectionSplit.length === 4) {
                  //Remove the iASP part
                  selectionSplit.shift();
                }
                const library = selectionSplit[0];
                const sourceFile = selectionSplit[1];
                const member = path.parse(selectionSplit[2]);
                member.ext = member.ext.substring(1);
                const [memberInfo] = await connection.getContent().getMemberList({ library, sourceFile, members: member.name });
                if (!memberInfo) {
                  window.showWarningMessage(l10n.t('Source member {0}/{1}/{2} does not exist.', library, sourceFile, member.base));
                  return;
                } else if (memberInfo.name !== member.name || (member.ext && memberInfo.extension !== member.ext)) {
                  window.showWarningMessage(l10n.t(`Member {0}/{1}/{2} of type {3} does not exist.`, library, sourceFile, member.name, member.ext));
                  return;
                }

                member.base = `${member.name}.${member.ext || memberInfo.extension}`;
                selection = `${library}/${sourceFile}/${member.base}`;
              };

              // When select is IFS path
              if (selection.startsWith(`/`)) {
                const streamFile = await content!.streamfileResolve([selection.substring(1)], [`/`]);
                if (!streamFile) {
                  window.showWarningMessage(l10n.t('{0} does not exist or is not a file.', selection));
                  return;
                }
                selection = connection.upperCaseName(selection) === connection.upperCaseName(quickPick.value) ? quickPick.value : selection;
              }
              commands.executeCommand(`code-for-ibmi.openEditable`, selection, { readonly });
              quickPick.hide();
            } else {
              quickPick.value = connection.upperCaseName(selection) + '/'
            }
          }
        }
      });

      quickPick.onDidTriggerItemButton((event: QuickPickItemButtonEvent<QuickPickItem>) => {
        if (event.button.iconPath == compareIcon) {
          let path: Uri;
          let currentFile: Uri;
          if (event.item.label.startsWith('/')) {
            path = Uri.parse(`streamfile:${event.item.label}`);
          } else {
            path = Uri.parse(`member:/${event.item.label}`);
          }

          const editor = window.activeTextEditor;
          if (editor) {
            currentFile = editor.document.uri;
            commands.executeCommand(`vscode.diff`, currentFile, path);
            quickPick.hide();
          }
        } else if (event.button.iconPath === editIcon) {
          editPath(event.item);
        }
      });

      const editPath = (item: QuickPickItem) => {
        // Only real paths can be edited: skip separators, loading and clear entries
        if (item.kind === QuickPickItemKind.Separator || [LOADING_LABEL, CLEAR_RECENT, CLEAR_CACHED].includes(item.label)) {
          return;
        }
        // Drop the autosuggest results, otherwise they'd replace the entry matching the edited path
        filteredItems = [];
        // The entry matching the typed value is upper cased: keep what was typed, since IFS paths can be case sensitive
        if (connection.upperCaseName(item.label) !== connection.upperCaseName(quickPick.value)) {
          quickPick.value = item.label;
        }
      };

      // Tab edits the path of the active item (see the keybinding in package.json)
      editActiveGoToItem = () => {
        const [activeItem] = quickPick.activeItems;
        if (activeItem) {
          editPath(activeItem);
        }
      };
      commands.executeCommand(`setContext`, GO_TO_FILE_ACTIVE_CONTEXT, true);

      quickPick.onDidHide(() => {
        editActiveGoToItem = undefined;
        commands.executeCommand(`setContext`, GO_TO_FILE_ACTIVE_CONTEXT, false);
        quickPick.dispose();
      });
      quickPick.show();

    }),
  ]
}

async function createQuickPickItemsList(
  labelFiltered: string = ``, filtered: QuickPickItem[] = [],
  labelRecent: string = ``, recent: QuickPickItem[] = [],
  labelCached: string = ``, cached: QuickPickItem[] = [],
) {
  const clearRecentArray = [{ label: ``, kind: QuickPickItemKind.Separator }, { label: CLEAR_RECENT }];
  const clearCachedArray = [{ label: ``, kind: QuickPickItemKind.Separator }, { label: CLEAR_CACHED }];

  const returnedList: QuickPickItem[] = [
    { label: labelFiltered, kind: QuickPickItemKind.Separator },
    ...filtered,
    { label: labelRecent, kind: QuickPickItemKind.Separator },
    ...recent,
    ...(recent.length != 0 ? clearRecentArray : []),
    { label: labelCached, kind: QuickPickItemKind.Separator },
    ...cached,
    ...(cached.length != 0 ? clearCachedArray : [])
  ];
  return returnedList;
}
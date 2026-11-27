
import { parse as parseQuery } from "querystring";
import vscode, { l10n, QuickPickItem } from 'vscode';
import { ActionTools } from '../../../api/actions';
import { promptCommand } from '../../../api/commandPrompter';
import { assignProfile, cloneProfile, getConnectionProfile, getConnectionProfiles, getDefaultProfile, updateConnectionProfile } from '../../../api/connectionProfiles';
import IBMi from '../../../api/IBMi';
import { onCodeForIBMiConfigurationChange } from "../../../config/Configuration";
import { editAction, isActionEdited } from '../../../editors/actionEditor';
import { editConnectionProfile, isProfileEdited } from '../../../editors/connectionProfileEditor';
import { instance } from '../../../instantiate';
import { Action, ActionEnvironment, BrowserItem, ConnectionProfile, CustomVariable, FocusOptions } from '../../../typings';
import { uriToActionTarget } from '../../actions';
import { ActionItem, Actions, ActionsNode, ActionTypeNode } from './actions';
import { ConnectionProfiles, ProfileItem, ProfilesNode } from './connectionProfiles';
import { CustomVariableItem, CustomVariables, CustomVariablesNode } from './customVariables';
import { EnvironmentItem } from './environmentItem';

const JOBLOG_DOUBLE_CLICK_WINDOW_MS = 500;
let lastJobClick: { job: string, when: number } | undefined;

class ConnectionNode extends EnvironmentItem {
  constructor() {
    super(l10n.t("Connection"), { icon: "server-environment", state: vscode.TreeItemCollapsibleState.Collapsed });
    this.contextValue = "connectionNode";
  }

  get name() {
    return instance.getConnection()?.currentConnectionName || "";
  }

  updateFromConnection() {
    const connection = instance.getConnection();
    this.label = connection ? l10n.t("Connection: {0}", connection.currentConnectionName) : l10n.t("Connection");
  }

  getChildren() {
    const connection = instance.getConnection();
    if (!connection) {
      return [];
    }

    return [
      ...(connection.getCLJobId() ? [new CLJobItem(this, connection.getCLJobId()!)] : []),
      ...(connection.getSqlJobId() ? [new SqlJobItem(this, connection.getSqlJobId()!)] : []),
      new ConnectionInfoItem(this, l10n.t("Host"), connection.currentHost, "vm"),
      new ConnectionInfoItem(this, l10n.t("Port"), String(connection.currentPort), "plug"),
      new ConnectionInfoItem(this, l10n.t("User"), connection.currentUser, "account"),
      new DisconnectItem(this, connection.currentConnectionName)
    ];
  }
}

class ConnectionInfoItem extends EnvironmentItem {
  constructor(parent: EnvironmentItem, label: string, value: string, icon: string) {
    super(label, { parent, icon });
    this.contextValue = "connectionInfoItem";
    this.description = value;
    this.tooltip = l10n.t("{0}: {1}", label, value);
  }
}

class CLJobItem extends EnvironmentItem {
  constructor(parent: EnvironmentItem, readonly jobId: string) {
    super(l10n.t("CL Job"), { parent, icon: "terminal" });
    this.contextValue = "connectionCLJobItem";
    this.description = jobId;
    this.tooltip = l10n.t("CL Job: {0}", jobId);
    this.command = {
      title: l10n.t("Display CL Job Log"),
      command: "code-for-ibmi.environment.connection.joblogOnDoubleClick",
      arguments: [jobId]
    };
  }
}

class SqlJobItem extends EnvironmentItem {
  constructor(parent: EnvironmentItem, readonly jobId: string) {
    super(l10n.t("SQL Job"), { parent, icon: "database", state: vscode.TreeItemCollapsibleState.Collapsed });
    this.contextValue = "connectionSqlJobItem";
    this.description = jobId;
    this.tooltip = l10n.t("SQL Job: {0}", jobId);
    this.command = {
      title: l10n.t("Display SQL Job Log"),
      command: "code-for-ibmi.environment.connection.joblogOnDoubleClick",
      arguments: [jobId]
    };
  }

  getChildren() {
    const jdbcOptions = instance.getConnection()?.getSqlJobJDBCOptions() || {};
    return Object.entries(jdbcOptions)
      .map(([key, value]) => ({ key, value }))
      .filter(option => option.value !== undefined && option.value !== null)
      .map(option => new ConnectionInfoItem(this, option.key, String(option.value), "symbol-property"));
  }
}

class DisconnectItem extends EnvironmentItem {
  constructor(parent: EnvironmentItem, connectionName: string) {
    super(l10n.t("Disconnect {0}", connectionName), { parent, icon: "debug-disconnect", color: "charts.red" });
    this.contextValue = "connectionDisconnectItem";
    this.description = l10n.t("Disconnect from current system");
    this.tooltip = l10n.t("Click to Disconnect from {0}", connectionName);
    this.command = {
      title: l10n.t("Disconnect from {0}", connectionName),
      command: "code-for-ibmi.environment.connection.disconnect",
      arguments: [connectionName]
    };
  }
}

export function initializeEnvironmentView(context: vscode.ExtensionContext) {
  const environmentView = new EnvironmentView();
  const environmentTreeViewer = vscode.window.createTreeView(
    `environmentView`, {
    treeDataProvider: environmentView,
    showCollapseAll: true
  });

  const updateUIContext = async (profileName?: string) => {
    await vscode.commands.executeCommand(`setContext`, "code-for-ibmi:activeProfile", profileName);
    environmentTreeViewer.description = profileName ? l10n.t("Current profile: {0}", profileName) : l10n.t("No active profile");
    vscode.commands.executeCommand("code-for-ibmi.updateConnectedBar");
  };

  const localActionsWatcher = vscode.workspace.createFileSystemWatcher(`**/.vscode/actions.json`);
  localActionsWatcher.onDidCreate(() => environmentView.actionsNode?.forceRefresh());
  localActionsWatcher.onDidChange(() => environmentView.actionsNode?.forceRefresh());
  localActionsWatcher.onDidDelete(() => environmentView.actionsNode?.forceRefresh());

  onCodeForIBMiConfigurationChange("actions", () => environmentView.actionsNode?.forceRefresh())

  context.subscriptions.push(
    environmentTreeViewer,
    localActionsWatcher,
    vscode.window.onDidChangeActiveTextEditor(async editor => environmentView.actionsNode?.activeEditorChanged(editor)),
    vscode.window.registerFileDecorationProvider({
      provideFileDecoration(uri: vscode.Uri, token: vscode.CancellationToken): vscode.ProviderResult<vscode.FileDecoration> {
        if (uri.scheme.startsWith(ProfileItem.contextValue) && uri.query === "active") {
          return { color: new vscode.ThemeColor(ProfileItem.activeColor) };
        }
        else if (uri.scheme === ActionItem.context) {
          const query = parseQuery(uri.query);
          if (query.matched && query.canRun) {
            return { color: new vscode.ThemeColor(ActionItem.matchedCanRunColor) };
          }
          if (query.matched) {
            return { color: new vscode.ThemeColor(ActionItem.matchedColor) };
          }
          if (query.canRun) {
            return { color: new vscode.ThemeColor(ActionItem.canRunColor) };
          }
        }
      }
    }),

    vscode.commands.registerCommand("code-for-ibmi.environment.refresh", () => environmentView.refresh()),
    vscode.commands.registerCommand("code-for-ibmi.environment.refresh.item", (item: BrowserItem) => environmentView.refresh(item)),
    vscode.commands.registerCommand("code-for-ibmi.environment.reveal", (item: BrowserItem, options?: FocusOptions) => environmentTreeViewer.reveal(item, options)),
    vscode.commands.registerCommand("code-for-ibmi.environment.connection.sql.joblog", async () => {
      const sqlJobId = instance.getConnection()?.getSqlJobId();
      if (!sqlJobId) {
        vscode.window.showWarningMessage(l10n.t("No active SQL job found."));
        return;
      }

      await vscode.commands.executeCommand("code-for-ibmi.showJobLog", sqlJobId);
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.connection.cl.joblog", async () => {
      const clJobId = instance.getConnection()?.getCLJobId();
      if (!clJobId) {
        vscode.window.showWarningMessage(l10n.t("No active CL job found."));
        return;
      }

      await vscode.commands.executeCommand("code-for-ibmi.showJobLog", clJobId);
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.connection.joblogOnDoubleClick", async (job: string) => {
      const now = Date.now();
      if (lastJobClick?.job === job && (now - lastJobClick.when) <= JOBLOG_DOUBLE_CLICK_WINDOW_MS) {
        lastJobClick = undefined;
        await vscode.commands.executeCommand("code-for-ibmi.showJobLog", job);
        return;
      }

      lastJobClick = { job, when: now };
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.connection.copy.jobid", async (node: CLJobItem | SqlJobItem) => {
      vscode.env.clipboard.writeText(node.jobId);
      vscode.window.showInformationMessage(l10n.t("Wrote job id {0} into the clipboard", node.jobId))
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.connection.disconnect", async (connectionName?: string) => {
      const connectedName = instance.getConnection()?.currentConnectionName;
      const name = connectionName || connectedName;
      if (!name) return;

      const yes = await vscode.window.showWarningMessage(
        l10n.t("Are you sure you want to disconnect from {0}?", name),
        { modal: true },
        l10n.t("Yes")
      );

      if (yes) {
        await vscode.commands.executeCommand("code-for-ibmi.disconnect");
      }
    }),

    vscode.commands.registerCommand("code-for-ibmi.environment.action.search", (node: ActionsNode) => node.searchActions()),
    vscode.commands.registerCommand("code-for-ibmi.environment.action.search.next", (node: ActionsNode) => node.goToNextSearchMatch()),
    vscode.commands.registerCommand("code-for-ibmi.environment.action.search.clear", (node: ActionsNode) => node.clearSearch()),
    vscode.commands.registerCommand("code-for-ibmi.environment.action.create", async (node: ActionsNode | ActionTypeNode, from?: ActionItem) => {
      const typeNode = "type" in node ? node : (await vscode.window.showQuickPick<QuickPickItem & { typeNode: ActionTypeNode }>((await node.getChildren()).map(typeNode => ({ label: typeNode.label as string, description: typeNode.description ? typeNode.description as string : undefined, typeNode })), { title: l10n.t("Select an action type") }))?.typeNode;
      if (typeNode) {
        const existingNames = (await ActionTools.getActions(typeNode.workspace)).filter(act => act.type === typeNode.type).map(act => act.name);

        const name = await vscode.window.showInputBox({
          title: from ? l10n.t("Copy action '{0}'", from.action.name) : l10n.t("New action"),
          placeHolder: l10n.t("Action name..."),
          value: from?.action.name,
          validateInput: name => Actions.validateName(name, existingNames)
        });

        if (name) {
          const action: Action = from ? { ...from.action, name } : {
            name,
            type: typeNode.type,
            environment: "ile" as ActionEnvironment,
            command: ''
          };
          await ActionTools.updateAction(action, typeNode.workspace);
          vscode.commands.executeCommand("code-for-ibmi.environment.action.edit", { action, workspace: typeNode.workspace });
        }
      }
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.action.rename", async (node: ActionItem) => {
      const action = node.action;
      if (isActionEdited(node.action)) {
        vscode.window.showWarningMessage(l10n.t("Action '{0}' is being edited. Please close its editor first.", action.name));
      }
      else {
        const existingNames = (await ActionTools.getActions(node.workspace)).filter(act => act.name !== action.name && act.type === action.type).map(act => act.name);

        const newName = await vscode.window.showInputBox({
          title: l10n.t("Rename action"),
          placeHolder: l10n.t("Action name..."),
          value: action.name,
          validateInput: newName => Actions.validateName(newName, existingNames)
        });

        if (newName) {
          await ActionTools.updateAction(action, node.workspace, { newName });
        }
      }
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.action.edit", (node: ActionItem) => {
      editAction(node.action, undefined, node.workspace);
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.action.copy", async (node: ActionItem) => {
      vscode.commands.executeCommand('code-for-ibmi.environment.action.create', node.parent, node);
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.action.delete", async (node: ActionItem) => {
      if (isActionEdited(node.action)) {
        vscode.window.showWarningMessage(l10n.t("Action '{0}' is being edited. Please close its editor first.", node.action.name));
      }
      else if (await vscode.window.showInformationMessage(l10n.t("Do you really want to delete action '{0}' ?", node.action.name), { modal: true }, l10n.t("Yes"))) {
        await ActionTools.updateAction(node.action, node.workspace, { delete: true });
      }
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.action.runOnEditor", (node: ActionItem) => {
      const uri = vscode.window.activeTextEditor?.document.uri;
      if (uri) {
        const editAction = () => vscode.commands.executeCommand("code-for-ibmi.environment.action.edit", node);
        const editActionLabel = l10n.t("Edit action");
        const action = node.action;
        if (action.type !== uri.scheme) {
          vscode.window.showErrorMessage(l10n.t("This action cannot run on a {0}.", uri.scheme), editActionLabel).then(edit => edit ? editAction() : '');
          return;
        }

        const workspace = vscode.workspace.getWorkspaceFolder(uri);
        if (workspace && node.workspace && node.workspace !== workspace) {
          vscode.window.showErrorMessage(l10n.t("This action belongs to workspace {0} and cannot be run on a file from workspace {1}", node.workspace.name, workspace.name))
          return;
        }

        const actionTarget = uriToActionTarget(uri);
        if (action.extensions && !action.extensions.includes('GLOBAL') && !action.extensions.includes(actionTarget.extension) && !action.extensions.includes(actionTarget.fragment)) {
          vscode.window.showErrorMessage(l10n.t("This action cannot run on a file with the {0} extension.", actionTarget.extension), editActionLabel).then(edit => edit ? editAction() : '');
          return;
        }

        vscode.commands.executeCommand(`code-for-ibmi.runAction`, uri, undefined, action, undefined, workspace);
      }
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.actions.focus", () => environmentView.actionsNode?.reveal({ focus: true, expand: true })),

    vscode.commands.registerCommand("code-for-ibmi.environment.variable.declare", async (variablesNode: CustomVariablesNode, from?: CustomVariable) => {
      const existingNames = CustomVariables.getAll().map(v => v.name);
      const name = (await vscode.window.showInputBox({
        title: l10n.t('Enter new Custom Variable name'),
        prompt: l10n.t("The name will automatically be uppercased"),
        placeHolder: l10n.t('New custom variable name...'),
        validateInput: name => CustomVariables.validateName(name, existingNames)
      }));

      if (name) {
        const variable = { name, value: from?.value } as CustomVariable;
        if (from) {
          await CustomVariables.update(variable);
          environmentView.refresh(variablesNode);
        } else {
          vscode.commands.executeCommand("code-for-ibmi.environment.variable.edit", variable, variablesNode);
        }
      }
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.variable.edit", async (variable: CustomVariable, variablesNode?: CustomVariablesNode) => {
      const value = await vscode.window.showInputBox({ title: l10n.t('Enter {0} value', variable.name), value: variable.value });
      if (value !== undefined) {
        variable.value = value;
        await CustomVariables.update(variable);
        environmentView.refresh(variablesNode);
      }
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.variable.rename", async (variableItem: CustomVariableItem) => {
      const variable = variableItem.customVariable;
      const existingNames = CustomVariables.getAll().map(v => v.name).filter(name => name !== variable.name);
      const newName = (await vscode.window.showInputBox({
        title: l10n.t('Enter Custom Variable {0} new name', variable.name),
        prompt: l10n.t("The name will automatically be uppercased"),
        validateInput: name => CustomVariables.validateName(name, existingNames)
      }));

      if (newName) {
        await CustomVariables.update(variable, { newName });
        environmentView.refresh(variableItem.parent);
      }
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.variable.copy", async (variableItem: CustomVariableItem) => {
      vscode.commands.executeCommand("code-for-ibmi.environment.variable.declare", variableItem.parent, variableItem.customVariable);
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.variable.delete", async (variableItem: CustomVariableItem) => {
      const variable = variableItem.customVariable;
      if (await vscode.window.showInformationMessage(l10n.t("Do you really want to delete Custom Variable '{0}' ?", variable.name), { modal: true }, l10n.t("Yes"))) {
        await CustomVariables.update(variable, { delete: true });
        environmentView.refresh(variableItem.parent);
      }
    }),

    vscode.commands.registerCommand("code-for-ibmi.environment.profile.create", async (node?: ProfilesNode, from?: ConnectionProfile) => {
      const existingNames = getConnectionProfiles().map(profile => profile.name);

      const name = await vscode.window.showInputBox({
        title: l10n.t("Enter new profile name"),
        placeHolder: l10n.t("Profile name..."),
        value: from?.name,
        validateInput: name => ConnectionProfiles.validateName(name, existingNames)
      });

      if (name) {
        const connection = instance.getConnection();
        const homeDirectory = connection?.getConfig().homeDirectory || `/home/${connection?.currentUser || 'QPGMR'}`; //QPGMR case should not happen, but better be safe here
        const profile: ConnectionProfile = from ? cloneProfile(from, name) : {
          name,
          homeDirectory,
          libraryList: ["QGPL", "QTEMP"],
          customVariables: [],
          ifsShortcuts: [homeDirectory],
          objectFilters: [],
        };
        await updateConnectionProfile(profile);
        environmentView.refresh(environmentView.profilesNode);
        if (!from) {
          vscode.commands.executeCommand("code-for-ibmi.environment.profile.edit", profile);
        }
        else {
          vscode.window.showInformationMessage(l10n.t("Created connection Profile '{0}'.", profile.name), l10n.t("Activate profile {0}", profile.name))
            .then(doSwitch => {
              if (doSwitch) {
                vscode.commands.executeCommand("code-for-ibmi.environment.profile.activate", profile);
              }
            })
        }
      }
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.profile.fromCurrent", async (profilesNode: ProfilesNode) => {
      const config = instance.getConnection()?.getConfig();

      if (config) {
        const current = cloneProfile(config, "");
        vscode.commands.executeCommand("code-for-ibmi.environment.profile.create", undefined, current);
      }
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.profile.edit", async (profile: ConnectionProfile) => {
      editConnectionProfile(profile, async () => environmentView.refresh(environmentView.profilesNode))
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.profile.rename", async (item: ProfileItem) => {
      if (isProfileEdited(item.profile)) {
        vscode.window.showWarningMessage(l10n.t("Profile {0} is being edited. Please close its editor first.", item.profile.name));
      }
      else {
        const currentName = item.profile.name;
        const existingNames = getConnectionProfiles().map(profile => profile.name).filter(name => name !== currentName);
        const newName = await vscode.window.showInputBox({
          title: l10n.t('Enter Profile {0} new name', item.profile.name),
          placeHolder: l10n.t("Profile name..."),
          validateInput: name => ConnectionProfiles.validateName(name, existingNames)
        });

        if (newName) {
          await updateConnectionProfile(item.profile, { newName });
          const config = instance.getConnection()?.getConfig();
          if (config?.currentProfile === currentName) {
            config.currentProfile = newName;
            await IBMi.connectionManager.update(config);
            updateUIContext(newName);
          }
          environmentView.refresh(environmentView.profilesNode);
        }
      }
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.profile.copy", async (item: ProfileItem) => {
      vscode.commands.executeCommand("code-for-ibmi.environment.profile.create", undefined, item.profile);
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.profile.delete", async (item: ProfileItem) => {
      if (isProfileEdited(item.profile)) {
        vscode.window.showWarningMessage(l10n.t("Profile {0} is being edited. Please close its editor first.", item.profile.name));
      }
      else if (await vscode.window.showInformationMessage(l10n.t("Do you really want to delete profile '{0}' ?", item.profile.name), { modal: true }, l10n.t("Yes"))) {
        await updateConnectionProfile(item.profile, { delete: true });
        environmentView.refresh(environmentView.profilesNode);
      }
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.profile.activate", async (item: ProfileItem | ConnectionProfile) => {
      const connection = instance.getConnection();
      const storage = instance.getStorage();
      if (connection && storage) {
        const profile = "profile" in item ? item.profile : item;
        const config = connection.getConfig();
        const profileToBackup = config.currentProfile ? getConnectionProfile(config.currentProfile) : getDefaultProfile();

        if (isProfileEdited(profile)) {
          vscode.window.showWarningMessage(l10n.t("Profile {0} is being edited. Please close its editor before activating it.", profile.name));
          return;
        }
        else if (profileToBackup && isProfileEdited(profileToBackup)) {
          vscode.window.showWarningMessage(l10n.t("Profile {0} is being edited. Please close its editor before unloading it.", profileToBackup.name));
          return;
        }

        if (profileToBackup) {
          assignProfile(config, profileToBackup);
        }
        assignProfile(profile, config);
        config.currentProfile = profile.name || undefined;
        await IBMi.connectionManager.update(config);

        await connection.setCurrentASP(profile.iasp);

        await Promise.all([
          vscode.commands.executeCommand(`code-for-ibmi.refreshLibraryListView`),
          vscode.commands.executeCommand(`code-for-ibmi.refreshIFSBrowser`),
          vscode.commands.executeCommand(`code-for-ibmi.refreshObjectBrowser`)
        ]);
        environmentView.refresh();

        if (profile.name && profile.setLibraryListCommand) {
          await vscode.commands.executeCommand("code-for-ibmi.environment.profile.runLiblistCommand", profile);
        }

        await updateUIContext(profile.name);
        vscode.window.showInformationMessage(config.currentProfile ? l10n.t(`Switched to profile "{0}".`, profile.name) : l10n.t("Active profile unloaded"));
      }
    }),

    vscode.commands.registerCommand("code-for-ibmi.environment.profile.runLiblistCommand", async (profileItem?: ProfileItem | ConnectionProfile) => {
      const connection = instance.getConnection();
      const storage = instance.getStorage();
      if (connection && storage) {
        const config = connection.getConfig();
        const profile = profileItem && ("profile" in profileItem ? profileItem?.profile : profileItem) || getConnectionProfile(config.get);

        if (profile?.setLibraryListCommand) {
          let command: string | undefined;

          if (profile.setLibraryListCommand.startsWith(`?`)) {
            const commandToPrompt = profile.setLibraryListCommand.substring(1);
            command = await promptCommand(commandToPrompt, {
              title: l10n.t(`Run Library List Command`)
            });
          } else {
            // No prompting needed
            command = profile.setLibraryListCommand;
          }

          if (command) {
            return await vscode.window.withProgress({ title: l10n.t("Running {0} profile's Library List Command...", profile.name), location: vscode.ProgressLocation.Notification }, async () => {
              try {

                const newSettings = await connection.getContent().getLibraryListFromCommand(command);

                if (newSettings) {
                  config.libraryList = profile.libraryList = newSettings.libraryList;
                  config.currentLibrary = profile.currentLibrary = newSettings.currentLibrary;
                  await IBMi.connectionManager.update(config);
                  vscode.commands.executeCommand(`code-for-ibmi.refreshLibraryListView`);

                  await updateConnectionProfile(profile);
                  environmentView.refresh(environmentView.profilesNode);
                } else {
                  vscode.window.showWarningMessage(l10n.t(`Failed to get library list from command. Feature not installed; try to reload settings when connecting.`));
                }
              } catch (e: any) {
                vscode.window.showErrorMessage(l10n.t(`Failed to get library list from command: {0}`, e.message));
              }
            });
          }
        }
      }
    }),
    vscode.commands.registerCommand("code-for-ibmi.environment.profile.unload", async () => {
      vscode.commands.executeCommand("code-for-ibmi.environment.profile.activate", getDefaultProfile());
    })
  );

  instance.subscribe(context, 'connected', 'Update environment view description', async () => {
    await vscode.commands.executeCommand(`setContext`, "code-for-ibmi:hasCLJob", instance.getConnection()?.getCLJobId() !== undefined);
    const config = instance.getConnection()?.getConfig();
    const storage = instance.getStorage();
    if (config && storage) {
      //Retrieve and clear old value for last used profile
      const deprecatedLastProfile = storage.getLastProfile();
      if (deprecatedLastProfile) {
        if (deprecatedLastProfile.toLocaleLowerCase() !== 'default') {
          config.currentProfile = deprecatedLastProfile;
          await IBMi.connectionManager.update(config);
        }
        await storage.clearDeprecatedLastProfile();
      }
      updateUIContext(config.currentProfile);
    }
  });
}

class EnvironmentView implements vscode.TreeDataProvider<BrowserItem> {
  private readonly emitter = new vscode.EventEmitter<BrowserItem | BrowserItem[] | undefined | null | void>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly connectionNode = new ConnectionNode();
  readonly actionsNode = new ActionsNode();
  readonly profilesNode = new ProfilesNode();

  refresh(target?: BrowserItem) {
    this.emitter.fire(target);
  }

  getTreeItem(element: BrowserItem): vscode.TreeItem {
    return element;
  }

  getParent(element: BrowserItem) {
    return element?.parent;
  }

  async getChildren(item?: BrowserItem) {
    if (item) {
      return item.getChildren?.();
    }
    else {
      this.connectionNode.updateFromConnection();
      return [
        this.connectionNode,
        this.actionsNode,
        new CustomVariablesNode(),
        this.profilesNode
      ];
    }
  }
}
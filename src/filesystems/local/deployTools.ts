import { existsSync } from 'fs';
import createIgnore, { Ignore } from 'ignore';
import path, { basename } from 'path';
import vscode, { l10n, Uri, WorkspaceFolder } from 'vscode';
import { ActionTools } from '../../api/actions';
import { DeploymentMethod } from '../../api/types';
import { instance } from '../../instantiate';
import { BrowserItem, DeploymentParameters } from '../../typings';
import { VscodeTools } from '../../ui/Tools';
import { LocalLanguageActions } from './LocalLanguageActions';
import { Deployment } from './deployment';

type ServerFileChanges = { uploads: Uri[], relativeRemoteDeletes: string[] };

export namespace DeployTools {
  /** Number of changed files above which the user must confirm a "changed" deployment */
  const CHANGED_FILES_WARNING_THRESHOLD = 500;

  export async function launchActionsSetup(workspaceFolder?: WorkspaceFolder | BrowserItem): Promise<boolean> {
    let isSetupComplete: boolean = false;

    const chosenWorkspace = !workspaceFolder || workspaceFolder instanceof BrowserItem ? await Deployment.getWorkspaceFolder() : workspaceFolder;
    if (chosenWorkspace) {
      const types = Object.entries(LocalLanguageActions).map(([type, actions]) => ({ label: type, actions }));

      const chosenTypes = await vscode.window.showQuickPick(types, {
        canPickMany: true,
        title: `Select available pre-defined actions`
      });

      if (chosenTypes) {
        const newActions = chosenTypes.flatMap(type => type.actions);
        const localActionsUri = vscode.Uri.file(path.join(chosenWorkspace.uri.fsPath, `.vscode`, `actions.json`));
        const overwrite = l10n.t("Overwrite");
        const append = l10n.t("Append");
        const exists = existsSync(localActionsUri.fsPath);
        let action;
        if (!exists || (action = await vscode.window.showWarningMessage(l10n.t("Local actions are already defined for this workspace."), { modal: true }, overwrite, append))) {
          try {
            const actions = [];
            if (!exists || action === overwrite) {
              actions.push(...newActions);
            }
            else if (action === append) {
              const existingActions = await ActionTools.getActions(chosenWorkspace);
              const existingActionNames = existingActions.map(action => action.name);
              //Change names of new actions
              let toRename = [];
              while ((toRename = newActions.filter(action => existingActionNames.includes(action.name))).length) {
                toRename.forEach(action => {
                  const index = / \((\d+)\)$/.exec(action.name)?.[1];
                  if (index) {
                    action.name = action.name.substring(0, action.name.lastIndexOf(' ') + 1) + `(${Number(index) + 1})`;
                  }
                  else {
                    action.name += " (1)";
                  }
                });
              }

              actions.push(...existingActions, ...newActions);
            }
            await vscode.workspace.fs.writeFile(
              localActionsUri,
              Buffer.from(JSON.stringify(actions, null, 2), `utf-8`)
            );
            vscode.workspace.openTextDocument(localActionsUri).then(doc => vscode.window.showTextDocument(doc));
            isSetupComplete = true;
          } catch (e) {
            console.log(e);
            vscode.window.showErrorMessage(`Unable to create actions.json file.`);
          }
        }
      }
    }

    return isSetupComplete;
  }

  export function getRemoteDeployDirectory(workspaceFolder: WorkspaceFolder): string | undefined {
    const storage = instance.getStorage();
    const existingPaths = storage?.getDeployment();
    return existingPaths ? existingPaths[workspaceFolder.uri.fsPath] : undefined;
  }

  /**
   * Deploy a workspace to a remote IFS location.
   * @param workspaceIndex if no index is provided, a prompt will be shown to pick one if there are multiple workspaces,
   * otherwise the current workspace will be used.
   * @param method if no method is provided, a prompt will be shown to pick the deployment method.
   * @param selectedFiles if the "selected" deployment method is used, these files will be deployed.
   * @returns the index of the deployed workspace or `undefined` if the deployment failed
   */
  export async function launchDeploy(workspaceIndex?: number, method?: DeploymentMethod, selectedFiles?: Uri[]): Promise<{ remoteDirectory: string, workspaceId: number } | undefined> {
    const folder = await Deployment.getWorkspaceFolder(workspaceIndex);
    if (folder) {
      const remotePath = getRemoteDeployDirectory(folder);

      if (remotePath) {
        if (!method) {
          const methods = [];
          if (selectedFiles?.length) {
            // Files are known (e.g. an Action with deployFirst): always upload exactly those files
            const count = selectedFiles.length;
            methods.push({ method: "selected" as DeploymentMethod, label: l10n.t("Selected"), description: l10n.t("{0} file(s) this Action runs on, uploaded even if unchanged", count) });
          }

          if (Deployment.getConnection().remoteFeatures.openssl) {
            methods.push({ method: "compare" as DeploymentMethod, label: `Compare`, description: `Synchronizes using MD5 hash comparison` });
          }

          const changes = Deployment.workspaceChanges.get(folder)?.size || 0;
          methods.push({ method: "changed" as DeploymentMethod, label: `Changes`, description: `${changes} change${changes > 1 ? `s` : ``} detected since last upload. ${!changes ? `Will skip deploy step.` : ``}` });

          if (VscodeTools.getGitAPI()) {
            methods.push(
              { method: "unstaged" as DeploymentMethod, label: `Working Changes`, description: `Unstaged changes in git` },
              { method: "staged" as DeploymentMethod, label: `Staged Changes`, description: `` }
            );
          }

          methods.push({ method: "all" as DeploymentMethod, label: `All`, description: `Every file in the local workspace` });

          const defaultDeploymentMethod = instance.getConnection()?.getConfig().defaultDeploymentMethod as DeploymentMethod

          if (methods.find((element) => element.method === defaultDeploymentMethod)) { // default deploy method is usable
            method = defaultDeploymentMethod

          } else {
            // "selected" as default only applies when the caller knows the files (Actions); fall back to the picker silently otherwise
            if (defaultDeploymentMethod as string !== '' && defaultDeploymentMethod !== "selected") {
              vscode.window.showWarningMessage('Default deployment method is set but not usable in your environment.')
            }

            method = (await vscode.window.showQuickPick(methods,
              { placeHolder: `Select deployment method to ${remotePath}` }
            ))?.method;
          }
        }

        if (method !== undefined) { //method can be 0 (ie. "all")
          const parameters: DeploymentParameters = {
            workspaceFolder: folder,
            remotePath,
            method,
            selectedFiles
          };

          if (await deploy(parameters)) {
            instance.fire(`deploy`);
            return {
              remoteDirectory: remotePath,
              workspaceId: folder.index
            };
          }
        }
      } else {
        if (await vscode.window.showErrorMessage(`Chosen location (${folder.uri.fsPath}) is not configured for deployment.`, 'Set deploy location')) {
          setDeployLocation(undefined, folder, buildPossibleDeploymentDirectory(folder), method, selectedFiles);
        }
      }
    }
  }

  export async function deploy(parameters: DeploymentParameters) {
    try {
      Deployment.deploymentLog.clear();
      Deployment.deploymentLog.appendLine(`Deployment started using method "${parameters.method}"`);
      Deployment.deploymentLog.appendLine(``);
      Deployment.button.text = Deployment.BUTTON_WORKING;

      parameters.ignoreRules = parameters.ignoreRules || await getDefaultIgnoreRules(parameters.workspaceFolder);

      const name = basename(parameters.workspaceFolder.uri.path);
      await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: `Deploying ${name}`,
      }, async (progress) => {
        if (parameters.remotePath.startsWith(`/`)) {
          progress.report({ message: `creating remote folder ${parameters.remotePath}...` });
          await Deployment.createRemoteDirectory(parameters.remotePath);

          progress.report({ message: `gathering files ("${parameters.method}" method)...` });
          const files: vscode.Uri[] = [];
          const deletes: string[] = [];

          switch (parameters.method) {
            case "unstaged":
              files.push(...await getDeployGitFiles(parameters, 'working'));
              break;

            case "staged":
              files.push(...await getDeployGitFiles(parameters, 'staged'));
              break;

            case "changed":
              files.push(...await confirmChangedFiles(parameters, await getDeployChangedFiles(parameters)));
              break;

            case "compare":
              const { uploads, relativeRemoteDeletes } = await getDeployCompareFiles(parameters, progress)
              files.push(...uploads);
              deletes.push(...relativeRemoteDeletes);
              break;

            case "selected":
              files.push(...parameters.selectedFiles || []);
              break;

            case "all":
              files.push(...await getDeployAllFiles(parameters));
              break;
          }

          if (deletes.length) {
            progress.report({ message: `Deleting ${deletes.length} file${deletes.length === 1 ? `` : `s`}...` });
            await Deployment.deleteFiles(parameters, deletes);
          }

          if (files.length) {
            await Deployment.sendCompressed(parameters, files, progress);
          }
          else {
            Deployment.deploymentLog.appendLine('No files to upload');
          }
        } else {
          Deployment.deploymentLog.appendLine(`Deployment cancelled. Not sure where to deploy workspace.`);
          throw new Error("Invalid deployment path");
        }
      })
      Deployment.deploymentLog.appendLine('');
      Deployment.deploymentLog.appendLine(`Deployment finished at ${new Date().toLocaleTimeString()}`);
      vscode.window.showInformationMessage(`Deployment finished.`);
      Deployment.workspaceChanges.get(parameters.workspaceFolder)?.clear();
      return true;
    }
    catch (error) {
      Deployment.showErrorButton();
      Deployment.deploymentLog.appendLine(`Deployment failed: ${error}`);
      return false;
    }
    finally {
      Deployment.button.text = Deployment.BUTTON_BASE;
    }
  }

  export async function getDeployChangedFiles(parameters: DeploymentParameters): Promise<vscode.Uri[]> {
    const changes = Deployment.workspaceChanges.get(parameters.workspaceFolder);
    if (changes && changes.size) {
      const files: vscode.Uri[] = [];
      for (const uri of changes.values()) {
        const relative = Deployment.toRelative(parameters.workspaceFolder.uri, uri);
        // Never upload the workspace folder itself, nor stuff in the gitignore
        if (!relative || parameters.ignoreRules?.ignores(relative)) {
          continue;
        }
        // Only files can be uploaded by this method: a folder would be sent recursively, with all its content
        if (await Deployment.isFile(uri)) {
          files.push(uri);
        }
      }
      return files;
    } else {
      // Skip upload, but still run the Action
      return [];
    }
  }

  /**
   * The "changed" method relies on a file watcher: bulk operations made outside of VS Code (git checkout/pull,
   * build tools, IDE indexers...) can make it track a very large number of files.
   * Above {@link CHANGED_FILES_WARNING_THRESHOLD} files, the user must confirm the upload (or switch to the git working changes).
   *
   * @returns the files to upload
   * @throws an Error if the user cancels the deployment
   */
  async function confirmChangedFiles(parameters: DeploymentParameters, files: vscode.Uri[]): Promise<vscode.Uri[]> {
    if (files.length > CHANGED_FILES_WARNING_THRESHOLD) {
      const deployAnyway = l10n.t("Deploy {0} files", files.length);
      const useWorkingChanges = l10n.t("Use Working Changes");
      const options = [deployAnyway];
      if (VscodeTools.getGitAPI()) {
        options.push(useWorkingChanges);
      }

      const choice = await vscode.window.showWarningMessage(
        l10n.t("{0} files were detected as changed since the last upload. Do you really want to upload all of them?", files.length),
        { modal: true, detail: l10n.t("This usually happens when files were changed outside of VS Code (e.g. git checkout/pull or a build tool).") },
        ...options
      );

      if (choice === useWorkingChanges) {
        Deployment.deploymentLog.appendLine(`${files.length} changed files detected; switching to git working changes`);
        return getDeployGitFiles(parameters, 'working');
      }
      else if (choice !== deployAnyway) {
        throw new Error(`Deployment cancelled: ${files.length} changed files detected`);
      }
    }
    return files;
  }

  export async function getDeployGitFiles(parameters: DeploymentParameters, changeType: 'staged' | 'working'): Promise<vscode.Uri[]> {
    const useStagedChanges = (changeType == 'staged');
    const gitApi = VscodeTools.getGitAPI();

    if (gitApi && gitApi.repositories.length > 0) {
      const repository = gitApi.repositories.find(r => r.rootUri.fsPath === parameters.workspaceFolder.uri.fsPath);

      if (repository) {
        let gitFiles;
        if (useStagedChanges) {
          gitFiles = repository.state.indexChanges;
        }
        else {
          gitFiles = repository.state.workingTreeChanges;
        }

        // Do not attempt to upload deleted files.
        // https://github.com/microsoft/vscode/blob/main/extensions/git/src/api/git.d.ts#L69
        gitFiles = gitFiles.filter(change => change.status !== 6);

        if (gitFiles.length > 0) {
          return gitFiles.map(change => change.uri);
        } else {
          vscode.window.showWarningMessage(`No ${changeType} changes to deploy.`);
          return [];
        }
      } else {
        throw new Error(`No repository found for ${parameters.workspaceFolder.uri.fsPath}`);
      }
    } else {
      throw new Error(`No repositories are open.`);
    }
  }

  export async function getDeployCompareFiles(parameters: DeploymentParameters, progress?: vscode.Progress<{ message?: string }>): Promise<ServerFileChanges> {
    if (Deployment.getConnection().remoteFeatures.openssl) {
      const isEmpty = await Deployment.getContent().countFiles(parameters.remotePath) === 0;
      if (isEmpty) {
        Deployment.deploymentLog.appendLine("Remote directory is empty; switching to 'deploy all'");
        const allFiles = await getDeployAllFiles(parameters);
        return { uploads: allFiles, relativeRemoteDeletes: [] };
      }
      else {
        Deployment.deploymentLog.appendLine("Starting MD5 synchronization transfer");
        progress?.report({ message: `creating remote MD5 hash list` });
        const md5sumOut = await Deployment.getConnection().sendCommand({
          directory: parameters.remotePath,
          command: `/QOpenSys/usr/bin/find . -type f -exec ${Deployment.getConnection().remoteFeatures.openssl} dgst -md5 {} + | sed 's#^MD5(\\./\\(.*\\))= #\\1,#'`
        });

        const remoteMD5: Deployment.MD5Entry[] = md5sumOut.stdout.split(`\n`).map(line => Deployment.toMD5Entry(line.trim()));

        progress?.report({ message: `creating transfer list` });
        const localRoot = `${parameters.workspaceFolder.uri.fsPath}${parameters.workspaceFolder.uri.fsPath.startsWith('/') ? '/' : '\\'}`;
        const localFiles = (await Deployment.findFiles(parameters, "**/*", "**/.git*"))
          .map(file => ({ uri: file, path: file.fsPath.replace(localRoot, '').replace(/\\/g, '/') }));

        const uploads: vscode.Uri[] = [];
        for await (const file of localFiles) {
          const remote = remoteMD5.find(e => e.path === file.path);
          const md5 = VscodeTools.md5Hash(file.uri);
          if (!remote || remote.md5 !== md5) {
            uploads.push(file.uri);
          }
        }

        const toDelete: string[] = remoteMD5
          .filter(remote => !localFiles.some(local => remote.path === local.path))
          .map(remote => `"${remote.path}"`);

        progress?.report({ message: `removing empty folders under ${parameters.remotePath}` });
        //PASE's find doesn't support the -empty flag so rmdir is run on every directory; not very clean, but it works
        await Deployment.getConnection().sendCommand({ command: "/QOpenSys/usr/bin/find . -depth -type d -exec rmdir {} + 2>/dev/null", directory: parameters.remotePath });

        return {
          uploads,
          relativeRemoteDeletes: toDelete
        };
      }
    }
    else {
      throw new Error("Cannot synchronize using MD5 comparison: 'openssl' command not available on host.");
    }
  }

  export async function getDeployAllFiles(parameters: DeploymentParameters): Promise<vscode.Uri[]> {
    return (await Deployment.findFiles(parameters, "**/*", "**/.git*"));
  }

  export async function setDeployLocation(node: any, workspaceFolder?: WorkspaceFolder, value?: string, method?: DeploymentMethod, selectedFiles?: Uri[]) {
    const storage = instance.getStorage();
    const chosenWorkspaceFolder = workspaceFolder || await Deployment.getWorkspaceFolder();

    if (storage && chosenWorkspaceFolder) {
      let deployDirectoryToSet = node?.path;
      if (!deployDirectoryToSet) {
        const existingPaths = storage.getDeployment();
        const suggestedDeployDir = (existingPaths && existingPaths[chosenWorkspaceFolder.uri.fsPath]) ?
          existingPaths[chosenWorkspaceFolder.uri.fsPath] :
          DeployTools.buildPossibleDeploymentDirectory(chosenWorkspaceFolder);
        deployDirectoryToSet = await vscode.window.showInputBox({
          prompt: `Enter IFS directory to deploy to`,
          value: suggestedDeployDir,
          placeHolder: `Deploy directory`
        });
      }

      if (deployDirectoryToSet) {
        await Deployment.createRemoteDirectory(deployDirectoryToSet);

        const existingPaths = storage.getDeployment();
        existingPaths[chosenWorkspaceFolder.uri.fsPath] = deployDirectoryToSet;
        await storage.setDeployment(existingPaths);

        instance.fire(`deployLocation`);

        if (await vscode.window.showInformationMessage(`Deployment location set to ${deployDirectoryToSet}`, `Deploy now`)) {
          vscode.commands.executeCommand(`code-for-ibmi.launchDeploy`, chosenWorkspaceFolder.index, method, selectedFiles);
        }
      }
    }
  }

  export function buildPossibleDeploymentDirectory(workspace: vscode.WorkspaceFolder) {
    const user = instance.getConnection()?.currentUser;
    //User should not be empty but we'll keep tmp as a fallback location
    return user ? path.posix.join('/', 'home', user, 'builds', workspace.name) : path.posix.join('/', 'tmp', 'builds', workspace.name);
  }

  export async function getDefaultIgnoreRules(workspaceFolder: vscode.WorkspaceFolder): Promise<Ignore> {
    const ignoreRules = createIgnore({ ignorecase: true }).add(`.git`);
    // get the .deployignore file or .gitignore file from workspace with priority to .deployignore
    const ignoreFile = [
      ...await vscode.workspace.findFiles(new vscode.RelativePattern(workspaceFolder, `.deployignore`), ``, 1),
      ...await vscode.workspace.findFiles(new vscode.RelativePattern(workspaceFolder, `.gitignore`), ``, 1)
    ].at(0);

    if (ignoreFile) {
      // get the content from the file
      const gitignoreContent = (await vscode.workspace.fs.readFile(ignoreFile)).toString().replace(new RegExp(`\\\r`, `g`), ``);
      ignoreRules.add(gitignoreContent.split(`\n`));
      ignoreRules.add('**/.gitignore');
      ignoreRules.add('**/.deployignore');
    }

    return ignoreRules;
  }
}

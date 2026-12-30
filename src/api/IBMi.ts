import { BindingValue, CLCommandResult, CLMessage, SQLJob } from "@ibm/mapepire-js";
import AsyncLock from "async-lock";
import * as node_ssh from "node-ssh";
import path, { parse as parsePath } from 'path';
import { ClientErrorExtensions } from "ssh2";
import { EventEmitter } from 'stream';
import { SemanticVersion } from "../typings";
import { CompileTools } from "./CompileTools";
import IBMiContent from "./IBMiContent";
import { Tools } from './Tools';
import { IBMiComponent } from "./components/component";
import { ComponentManager, ComponentSearchProps } from "./components/manager";
import { Mapepire } from './components/mapepire';
import * as configVars from './configVars';
import { DebugConfiguration } from "./configuration/DebugConfiguration";
import { ConnectionManager } from './configuration/config/ConnectionManager';
import { ConnectionConfig, ConnectionProfile, RemoteConfigFile } from './configuration/config/types';
import { ConfigFile } from './configuration/configFile';
import { validateActions } from './actionsValidation';
import { CachedServerSettings, CodeForIStorage } from './configuration/storage/CodeForIStorage';
import { Action, CacheItem, CommandData, CommandResult, ConnectionData, EditorPath, IBMiMember, QsysPath, RemoteCommand } from './types';

export interface MemberParts extends IBMiMember {
  basename: string
}

export type ConnectionMessageType = 'info' | 'warning' | 'error';
export type ConnectionErrorCode = `shell_config` | `home_directory_creation` | `home_directory_permissions` | `QCPTOIMPF_exists` | `QCPFRMIMPF_exists` | `default_not_bash` | `invalid_bashrc` | `invalid_temp_lib` | `no_auto_conv_ebcdic` | `not_loaded_debug_config` | `no_sql_runner` | `ccsid_warning` | `component_signature_mismatch`;

export interface ConnectionResult {
  success: boolean
  error?: string
  errorCodes?: ConnectionErrorCode[]
}

export type DisconnectedCallback = (conn: IBMi, error?: Error & ClientErrorExtensions) => Promise<void>;

const remoteApps = [ // All names MUST also be defined as key in 'remoteFeatures' below!!
  {
    path: `/usr/bin/`,
    names: [`setccsid`, `iconv`, `attr`, `tar`, `ls`, `uname`]
  },
  {
    path: `/QOpenSys/usr/bin/`,
    names: [`openssl`]
  },
  {
    path: `/QOpenSys/pkgs/bin/`,
    names: [`git`, `grep`, `tn5250`, `pfgrep`, `bash`, `chsh`, `stat`, `sort`, `tar`, `ls`, `find`]
  },
  {
    path: `/QIBM/ProdData/IBMiDebugService/bin/`,
    specific: `startDebugService.sh`,
    names: [`startDebugService.sh`]
  }
];

interface ConnectionCallbacks {
  onConnectedOperations?: Function[],
  onDisconnected?: DisconnectedCallback,
  uiErrorHandler: (connection: IBMi, error: ConnectionErrorCode, data?: any) => Promise<boolean>,
  progress: (detail: { message: string, increment?: number }) => void,
  message: (type: ConnectionMessageType, message: string) => void,
  inputBox: (prompt: string, placeHolder: string, ignoreFocusOut: boolean) => Promise<string | undefined>,
  cancelEmitter?: EventEmitter,
}

interface ConnectionOptions {
  callbacks: ConnectionCallbacks,
  reconnecting?: boolean,
  reloadServerSettings?: boolean,
  customClient?: node_ssh.NodeSSH
}

interface ConnectionConfigFiles {
  settings: ConfigFile<RemoteConfigFile>;
  profiles: ConfigFile<ConnectionProfile[]>
  actions: ConfigFile<Action[]>
  [key: string]: ConfigFile<any>;
}

/**
 * Settings that are always owned by the client and must never be overridden
 * by the remote `codefori` configuration.
 */
export const CLIENT_ONLY_SETTINGS = new Set([
  `statusBarColor`,
  `showDescInLibList`,
  `showHiddenFiles`,
  `autoSortIFSShortcuts`,
  `autoSaveBeforeAction`,
  `sourceDateGutter`,
  `encodingFor5250`,
  `terminalFor5250`,
]);

export default class IBMi {
  public static GlobalStorage: CodeForIStorage;
  public static connectionManager: ConnectionManager = new ConnectionManager();
  static readonly CCSID_NOCONVERSION = 65535;
  static readonly CCSID_SYSVAL = -2;
  static readonly DEFAULT_PASSWORD_EXPIRATION_WARNING = 7;
  static readonly bashShellPath = '/QOpenSys/pkgs/bin/bash';
  static readonly locale = 'LC_ALL=EN_US.UTF-8';
  private static readonly CONNECT_PROGRESS_STEPS = 26;

  private systemVersion: number = 0;
  private qccsid: number = IBMi.CCSID_NOCONVERSION;
  private userJobCcsid: number = IBMi.CCSID_SYSVAL;

  private currentASP: string | undefined;

  private componentManager = new ComponentManager(this);

  private configFiles: ConnectionConfigFiles = {
    settings: new ConfigFile<RemoteConfigFile>(this, `settings`, {}),
    profiles: new ConfigFile<ConnectionProfile[]>(this, `profiles`, []),
    actions: new ConfigFile<Action[]>(this, `actions`, [], content => validateActions(content, [`member`, `streamfile`, `object`])),
  };

  /**
   * @deprecated Will become private in v3.0.0 - use {@link IBMi.getConfig} instead.
   */
  config?: ConnectionConfig;
  /**
   * @deprecated Will become private in v3.0.0 - use {@link IBMi.getContent} instead.
   */
  content = new IBMiContent(this);

  client: node_ssh.NodeSSH | undefined;
  currentHost: string = ``;
  currentPort: number = 22;
  currentUser: string = ``;
  currentConnectionName: string = ``;
  private tempRemoteFiles: { [name: string]: string } = {};
  defaultUserLibraries: string[] = [];
  defaultCurrentLibrary: string | undefined = undefined;
  systemLibraries: string[] = [];

  private sqlJob: SQLJob | undefined;
  private noRCCLsupport = false;
  private clJob: string | undefined;
  asyncLock = new AsyncLock();

  private libraryAsps = new Map<string, string>();

  connectionSuccessful = false;

  remoteFeatures: { [name: string]: string | undefined };

  variantChars: {
    american: string,
    local: string,
    qsysNameRegex?: RegExp
  };

  shell?: string;

  //Maximum admited length for command's argument - any command whose arguments are longer than this won't be executed by the shell
  maximumArgsLength = 0;
  passwordExpirationWarning: number = IBMi.DEFAULT_PASSWORD_EXPIRATION_WARNING;

  ccsidCache: Map<string, CacheItem<number>> = new Map();

  public appendOutput: (text: string) => void = (message) => {
    if (message.trim() === ``) {
      process.stdout.write(message);
    } else {
      const timestamp = Tools.getCurrentTimestamp();
      const timestampedMessage = `[${timestamp}] ${message}`;
      process.stdout.write(timestampedMessage);
    }
  };

  /**
   * getConfigFile can return pre-defined configuration files,
   * but can lazy load new configuration files as well.
   *
   * This does not load the configuration file from the server,
   * it only returns a ConfigFile instance. You should check the
   * state of the ConfigFile instance to see if it has been loaded,
   * and if not, call `loadFromServer()` on it.
   */
  getConfigFile<T>(id: keyof ConnectionConfigFiles) {
    return this.configFiles[id] as ConfigFile<T>;
  }

  async loadRemoteConfigs(configKeys?: (keyof ConnectionConfigFiles)[]) {
    configKeys = configKeys ?? Object.keys(this.configFiles);
    for (const configFile of configKeys) {
      const currentConfig = this.configFiles[configFile as keyof ConnectionConfigFiles];

      currentConfig.reset();

      try {
        await currentConfig.loadFromServer();
      } catch (e) { }

      const stateError = currentConfig.getStateError();
      this.appendOutput(`${configFile} config state: ` + JSON.stringify(currentConfig.getState()) + (stateError ? ` (${stateError})` : ``) + `\n\n`);
    }
  }

  /**
   * loads the remote configuration files /etc/vscode/settings.json and applies
   * runs on every connection
   */
  private async loadAndApplyRemoteConfigs() {
    await this.loadRemoteConfigs();

    const remoteConnectionConfig = this.getConfigFile<RemoteConfigFile>(`settings`);
    if (this.config && remoteConnectionConfig.getState() === `ok`) {
      const remoteConfig = await remoteConnectionConfig.get();

      if (remoteConfig.codefori) {
        for (const [key, value] of Object.entries(remoteConfig.codefori)) {
          if (!CLIENT_ONLY_SETTINGS.has(key) && this.config[key] !== undefined) {
            this.config[key] = value;
          }
        }
      }
    }
  }

  get dangerousVariants() {
    return this.variantChars.local !== this.variantChars.local.toLocaleUpperCase();
  };

  get connected(): boolean {
    return this.client ? this.client.isConnected() : false;
  }

  getContent() {
    return this.content;
  }

  getConfig() {
    if (this.connected && this.config) {
      return this.config;
    } else {
      throw new Error(`Not connected to IBM i.`);
    }
  }

  setConfig(newConfig: ConnectionConfig) {
    this.config = newConfig;
  }

  getTempDirectory() {
    const config = this.getConfig();
    return Tools.ensureFullPath(config.tempDir, config.homeDirectory);
  }

  constructor() {
    this.remoteFeatures = {
      git: undefined,
      grep: undefined,
      pfgrep: undefined,
      tn5250: undefined,
      setccsid: undefined,
      openssl: undefined,
      bash: undefined,
      chsh: undefined,
      stat: undefined,
      sort: undefined,
      'startDebugService.sh': undefined,
      attr: undefined,
      iconv: undefined,
      tar: undefined,
      ls: undefined,
      find: undefined,
      jdk80: undefined,
      jdk11: undefined,
      jdk17: undefined,
      jdk21: undefined,
      openjdk11: undefined,
      uname: undefined,
    };

    this.variantChars = {
      american: `#@$`,
      local: `#@$`
    };
  }

  async connect(connectionObject: ConnectionData, options: ConnectionOptions): Promise<ConnectionResult> {
    const currentExtensionVersion = process.env.VSCODEIBMI_VERSION;
    let connectPercentage = 0;
    const callbacks: ConnectionCallbacks = {
      ...options.callbacks,
      progress: (task) => {
        const increment = task.increment ?? 100 / IBMi.CONNECT_PROGRESS_STEPS;
        connectPercentage = Math.min(100, Math.round(connectPercentage + increment));
        options.callbacks.progress({ increment, ...task, message: `${connectPercentage}% - ${task.message}` });
      }
    };

    let wasCancelled = false;

    try {
      connectionObject.keepaliveInterval = 35000;

      configVars.replaceAll(connectionObject);

      callbacks.progress({
        message: `Connecting via SSH.`,
        increment: 0
      });

      if (callbacks.cancelEmitter) {
        callbacks.cancelEmitter.once('cancel', async () => {
          wasCancelled = true;
          await this.disconnect();
        });
      }

      if (options.customClient) {
        this.client = options.customClient;
      } else {
        this.client = new node_ssh.NodeSSH;
      }

      if (connectionObject.enableMfa) {
        delete connectionObject.enableMfa;

        if (connectionObject.password) {
          callbacks.progress({
            message: `Prompting for additional factor.`
          });
          const additionalFactor = await options.callbacks.inputBox(`Enter your additional factor or press "Enter" if within your TOTP interval`, `Additional Factor`, true);
          if (additionalFactor) {
            connectionObject.password = `${connectionObject.password}:${additionalFactor}`;
          }
        }
      }

      const connectConfig: node_ssh.Config = {
        ...connectionObject,
        privateKeyPath: connectionObject.privateKeyPath ? Tools.resolvePath(connectionObject.privateKeyPath) : undefined,
        passphrase: connectionObject.privateKeyPath ? connectionObject.passphrase : undefined,
        debug: connectionObject.sshDebug ? (message: string) => this.appendOutput(`[SSH debug] ${message}\n`) : undefined
      };

      if (connectionObject.useSshAgent) {
        // Determine the SSH agent path based on platform
        let agentPath: string;

        if (process.platform === 'win32') {
          // On Windows, use the OpenSSH named pipe
          agentPath = '\\\\.\\pipe\\openssh-ssh-agent';
          this.appendOutput(`Using Windows SSH Agent: ${agentPath}\n`);
        } else {
          // On Unix-like systems, use SSH_AUTH_SOCK
          if (!process.env.SSH_AUTH_SOCK) {
            throw new Error(`SSH Agent is not available. Please start your SSH agent (SSH_AUTH_SOCK is not set).`);
          }
          agentPath = process.env.SSH_AUTH_SOCK;
          this.appendOutput(`Using SSH Agent: ${agentPath}\n`);
        }

        // Set agent and authentication options
        connectConfig.agent = agentPath;
        connectConfig.agentForward = true;
        delete connectConfig.password;
        delete connectConfig.privateKeyPath;
        delete connectConfig.passphrase;
      }

      await this.client.connect(connectConfig);
      this.connectionSuccessful = true;

      this.currentConnectionName = connectionObject.name;
      this.currentHost = connectionObject.host;
      this.currentPort = connectionObject.port;
      this.currentUser = connectionObject.username;

      this.appendOutput(`Code for IBM i, version ${currentExtensionVersion}\n\n`);

      callbacks.progress({
        message: `Loading configuration.`
      });

      //Load existing config
      this.config = await IBMi.connectionManager.load(this.currentConnectionName);

      // Load cached server settings.
      const cachedServerSettings: CachedServerSettings = IBMi.GlobalStorage.getServerSettingsCache(this.currentConnectionName);

      // Reload server settings?
      const quickConnect = () => {
        return Boolean(this.config!.quickConnect && !options.reloadServerSettings);
      }

      // Check shell output for additional user text - this will confuse Code...
      callbacks.progress({
        message: `Checking shell output.`
      });

      const checkShellText = `This should be the only text!`;
      const checkShellResult = await this.sendCommand({
        command: `echo "${checkShellText}"`,
        directory: `.`
      });
      if (checkShellResult.stdout.split(`\n`)[0] !== checkShellText) {
        callbacks.uiErrorHandler(this, `shell_config`);
        return {
          success: false
        };
      }

      // Trigger callbacks unless the connection is cancelled
      const onDisconnected = async (error?: Error & ClientErrorExtensions) => {
        await this.dispose();
        callbacks.onDisconnected?.(this, error);
      };

      if (this.client.connection) {
        //end: Disconnected by the user
        this.client.connection.once(`end`, onDisconnected);
        //error/tiemout: connection dropped for some reason (details given in the SSHError type)
        this.client.connection.once(`error`, onDisconnected);
        this.client.connection.once(`timeout`, onDisconnected);
      }

      callbacks.progress({
        message: `Checking home directory.`
      });

      let defaultHomeDir;

      const echoHomeResult = await this.sendCommand({
        command: `echo $HOME && cd && test -w $HOME`,
        directory: `.`
      });
      // Note: if the home directory does not exist, the behavior of the echo/cd/test command combo is as follows:
      //   - stderr contains 'Could not chdir to home directory /home/________: No such file or directory'
      //       (The output contains 'chdir' regardless of locale and shell, so maybe we could use that
      //        if we iterate on this code again in the future)
      //   - stdout contains the name of the home directory (even if it does not exist)
      //   - The 'cd' command causes an error if the home directory does not exist or otherwise can't be cd'ed into
      //   - The 'test' command causes an error if the home directory is not writable (one can cd into a non-writable directory)
      const isHomeUsable = (0 == echoHomeResult.code);
      const homeOutput = echoHomeResult.stdout.trim();
      if (isHomeUsable && homeOutput && homeOutput !== "/") {
        defaultHomeDir = homeOutput;
      } else {
        // Let's try to provide more valuable information to the user about why their home directory
        // is bad and maybe even provide the opportunity to create the home directory
        let actualHomeDir = homeOutput;

        // we _could_ just assume the home directory doesn't exist but maybe there's something more going on, namely mucked-up permissions
        let doesHomeExist = (0 === (await this.sendCommand({ command: `test -e ${actualHomeDir}` })).code);
        if (doesHomeExist) {
          // Note: this logic might look backward because we fall into this (failure) leg on what looks like success (home dir exists).
          //       But, remember, but we only got here if 'cd $HOME' failed.
          //       Let's try to figure out why....
          if (0 !== (await this.sendCommand({ command: `test -d ${actualHomeDir}` })).code) {
            await callbacks.message(`warning`, `Your home directory (${actualHomeDir}) is not a directory! Code for IBM i may not function correctly. Please contact your system administrator.`);
          }
          else if (0 !== (await this.sendCommand({ command: `test -w ${actualHomeDir}` })).code) {
            await callbacks.message(`warning`, `Your home directory (${actualHomeDir}) is not writable! Code for IBM i may not function correctly. Please contact your system administrator.`);
          }
          else if (0 !== (await this.sendCommand({ command: `test -x ${actualHomeDir}` })).code) {
            await callbacks.message(`warning`, `Your home directory (${actualHomeDir}) is not usable due to permissions! Code for IBM i may not function correctly. Please contact your system administrator.`);
          }
          else {
            // not sure, but get your sys admin involved
            await callbacks.message(`warning`, `Your home directory (${actualHomeDir}) exists but is unusable. Code for IBM i may not function correctly. Please contact your system administrator.`);
          }
        }
        else if (options.reconnecting) {
          callbacks.message(`warning`, `Your home directory (${actualHomeDir}) does not exist. Code for IBM i may not function correctly.`);
        }
        else {
          const homedirCreated = await callbacks.uiErrorHandler(this, `home_directory_creation`, actualHomeDir);
          if (homedirCreated) {
            defaultHomeDir = actualHomeDir;
          }
        }
      }

      if (!defaultHomeDir || defaultHomeDir === "/") {
        defaultHomeDir = `/home/${connectionObject.username}`;
        //We'll warn only once
        if (!this.config.homeDirectory || this.config.homeDirectory === "/") {
          callbacks.message(`warning`, `Your home directory is set to '/' on your user profile. Code for IBM i will use ${defaultHomeDir} instead. Please contact a system administrator to fix this.`);
        }
      }

      // Check to see if we need to store a new value for the home directory
      if (defaultHomeDir) {
        if (this.config.homeDirectory !== defaultHomeDir) {
          this.config.homeDirectory = defaultHomeDir;
          callbacks.message(`info`, `Configured home directory reset to ${defaultHomeDir}.`);
        }

        // Check permissions on home directory and .vscode folder
        callbacks.progress({
          message: `Checking directory permissions.`
        });

        // Parse the rwx mode field from `ls -ld` into octal (e.g. "750").
        // -L dereferences symlinks so we read the TARGET's permissions: IBM i home
        // directories are frequently symlinks into an ASP (e.g. /home/me -> /ASP/home/me),
        // and chmod follows the link, so detection must follow it too or it can never converge.
        // Returns 'error' when the output can't be parsed (empty stdout, ls error, banner noise).
        const getPermissions = async (path: string) => {
          const out = (await this.sendCommand({ command: `ls -ldL "${Tools.escapePath(path, true)}" 2>/dev/null` })).stdout;
          return Tools.parseLsPermissions(out) ?? 'error';
        };

        const homePerms = await getPermissions(defaultHomeDir);

        // Check if .vscode directory exists and get its permissions
        const vscodeDir = `${defaultHomeDir}/.vscode`;
        const vscodeExistsResult = await this.sendCommand({
          command: `test -d "${Tools.escapePath(vscodeDir, true)}" && echo "exists" || echo "notexists"`
        });
        const vscodeExists = vscodeExistsResult.stdout.trim() === 'exists';
        const vscodePerms = vscodeExists ? await getPermissions(vscodeDir) : '';

        // Check if permissions need updating
        const needsPermissionUpdate =
          (homePerms !== 'error' && homePerms !== '750' && homePerms !== '700') ||
          !vscodeExists ||
          (vscodeExists && vscodePerms !== 'error' && vscodePerms !== '700');

        if (needsPermissionUpdate && !options.reconnecting) {
          await callbacks.uiErrorHandler(this, `home_directory_permissions`, {
            homeDir: defaultHomeDir,
            homePerms: homePerms !== 'error' ? homePerms : undefined,
            vscodeExists,
            vscodePerms: vscodePerms !== 'error' ? vscodePerms : undefined
          });
        }
      } else {
        // New connections always have `.` as the initial value.
        // If we can't find a usable home directory, just reset it to
        // the initial default.
        this.config.homeDirectory = `.`;
      }

      // Migration: update old default tempDir (/tmp) to new default (~/.vscode/tmp)
      if (this.config.tempDir === `/tmp` || this.config.tempDir === `.vscode/tmp`) {
        this.config.tempDir = `~/.vscode/tmp`;
        callbacks.message(`info`, `Temporary directory updated to ~/.vscode/tmp`);
      }

      //Set a default IFS listing
      if (this.config.ifsShortcuts.length === 0) {
        if (defaultHomeDir) {
          this.config.ifsShortcuts = [this.config.homeDirectory];
        } else {
          this.config.ifsShortcuts = [`/`];
        }
      }

      // If the version has changed (by update for example), then fetch everything again
      if (cachedServerSettings?.lastCheckedOnVersion !== currentExtensionVersion) {
        options.reloadServerSettings = true;
      }

      // Check for installed components?
      // For Quick Connect to work here, 'remoteFeatures' MUST have all features defined and no new properties may be added!
      if (quickConnect() && cachedServerSettings?.remoteFeaturesKeys && cachedServerSettings.remoteFeaturesKeys === Object.keys(this.remoteFeatures).sort().toString()) {
        Object.assign(this.remoteFeatures, cachedServerSettings.remoteFeatures);
      } else {
        callbacks.progress({
          message: `Checking installed components on host IBM i.`
        });

        //Next, we see what pase features are available (installed via yum)
        //This may enable certain features in the future.
        for (const feature of remoteApps) {
          try {
            callbacks.progress({
              message: `Checking installed components on host IBM i: ${feature.path}`,
              increment: 0
            });

            const call = await this.sendCommand({ command: `ls -p ${feature.path}${feature.specific || ``}` });
            if (call.stdout) {
              const files = call.stdout.split(`\n`);

              if (feature.specific) {
                for (const name of feature.names)
                  this.remoteFeatures[name] = files.find(file => file.includes(name));
              } else {
                for (const name of feature.names)
                  if (files.includes(name))
                    this.remoteFeatures[name] = feature.path + name;
              }
            }
          } catch (e) {
            console.log(e);
          }
        }

        //Specific Java installations check
        callbacks.progress({
          message: `Checking installed components on host IBM i: Java`
        });
        const javaCheck = async (root: string) => await this.getContent().testStreamFile(`${root}/bin/java`, 'x') ? root : undefined;
        [
          this.remoteFeatures.jdk80,
          this.remoteFeatures.jdk11,
          this.remoteFeatures.openjdk11,
          this.remoteFeatures.jdk17,
          this.remoteFeatures.jdk21
        ] = await Promise.all([
          javaCheck(`/QOpenSys/QIBM/ProdData/JavaVM/jdk80/64bit`),
          javaCheck(`/QOpenSys/QIBM/ProdData/JavaVM/jdk11/64bit`),
          javaCheck(`/QOpensys/pkgs/lib/jvm/openjdk-11`),
          javaCheck(`/QOpenSys/QIBM/ProdData/JavaVM/jdk17/64bit`),
          javaCheck(`/QOpenSys/QIBM/ProdData/JavaVM/jdk21/64bit`)
        ]);
      }

      this.appendOutput(`IBM i components:\n`);
      for (const [feature, state] of Object.entries(this.remoteFeatures)) {
        this.appendOutput(`\t${feature}: ${state}\n`);
      }
      this.appendOutput(`\n`);

      if (this.remoteFeatures.uname) {
        callbacks.progress({
          message: `Checking OS version.`
        });
        const systemVersionResult = await this.sendCommand({ command: `${this.remoteFeatures.uname} -rv` });

        if (systemVersionResult.code === 0) {
          const version = systemVersionResult.stdout.trim().split(` `);
          this.systemVersion = Number(`${version[1]}.${version[0]}`);
        }
      }

      if (!this.systemVersion) {
        callbacks.message(`warning`, `Unable to determine system version. Code for IBM i only supports 7.3 and above. Some features may not work correctly.`);
      } else if (this.systemVersion < 7.3) {
        callbacks.message(`warning`, `IBM i ${this.systemVersion} is not supported. Code for IBM i only supports 7.3 and above. Some features may not work correctly.`);
      }

      callbacks.progress({ message: `Loading remote configuration files.` });
      await this.loadAndApplyRemoteConfigs();

      callbacks.progress({ message: `Checking temporary directory.` });
      const tempDirSet = await this.checkOrCreateTempDirectory();
      if (!tempDirSet) {
        this.config.tempDir = `~/.vscode/tmp`;
      }

      // We always start up Mapepire first
      callbacks.progress({ message: `Checking Mapepire status.` });
      let mapepireState;
      try {
        mapepireState = await this.componentManager.startupComponent(Mapepire.ID, quickConnect() ? cachedServerSettings?.installedComponents : []);
      }
      catch (error: any) {
        if (!(error instanceof Error && error.cause === "component_signature_mismatch" && await callbacks.uiErrorHandler(this, error.cause, error.message))) {
          throw error;
        }
      }

      // Check Mapepire state after startup
      this.appendOutput(`Mapepire state after startup: ${mapepireState?.status || 'not found'}\n\n`);

      callbacks.progress({ message: `Starting Mapepire.` });
      const mapepire = await this.getComponent<Mapepire>(Mapepire.ID);

      try {
        if (mapepire) {
          const hasJavaInstalled = (this.remoteFeatures.jdk21 || this.remoteFeatures.jdk17 || this.remoteFeatures.jdk11 || this.remoteFeatures.jdk80);
          if (!this.getConfig().mapepireUseServer && !hasJavaInstalled) {
            throw new Error(`No Java installation found. SQL operations will not be available. Please install Java 8, 11, 17 or 21.`);
          }

          this.sqlJob = await mapepire.newJob(this);
          if (this.sqlJob.id) {
            if (this.getConfig().mapepireUseServer) {
              //We have no control over the remote Mapepire version running in server mode
              //Since rccl support was added in 2.5, the remote version needs to be checked
              const parts = (await this.sqlJob.getVersion()).version.split('.').map(s => Number(s));
              const version: SemanticVersion = {
                major: parts[0],
                minor: parts[1],
                patch: parts[2]
              };
              this.noRCCLsupport = version.major < 2 || (version.major == 2 && version.minor < 5);
              this.appendOutput(`Mapepire server version: ${version.major}.${version.minor}.${version.patch} - rccl support: ${this.noRCCLsupport ? "no" : "yes"}\n\n`);
            }

            if (!this.noRCCLsupport) {
              await this.sqlJob.rcclcommand("QSYS/CHKOBJ QSYS *LIB");
              try {
                //Mapepire needs to be >= 2.6.0 to retrieve the CL job id with a request
                this.clJob = (await this.sqlJob.getrcclJob()).job;
              }
              catch (error) {
                //Fallback to using plain CL to get the job ID
                const result = await this.sqlJob.rcclcommand("RUNSQL SQL('call SYSTOOLS.LPRINTF(JOB_NAME)')");
                if (result.success && result.data.length) {
                  this.clJob = result.data[0].text;
                }
                else {
                  this.appendOutput(`\nFailed to retrieve remote CL job id: ${result.error}\n`)
                }
              }
            }
          }
        }
        else {
          throw new Error(`Mapepire component failed to start.`);
        }
      }
      catch (e: any) {
        const error = e.message || e;
        callbacks.message(`error`, `Failed to start Mapepire SQL job: ${error}`);
        this.appendOutput(`Mapepire error: ${error}\n\n`);
        throw e;
      }

      callbacks.progress({ message: `Setting current ASP.` });
      try {
        await this.setCurrentASP(this.getConfig().iasp);
      }
      catch (error: any) {
        callbacks.message(`warning`, `Failed to switch to ASP ${this.getConfig().iasp}: ${error}.`);
      }

      if (this.sqlRunnerAvailable()) {
        // TODO: since we are using Mapepire, we only need the QCCSID and the job CCSID now

        // Fetch conversion values?
        // Do not restore a cached CCSID_NOCONVERSION value via quick-connect: it must go through
        // the full resolution path (ACTIVE_JOB_INFO) to obtain a usable CCSID.
        if (quickConnect() && cachedServerSettings?.jobCcsid !== null && cachedServerSettings?.jobCcsid !== IBMi.CCSID_NOCONVERSION && cachedServerSettings?.qccsid) {
          this.qccsid = cachedServerSettings.qccsid;
          this.userJobCcsid = cachedServerSettings.jobCcsid;
        } else {
          callbacks.progress({
            message: `Fetching conversion values.`
          });

          // Next, we're going to see if we can get the CCSID from the user or the system.
          // Some things don't work without it!!!
          try {
            // we need to grab the system CCSID (QCCSID) and the users default CCSID
            const [ccsids] = await this.runSQL( /* sql */
              `select CURRENT_NUMERIC_VALUE, CHARACTER_CODE_SET_ID
              from QSYS2.SYSTEM_VALUE_INFO
              cross join table( QSYS2.QSYUSRINFO( USERNAME => upper('${this.currentUser}') ) )
              where SYSTEM_VALUE_NAME = 'QCCSID'`
            );

            if (typeof ccsids.CURRENT_NUMERIC_VALUE === 'number') {
              this.qccsid = ccsids.CURRENT_NUMERIC_VALUE;
            }

            if (ccsids.CHARACTER_CODE_SET_ID !== `null` && typeof ccsids.CHARACTER_CODE_SET_ID === 'number') {
              this.userJobCcsid = ccsids.CHARACTER_CODE_SET_ID;
            }

            // if the job ccsid is *SYSVAL, then assign it to sysval
            if (this.userJobCcsid === IBMi.CCSID_SYSVAL) {
              this.userJobCcsid = this.qccsid;
            }

            if (this.userJobCcsid === IBMi.CCSID_NOCONVERSION) {
              //At this point, if it's still *HEX, we get the job's default CCSID.
              // IBM i guarantees DEFAULT_CCSID in ACTIVE_JOB_INFO is never 65535 — it is the
              // authoritative value IBM i uses when the job CCSID is set to *HEX (65535).
              const [row] = await this.runSQL(/* sql */`
                select DEFAULT_CCSID from table(
                  QSYS2.ACTIVE_JOB_INFO(
                    JOB_NAME_FILTER => '*',
                    DETAILED_INFO => 'WORK'
                  )
                )`);
              if (row?.DEFAULT_CCSID) {
                this.userJobCcsid = Number(row.DEFAULT_CCSID);
              }
            }
          } catch (e) {
            // Oh well!
            console.log(e);
          }
        }

        if (!quickConnect() || cachedServerSettings?.passwordExpirationWarning === undefined) {
          try {
            const [row] = await this.runSQL(/* sql */`
              select CURRENT_NUMERIC_VALUE
              from QSYS2.SYSTEM_VALUE_INFO
              where SYSTEM_VALUE_NAME = 'QPWDEXPWRN'
            `);
            if (typeof row?.CURRENT_NUMERIC_VALUE === 'number') {
              this.passwordExpirationWarning = row.CURRENT_NUMERIC_VALUE;
            }
          } catch (e) {
            console.log(e);
           }
        } else {
          this.passwordExpirationWarning = cachedServerSettings.passwordExpirationWarning;
        }

        const showCcsidWarning = (message: string) => {
          callbacks.uiErrorHandler(this, `ccsid_warning`, message);
        }

        this.appendOutput(`CCSID information:\n\tQCCSID: ${this.qccsid}\n\tUser Job CCSID: ${this.userJobCcsid}\n\n`);

        // We only do this check if we're on 7.3 or below.
        if (this.systemVersion && this.systemVersion <= 7.3) {
          callbacks.progress({
            message: `Checking PASE locale environment variables.`
          });

          const systemEnvVars = await this.content.getSysEnvVars();

          const paseLang = systemEnvVars.PASE_LANG;
          const paseCcsid = systemEnvVars.QIBM_PASE_CCSID;

          if (paseLang === undefined || paseCcsid === undefined) {
            showCcsidWarning(`The PASE environment variables PASE_LANG and QIBM_PASE_CCSID are not set correctly and is required for this OS version (${this.systemVersion}). This may cause issues with objects with variant characters.`);
          } else if (paseCcsid !== `1208`) {
            showCcsidWarning(`The PASE environment variable QIBM_PASE_CCSID is not set to 1208 and is required for this OS version (${this.systemVersion}). This may cause issues with objects with variant characters.`);
          }
        }

        // We always need to fetch the local variants because
        // now we pickup CCSID changes faster due to cqsh
        callbacks.progress({
          message: `Fetching local encoding values.`
        });

        const [variants] = await this.runSQL(/* sql */`
          WITH VARIANTS ( HASH, AT, DOLLARSIGN ) AS (
            VALUES ( CAST( X'7B' AS VARCHAR(1) )
                   , CAST( X'7C' AS VARCHAR(1) )
                   , CAST( X'5B' AS VARCHAR(1) ) )
          )
          SELECT HASH CONCAT AT CONCAT DOLLARSIGN AS LOCAL FROM VARIANTS`);

        if (typeof variants.LOCAL === 'string' && variants.LOCAL !== `null`) {
          this.variantChars.local = variants.LOCAL;
        }
      } else {
        callbacks.message(`warning`, `The SQL runner is not available. This could mean that VS Code will not work for this connection. See our documentation for more information.`)
      }

      callbacks.progress({
        message: `Checking library list configuration.`
      });


      this.defaultUserLibraries = [];
      this.defaultCurrentLibrary = undefined;
      this.systemLibraries = [];

      const liblRows = await this.runSQL(/* sql */`
        SELECT TYPE, SYSTEM_SCHEMA_NAME
          FROM TABLE(QSYS2.QSQLIBL())`);
      for (const row of liblRows) {
        switch (row.TYPE) {
          case `USER`:
            this.defaultUserLibraries.push(row.SYSTEM_SCHEMA_NAME as string);
            break;
          case `CURRENT`:
            this.defaultCurrentLibrary = (row.SYSTEM_SCHEMA_NAME as string);
            break;
          case `SYSTEM`:
            this.systemLibraries.push(row.SYSTEM_SCHEMA_NAME as string);
        }
      }

      //If this is the first time the config is made, then this array will be empty
      if (this.config.libraryList.length === 0) {
        this.config.currentLibrary = this.defaultCurrentLibrary;
        this.config.libraryList = this.defaultUserLibraries;
      }

      callbacks.progress({ message: `Checking temporary library.` });
      const tempLibrarySet = await this.checkOrCreateTempLibrary(this.defaultCurrentLibrary || "QGPL", callbacks.message);
      if (tempLibrarySet && this.config.autoClearTempData) {
        callbacks.progress({
          message: `Clearing temporary data.`
        });

        this.runCL(`QSYS/DLTOBJ OBJ(${this.config.tempLibrary}/O_*) OBJTYPE(*FILE)`)
          .then(result => {
            // All good!
            if (!result.success) {
              if (!result.findMessage(`CPF2125`)) {
                // @ts-ignore We know the config exists.
                callbacks.message(`error`, `Temporary data not cleared from ${this.config.tempLibrary}.`);
              }
            }
          })

        this.sendCommand({
          command: `rm -rf ${path.posix.join(this.getTempDirectory(), `vscodetemp*`)}`
        })
          .then(result => {
            // All good!
          })
          .catch(e => {
            // CPF2125: No objects deleted.
            // @ts-ignore We know the config exists.
            callbacks.message(`error`, `Temporary data not cleared from ${this.getTempDirectory()}.`);
          });
      }

      // Check the remaining components
      callbacks.progress({ message: `Checking Code for i components statuses.` });
      try {
        await this.componentManager.startup(quickConnect() ? cachedServerSettings?.installedComponents : [], (name, current, total) => {
          callbacks.progress({ message: `Component Scan: ${current}/${total} - ${name}`, increment: 0 });
        });
      }
      catch (error: any) {
        if (!(error instanceof Error && error.cause === "component_signature_mismatch" && await callbacks.uiErrorHandler(this, error.cause, error.message))) {
          throw error;
        }
      }

      const componentStates = this.componentManager.getComponentStates();
      this.appendOutput(`Code for IBM i components:\n`);
      for (const state of componentStates) {
        this.appendOutput(`\t${state.id.name} (${state.id.version}): ${state.state.status}\n`);
      }

      this.appendOutput(`\n`);

      callbacks.progress({
        message: `Checking default shell.`
      });

      const commandShellResult = await this.sendCommand({
        command: `echo $SHELL`
      });

      if (commandShellResult.code === 0) {
        this.shell = commandShellResult.stdout.trim();
      }

      // Check for bad data areas?
      if (quickConnect() && cachedServerSettings?.badDataAreasChecked === true) {
        // Do nothing, bad data areas are already checked.
      } else {
        callbacks.progress({
          message: `Checking for bad data areas.`
        });


        const QCPTOIMPF = await this.runCL(`QSYS/CHKOBJ OBJ(QSYS/QCPTOIMPF) OBJTYPE(*DTAARA)`);
        if (QCPTOIMPF.success) {
          callbacks.uiErrorHandler(this, `QCPTOIMPF_exists`);
        }

        const QCPFRMIMPF = await this.runCL(`QSYS/CHKOBJ OBJ(QSYS/QCPFRMIMPF) OBJTYPE(*DTAARA)`)
        if (QCPFRMIMPF.success) {
          callbacks.uiErrorHandler(this, `QCPFRMIMPF_exists`);
        }
      }

      // give user option to set bash as default shell.
      if (this.remoteFeatures[`bash`]) {
        try {
          //check users default shell

          if (!commandShellResult.stderr) {
            let usesBash = this.shell === IBMi.bashShellPath;
            if (!usesBash) {
              callbacks.uiErrorHandler(this, `default_not_bash`);
            }

            if (usesBash) {
              //Ensure /QOpenSys/pkgs/bin is found in $PATH
              callbacks.progress({
                message: `Checking /QOpenSys/pkgs/bin in $PATH.`
              });

              if ((!quickConnect() || !cachedServerSettings?.pathChecked)) {
                const currentPaths = (await this.sendCommand({ command: "echo $PATH" })).stdout.split(":");
                const bashrcFile = `${defaultHomeDir}/.bashrc`;
                let bashrcExists = (await this.sendCommand({ command: `test -e "${Tools.escapePath(bashrcFile, true)}"` })).code === 0;
                let reason;
                const requiredPaths = ["/QOpenSys/pkgs/bin", "/usr/bin", "/QOpenSys/usr/bin"]
                let missingPath;
                for (const requiredPath of requiredPaths) {
                  if (!currentPaths.includes(requiredPath)) {
                    reason = `Your $PATH shell environment variable does not include ${requiredPath}`;
                    missingPath = requiredPath
                    break;
                  }
                }
                // If reason is still undefined, then we know the user has all the required paths. Then we don't
                // need to check for their existence before checking the order of the required paths.
                if (!reason &&
                  (currentPaths.indexOf("/QOpenSys/pkgs/bin") > currentPaths.indexOf("/usr/bin")
                    || (currentPaths.indexOf("/QOpenSys/pkgs/bin") > currentPaths.indexOf("/QOpenSys/usr/bin")))) {
                  reason = "/QOpenSys/pkgs/bin is not in the right position in your $PATH shell environment variable";
                  missingPath = "/QOpenSys/pkgs/bin"
                }

                if (reason) {
                  callbacks.uiErrorHandler(this, `invalid_bashrc`, { missingPath, bashrcFile, bashrcExists, reason });
                }
              }
            }
          }
        } catch (e) {
          // Oh well...trying to set default shell is not worth stopping for.
          console.log(e);
        }
      }

      if (this.config.autoConvertIFSccsid) {
        if (this.remoteFeatures.attr === undefined || this.remoteFeatures.iconv === undefined) {
          this.config.autoConvertIFSccsid = false;
          callbacks.message(`warning`, `EBCDIC streamfiles will not be rendered correctly since \`attr\` or \`iconv\` is not installed on the host. They should both exist in \`\\usr\\bin\`.`);
        }
      }

      if (defaultHomeDir) {
        if (!tempLibrarySet) {
          callbacks.uiErrorHandler(this, `invalid_temp_lib`);
        }
      } else {
        callbacks.message(`warning`, `Code for IBM i may not function correctly until your user has a home directory.`);
      }

      // Validate configured library list.
      if (quickConnect() && cachedServerSettings?.libraryListValidated === true) {
        // Do nothing, library list is already checked.
      } else {
        if (this.config.libraryList) {
          callbacks.progress({
            message: `Validate configured library list`
          });
          let validLibs: string[] = [];
          let badLibs: string[] = [];

          // TODO: swap liblist with object_statistics?

          const result = await this.sendQsh({
            command: [
              `liblist -d ` + Tools.escapeForShell(this.defaultUserLibraries.join(` `)),
              ...this.config.libraryList.map(lib => `liblist -a ` + Tools.escapeForShell(lib))
            ].join(`; `)
          });

          if (result.stderr) {
            const lines = result.stderr.split(`\n`);

            lines.forEach(line => {
              const badLib = this.config?.libraryList.find(lib => line.includes(`ibrary ${lib} `));

              // If there is an error about the library, store it
              if (badLib) badLibs.push(badLib);
            });
          }

          if (result && badLibs.length > 0) {
            validLibs = this.config.libraryList.filter(lib => !badLibs.includes(lib));
            // Automatically cleanup bad libraries
            this.config!.libraryList = validLibs;
          }
        }
      }

      let debugConfigLoaded = false
      if ((!quickConnect() || !cachedServerSettings?.debugConfigLoaded)) {
        if (this.debugPTFInstalled()) {
          callbacks.progress({ message: `Loading debug service configuration.` });
          try {
            const debugServiceConfig = await new DebugConfiguration(this).load();
            delete this.config.debugCertDirectory;
            this.config.debugPort = debugServiceConfig.getRemoteServiceSecuredPort();
            this.config.debugSepPort = debugServiceConfig.getRemoteServiceSepDaemonPort();
            debugConfigLoaded = true;
          }
          catch (error) {
            callbacks.message(`error`, `Could not load debug service configuration: ${error}`);
          }
        }
      }

      if ((!quickConnect() || !cachedServerSettings?.maximumArgsLength)) {
        //Compute the maximum admited length of a command's arguments. Source: Googling and https://www.in-ulm.de/~mascheck/various/argmax/#effectively_usable
        this.maximumArgsLength = Number((await this.sendCommand({ command: "/QOpenSys/usr/bin/expr `/QOpenSys/usr/bin/getconf ARG_MAX` - `env|wc -c` - `env|wc -l` \\* 4 - 2048" })).stdout);
      }
      else {
        this.maximumArgsLength = cachedServerSettings.maximumArgsLength;
      }

      if (!options.reconnecting) {
        callbacks.progress({ message: `Finalizing connection.` });
        for (const operation of callbacks.onConnectedOperations || []) {
          await operation();
        }
      }

      IBMi.GlobalStorage.setServerSettingsCache(this.currentConnectionName, {
        lastCheckedOnVersion: currentExtensionVersion,
        qccsid: this.qccsid,
        jobCcsid: this.userJobCcsid,
        remoteFeatures: this.remoteFeatures,
        installedComponents: componentStates,
        remoteFeaturesKeys: Object.keys(this.remoteFeatures).sort().toString(),
        badDataAreasChecked: true,
        libraryListValidated: true,
        pathChecked: true,
        debugConfigLoaded,
        maximumArgsLength: this.maximumArgsLength,
        passwordExpirationWarning: this.passwordExpirationWarning
      });

      return {
        success: true
      };

    } catch (e: any) {
      await this.disconnect();

      let error = e.message;
      if (wasCancelled) {
        error = `Connection attempt cancelled.`;
      }
      else if (e.code === "ENOTFOUND") {
        error = `Host is unreachable. Check the connection's hostname/IP address.`;
      }
      else if (e.code === "ECONNREFUSED") {
        error = `Port ${connectionObject.port} is unreachable. Check the connection's port number or run command STRTCPSVR SERVER(*SSHD) on the host.`
      }
      else if (e.level === "client-authentication") {
        error = `Check your credentials${e.message ? ` (${e.message})` : ''}.`;
      }

      this.appendOutput(`${JSON.stringify(e)}${typeof e.stack === "string" ? `\n\n${e.stack}` : ``}\n\n`);

      return {
        error,
        success: false
      };
    }
    finally {
      IBMi.connectionManager.update(this.config!);
    }
  }

  private async checkOrCreateTempLibrary(fallbackTempLib: string, message: (type: ConnectionMessageType, message: string) => void) {
    if (!this.config) {
      return false;
    }

    const tempLibrary = this.config.tempLibrary = this.upperCaseName(this.config.tempLibrary);

    //Check if exists and get the user defined attribute
    const setLibraryUDA = () => this.runSQL(`call QSYS.QLICOBJD('', '${tempLibrary.padEnd(10)}QSYS      ', '*LIB      ', x'00000001' || x'00000009' || x'0000000A' || cast('CODE4ITEMP' as char(10) for bit data), x'0000000000000000')`);
    const [libraryAttributes] = (await this.runSQL(`select USER_DEFINED_ATTRIBUTE, QSYS2.QCMDEXC('CHKOBJ OBJ(' concat OBJNAME concat ') OBJTYPE(*LIB) AUT(*CHANGE)') CAN_USE from table(QSYS2.OBJECT_STATISTICS('QSYS','LIB', '${tempLibrary}'))`));
    if (libraryAttributes) {
      //Library exists
      if (libraryAttributes.CAN_USE === 0) {
        message('error', `Temporary library ${tempLibrary} exists but it cannot use as you don't have *CHANGE authority on it.`);
        return false;
      }

      if (!libraryAttributes.USER_DEFINED_ATTRIBUTE) {
        //Set CODE4ITEMP as the user-defined attribute to easily locate Code for i temp libraries
        try {
          await setLibraryUDA();
        }
        catch (error: any) {
          message('warning', `Could not create update library ${tempLibrary} attribute: ${error instanceof Tools.SqlError ? error.message : String(error)}`);
        }
      }
    }
    else {
      //Library doesn't exist
      const createdTempLib = await this.runCL(`QSYS/CRTLIB LIB(${tempLibrary}) TEXT('Code for i temporary objects. May be cleared.')`);
      if (createdTempLib.success) {
        await setLibraryUDA();
      }
      else if (fallbackTempLib && !fallbackTempLib.startsWith(`Q`)) {
        //Using current library as the temporary library for temporary data.
        message('warning', `Could not create temporary library ${tempLibrary}; using ${fallbackTempLib} instead. (${createdTempLib.error})`);
        this.config.tempLibrary = fallbackTempLib;
      }
      else {
        message('error', `Could not create temporary library ${tempLibrary}: ${createdTempLib.error}`);
        return false;
      }
    }

    return true;
  }

  private async checkOrCreateTempDirectory() {
    const tempDir = this.getTempDirectory();
    let result = await this.sendCommand({
      command: `[ -d "${tempDir}" ]`
    });

    if (result.code === 0) {
      // Directory exists
      return true;
    } else {
      // Directory does not exist, try to create it
      result = await this.sendCommand({
        command: `mkdir -p ${tempDir}`
      });
      if (result.code === 0) {
        // Directory created
        return true;
      }
    }
    return false;
  }

  /**
   * Can return 0 if the OS version was not detected.
   */
  getSystemVersion(): number {
    return this.systemVersion;
  }

  usingBash() {
    return this.shell === IBMi.bashShellPath;
  }

  /**
   * - Send PASE/QSH/ILE commands simply
   * - Commands sent here end in the 'IBM i Output' channel
   * - When sending `ile` commands:
   *   By default, it will use the library list of the connection,
   *   but `&LIBL` and `&CURLIB` can be passed in the property
   *   `env` to customise them.
   */
  runCommand(data: RemoteCommand) {
    return CompileTools.runCommand(this, data);
  }

  /** @deprecated Use `Tools.escapeForShell` instead */
  static escapeForShell(command: string) {
    return Tools.escapeForShell(command);
  }

  async sendQsh(options: CommandData) {
    options.stdin = options.command;

    let qshExecutable = `/QOpenSys/usr/bin/qsh`;

    return this.sendCommand({
      ...options,
      command: `${IBMi.locale} ${qshExecutable}`
    });
  }

  /**
   * Send commands to pase through the SSH connection.
   * Commands sent here end up in the 'Code for IBM i' output channel.
   */
  async sendCommand(options: CommandData): Promise<CommandResult> {
    let commands: string[] = [];
    if (options.env) {
      if (this.usingBash()) {
        commands.push(...Object.entries(options.env).map(([key, value]) => `export ${key}="${value ? Tools.escapeForShell(value) : ``}"`));
      } else {
        // bourne shell doesn't support the same export syntax as bash
        commands.push(...Object.entries(options.env).map(([key, value]) => `${key}="${value ? Tools.escapeForShell(value) : ``}" export ${key}`));
      }
    }

    commands.push(options.command);

    const command = commands.join(` && `);
    const directory = options.directory || this.config?.homeDirectory;


    const start = performance.now();
    const result = await this.client!.execCommand(command, {
      cwd: directory,
      stdin: options.stdin,
      onStdout: options.onStdout,
      onStderr: options.onStderr,
    });
    const duration = Math.round(performance.now() - start);

    // Some simplification
    if (result.code === null) result.code = 0;
    if (result.signal === `SIGABRT`) result.code = 127;

    const commandResult: CommandResult = {
      ...result,
      code: result.code || 0,
      duration
    };

    // Log the command and its result as a single entry, so parallel commands don't interleave
    this.appendOutput(`${directory}: ${command}\n${options.stdin ? `${options.stdin}\n` : ``}${JSON.stringify({ ...commandResult, duration: `${commandResult.duration} ms` }, null, 4)}\n\n`);

    return commandResult;
  }

  async disconnect() {
    await this.sqlJob?.close();

    if (this.client?.connection) {
      await (await this.getComponent<Mapepire>(Mapepire.ID))?.endJobs();
      //Close the connection and triggers its 'end' event
      this.client.dispose();
    }
    else {
      //There is no connection: dispose directly
      this.dispose();
    }
  }

  private async dispose() {
    //Clear connected resources
    if (this.sqlJob) {
      delete this.sqlJob;
    }
    delete this.client;
  }

  /**
   * SQL only available when runner is installed and CCSID is valid.
   */
  get enableSQL(): boolean {
    const sqlRunner = this.sqlRunnerAvailable();
    return sqlRunner;
  }

  public sqlRunnerAvailable() {
    return this.sqlJob !== undefined;
  }

  public getSqlJobId() {
    return this.sqlJob?.id;
  }

  public getCLJobId() {
    return this.clJob;
  }

  public getSqlJobJDBCOptions() {
    return this.sqlJob?.options;
  }

  /**
   * Generates path to a temp file on the IBM i
   * @param {string} key Key to the temp file to be re-used
   */
  getTempRemote(key: string) {
    if (this.tempRemoteFiles[key] !== undefined) {
      return this.tempRemoteFiles[key];
    } else
      if (this.getConfig()) {
        let value = path.posix.join(this.getTempDirectory(), `vscodetemp-${Tools.makeid()}`);
        this.tempRemoteFiles[key] = value;
        return value;
      }
  }

  /**
   * Cleans up a temp file and removes it from cache
   * @param {string} key Key to the temp file to clean up
   */
  async clearTempRemote(key: string) {
    const tempFile = this.tempRemoteFiles[key];
    if (tempFile) {
      await this.sendCommand({ command: `rm -rf ${tempFile}`, directory: `.` }).catch(() => { });
      delete this.tempRemoteFiles[key];
    }
  }

  parserMemberPath(string: string, checkExtension?: boolean): MemberParts {
    // Remove leading slash
    const upperCasedString = this.upperCaseName(string);
    const path = upperCasedString.startsWith(`/`) ? upperCasedString.substring(1).split(`/`) : upperCasedString.split(`/`);

    const parsedPath = parsePath(upperCasedString);
    const name = parsedPath.name;
    const file = path[path.length - 2];
    const library = path[path.length - 3];
    const asp = path[path.length - 4];

    if (!library || !file || !name) {
      throw new Error(`Invalid path: ${string}. Use format LIB/SPF/NAME.ext`);
    }
    if (asp && !this.validQsysName(asp)) {
      throw new Error(`Invalid ASP name: ${asp}`);
    }
    if (!this.validQsysName(library)) {
      throw new Error(`Invalid Library name: ${library}`);
    }
    if (!this.validQsysName(file)) {
      throw new Error(`Invalid Source File name: ${file}`);
    }

    //Having a blank extension is allowed but the . in the path is required if checking the extension
    if (checkExtension && !parsedPath.ext) {
      throw new Error(`Source Type extension is required.`);
    }

    if (!this.validQsysName(name)) {
      throw new Error(`Invalid Source Member name: ${name}`);
    }
    // The extension/source type has nearly the same naming rules as
    // the objects, except that a period is not allowed.  We can reuse
    // the existing RegExp because result.extension is everything after
    // the final period (so we know it won't contain a period).
    // But, a blank extension is valid.
    const extension = parsedPath.ext.substring(1);
    if (extension && !this.validQsysName(extension)) {
      throw new Error(`Invalid Source Member Extension: ${extension}`);
    }

    return {
      library,
      file,
      extension,
      basename: parsedPath.base,
      name,
      asp
    };
  }

  /**
   * @param {string} string
   * @returns {string} result
   */
  sysNameInLocal(string: string) {
    const fromChars = this.variantChars.american;
    const toChars = this.variantChars.local;

    let result = string;

    for (let i = 0; i < fromChars.length; i++) {
      result = result.replace(new RegExp(`[${fromChars[i]}]`, `g`), toChars[i]);
    };

    return result;
  }

  /**
   * @param {string} string
   * @returns {string} result
   */
  sysNameInAmerican(string: string) {
    const fromChars = this.variantChars.local;
    const toChars = this.variantChars.american;

    let result = string;

    for (let i = 0; i < fromChars.length; i++) {
      result = result.replace(new RegExp(`[${fromChars[i]}]`, `g`), toChars[i]);
    };

    return result
  }

  /**
   * Creates a temporary directory and pass it on to a `process` function.
   * The directory is guaranteed to be empty when created and deleted after the `process` is done.
   * @param process the process that will run on the empty directory
   */
  async withTempDirectory<T>(process: (directory: string) => Promise<T>) {
    const tempDirectory = path.posix.join(this.getTempDirectory(), `/code4itemp${Tools.makeid(20)}`);
    const prepareDirectory = await this.sendCommand({ command: `rm -rf ${tempDirectory} && mkdir -p ${tempDirectory}` });
    if (prepareDirectory.code === 0) {
      try {
        return await process(tempDirectory);
      }
      finally {
        await this.sendCommand({ command: `rm -rf ${tempDirectory}` });
      }
    }
    else {
      throw new Error(`Failed to create temporary directory ${tempDirectory}: ${prepareDirectory.stderr}`);
    }
  }

  /**
   * Uppercases an object name, keeping the variant chars case intact
   * @param name
   */
  upperCaseName(name: string) {
    if (this.dangerousVariants && new RegExp(`[${this.variantChars.local}]`).test(name)) {
      const upperCased = [];
      for (const char of name) {
        const upChar = char.toLocaleUpperCase();
        if (new RegExp(`[A-Z${this.variantChars.local}]`).test(upChar)) {
          upperCased.push(upChar);
        }
        else {
          upperCased.push(char);
        }
      }
      return upperCased.join("");
    }
    else {
      return name.toLocaleUpperCase();
    }
  }

  getComponentManager() {
    return this.componentManager;
  }

  async getComponent<T extends IBMiComponent>(name: string, options?: ComponentSearchProps) {
    return this.componentManager.get<T>(name, options);
  }

  /**
   * Run one or more commands en returns the result of the last run command.
   * 
   * @param commands one or more CL commands
   * @param throughSQL forces the execution of the commands in the SQL job
   * @returns the execution result of the last executed command 
   */
  async runCL(commands: string | string[], throughSQL?: boolean): Promise<CLCommandResult & { findMessage: (id: string) => CLMessage | undefined }> {
    commands = Array.isArray(commands) ? commands : [commands];
    if (!this.sqlJob) {
      throw new Error(`There is no way to run CL on this system.`);
    }
    throughSQL = throughSQL === true || this.noRCCLsupport === true;
    let result: CLCommandResult = {
      id: "",
      data: [],
      execution_time: 0,
      success: false
    };
    for (const command of commands) {
      const log = `Running CL${throughSQL ? " through SQL" : ""}: ${command}\n\t`;
      const commandResult = await (throughSQL ? this.sqlJob.clcommand(command) : this.sqlJob.rcclcommand(command));
      if (this.noRCCLsupport) {
        //Map the data from Mapepire < 2.5 format
        commandResult.data = (commandResult.data as any[]).map(d => ({
          id: d.MESSAGE_ID,
          type: d.MESSAGE_TYPE,
          severity: d.SEVERITY,
          text: d.MESSAGE_TEXT,
          help: d.MESSAGE_SECOND_LEVEL_TEXT,
          time: new Date(d.MESSAGE_TIMESTAMP).getTime(),
          messageLibrary: d.MESSAGE_LIBRARY,
          messageFile: d.MESSAGE_FILE,
          sendingProgram: d.FROM_PROGRAM,
          sendingInstruction: d.FROM_INSTRUCTION,
          receivingProgram: d.TO_PROGRAM,
          receivingInstruction: d.TO_INSTRUCTION
        }));
      }
      this.appendOutput(`${log}-> ${commandResult.success ? "OK" : "Failed"} (${commandResult.execution_time} ms)${commandResult.data.length ? "\n" + commandResult.data.map(message => `\t[${message.id}] ${message.text}`).join("\n") : ''}\n\n`);

      result = { ...commandResult, ...{ data: [...result.data, ...commandResult.data] } };

      if (!commandResult.success) {
        break;
      }
    }
    return {
      ...result,
      findMessage: id => result.data.find(message => message.id === id)
    };
  }

  /**
   * Run SQL statements.
   * Each statement must be separated by a semi-colon and a new line (i.e. ;\n).
   * If a statement starts with @, it will be run as a CL command.
   *
   * @param statements
   * @returns a Result set
   */
  async runSQL(statements: string | string[], options: { bindings?: BindingValue[], rows?: number } = {}): Promise<Tools.DB2Row[]> {
    if (this.sqlJob) {
      let list = Array.isArray(statements) ? statements : statements.split(`;`).filter(x => x.trim().length > 0);

      const lastResultSet: Tools.DB2Row[] = [];

      for (const statement of list) {
        if (statement.startsWith(`@`)) {
          const command = statement.substring(1);
          await this.runCL(command, true);
        } else {
          let query;
          let error: Tools.SqlError | undefined;
          const log = `Running SQL query: ${statement}\n`;
          try {
            query = this.sqlJob.query<Tools.DB2Row>(statement, { parameters: options.bindings });
            const rs = await query.execute(options.rows ?? 99999);
            if (rs.has_results) {
              lastResultSet.push(...rs.data);
              this.appendOutput(`${log}-> ${lastResultSet.length ? `${lastResultSet.length} row(s) returned` : 'no rows returned'} (${rs.execution_time} ms)\n\n`);
            }
            else {
              this.appendOutput(`${log}-> ${rs.update_count} row(s) impacted (${rs.execution_time} ms)\n\n`);
            }
          } catch (e: any) {
            error = new Tools.SqlError(e.message);
            error.cause = statement

            // First attempt to extract sqlstate using a regex
            const sqlstateMatch = /,\s*([0-9A-Z]{5}),\s*-?\d+\s*$/.exec(e.message);
            if (sqlstateMatch) {
              error.sqlstate = sqlstateMatch[1];
            } else {
              // Fallback to splitting the message by commas and taking the second to last part
              const parts: string[] = e.message.split(`,`);
              if (parts.length >= 3) {
                error.sqlstate = parts[parts.length - 2].trim();
              }
            }

            this.appendOutput(`${log}-> Failed: ${error.sqlstate ? `[${error.sqlstate}] ` : ''}${error.message}\n\n`);
          } finally {
            query?.close();
          }

          if (error) {
            throw error;
          }
        }
      }

      return lastResultSet;
    }

    throw new Error(`There is no way to run SQL on this system.`);
  }

  async getCLDoc(path: string) {
    if (this.sqlJob) {
      return this.sqlJob.getClDoc(path);
    } else {
      throw new Error(`There is no way to run SQL on this system.`);
    }
  }

  async getCmdXml(path: string) {
    if (this.sqlJob) {
      return this.sqlJob.getCmdXml(path);
    } else {
      throw new Error(`There is no way to run SQL on this system.`);
    }
  }

  validQsysName(name: string): boolean {
    // First character can only be A-Z, or a variant character
    // The rest can be A-Z, 0-9, _, ., or a variant character
    if (!this.variantChars.qsysNameRegex) {
      const regexTest = `^[A-Z${this.variantChars.local}][A-Z0-9_.${this.variantChars.local}]{0,9}$`;
      this.variantChars.qsysNameRegex = new RegExp(regexTest);
    }

    if (name.length > 10) return false;
    name = this.upperCaseName(name);
    return this.variantChars.qsysNameRegex.test(name);
  }

  getCcsid() {
    return this.userJobCcsid;
  }

  getCcsids() {
    return {
      qccsid: this.qccsid,
      runtimeCcsid: this.userJobCcsid,
    };
  }

  debugPTFInstalled() {
    return this.remoteFeatures[`startDebugService.sh`] !== undefined;
  }

  async getLibraryIAsp(library: string): Promise<string | undefined> {
    library = this.upperCaseName(library);
    let libraryIASP = this.libraryAsps.get(library);
    if (!libraryIASP) {
      const [row] = await this.runSQL(`select IASP_NAME from table(QSYS2.LIBRARY_INFO('${library}', DETAILED_INFO => 'NO'));`);
      libraryIASP = row?.IASP_NAME ? String(row.IASP_NAME) : "*SYSBAS";
      this.libraryAsps.set(library, libraryIASP);
    }

    return libraryIASP !== "*SYSBAS" ? libraryIASP : undefined;
  }

  async getFileCcsid(path: string | QsysPath): Promise<number> {
    const CCSID_CACHE_TTL = 600000; // 10 minutes in milliseconds

    // Generate normalized cache key
    const isQsysPath = typeof path === `object`;
    let cacheKey: string;
    let lookupPath: string | QsysPath;

    if (isQsysPath) {

      const localPath: QsysPath = { ...path };
      localPath.asp = localPath.asp ? this.sysNameInAmerican(localPath.asp) : undefined;
      localPath.library = this.sysNameInAmerican(localPath.library);
      localPath.name = this.sysNameInAmerican(localPath.name);
      cacheKey = Tools.qualifyPath(localPath.library, localPath.name, '', localPath.asp || '', true);
      // Strip member for lookup (getAttributes expects file-level path)
      lookupPath = { library: localPath.library, name: localPath.name, asp: localPath.asp };
    } else {
      // Strip member from string path
      cacheKey = path.replace(/\/[^/]+\.MBR$/i, '');
      lookupPath = cacheKey;
    }

    // Check cache
    const cached = this.ccsidCache.get(cacheKey);
    if (cached) {
      if (!cached.createdAt || cached.createdAt + CCSID_CACHE_TTL >= Date.now()) {
        // cached ccsid still valid
        return cached.value;
      }
      // clear the stale cached ccsid
      this.ccsidCache.delete(cacheKey);
    }

    // Call getAttributes to fetch CCSID
    const attrs = await this.getContent().getAttributes(lookupPath, 'CCSID');
    const ccsid = Number(attrs?.CCSID) || 0;

    // Save to cache if valid
    if (ccsid !== 0) {
      this.ccsidCache.set(cacheKey, { value: ccsid, createdAt: Date.now() });
    }

    return ccsid;
  }

  /**
   * Change/reset the current ASP
   * @param asp an ASP name or blank/undefined to reset to the user's default ASP
   */
  async setCurrentASP(asp?: string) {
    if (asp !== this.currentASP) {
      await this.runSQL('connect reset').then(() => asp ? this.runSQL(`connect to ${asp}`) : undefined);
      if (!this.noRCCLsupport) {
        const result = await this.runCL(`QSYS/SETASPGRP ASPGRP(${asp || "*NONE"})`);
        if (!result.success) {
          throw new Error(`Failed to set ASP ${asp || "*NONE"}: ${result.error}`)
        }
      }
      this.currentASP = asp;
      this.appendOutput(`Switched to ${asp || 'default'} ASP\n`);
    }
  }

  getCurrentASP() {
    return this.currentASP;
  }

  /**
   * @deprecated Use {@link IBMiContent.uploadFiles} instead.
   */
  uploadFiles(files: { local: EditorPath, remote: string }[], options?: node_ssh.SSHPutFilesOptions) {
    console.warn(`[Code for IBM i] uploadFiles is deprecated and will be removed by 4.0.0. Use IBMiContent.uploadFiles instead.`);
    return this.content.uploadFiles(files, options);
  }

  /**
   * @deprecated Use {@link IBMiContent.downloadFiles} instead.
   */
  downloadFile(localFile: EditorPath, remoteFile: string) {
    console.warn(`[Code for IBM i] downloadFile is deprecated and will be removed by 4.0.0. Use IBMiContent.downloadFile instead.`);
    return this.content.downloadFile(localFile, remoteFile);
  }

  /**
   * @deprecated Use {@link IBMiContent.uploadDirectory} instead.
   */
  uploadDirectory(localDirectory: EditorPath, remoteDirectory: string, options?: node_ssh.SSHGetPutDirectoryOptions) {
    console.warn(`[Code for IBM i] uploadDirectory is deprecated and will be removed by 4.0.0. Use IBMiContent.uploadDirectory instead.`);
    return this.content.uploadDirectory(localDirectory, remoteDirectory, options);
  }

  /**
   * @deprecated Use {@link IBMiContent.downloadDirectory} instead.
   */
  downloadDirectory(localDirectory: EditorPath, remoteDirectory: string, options?: node_ssh.SSHGetPutDirectoryOptions) {
    console.warn(`[Code for IBM i] downloadDirectory is deprecated and will be removed by 4.0.0. Use IBMiContent.downloadDirectory instead.`);
    return this.content.downloadDirectory(localDirectory, remoteDirectory, options);
  }
}

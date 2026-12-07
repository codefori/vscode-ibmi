import { ConnectionData } from "../../types";
import { ConnectionConfig, GlobalConfiguration } from "./types";
import { Config, VirtualConfig } from "./VirtualConfig";

function initialize(parameters: Partial<ConnectionConfig>): ConnectionConfig {
  return {
    ...parameters,
    name: parameters.name!,
    host: parameters.host || '',
    objectFilters: parameters.objectFilters || [],
    libraryList: parameters.libraryList || [],
    autoClearTempData: parameters.autoClearTempData || false,
    customVariables: parameters.customVariables || [],
    connectionProfiles: parameters.connectionProfiles || [],
    ifsShortcuts: parameters.ifsShortcuts || [],
    /** Default auto sorting of shortcuts to off  */
    autoSortIFSShortcuts: parameters.autoSortIFSShortcuts || false,
    homeDirectory: parameters.homeDirectory || `.`,
    /** Undefined means not created, so default to on */
    tempLibrary: parameters.tempLibrary || `ILEDITOR`,
    tempDir: parameters.tempDir || `~/.vscode/tmp`,
    currentLibrary: parameters.currentLibrary,
    sourceFileCCSID: parameters.sourceFileCCSID || `*FILE`,
    autoConvertIFSccsid: (parameters.autoConvertIFSccsid === true),
    hideCompileErrors: parameters.hideCompileErrors || [],
    enableSourceDates: parameters.enableSourceDates === true,
    useMapepireForSourceMemberSaves: (parameters.useMapepireForSourceMemberSaves === true),
    mapepireSaveBufferSize: (Number(parameters.mapepireSaveBufferSize) || 500),
    sourceMemberSaveArchiveEnabled: (parameters.sourceMemberSaveArchiveEnabled !== false),
    sourceMemberSaveArchivePath: (parameters.sourceMemberSaveArchivePath || `~/.code-for-ibmi/source-archive`),
    sourceMemberSaveArchiveMaxFiles: (Number(parameters.sourceMemberSaveArchiveMaxFiles) || 25),
    sourceDateGutter: parameters.sourceDateGutter === true,
    encodingFor5250: parameters.encodingFor5250 || `default`,
    terminalFor5250: parameters.terminalFor5250 || `default`,
    setDeviceNameFor5250: (parameters.setDeviceNameFor5250 === true),
    connectringStringFor5250: parameters.connectringStringFor5250 || `+uninhibited localhost`,
    autoSaveBeforeAction: (parameters.autoSaveBeforeAction === true),
    showMemberOperationStatus: parameters.showMemberOperationStatus !== false,
    showDescInLibList: (parameters.showDescInLibList === true),
    debugPort: (parameters.debugPort || "8005"),
    debugSepPort: (parameters.debugSepPort || "8008"),
    debugUpdateProductionFiles: (parameters.debugUpdateProductionFiles === true),
    debugEnableDebugTracing: (parameters.debugEnableDebugTracing === true),
    debugIgnoreCertificateErrors: (parameters.debugIgnoreCertificateErrors === true),
    readOnlyMode: (parameters.readOnlyMode === true),
    quickConnect: (parameters.quickConnect === true || parameters.quickConnect === undefined),
    defaultDeploymentMethod: parameters.defaultDeploymentMethod || ``,
    protectedPaths: (parameters.protectedPaths || []),
    showHiddenFiles: (parameters.showHiddenFiles === true || parameters.showHiddenFiles === undefined),
    secureSQL: (parameters.secureSQL === true),
    keepActionSpooledFiles: (parameters.keepActionSpooledFiles === true),
    autoUpdateDirectoryPermissions: (parameters.autoUpdateDirectoryPermissions || "ask"),
    mapepireJavaVersion: (parameters.mapepireJavaVersion || "default"),
    mapepireUseServer: (parameters.mapepireUseServer || false),
    mapepireServerPort: (parameters.mapepireServerPort || 8076),
    mapepireAllowSelfCert: (parameters.mapepireAllowSelfCert || false),
    ccsidConversionEnabled: (parameters.ccsidConversionEnabled === true),
    ccsidConversionReadEnabled: parameters.ccsidConversionReadEnabled ?? (parameters.ccsidConversionEnabled === true),
    ccsidConversionSaveEnabled: parameters.ccsidConversionSaveEnabled ?? (parameters.ccsidConversionEnabled === true),
    ccsidConvertFrom: parameters.ccsidConvertFrom || ``,
    ccsidConvertTo: parameters.ccsidConvertTo || ``,
    sourceBidiEnabled: parameters.sourceBidiEnabled === true,
    sourceBidiStringType: parameters.sourceBidiStringType || `5`,
    sourceBidiImplicitReordering: parameters.sourceBidiImplicitReordering !== false,
    sourceBidiNumericOrdering: parameters.sourceBidiNumericOrdering !== false,
    sourceBidiWordBreak: parameters.sourceBidiWordBreak === true,
    archiveRestoreBidiEnabled: parameters.archiveRestoreBidiEnabled ?? (parameters.sourceBidiEnabled === true),
    archiveRestoreBidiStringType: parameters.archiveRestoreBidiStringType ?? parameters.sourceBidiStringType ?? `5`,
    archiveRestoreBidiImplicitReordering: parameters.archiveRestoreBidiImplicitReordering ?? (parameters.sourceBidiImplicitReordering !== false),
    archiveRestoreBidiNumericOrdering: parameters.archiveRestoreBidiNumericOrdering ?? (parameters.sourceBidiNumericOrdering !== false),
    archiveRestoreBidiWordBreak: parameters.archiveRestoreBidiWordBreak ?? (parameters.sourceBidiWordBreak === true),
    sqlJobNaming: parameters.sqlJobNaming || `sql`,
    mapepireExtendedMetadata: (parameters.mapepireExtendedMetadata !== false),
    statusBarColor: parameters.statusBarColor || ``,
  }
}

export class ConnectionManager {
  configMethod: Config = new VirtualConfig();

  /** Typed access to a known global setting. */
  get<K extends keyof GlobalConfiguration>(key: K): GlobalConfiguration[K] | undefined;
  /** Loose access to any other config (stored blobs, dynamic keys). */
  get<T>(key: string): T | undefined;
  get<T>(key: string): T | undefined {
    return this.configMethod.get<T>(key);
  }

  /**
   * Same hack as get.
   */
  set(key: string, value: any) {
    return this.configMethod.set(key, value);
  }

  getByName(name: string) {
    const connections = this.getAll();
    const index = connections.findIndex(conn => conn.name === name);
    if (index !== -1) {
      return { index, data: connections[index] };
    }
  }

  async sort() {
    const connections = this.getAll();
    connections.sort((a, b) => a.name.localeCompare(b.name));
    return this.configMethod.set(`connections`, connections);
  }

  getAll() {
    return this.configMethod.get<ConnectionData[]>(`connections`) || [];
  }

  async setAll(connections: ConnectionData[]) {
    return this.configMethod.set(`connections`, connections);
  }

  async storeNew(data: ConnectionData) {
    const connections = this.getAll();
    const newId = connections.length;
    connections.push(data);
    await this.setAll(connections);
    return { index: newId, data };
  }

  async deleteByName(name: string) {
    const connections = await this.getAll();
    const index = connections.findIndex(conn => conn.name === name);
    if (index !== -1) {
      connections.splice(index, 1);
      return this.setAll(connections);
    }
  }

  async updateByIndex(index: number, data: ConnectionData) {
    const connections = await this.getAll();
    connections[index] = data;

    // Remove possible password from any connection
    connections.forEach(conn => delete conn.password);

    return this.configMethod.set(`connections`, connections);
  }

  getConnectionSettings(): ConnectionConfig[] {
    return this.configMethod.get<ConnectionConfig[]>(`connectionSettings`) || [];
  }

  async updateAll(connections: ConnectionConfig[]) {
    await this.configMethod.set(`connectionSettings`, connections);
  }

  async update(parameters: ConnectionConfig) {
    if (parameters?.name) {
      const connections = this.getConnectionSettings();
      connections.filter(conn => conn.name === parameters.name).forEach(conn => Object.assign(conn, parameters));
      await this.updateAll(connections);
    }
  }

  async load(name: string): Promise<ConnectionConfig> {
    let connections = this.getConnectionSettings();
    let existingConfig = connections.find(conn => conn.name === name);
    let config: ConnectionConfig;
    if (existingConfig) {
      config = initialize(existingConfig);
    } else {
      config = initialize({ name: name, enableSourceDates: true });
      connections.push(config);
      await this.updateAll(connections);
    }

    return config;
  }
}

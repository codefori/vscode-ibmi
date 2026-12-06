import { existsSync } from "fs";
import os from "os";
import { ComponentInstallState } from "../../components/component";
import { Tools } from "../../Tools";
import { ConnectionData } from "../../types";
import { BaseStorage } from "./BaseStorage";

const SERVER_SETTINGS_CACHE_PREFIX = `serverSettingsCache_`;
export const SERVER_SETTINGS_CACHE_KEY = (name: string) => SERVER_SETTINGS_CACHE_PREFIX + name;
const PREVIOUS_SEARCH_TERMS_KEY = `prevSearchTerms`;
const PREVIOUS_FIND_TERMS_KEY = `prevFindTerms`;
const PREVIOUS_DOWNLOAD_LOCATION = `previousDownloadLocation`;
const GLOBAL_MESSAGE_SHOWN_KEY = `globalMessageShown`;

export type PathContent = Record<string, string[]>;
export type DeploymentPath = Record<string, string>;
export type DebugCommands = Record<string, string>;

export type LastConnection = {
  name: string
  timestamp: number
};

export type CachedServerSettings = {
  lastCheckedOnVersion: string | undefined;
  qccsid: number | null;
  jobCcsid: number | null
  remoteFeatures: { [name: string]: string | undefined }
  installedComponents: ComponentInstallState[],
  remoteFeaturesKeys: string | null
  badDataAreasChecked: boolean | null
  libraryListValidated: boolean | null
  pathChecked?: boolean
  debugConfigLoaded: boolean
  maximumArgsLength: number
} | undefined;

export class CodeForIStorage {
  constructor(private internalStorage: BaseStorage) { }

  getLastConnections() {
    return this.internalStorage.get<LastConnection[]>("lastConnections");
  }

  async setLastConnection(name: string) {
    const lastConnections = this.getLastConnections() || [];
    const connection = lastConnections?.find(c => c.name === name);
    if (connection) {
      connection.timestamp = Date.now();
    }
    else {
      lastConnections?.push({ name, timestamp: Date.now() });
    }
    await this.setLastConnections(lastConnections);
  }

  async setLastConnections(lastConnections: LastConnection[]) {
    await this.internalStorage.set("lastConnections", lastConnections.sort((c1, c2) => c2.timestamp - c1.timestamp));
  }

  getServerSettingsCache(name: string) {
    return this.internalStorage.get<CachedServerSettings | undefined>(SERVER_SETTINGS_CACHE_KEY(name));
  }

  async setServerSettingsCache(name: string, serverSettings: CachedServerSettings) {
    await this.internalStorage.set(SERVER_SETTINGS_CACHE_KEY(name), serverSettings);
  }

  async setServerSettingsCacheSpecific(name: string, newSettings: Partial<CachedServerSettings>) {
    await this.internalStorage.set(SERVER_SETTINGS_CACHE_KEY(name), {
      ...this.getServerSettingsCache(name),
      ...newSettings
    });
  }

  async storeComponentState(connectionName: string, component: ComponentInstallState) {
    const existingSettings = this.getServerSettingsCache(connectionName);

    if (!existingSettings) {
      return;
    }

    const componentCache = existingSettings.installedComponents || [];
    const stateId = componentCache.findIndex(c => c.id.name === component.id.name);

    if (stateId >= 0) {
      if (component.state.status === `Installed`) {
        componentCache[stateId] = component;
      } else {
        componentCache.splice(stateId, 1);
      }
    } else {
      if (component.state.status === `Installed`) {
        componentCache.push(component);
      }
    }

    await this.setServerSettingsCache(connectionName, {
      ...existingSettings,
      installedComponents: componentCache
    });
  }

  async deleteServerSettingsCache(name: string) {
    await this.internalStorage.set(SERVER_SETTINGS_CACHE_KEY(name), undefined);
  }

  async deleteStaleServerSettingsCache(connections: ConnectionData[]) {
    const validKeys = connections.map(connection => SERVER_SETTINGS_CACHE_KEY(connection.name));
    const currentKeys = this.internalStorage.keys();
    const keysToDelete = currentKeys.filter(key => key.startsWith(SERVER_SETTINGS_CACHE_PREFIX) && !validKeys.includes(key));
    for await (const key of keysToDelete) {
      await this.internalStorage.set(key, undefined);
    }
  }

  getPreviousSearchTerms() {
    return this.internalStorage.get<string[]>(PREVIOUS_SEARCH_TERMS_KEY) || [];
  }

  async addPreviousSearchTerm(term: string) {
    await this.internalStorage.set(PREVIOUS_SEARCH_TERMS_KEY, [term].concat(this.getPreviousSearchTerms().filter(t => t !== term)));
  }

  async clearPreviousSearchTerms() {
    await this.internalStorage.set(PREVIOUS_SEARCH_TERMS_KEY, undefined);
  }

  getPreviousFindTerms() {
    return this.internalStorage.get<string[]>(PREVIOUS_FIND_TERMS_KEY) || [];
  }

  async addPreviousFindTerm(term: string) {
    await this.internalStorage.set(PREVIOUS_FIND_TERMS_KEY, [term].concat(this.getPreviousFindTerms().filter(t => t !== term)));
  }

  async clearPreviousFindTerms() {
    await this.internalStorage.set(PREVIOUS_FIND_TERMS_KEY, undefined);
  }

  getLastDownloadLocation() {
    const lastLocation = this.internalStorage.get<string>(PREVIOUS_DOWNLOAD_LOCATION);
    return lastLocation && existsSync(Tools.fixWindowsPath(lastLocation)) ? lastLocation : os.homedir();
  }

  async setLastDownloadLocation(location: string) {
    const lastLocation = this.internalStorage.get<string>(PREVIOUS_DOWNLOAD_LOCATION);
    if (location && location !== lastLocation) {
      await this.internalStorage.set(PREVIOUS_DOWNLOAD_LOCATION, location);
    }
  }

  hasMessageBeenShown(messageId: string): boolean {
    const shownMessages = this.internalStorage.get<string[]>(GLOBAL_MESSAGE_SHOWN_KEY) || [];
    return shownMessages.includes(messageId);
  }

  async markMessageAsShown(messageId: string): Promise<void> {
    const shownMessages = this.internalStorage.get<string[]>(GLOBAL_MESSAGE_SHOWN_KEY) || [];
    if (!shownMessages.includes(messageId)) {
      await this.internalStorage.set(GLOBAL_MESSAGE_SHOWN_KEY, [...shownMessages, messageId]);
    }
  }

  async unmarkMessageAsShown(messageId: string): Promise<void> {
    const shownMessages = this.internalStorage.get<string[]>(GLOBAL_MESSAGE_SHOWN_KEY) || [];
    if (shownMessages.includes(messageId)) {
      await this.internalStorage.set(GLOBAL_MESSAGE_SHOWN_KEY, shownMessages.filter(message => message !== messageId));
    }
  }
}

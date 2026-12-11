import { existsSync } from "fs";
import vscode from "vscode";
import { CCSIDS } from "../../api/CCSIDs";
import IBMi, { CLIENT_ONLY_SETTINGS } from "../../api/IBMi";
import { Tools } from "../../api/Tools";
import { deleteStoredPassphrase, deleteStoredPassword, getStoredPassphrase, getStoredPassword, setStoredPassphrase, setStoredPassword } from "../../config/passwords";
import { isManaged } from "../../debug";
import * as certificates from "../../debug/certificates";
import { instance } from "../../instantiate";
import { ConnectionConfig, ConnectionData, RemoteConfigFile, Server } from '../../typings';
import { VscodeTools } from "../../ui/Tools";
import { ComplexTab, CustomUI, Section, SelectItem } from "../CustomUI";
import { checkLoginForm } from "../login";

const EDITING_CONTEXT = `code-for-ibmi:editingConnection`;

const ENCODINGS = [`37`, `256`, `273`, `277`, `278`, `280`, `284`, `285`, `297`, `500`, `871`, `870`, `905`, `880`, `420`, `875`, `424`, `1026`, `290`, `win37`, `win256`, `win273`, `win277`, `win278`, `win280`, `win284`, `win285`, `win297`, `win500`, `win871`, `win870`, `win905`, `win880`, `win420`, `win875`, `win424`, `win1026`];

const TERMINAL_TYPES = [
  { key: `IBM-3179-2`, text: `IBM-3179-2 (24x80 monochrome)` },
  { key: `IBM-3180-2`, text: `IBM-3180-2 (27x132 monochrome)` },
  { key: `IBM-3196-A1`, text: `IBM-3196-A1 (24x80 monochrome)` },
  { key: `IBM-3477-FC`, text: `IBM-3477-FC (27x132 color)` },
  { key: `IBM-3477-FG`, text: `IBM-3477-FG (27x132 monochrome)` },
  { key: `IBM-5251-11`, text: `IBM-5251-11 (24x80 monochrome)` },
  { key: `IBM-5291-1`, text: `IBM-5291-1 (24x80 monochrome)` },
  { key: `IBM-5292-2`, text: `IBM-5292-2 (24x80 color)` },
];

const INVALID_TARGET_CCSIDS = ["65534", "65535"]; // invalid target CCSIDs for conversion

const BIDI_STRING_TYPES = [
  { value: `4`, label: vscode.l10n.t(`Visual LTR`) },
  { value: `5`, label: vscode.l10n.t(`Logical LTR`) },
  { value: `6`, label: vscode.l10n.t(`Logical RTL`) },
  { value: `7`, label: vscode.l10n.t(`Visual, contextual LTR`) },
  { value: `8`, label: vscode.l10n.t(`Visual RTL`) },
  { value: `9`, label: vscode.l10n.t(`Visual RTL with punctuation mirroring`) },
  { value: `10`, label: vscode.l10n.t(`Logical, contextual LTR`) },
  { value: `11`, label: vscode.l10n.t(`Logical, contextual RTL`) },
];

const SQL_NAMING = [
  { value: "sql", text: "SQL" },
  { value: "system", text: "System" }
];

/**
 * Helper function to convert CCSID data to SelectItem format
 * @param selected The currently selected CCSID value
 * @returns Array of SelectItem objects with the selected item marked
 */
const getCCSIDItems = (selected: string): SelectItem[] => {
  return CCSIDS.map(e => ({
    value: e.ccsid,
    description: e.description,
    text: "",
    selected: selected === e.ccsid
  }));
};


type LoginSettings = ConnectionData & {
  buttons?: 'submitButton'
}

export class SettingsUI {
  static init(context: vscode.ExtensionContext) {

    context.subscriptions.push(
      vscode.commands.registerCommand(`code-for-ibmi.showAdditionalSettings`, async (server?: Server, tab?: string) => {
        const connectionSettings = IBMi.connectionManager.getAll();
        const connection = instance.getConnection();
        const passwordAuthorisedExtensions = instance.getStorage()?.getAuthorisedExtensions() || [];

        let config: ConnectionConfig;
        let serverConfig: RemoteConfigFile | undefined;

        if (connectionSettings && server) {
          config = await IBMi.connectionManager.load(server.name);

        } else if (connection) {
          // Reload config to initialize any new config parameters.
          config = await IBMi.connectionManager.load(connection.currentConnectionName);

          const remoteConnectionConfig = connection.getConfigFile<RemoteConfigFile>(`settings`);
          const serverConfigOk = remoteConnectionConfig.getState() === `ok`;

          if (serverConfigOk) {
            serverConfig = await remoteConnectionConfig.get();
          }
        } else {
          vscode.window.showErrorMessage(`No connection is active.`);
          return;

        }

        const hasServerProperties = serverConfig && serverConfig.codefori && Object.keys(serverConfig.codefori).length > 0;

        const setFieldsReadOnly = async (currentSection: Section) => {
          if (serverConfig && serverConfig.codefori) {
            for (const field of currentSection.fields) {
              if (!field.id) continue;

              if (!CLIENT_ONLY_SETTINGS.has(field.id) && serverConfig.codefori[field.id] !== undefined) {
                field.readonly = true;
              }
            }
          }
        }

        const restartFields = [`readOnlyMode`, `showDescInLibList`, `tempDir`, 'secureSQL', 'mapepireJavaVersion'];
        let restart = false;

        const mapepireTab = new Section();
        if (hasServerProperties) {
          mapepireTab
            .addParagraph(`Some of these settings have been set on the server and cannot be changed here.`)
            .addHorizontalRule();
        }
        mapepireTab
          .addHeading("General", 3)
          .addCheckbox(`secureSQL`, `Use secure SQL connection`, `When enabled, Mapepire will connect to the databse using TLS (i.e. the <code>secure</code> JDBC option will be enabled)`, config.secureSQL)
          .addSelect(`sqlJobNaming`, `SQL Job Naming`,
            SQL_NAMING.map((naming) => ({ value: naming.value, text: naming.text, description: naming.text, selected: config.sqlJobNaming === naming.value })),
            "The naming convention used for running SQL queries and commands on the IBM i.")
          .addCheckbox(`mapepireExtendedMetadata`, `Extended description`, `When enabled, requests extended metadata/descriptions for SQL result sets.`, config.mapepireExtendedMetadata)
          .addCheckbox(`keepActionSpooledFiles`, `Keep actions spooled files`, `When enabled, spooled files generated by an action will not be deleted once the action is done.`, config.keepActionSpooledFiles)
          .addHorizontalRule()
          .addHeading("SSH client (single mode)", 3)
          .addSelect(`mapepireJavaVersion`, `Mapepire Java Runtime`, ["default", "8", "11", "17", "21"].map((value, index) => ({ text: index ? `Java ${value}` : 'Default', value, description: index ? `Java ${value}` : 'Default', selected: value === config.mapepireJavaVersion })), "The Java version used to run Mapepire; it must be installed and available on the LPAR.")
          .addHorizontalRule()
          .addHeading("WebSocket client", 3)
          .addCheckbox(`mapepireUseServer`, `Connect to remote Mapepire Server`, `When enabled, Code for IBM i will connect over a secure WebSocket to a remote Mapepire server already running on the target IBM i instead uploading and running Mapepire in an SSH channel.`, config.mapepireUseServer)
          .addCheckbox(`mapepireAllowSelfCert`, `Allow all certificates`, `When enabled, allows either self-signed certificates or certificates from a CA when connecting to a remote Mapepire server.`, config.mapepireAllowSelfCert)
          .addInput(`mapepireServerPort`, `Remote Mapepire Server port`, `The TCP port number Code for IBM will use when connecting to a remote Mapepire server.`, { default: String(config.mapepireServerPort), inputType: "number", min: 1, max: 65535 })

        setFieldsReadOnly(mapepireTab);

        const featuresTab = new Section();
        if (hasServerProperties) {
          featuresTab
            .addParagraph(`Some of these settings have been set on the server and cannot be changed here.`)
            .addHorizontalRule();
        }
        featuresTab
          .addCheckbox(`readOnlyMode`, `Read only mode`, `When enabled, content on the server can not be changed. Requires restart when changed.`, config.readOnlyMode)
          .addSelect(`autoUpdateDirectoryPermissions`, `Automatically update folder security`, [
            { value: "ask", text: "will prompt each time", description: "ask", selected: "ask" === config.autoUpdateDirectoryPermissions },
            { value: "always", text: "will update without prompting", description: "always", selected: "always" === config.autoUpdateDirectoryPermissions },
            { value: "never", text: "will skip the check", description: "never", selected: "never" === config.autoUpdateDirectoryPermissions }
          ], `Automatically update home directory and .vscode directory permissions for better security.`)
          .addCheckbox(`quickConnect`, `Quick Connect`, `When enabled, server settings from previous connection will be used, resulting in much quicker connection. If server settings are changed, right-click the connection in Connection Browser and select <code>Connect and Reload Server Settings</code> to refresh the cache.`, config.quickConnect)
          .addCheckbox(`showDescInLibList`, `Show description of libraries in User Library List view`, `When enabled, library text and attribute will be shown in User Library List. It is recommended to also enable SQL for this.`, config.showDescInLibList)
          .addCheckbox(`showHiddenFiles`, `Show hidden files and directories in IFS browser.`, `When disabled, hidden files and directories (i.e. names starting with '.') will not be shown in the IFS browser, except for special config files.`, config.showHiddenFiles)
          .addCheckbox(`autoSortIFSShortcuts`, `Sort IFS shortcuts automatically`, `Automatically sort the shortcuts in IFS browser when shortcut is added or removed.`, config.autoSortIFSShortcuts)
          .addCheckbox(`autoConvertIFSccsid`, `Support EBCDIC streamfiles`, `Enable converting EBCDIC to UTF-8 when opening streamfiles. When disabled, assumes all streamfiles are in UTF8. When enabled, will open streamfiles regardless of encoding. May slow down open and save operations.<br><br>You can find supported CCSIDs with <code>/usr/bin/iconv -l</code>`, config.autoConvertIFSccsid)
          .addHorizontalRule()
          .addCheckbox(`autoSaveBeforeAction`, `Auto Save for Actions`, `When current editor has unsaved changes, automatically save it before running an action.`, config.autoSaveBeforeAction)
          .addCheckbox(`showMemberOperationStatus`, vscode.l10n.t(`Show member load/save status`), vscode.l10n.t(`Show loading, saving, completion, and errors for source members in the status bar.`), config.showMemberOperationStatus)
          .addInput(`hideCompileErrors`, `Errors to ignore`, `A comma delimited list of errors to be hidden from the result of an Action in the EVFEVENT file. Useful for codes like <code>RNF5409</code>.`, { default: config.hideCompileErrors.join(`, `) })
          .addHorizontalRule()
          .addInput(`statusBarColor`, vscode.l10n.t(`Status bar color`), vscode.l10n.t(`The color of this system's name in the status bar. Useful to tell your systems apart at a glance. Pick black to keep the color of the current theme.<br/>Each profile can carry its own color: when a profile is active, this is the color of that profile.`), { default: config.statusBarColor || `#000000`, inputType: "color" })

        setFieldsReadOnly(featuresTab);

        const tempDataTab = new Section();
        tempDataTab
          .addInput(`tempLibrary`, `Temporary library`, `Temporary library. Cannot be QTEMP.`, { default: config.tempLibrary, minlength: 1, maxlength: 10 })
          .addInput(`tempDir`, `Temporary IFS directory`, `Directory that will be used to write temporary files to. User must be authorized to create new files in this directory.`, { default: config.tempDir, minlength: 1 })
          .addCheckbox(`autoClearTempData`, `Clear temporary data automatically`, `Deletes all <code>*FILE</code> objects that start with <code>O_</code> in the chosen temporary library when they are no longer needed and on startup. Also removes all <code>vscodetemp*</code> files from the chosen temporary IFS directory on startup.`, config.autoClearTempData);

        setFieldsReadOnly(tempDataTab);

        const sourceCcsidOptions = getCCSIDItems(
          config.ccsidConvertFrom,
        ).filter((option) => ENCODINGS.includes(option.value));

        const targetCcsidOptions = getCCSIDItems(config.ccsidConvertTo).filter(
          (option) =>
            !ENCODINGS.includes(option.value) &&
            !INVALID_TARGET_CCSIDS.includes(option.value),
        );

        const sourceTab = new Section();
        sourceTab
          .addInput(`sourceFileCCSID`, `Source file CCSID`, `The CCSID of source files on your system. You should only change this setting from <code>*FILE</code> if you have a source file that is 65535 - otherwise use <code>*FILE</code>. Note that this config is used to fetch all members. If you have any source files using 65535, you have bigger problems.`, { default: config.sourceFileCCSID, minlength: 1, maxlength: 5 })
          .addHorizontalRule()
          .addHeading(vscode.l10n.t(`Intermediate CCSID conversion`), 3)
          .addParagraph(vscode.l10n.t(`Use another character encoding between the member’s encoding and Unicode. When JDBC BiDi support is enabled for an operation, JDBC handles conversion directly instead, so its ordering options remain effective.`))
          .addCheckbox(`ccsidConversionReadEnabled`, vscode.l10n.t(`Use intermediate conversion when reading`), vscode.l10n.t(`Convert member text through the selected intermediate CCSID when opening it.`), config.ccsidConversionReadEnabled)
          .addCheckbox(`ccsidConversionSaveEnabled`, vscode.l10n.t(`Use intermediate conversion when saving`), vscode.l10n.t(`Convert editor text through the selected intermediate CCSID when saving it to the member.`), config.ccsidConversionSaveEnabled)
          .addSelect(`ccsidConvertFrom`, vscode.l10n.t(`Apply to members with CCSID`), sourceCcsidOptions)
          .addSelect(`ccsidConvertTo`, vscode.l10n.t(`Intermediate CCSID`), targetCcsidOptions)
          .addHorizontalRule()
          .addCheckbox(`enableSourceDates`, vscode.l10n.t(`Enable Source Dates`), vscode.l10n.t(`When enabled, source dates will be retained and updated when editing source members. Requires restart when changed.`), config.enableSourceDates)
          .addCheckbox(`sourceBidiEnabled`, vscode.l10n.t(`Enable JDBC BiDi support`), vscode.l10n.t(`Controls text ordering when JDBC converts between IBM i’s character encoding and the Unicode text used by VS Code. Applies to reading with Source Dates enabled; saving also requires Use Mapepire for Source Member Saves.`), config.sourceBidiEnabled)
          .addParagraph(vscode.l10n.t(`Mixed-direction text may look different in VS Code and a 5250 emulator, especially around brackets, punctuation and signed numbers. Conversion can be ambiguous; the selected options also affect the result. Only Hebrew has been tested.`))
          .addSelect(`sourceBidiStringType`, vscode.l10n.t(`BiDi string type`), BIDI_STRING_TYPES.map(type => ({
            value: type.value,
            text: ``,
            description: vscode.l10n.t(`Type {0} - {1}`, type.value, type.label),
            selected: config.sourceBidiStringType === type.value,
          })), vscode.l10n.t(`The string type used for JDBC BiDi conversion.`))
          .addCheckbox(`sourceBidiImplicitReordering`, vscode.l10n.t(`Implicit reordering`), vscode.l10n.t(`Use implicit reordering during JDBC BiDi conversion.`), config.sourceBidiImplicitReordering)
          .addCheckbox(`sourceBidiNumericOrdering`, vscode.l10n.t(`Numeric ordering`), vscode.l10n.t(`Use numeric ordering during JDBC BiDi conversion.`), config.sourceBidiNumericOrdering)
          .addCheckbox(`sourceBidiWordBreak`, vscode.l10n.t(`Word break (experimental)`), vscode.l10n.t(`Keep whitespace in the base text direction during conversion. Uses a temporary Java helper in a dedicated SSH Mapepire process. May improve bracket grouping but change how signed numbers appear compared with VS Code. Check the result in your emulator.`), config.sourceBidiWordBreak)
          .addCheckbox(`useMapepireForSourceMemberSaves`, vscode.l10n.t(`Use Mapepire for Source Member Saves`), vscode.l10n.t(`When enabled, source member saves with source dates use a Mapepire SQL staging flow with alias-based SQL INSERT (instead of the legacy RUNSQLSTM temporary script flow).`), config.useMapepireForSourceMemberSaves)
          .addInput(`mapepireSaveBufferSize`, vscode.l10n.t(`Mapepire Save Buffer Size in rows`), vscode.l10n.t(`Number of rows staged in each Mapepire SQL save batch. Lower values may be more reliable on slower connections. (500 or more recommended).`), { default: String(config.mapepireSaveBufferSize ?? 500), inputType: "number", min: 1 })
          .addCheckbox(`sourceMemberSaveArchiveEnabled`, vscode.l10n.t(`Source Member Save: Enable Local Archive`), vscode.l10n.t(`When enabled, the previous source member content is archived locally before a source-date save writes to IBM i.`), config.sourceMemberSaveArchiveEnabled)
          .addInput(`sourceMemberSaveArchivePath`, vscode.l10n.t(`Source Member Save: Local Archive Path`), vscode.l10n.t(`Directory for local archive snapshots. Supports <code>~/</code> and relative paths (resolved from the first workspace folder).`), { default: config.sourceMemberSaveArchivePath, minlength: 1 })
          .addInput(`sourceMemberSaveArchiveMaxFiles`, vscode.l10n.t(`Source Member Save: Max Snapshots per Member`), vscode.l10n.t(`Retention limit for local archive snapshots kept per source member (default 25).`), { default: String(config.sourceMemberSaveArchiveMaxFiles), inputType: "number", min: 1 })
          .addCheckbox(`sourceDateGutter`, vscode.l10n.t(`Source Dates in Gutter`), vscode.l10n.t(`When enabled, source dates will be displayed in the gutter. This also enables date search and sequence view.`), config.sourceDateGutter)
          .addHorizontalRule()
          .addHeading(vscode.l10n.t(`Archive restore: JDBC bidirectional conversion`), 3)
          .addParagraph(vscode.l10n.t(`Controls text ordering when restoring an archived member. These settings also apply when Source Dates is off.`))
          .addCheckbox(`archiveRestoreBidiEnabled`, vscode.l10n.t(`Enable JDBC BiDi support for archive restore`), vscode.l10n.t(`Use these conversion options when restoring an archived member to IBM i.`), config.archiveRestoreBidiEnabled)
          .addParagraph(vscode.l10n.t(`Restored mixed-direction text may look different in VS Code and a 5250 emulator. Check brackets, punctuation and signed numbers after restoring. Only Hebrew has been tested.`))
          .addSelect(`archiveRestoreBidiStringType`, vscode.l10n.t(`BiDi string type`), BIDI_STRING_TYPES.map(type => ({
            value: type.value,
            text: ``,
            description: vscode.l10n.t(`Type {0} - {1}`, type.value, type.label),
            selected: config.archiveRestoreBidiStringType === type.value,
          })), vscode.l10n.t(`The string type used when restoring an archived member.`))
          .addCheckbox(`archiveRestoreBidiImplicitReordering`, vscode.l10n.t(`Implicit reordering`), vscode.l10n.t(`Use implicit reordering when restoring an archived member.`), config.archiveRestoreBidiImplicitReordering)
          .addCheckbox(`archiveRestoreBidiNumericOrdering`, vscode.l10n.t(`Numeric ordering`), vscode.l10n.t(`Use numeric ordering when restoring an archived member.`), config.archiveRestoreBidiNumericOrdering)
          .addCheckbox(`archiveRestoreBidiWordBreak`, vscode.l10n.t(`Word break (experimental)`), vscode.l10n.t(`Keep whitespace in the base text direction during conversion. Uses a temporary Java helper in a dedicated SSH Mapepire process. May improve bracket grouping but change how signed numbers appear compared with VS Code. Check the result in your emulator.`), config.archiveRestoreBidiWordBreak)
          .addParagraph(vscode.l10n.t(`When JDBC BiDi support for archive restore is off, intermediate conversion follows Use intermediate conversion when saving above.`))
          .addHorizontalRule()
          .addSelect(`defaultDeploymentMethod`, `Default Deployment Method`, [
            {
              selected: config.defaultDeploymentMethod === undefined || config.defaultDeploymentMethod === ``,
              value: ``,
              description: `No Default`,
              text: `No default Deploy method`,
            },
            {
              selected: config.defaultDeploymentMethod === `compare`,
              value: `compare`,
              description: `Compare`,
              text: `Synchronizes using MD5 hash comparison`,
            },
            {
              selected: config.defaultDeploymentMethod === `changed`,
              value: `changed`,
              description: `Changes`,
              text: `Changes detected since last upload.`,
            },
            {
              selected: config.defaultDeploymentMethod === `unstaged`,
              value: `unstaged`,
              description: `Working Changes`,
              text: `Unstaged changes in Git`,
            },
            {
              selected: config.defaultDeploymentMethod === `staged`,
              value: `staged`,
              description: `Staged Changes`,
              text: `Staged changes in Git`,
            },
            {
              selected: config.defaultDeploymentMethod === `all`,
              value: `all`,
              description: `All`,
              text: `Every file in the local workspace`,
            },
            {
              selected: config.defaultDeploymentMethod === `selected`,
              value: `selected`,
              description: vscode.l10n.t(`Action files`),
              text: vscode.l10n.t(`Only the file(s) an Action is run on, even if unchanged. Other deployments will ask for a method.`),
            }
          ], `Set your Default Deployment Method. This is used when deploying from the local workspace to the server.`)
          .addHorizontalRule()
          .addInput(`protectedPaths`, `Protected paths`, vscode.l10n.t(`A comma separated list of libraries and/or IFS directories whose members will always be opened in read-only mode. Wildcards (<code>*</code> for any characters, <code>?</code> for a single character) are only supported for IFS directories: libraries must be listed by their exact name. (Example: <code>QGPL, MYLIB, /home/QSECOFR, /home/app*, /QIBM</code>)`), { default: config.protectedPaths.join(`, `) });

        for (const field of sourceTab.fields) {
          if (field.id === `sourceBidiEnabled`) {
            field.enabledBy = `enableSourceDates`;
          }
          if ([`sourceBidiStringType`, `sourceBidiImplicitReordering`, `sourceBidiNumericOrdering`, `sourceBidiWordBreak`].includes(field.id)) {
            field.enabledBy = `sourceBidiEnabled`;
          }
          if ([`archiveRestoreBidiStringType`, `archiveRestoreBidiImplicitReordering`, `archiveRestoreBidiNumericOrdering`, `archiveRestoreBidiWordBreak`].includes(field.id)) {
            field.enabledBy = `archiveRestoreBidiEnabled`;
          }
        }

        setFieldsReadOnly(sourceTab);

        const terminalsTab = new Section();
        if (connection && connection.remoteFeatures.tn5250) {
          terminalsTab
            .addSelect(`encodingFor5250`, `5250 encoding`, [{
              selected: config.encodingFor5250 === `default`,
              value: `default`,
              description: `Default`,
              text: `Default`,
            }, ...ENCODINGS.map(encoding => ({
              selected: config!.encodingFor5250 === encoding,
              value: encoding,
              description: encoding,
              text: encoding,
            }))], `The encoding for the 5250 emulator.`)
            .addSelect(`terminalFor5250`, `5250 Terminal Type`, [
              {
                selected: config.terminalFor5250 === `default`,
                value: `default`,
                description: `Default`,
                text: `Default`,
              },
              ...TERMINAL_TYPES.map(terminal => ({
                selected: config!.terminalFor5250 === terminal.key,
                value: terminal.key,
                description: terminal.key,
                text: terminal.text,
              }))
            ], `The terminal type for the 5250 emulator.`)
            .addCheckbox(`setDeviceNameFor5250`, `Set Device Name for 5250`, `When enabled, the user will be able to enter a device name before the terminal starts.`, config.setDeviceNameFor5250)
            .addInput(`connectringStringFor5250`, `Connection string for 5250`, `The syntax for tn5250 is <code>[options] [ssl:]HOST[:PORT]</code> (default is <code>+uninhibited localhost</code>)<br /><ul><li><b>options</b>: a list of options that changes tn5250 behaviour; this list is whitespace separated (e.g. <code>+uninhibited +ruler</code>)</li><li><b>ssl</b>: allows you to connect to your system using TELNET over SSL</li><li><b>host</b>: the host you need to connect to (usually <code>localhost</code>)</li><li><b>port</b>: TCP port for the connection</li></ul><br>Further documentation is available at <a href="https://linux.die.net/man/5/tn5250rc">this link</a>, enjoy 😎`, { default: config.connectringStringFor5250 });
        } else if (connection) {
          terminalsTab.addParagraph('Enable 5250 emulation to change these settings');
        } else {
          terminalsTab.addParagraph('Connect to the server to see these settings.');
        }

        setFieldsReadOnly(terminalsTab);

        const debuggerTab = new Section();
        if (connection && connection.remoteFeatures[`startDebugService.sh`]) {
          debuggerTab.addParagraph(`The following values have been read from the debug service configuration.`);
          const debugServiceConfig: Map<string, string> = new Map()
            .set("Debug port", config.debugPort);

          debugServiceConfig.set("SEP debug port", config.debugSepPort)

          debuggerTab.addParagraph(`<ul>${Array.from(debugServiceConfig.entries()).map(([label, value]) => `<li><code>${label}</code>: ${value}</li>`).join("")}</ul>`);

          debuggerTab.addCheckbox(`debugUpdateProductionFiles`, `Update production files`, `Determines whether the job being debugged can update objects in production (<code>*PROD</code>) libraries.`, config.debugUpdateProductionFiles)
            .addCheckbox(`debugEnableDebugTracing`, `Debug trace`, `Tells the debug service to send more data to the client. Only useful for debugging issues in the service. Not recommended for general debugging.`, config.debugEnableDebugTracing);

          if (!isManaged()) {
            if (await certificates.remoteCertificatesExists()) {
              let localCertificateIssue;
              try {
                await certificates.checkClientCertificate(connection);
              }
              catch (error) {
                localCertificateIssue = `${String(error)}. Debugging will not function correctly.`;
              }
              debuggerTab.addHorizontalRule();
              debuggerTab.addParagraph(`<b>${localCertificateIssue || "Client certificate for service has been imported and matches remote certificate."}</b>`)
                .addParagraph(`To debug on IBM i, Visual Studio Code needs to load a client certificate to connect to the Debug Service. Each server has a unique certificate. This client certificate should exist at <code>${certificates.getLocalCertPath(connection)}</code>`)
                .addButtons(
                  { id: `import`, label: `Download client certificate` },
                  certificates.isUsingRecommendedCertDirectory(context) ? undefined : { id: `useRecommendedCertLocation`, label: `Move certificate to extension storage` }
                );
            }
          }
        } else if (connection) {
          debuggerTab.addParagraph('Enable the debug service to change these settings');
        } else {
          debuggerTab.addParagraph('Connect to the server to see these settings.');
        }

        setFieldsReadOnly(debuggerTab);

        const tabs: ComplexTab[] = [
          { label: `Mapepire`, fields: mapepireTab.fields },
          { label: `Features`, fields: featuresTab.fields },
          { label: `Source Code`, fields: sourceTab.fields },
          { label: `Terminals`, fields: terminalsTab.fields },
          { label: `Debugger`, fields: debuggerTab.fields },
          { label: `Temporary Data`, fields: tempDataTab.fields },
        ];

        const ui = new CustomUI();

        if (passwordAuthorisedExtensions.length) {
          const passwordAuthTab = new Section();

          passwordAuthTab
            .addParagraph(`The following extensions are authorized to use the password for this connection.`)
            .addParagraph(`<ul>${passwordAuthorisedExtensions.map(authExtension => `<li>✅ <code>${authExtension.displayName || authExtension.id}</code> - since ${new Date(authExtension.since).toDateString()} - last access on ${new Date(authExtension.lastAccess).toDateString()}</li>`).join(``)}</ul>`)
            .addButtons({ id: `clearAllowedExts`, label: `Clear list` })

          tabs.push({ label: `Extension Auth`, fields: passwordAuthTab.fields });
        }

        const defaultTab = tabs.findIndex(t => t.label === tab);

        // If `tab` is provided, we can open directory to a specific tab.. pretty cool
        ui.addComplexTabs(tabs, (defaultTab >= 0 ? defaultTab : undefined))
          .addHorizontalRule()
          .addButtons({ id: `save`, label: `Save settings`, requiresValidation: true });

        await VscodeTools.withContext(EDITING_CONTEXT, async () => {
          const page = await ui.loadPage<any>(`Settings: ${config.name}`);
          if (page) {
            page.panel.dispose();

            if (page.data) {
              const data = page.data;
              const button = data.buttons;

              switch (button) {
                case `import`:
                  vscode.commands.executeCommand(`code-for-ibmi.debug.setup.local`);
                  break;

                case `useRecommendedCertLocation`:
                  vscode.commands.executeCommand(`code-for-ibmi.debug.setup.useRecommendedCertLocation`);
                  break;

                case `clearAllowedExts`:
                  instance.getStorage()?.revokeAllExtensionAuthorisations();
                  break;

                default:
                  const data = page.data;
                  for (const key in data) {

                    //In case we need to play with the data
                    switch (key) {
                      case `sourceASP`:
                        data[key] = null;
                        break;
                      case `hideCompileErrors`:
                        data[key] = String(data[key]).split(`,`)
                          .map(item => item.toUpperCase().trim())
                          .filter(item => item !== ``)
                          .filter(Tools.distinct);
                        break;
                      case `protectedPaths`:
                        data[key] = String(data[key]).split(`,`)
                          .map(item => item.trim())
                          .map(item => item.startsWith('/') ? item : connection?.upperCaseName(item) || item.toUpperCase())
                          .filter(item => item !== ``)
                          .filter(Tools.distinct);
                        break;
                      case `defaultDeploymentMethod`:
                        if (data[key] === 'No Default') data[key] = '';
                        break;
                      case `statusBarColor`:
                        data[key] = VscodeTools.parseStatusBarColor(String(data[key])) || ``;
                        break;
                    }
                  }

                  if (restartFields.some(item => data[item] !== config[item])) {
                    restart = true;
                  }

                  const reloadBrowsers = config.protectedPaths.join(",") !== data.protectedPaths.join(",");
                  const removeCachedSettings = (!data.quickConnect && data.quickConnect !== config.quickConnect);

                  Object.assign(config, data);
                  await instance.setConfig(config);
                  if (removeCachedSettings)
                    IBMi.GlobalStorage.deleteServerSettingsCache(config.name);

                  if (connection) {
                    if (config.mapepireJavaVersion !== 'default' && !connection.remoteFeatures[`jdk${config.mapepireJavaVersion.padEnd(2, "0")}`]) {
                      vscode.window.showWarningMessage(`The selected Java version is not installed in this IBM i. Install it (or right click on the connection and reload the server settings if it's actually installed). Mapepire will run with Java 8 until then.`);
                    }
                    if (restart) {
                      vscode.window.showInformationMessage(`Some settings require a restart to take effect. Reload workspace now?`, `Reload`, `No`)
                        .then(async (value) => {
                          if (value === `Reload`) {
                            await vscode.commands.executeCommand(`workbench.action.reloadWindow`);
                          }
                        });
                    }
                    else if (reloadBrowsers) {
                      vscode.commands.executeCommand("code-for-ibmi.refreshIFSBrowser");
                      vscode.commands.executeCommand("code-for-ibmi.refreshObjectBrowser");
                    }
                  }

                  //Refresh connection browser if not connected
                  else {
                    vscode.commands.executeCommand(`code-for-ibmi.refreshConnections`);
                  }
                  break;
              }
            }
          }
        })
      }),

      vscode.commands.registerCommand(`code-for-ibmi.showLoginSettings`, async (server?: Server) => {
        if (server) {
          const name = server.name;

          const connection = IBMi.connectionManager.getByName(name);
          if (connection) {
            const storedPassword = await getStoredPassword(context, name);
            const storedPassphrase = await getStoredPassphrase(context, name);
            let { data: stored, index } = connection;
            const privateKeyPath = stored.privateKeyPath ? Tools.resolvePath(stored.privateKeyPath) : undefined;
            const privateKeyWarning = !privateKeyPath || existsSync(privateKeyPath) ? "" : "<b>⚠️ This private key doesn't exist on this system! ⚠️</b></br></br>";
            const ui = new CustomUI()
              .addInput(`host`, vscode.l10n.t(`Host or IP Address`), undefined, { default: stored.host, minlength: 1 })
              .addInput(`port`, vscode.l10n.t(`Port (SSH)`), undefined, { default: String(stored.port), min: 1, max: 65535, inputType: "number" })
              .addInput(`username`, vscode.l10n.t(`Username`), undefined, { default: stored.username, minlength: 1 })
              .addHorizontalRule()
              .addParagraph(vscode.l10n.t(`Choose only one authentication method among password, private key, or SSH agent`))
              .addPassword(`password`, `${vscode.l10n.t(`Password`)}${storedPassword ? ` (${vscode.l10n.t(`stored`)})` : ``}`, vscode.l10n.t("Only provide a password if you want to update an existing one or set a new one."))
              .addCheckbox(`enableMfa`, vscode.l10n.t(`Enable Multi-Factor Authentication (MFA)`), vscode.l10n.t(`Enable this to be prompted for your additional factor when connecting.`), stored.enableMfa)
              .addFile(`privateKeyPath`, `${vscode.l10n.t(`Private Key`)}${privateKeyPath ? ` (${vscode.l10n.t(`Private Key`)}: ${privateKeyPath})` : ``}`, privateKeyWarning + vscode.l10n.t("Only provide a private key if you want to update from the existing one or set one.") + '<br />' + vscode.l10n.t("OpenSSH, RFC4716 and PPK formats are supported."))
              .addPassword(`passphrase`, `${vscode.l10n.t(`Key Passphrase`)}${storedPassphrase ? ` (${vscode.l10n.t(`stored`)})` : ``}`, vscode.l10n.t("Only provide a passphrase if you want to update an existing one or set a new one."))
              .addCheckbox(`useSshAgent`, vscode.l10n.t(`Use SSH Agent`), vscode.l10n.t(`Enable this option to use the SSH agent for authentication. The agent must be running, and the identities must have been imported.`), stored.useSshAgent)
              .addHorizontalRule()
              .addInput(`readyTimeout`, vscode.l10n.t(`Connection Timeout (in milliseconds)`), vscode.l10n.t(`How long to wait for the SSH handshake to complete.`), { inputType: "number", min: 1, default: stored.readyTimeout ? String(stored.readyTimeout) : "20000" })

              .addCheckbox(`sshDebug`, vscode.l10n.t(`Turn on SSH debug output`), vscode.l10n.t(`Enable this to output debug traces in the Code for i and help diagnose SSH connection issues.`), stored.sshDebug)
              .addButtons(
                { id: `submitButton`, label: vscode.l10n.t(`Save`), requiresValidation: true },
                { id: `removeAuth`, label: vscode.l10n.t(`Remove auth methods`) }
              );

            await VscodeTools.withContext(EDITING_CONTEXT, async () => {
              const page = await ui.loadPage<LoginSettings>(vscode.l10n.t(`Login Settings: "{0}"`, name), checkLoginForm);
              if (page && page.data) {
                page.panel.dispose();

                const data = page.data;
                const chosenButton = data.buttons as "submitButton" | "removeAuth";

                switch (chosenButton) {
                  case `removeAuth`:
                    await deleteStoredPassword(context, name);
                    await deleteStoredPassphrase(context, name);
                    data.privateKeyPath = undefined;
                    vscode.window.showInformationMessage(vscode.l10n.t(`Authentication methods removed for "{0}".`, name));
                    break;

                  default:
                    if (data.password) {
                      data.privateKeyPath = undefined;
                      await deleteStoredPassphrase(context, name);
                      if (data.password !== storedPassword) {
                        // New password was entered, so store the password
                        // and remove the private key path from the data
                        await setStoredPassword(context, name, data.password);
                        vscode.window.showInformationMessage(vscode.l10n.t(`Password updated and will be used for "{0}".`, name));
                      }
                    } else if (data.privateKeyPath?.trim()) {
                      // If no password was entered, but a keypath exists
                      // then remove the password from the data and
                      // use the keypath instead
                      data.privateKeyPath = Tools.normalizePath(data.privateKeyPath);
                      if (data.passphrase) {
                        await setStoredPassphrase(context, name, data.passphrase);
                      }
                      else {
                        await deleteStoredPassphrase(context, name);
                      }
                      await deleteStoredPassword(context, name);
                      vscode.window.showInformationMessage(vscode.l10n.t(`Private key updated and will be used for "{0}" ({1}).`, name, data.passphrase ? vscode.l10n.t("with passphrase") : vscode.l10n.t("without passphrase")));
                    } else if (data.useSshAgent) {
                      // With SSH agent, remove the password and keypath
                      await deleteStoredPassword(context, name);
                      await deleteStoredPassphrase(context, name);
                    } else {
                      if (privateKeyPath && data.passphrase) {
                        await setStoredPassphrase(context, name, data.passphrase);
                        vscode.window.showInformationMessage(vscode.l10n.t(`Private key passphrase updated for "{0}".`, name));
                      }
                      delete data.privateKeyPath;
                    }
                    break;
                }

                //Fix values before assigning the data
                data.port = Number(data.port);
                data.readyTimeout = Number(data.readyTimeout);
                delete data.password;
                delete data.passphrase;
                delete data.buttons;

                stored = Object.assign(stored, data);
                await IBMi.connectionManager.updateByIndex(index, stored);
                IBMi.GlobalStorage.deleteServerSettingsCache(server.name);
                vscode.commands.executeCommand(`code-for-ibmi.refreshConnections`);
              }
            });
          }
        }
      })
    )
  }
}

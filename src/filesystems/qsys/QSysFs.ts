import { parse, ParsedUrlQueryInput, stringify } from "querystring";
import vscode, { FilePermission, FileSystemError, l10n } from "vscode";
import { ObjAttr } from "../../api/components/objAttr";
import IBMi, { MemberParts } from "../../api/IBMi";
import { Tools } from "../../api/Tools";
import { onCodeForIBMiConfigurationChange } from "../../config/Configuration";
import { instance } from "../../instantiate";
import { IBMiMember, QsysFsOptions } from "../../typings";
import { ExtendedIBMiContent } from "./extendedContent";
import { waitOnReconnect } from "./FSUtils";
import { getAliasName, SourceDateHandler } from "./sourceDateHandler";
import { consumeSourceMemberSaveAs, prepareNativeSaveAsSourceDates } from "./sourceMemberSave";
import { MemberOperationStatus } from "./memberOperationStatus";

export function getMemberUri(member: IBMiMember, options?: QsysFsOptions) {
    return getUriFromPath(`${member.asp ? `${member.asp}/` : ``}${member.library}/${member.file}/${member.name}.${member.extension}`, options);
}

export function getUriFromPath(path: string, options?: QsysFsOptions) {
    const query = stringify(options as ParsedUrlQueryInput);
    if (path.startsWith(`/`)) {
        //IFS path
        return vscode.Uri.parse(path).with({ scheme: `streamfile`, path, query });
    } else {
        //QSYS path
        return vscode.Uri.parse(path).with({ scheme: `member`, path: `/${path}`, query });
    }
}

export function getFilePermission(uri: vscode.Uri): FilePermission | undefined {
    const fsOptions = parseFSOptions(uri);
    if (fsOptions.readonly || instance.getConnection()?.getConfig().readOnlyMode) {
        return FilePermission.Readonly;
    }
}

export function parseFSOptions(uri: vscode.Uri): QsysFsOptions {
    const parameters = parse(uri.query);
    return {
        readonly: parameters.readonly === `true`,
        libraries: parameters.libraries as string | undefined
    };
}

export function isProtectedFilter(filter?: string): boolean {
    return filter && instance.getConnection()?.getConfig().objectFilters.find(f => f.name === filter)?.protected || false;
}

export class QSysFS implements vscode.FileSystemProvider {
    private readonly savedAsMembers: Set<string> = new Set;
    private readonly sourceDateHandler: SourceDateHandler;
    private readonly extendedContent: ExtendedIBMiContent;
    private readonly memberOperations: MemberOperationStatus;
    private extendedMemberSupport = false;
    private emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
    onDidChangeFile: vscode.Event<vscode.FileChangeEvent[]> = this.emitter.event;

    constructor(context: vscode.ExtensionContext) {
        this.sourceDateHandler = new SourceDateHandler(context);
        this.extendedContent = new ExtendedIBMiContent(this.sourceDateHandler);
        this.memberOperations = new MemberOperationStatus();
        context.subscriptions.push(this.memberOperations);

        instance.subscribe(
            context,
            'connected',
            `Update member support`,
            () => this.updateMemberSupport());

        instance.subscribe(
            context,
            'disconnected',
            `Update member support & clear library ASP cache`,
            () => {
                this.updateMemberSupport();
            });

        context.subscriptions.push(onCodeForIBMiConfigurationChange("connectionSettings", () => {
            this.updateMemberOperationStatus();
            if (this.extendedMemberSupport !== instance.getConnection()?.getConfig().enableSourceDates) {
                instance.getStorage()?.unmarkMessageAsShown(SOURCE_DATES_RESET_WARNING);
                this.updateMemberSupport();
                const openedMembers = vscode.window.tabGroups.all
                    .flatMap(group => group.tabs)
                    .filter(tab => tab.input instanceof vscode.TabInputText)
                    .map(tab => (tab.input as vscode.TabInputText).uri)
                    .filter(uri => uri.scheme === "member");
                if (this.extendedMemberSupport === instance.getConnection()?.getConfig().enableSourceDates && openedMembers.length) {
                    vscode.window.showWarningMessage(l10n.t("Source date support is now {0}. Please backup and then close opened IBM i source member(s):", this.extendedMemberSupport ? l10n.t("enabled") : l10n.t("disabled")),
                        { modal: true, detail: openedMembers.map(e => `- ${e.path.substring(1)}`).join("\n") });
                }
            }
        }));
    }

    private updateMemberSupport() {
        this.updateMemberOperationStatus();
        this.extendedMemberSupport = false
        const connection = instance.getConnection();
        const config = connection?.getConfig();

        if (connection && config?.enableSourceDates) {
            if (connection.sqlRunnerAvailable()) {
                this.extendedMemberSupport = true;
            } else {
                vscode.window.showErrorMessage(`Source date support is enabled, but the remote system does not support SQL. Source date support will be disabled.`);
            }
        }

        this.sourceDateHandler.setEnabled(this.extendedMemberSupport);
    }

    private updateMemberOperationStatus() {
        const connection = instance.getConnection();
        this.memberOperations.setEnabled(!!connection && connection.getConfig().showMemberOperationStatus !== false);
    }

    async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
        const path = uri.path;
        const pathParts = path.split(`/`).filter(Boolean);
        if (pathParts.length > 4 || !path.startsWith('/')) {
            throw new vscode.FileSystemError("Invalid member path");
        }

        let type = vscode.FileType.File;
        const connection = instance.getConnection();
        if (connection) {
            //It is a "directory" (library or SPF path) if the path has the form:
            // - LIBRARY
            // - LIBRARY/FILE
            // - ASP/LIBRARY/FILE => in this case, we check if the LIBRARY's asp matches ASP; if not, it's a member path
            if (pathParts.length < 3 || (pathParts.length === 3 && (await connection.getLibraryIAsp(pathParts[1]))?.toLocaleLowerCase() === pathParts[0].toLocaleLowerCase())) {
                type = vscode.FileType.Directory;
            }

            if (type === vscode.FileType.File) {
                const member = await this.parseMemberPath(connection, path);
                const attributes = await this.getMemberAttributes(connection, member);
                if (attributes) {
                    return {
                        ctime: Number(attributes.CREATE_TIME),
                        mtime: Number(attributes.MODIFY_TIME),
                        size: Number(attributes.DATA_SIZE),
                        type,
                        permissions: member.name && !this.savedAsMembers.has(uri.path) ? getFilePermission(uri) : undefined
                    }
                } else {
                    throw FileSystemError.FileNotFound(uri);
                }
            }
        }

        return {
            ctime: 0,
            mtime: 0,
            size: 0,
            type,
            permissions: getFilePermission(uri)
        }
    }

    private toQSysPathName(member: MemberParts) {
        return `${member.asp ? `/${member.asp}` : ``}/QSYS.LIB/${member.library}.LIB/${member.file}.FILE/${member.name}.MBR`;
    }

    async getMemberAttributes(connection: IBMi, member: MemberParts) {
        const udfLibrary = connection.getConfig().tempLibrary.toUpperCase();
        const pathName = connection.sysNameInAmerican(this.toQSysPathName(member));
        const [attributes] = await connection.runSQL(/* sql */
            `select extract(epoch from created_date) * 1000 as CREATE_TIME,
                    extract(epoch from coalesce(data_changed_date, changed_date, created_date)) * 1000 as MODIFY_TIME,
                    data_size as DATA_SIZE
             from table(${udfLibrary}.${ObjAttr.SPECIFIC_NAME}(PATH_NAME => ?))`,
            {
                bindings: [pathName],
                rows: 1
            }
        );

        // Uncomment the following appendOutput to log the new PATH_NAME to the code for i Output Console
        // connection.appendOutput(`[OBJ_ATTR stat] ${path.library}/${path.name}${path.member ? `/${path.member}` : ``} PATH_NAME='${pathName}' -> ${attributes ? `hit` : `miss`}\n`);

        return attributes;
    }

    private async createMember(connection: IBMi, uri: vscode.Uri, library: string, file: string, member: string, extension: string | undefined): Promise<boolean> {
        const addMember = await connection.runCL(`QSYS/ADDPFM FILE(${library}/${file}) MBR(${member}) SRCTYPE(${extension || '*NONE'})`);
        if (addMember.success) {
            this.savedAsMembers.add(uri.path);
            vscode.commands.executeCommand(`code-for-ibmi.refreshObjectBrowser`);
            return true;
        } else {
            if (!addMember.findMessage(`CPF5812`)) { // CPF5812 - Member already exists
                throw new FileSystemError(addMember.error);
            }
            return false;
        }
    }

    async parseMemberPath(connection: IBMi, path: string) {
        const memberParts = connection.parserMemberPath(path);
        memberParts.asp = memberParts.asp || await connection.getLibraryIAsp(memberParts.library);
        return memberParts;
    }

    readFile(uri: vscode.Uri, retrying?: boolean): Promise<Uint8Array> {
        this.updateMemberOperationStatus();
        // A cancelled reconnect returns an empty buffer without having read a member.
        if (!instance.getConnection()) return this.readMember(uri, retrying);
        return this.memberOperations.run(`load`, uri, () => this.readMember(uri, retrying));
    }

    private async readMember(uri: vscode.Uri, retrying?: boolean): Promise<Uint8Array> {
        const connection = instance.getConnection();
        if (connection) {
            const contentApi = connection.getContent();
            let { asp, library, file, name: member } = await this.parseMemberPath(connection, uri.path);
            asp = asp || await connection.getLibraryIAsp(library);

            let memberContent;
            try {
                memberContent = this.extendedMemberSupport ?
                    await this.extendedContent.downloadMemberContentWithDates(uri) :
                    await contentApi.downloadMemberContent(library, file, member);
            } catch (error) {
                if (!retrying && await this.stat(uri)) { //Check if exists on an iASP and retry if so
                    return this.readMember(uri, true);
                }
                throw error;
            }
            if (memberContent !== undefined) {
                return new Uint8Array(Buffer.from(memberContent, `utf8`));
            } else {
                throw new FileSystemError(`Couldn't read ${uri}; check IBM i connection.`);
            }
        } else {
            if (retrying) {
                throw new FileSystemError("Not connected to IBM i");
            } else {
                if (await waitOnReconnect()) {
                    this.updateMemberSupport(); //this needs to be done right after reconnecting, before the member is read (the connect event may be triggered too late at this point)
                    return this.readFile(uri, true);
                } else {
                    return Buffer.alloc(0);
                }
            }
        }
    }

    writeFile(uri: vscode.Uri, content: Uint8Array, options: { readonly create: boolean; readonly overwrite: boolean; }) {
        this.updateMemberOperationStatus();
        return this.memberOperations.run(`save`, uri, () => this.writeMember(uri, content, options));
    }

    private async writeMember(uri: vscode.Uri, content: Uint8Array, options: { readonly create: boolean; readonly overwrite: boolean; }) {
        const connection = instance.getConnection();
        if (connection) {
            const readonly = connection.getConfig().readOnlyMode;
            if (readonly) {
                throw new FileSystemError("Connection is in readonly mode");
            }
            const contentApi = connection.getContent();
            let { asp, library, file, name: member, extension } = await this.parseMemberPath(connection, uri.path);
            asp = asp || await connection.getLibraryIAsp(library);

            if (!content.length) { //Coming from "Save as"
                const isCreated = await this.createMember(connection, uri, library, file, member, extension);
                await this.prepareNativeSaveAs(connection, uri);
                if (isCreated) {
                    return;
                }
            }

            const saveAs = consumeSourceMemberSaveAs(uri);
            if (saveAs) {
                const alias = getAliasName(uri);
                this.sourceDateHandler.baseDates.set(alias, saveAs.sourceDates.slice());
                this.sourceDateHandler.baseSource.set(alias, saveAs.body);
                this.sourceDateHandler.baseSequences.delete(alias);
            }

            this.savedAsMembers.delete(uri.path);
            if (this.extendedMemberSupport) {
                try {
                    await this.extendedContent.uploadMemberContentWithDates(uri, content.toString());
                } catch (error: any) {
                    if (error?.sqlstate === `42704`) {
                        // Member doesn't exists so create and try again
                        await this.createMember(connection, uri, library, file, member, extension);
                        await this.extendedContent.uploadMemberContentWithDates(uri, content.toString());
                    } else {
                        throw error;
                    }
                }
            } else {
                await warnAboutSourceDates();
                await contentApi.uploadMemberContent(library, file, member, content, extension);
            }
        }
        else {
            throw new FileSystemError("Not connected to IBM i");
        }
    }

    private async prepareNativeSaveAs(connection: IBMi, targetUri: vscode.Uri) {
        const config = connection.getConfig();
        const activeDocument = vscode.window.activeTextEditor?.document;
        const sourceDates = activeDocument
            ? this.sourceDateHandler.baseDates.get(getAliasName(activeDocument.uri))
            : undefined;

        await prepareNativeSaveAsSourceDates({
            useMapepireForSourceMemberSaves: config.useMapepireForSourceMemberSaves === true,
            activeDocument,
            targetUri,
            sourceDates,
            readSourceDates: activeDocument ? async () => {
                const { library, file, name } = connection.parserMemberPath(activeDocument.uri.path);
                const overFile = await connection.getContent().overDBFile(library, file, name);
                try {
                    const rows = await connection.runSQL(
                        `SELECT CASE WHEN LOCATE('40', HEX(SRCDAT)) > 0 THEN 0 ELSE SRCDAT END AS SRCDAT FROM ${overFile} ORDER BY SRCSEQ`
                    ) as { SRCDAT: number }[];

                    return rows.map(row => String(Number(row.SRCDAT || 0)).padStart(6, `0`));
                } finally {
                    await connection.getContent().deleteOVRDBFile(overFile);
                }
            } : undefined,
        });
    }

    rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { readonly overwrite: boolean; }): void | Thenable<void> {
        //Not used at the moment
    }

    watch(uri: vscode.Uri, options: { readonly recursive: boolean; readonly excludes: readonly string[]; }): vscode.Disposable {
        return { dispose: () => { } };
    }

    async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
        const connection = instance.getConnection();
        if (connection) {
            const content = connection.getContent();
            const qsysPath = Tools.parseQSysPath(uri.path);
            if (qsysPath.name) {
                return (await content.getMemberList({ library: qsysPath.library, sourceFile: qsysPath.name }))
                    .map(member => [`${member.name}${member.extension ? `.${member.extension}` : ''}`, vscode.FileType.File]);
            }
            else if (qsysPath.library) {
                return (await content.getObjectList({ library: qsysPath.library, types: ["*SRCPF"] }))
                    .map(srcPF => [srcPF.name, vscode.FileType.Directory]);
            }
            else if (uri.path === '/') {
                let statement = `select OBJNAME from table (QSYS2.OBJECT_STATISTICS ('*ALLSIMPLE', 'LIB', '*ALLSIMPLE'))`;

                const fsOptions = parseFSOptions(uri);
                if (fsOptions.libraries) {
                    let libraries: string[];

                    // Check if it's a reference to the library list
                    if (fsOptions.libraries.toLowerCase() === 'librarylist') {
                        libraries = connection.getConfig().libraryList;
                    } else {
                        // Parse comma-separated library names
                        libraries = fsOptions.libraries.split(',').map(lib => lib.trim()).filter(Boolean);
                    }

                    if (libraries.length > 0) {
                        statement += ` where OBJNAME in (${libraries.map(entry => `'${connection.upperCaseName(entry)}'`).join(`, `)})`;
                    }
                }

                return (await connection.runSQL(statement))
                    .map(row => [row.OBJNAME as string, vscode.FileType.Directory]);
            }
        }
        throw FileSystemError.FileNotFound(uri);
    }

    async createDirectory(uri: vscode.Uri) {
        const connection = instance.getConnection();
        if (connection) {
            const qsysPath = Tools.parseQSysPath(uri.path);
            if (qsysPath.library && !await connection.getContent().checkObject({ library: "QSYS", name: qsysPath.library, type: "*LIB" })) {
                const createLibrary = await connection.runCL(`QSYS/CRTLIB LIB(${qsysPath.library})`);
                if (!createLibrary.success) {
                    throw FileSystemError.NoPermissions(createLibrary.error);
                }
            }
            if (qsysPath.name) {
                const createFile = await connection.runCL(`QSYS/CRTSRCPF FILE(${qsysPath.library}/${qsysPath.name}) RCDLEN(112)`);
                if (!createFile.success) {
                    throw FileSystemError.NoPermissions(createFile.error);
                }
            }
        }
    }

    delete(uri: vscode.Uri, options: { readonly recursive: boolean; }): void | Thenable<void> {
        throw new FileSystemError("Method not implemented.");
    }
}

const SOURCE_DATES_RESET_WARNING = 'sourceDatesResetWarning';
async function warnAboutSourceDates() {
    const storage = instance.getStorage();
    if (!storage?.hasMessageBeenShown(SOURCE_DATES_RESET_WARNING)) {
        const save = l10n.t("Save");
        const dismiss = l10n.t("Save & don't show again");
        const openSettings = l10n.t("Cancel & open settings");
        const choice = await vscode.window.showWarningMessage(l10n.t("Source date support is disabled. Saving now will set all the dates to 0. Do you wish to proceed anyway?"),
            { modal: true },
            save, dismiss, openSettings);
        switch (choice) {
            case save:
                //Do nothing, proceed
                break;

            case dismiss:
                await storage?.markMessageAsShown(SOURCE_DATES_RESET_WARNING);
                break;

            case openSettings:
                vscode.commands.executeCommand(`code-for-ibmi.showAdditionalSettings`, undefined, `Source Code`);

            default:
                throw FileSystemError.Unavailable(l10n.t("Save operation aborted"));
        }
    }
}

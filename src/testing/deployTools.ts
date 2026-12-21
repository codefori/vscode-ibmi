import assert from "assert";
import { randomInt } from "crypto";
import { existsSync } from "fs";
import ignore from "ignore";
import { EOL } from "os";
import { basename, posix } from "path";
import vscode from "vscode";
import { TestSuite } from ".";
import { Tools } from "../api/Tools";
import { DeployTools } from "../filesystems/local/deployTools";
import { instance } from "../instantiate";
import { Action, DeploymentMethod } from "../typings";
import { VscodeTools } from "../ui/Tools";
import { runAction } from "../ui/actions";

type FileInfo = {
    md5: string
    date: string
}

type FilesInfo = Map<string, FileInfo>;

export class File {
    readonly content: string[] = [];
    localPath?: vscode.Uri;
    remotePath?: string;

    constructor(readonly name: string, content?: string[]) {
        if (content) {
            this.content = content;
        } else {
            this.changeContent();
        }
    }

    changeContent() {
        this.content.splice(0, this.content.length);
        for (let line = 0; line < (5 + randomInt(41)); line++) {
            this.content.push(Tools.makeid(10 + randomInt(100)));
        }
    }

    getContent() {
        return this.content.join(EOL);
    }
}

export type Folder = {
    name: string
    folders?: Folder[]
    files?: File[]
    localPath?: vscode.Uri
    remotePath?: string;
}

export const fakeProject: Folder = {
    name: `DeleteMe_${Tools.makeid()}`,
    folders: [
        { name: "folder1", files: [new File("file11.txt"), new File("file22.txt"), new File("file23.txt")] },
        {
            name: "folder2", files: [new File("file21.txt")], folders: [
                { name: "subfolder21", files: [new File("subfile211.txt"), new File("subfile212.txt")] },
                { name: "subfolder22", files: [new File("subfile221.txt"), new File("subfile222.txt"), new File("subfile223.txt")] }
            ]
        },
        {
            name: "folder3", files: [new File("file31.txt"), new File("file32.txt"), new File("file33.txt"), new File("file34.txt"), new File("file35.txt")], folders: [
                {
                    name: "subfolder32", files: [new File("subfile321.txt")], folders: [
                        { name: "subsubfolder331", files: [new File("subsubfile3311.txt"), new File("subsubfile3312.txt")] },
                        { name: "subsubfolder332", files: [new File("subsubfile3321.txt"), new File("subsubfile3322.txt"), new File("subsubfile3324'.txt"), new File("subsubfile3325.txt")] }
                    ]
                },
            ]
        }
    ],
    files: [
        new File("rootFile1.txt"),
        new File("rootFile2.txt"),
        new File("rootFile3.txt")
    ],
}

export const DeployToolsSuite: TestSuite = {
    name: `Deploy Tools API tests`,
    notConcurrent: true,
    before: async () => {
        const connection = instance.getConnection()!;
        const features = connection?.remoteFeatures;
        assert.ok(features?.stat, "stat is required to run deploy tools test suite");
        assert.ok(features?.openssl, "openssl is required to run deploy tools test suite");

        const workspaceFolder = vscode.workspace.workspaceFolders ? vscode.workspace.workspaceFolders[0] : undefined;
        const tempDir = connection.getTempDirectory();
        assert.ok(workspaceFolder, "No workspace folder to work with");
        assert.ok(tempDir, "Cannot run deploy tools tests: no remote temp directory defined");

        await createFolder(workspaceFolder.uri, tempDir, fakeProject);
        assert.ok(fakeProject.localPath, "Project has no local path");
        assert.ok(existsSync(fakeProject.localPath.fsPath), "Project local directory does not exist");
    },
    tests: [
        {
            name: `Test 'All' deployment`, test: async () => {
                const locals = await getLocalFilesInfo();
                const remotes = await deploy("all");
                assertFilesInfoEquals(locals, remotes);
            }
        },
        {
            name: `Test 'Compare' deployment`, test: async () => {
                createFile(fakeProject.localPath!, fakeProject.remotePath!, new File("new1.txt"));
                createFile(fakeProject.folders![0].localPath!, fakeProject.folders![0].remotePath!, new File("newnew1.txt"));
                createFile(fakeProject.folders![1].localPath!, fakeProject.folders![1].remotePath!, new File("newnew2.txt"));

                await vscode.workspace.fs.delete(fakeProject.folders![2].files![0].localPath!, { useTrash: false });

                await changeFile(fakeProject.files![0]);
                await changeFile(fakeProject.folders![0].files![0]);

                const oldRemotes = await getRemoteFilesInfo();
                const locals = await getLocalFilesInfo();
                const remotes = await deploy("compare");
                assertFilesInfoEquals(locals, remotes);

                let newFiles = 0;
                let changed = 0;
                let deleted = 0;
                oldRemotes.forEach((oldInfo, file) => {
                    const newInfos = remotes.get(file);
                    if (newInfos && newInfos.date !== oldInfo.date) {
                        changed++;
                    }
                    else if (!newInfos) {
                        deleted++;
                    }
                });

                remotes.forEach((newInfo, file) => {
                    const oldInfo = oldRemotes.get(file);
                    if (!oldInfo) {
                        newFiles++;
                    }
                });

                assert.strictEqual(newFiles, 3);
                assert.strictEqual(changed, 2);
                assert.strictEqual(deleted, 1);
            }
        },
        {
            name: `Test 'Selected' deployment`, test: async () => {
                const filesToDeploy = [
                    fakeProject.files![1].localPath!,
                    fakeProject.folders![0].localPath!,
                ]

                const locals = await getLocalFilesInfoForSelected(filesToDeploy);
                const remotes = await deploy("selected", filesToDeploy);
                assert.strictEqual(remotes.size, 4, "Expected 1 root file and 3 files from the folder to be deployed");
                assertFilesInfoEquals(locals, remotes);
            }
        },
        {
            name: `postDownload test`, test: async () => {
                const action: Action = {
                    "name": "postDownload test",
                    "command": "echo 'hello world' > hello.txt && mkdir -p random && echo 'random' > random/random.txt",
                    "environment": "pase",
                    "postDownload": [
                        "hello.txt",
                        "random/"
                    ],
                    "type": "file",
                    "extensions": [
                        "GLOBAL"
                    ]
                };

                await runAction(instance, vscode.Uri.joinPath(fakeProject.localPath!, "hello.txt"), action);

                const localRoot = vscode.workspace.getWorkspaceFolder(fakeProject.localPath!)?.uri;
                assert.ok(localRoot, "No workspace folder");
                assert.ok(existsSync(vscode.Uri.joinPath(localRoot, `random`, `random.txt`).fsPath));
                assert.ok(existsSync(vscode.Uri.joinPath(localRoot, "hello.txt").fsPath));
            }
        },
        {
            name: `Test .deployignore`, test: async () => {
                const workspace = vscode.workspace.workspaceFolders![0];
                const getRootFile = (name: string) => vscode.Uri.joinPath(workspace.uri, name);
                const prepare = async (name: string, rollback?: boolean) => {
                    const file = getRootFile(rollback ? `${name}_backup` : name);
                    if (existsSync(file.fsPath)) {
                        await vscode.workspace.fs.rename(file, getRootFile(rollback ? name : `${name}_backup`), { overwrite: true });
                    }
                    return file;
                };

                try {
                    const toIgnore = ["ignore1", "ignore2", "ignore3", "ignore4", ".gitignore", ".deployignore", ".notignored"];                   

                    const deployignore = await prepare(".deployignore");
                    vscode.workspace.fs.writeFile(deployignore, Buffer.from("**/ignore2\n**/ignore4"));
                    const ignoreDeploy = await DeployTools.getDefaultIgnoreRules(workspace);
                    assert.strictEqual(ignoreDeploy.filter(toIgnore).join(","), "ignore1,ignore3,.notignored");
                    await vscode.workspace.fs.delete(deployignore);

                    const gitignore = await prepare(".gitignore");
                    await vscode.workspace.fs.writeFile(gitignore, Buffer.from("**/ignore1\n**/ignore3"));
                    const ignoreGit = await DeployTools.getDefaultIgnoreRules(workspace);
                    assert.strictEqual(ignoreGit.filter(toIgnore).join(","), "ignore2,ignore4,.notignored");
                }
                finally {
                    await prepare(".gitignore", true);
                    await prepare(".deployignore", true);
                }
            }
        },
    ],
    after: async () => {
        if (fakeProject.localPath && existsSync(fakeProject.localPath.fsPath)) {
            await vscode.workspace.fs.delete(fakeProject.localPath, { recursive: true, useTrash: false });
        }

        if (fakeProject.remotePath && await instance.getConnection()?.getContent().isDirectory(fakeProject.remotePath)) {
            await instance.getConnection()?.sendCommand({ command: `rm -rf ${fakeProject.remotePath}` })
        }
    },
}

async function deploy(method: DeploymentMethod, selectedFiles?: vscode.Uri[]) {
    assert.ok(fakeProject.localPath, "No local path");
    assert.ok(fakeProject.remotePath, "No remote path");
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(fakeProject.localPath);
    assert.ok(workspaceFolder, "No workspace folder");
    //Deploy only the fake project
    const ignoreRules = ignore().add([
        `*`, //Ignore all
        `!${basename(fakeProject.localPath.path)}/`, //Allow directory (required)
        `!${basename(fakeProject.localPath.path)}/**` //Allow content
    ]);

    assert.ok(await DeployTools.deploy({ method, remotePath: fakeProject.remotePath, workspaceFolder, ignoreRules, selectedFiles }), `"${method}" deployment failed`);
    return await getRemoteFilesInfo();
}

export async function createFolder(parent: vscode.Uri, remoteParent: string, folder: Folder) {
    folder.localPath = vscode.Uri.joinPath(parent, folder.name);
    folder.remotePath = posix.join(remoteParent, folder.name);
    await vscode.workspace.fs.createDirectory(folder.localPath);

    for (const file of folder.files || []) {
        await createFile(folder.localPath!, folder.remotePath!, file);
    }

    for (const childFolder of folder.folders || []) {
        await createFolder(folder.localPath!, folder.remotePath!, childFolder);
    }
}

async function createFile(folder: vscode.Uri, remote: string, file: File): Promise<void> {
    file.localPath = vscode.Uri.joinPath(folder, file.name);
    file.remotePath = posix.join(remote, file.name);
    await vscode.workspace.fs.writeFile(file.localPath, Buffer.from(file.content.join(('\n')), `utf-8`));
}

async function changeFile(file: File) {
    file.changeContent();
    await vscode.workspace.fs.writeFile(file.localPath!, Buffer.from(file.content.join(('\n')), `utf-8`));
}

async function getLocalFilesInfo() {
    const localFiles: FilesInfo = new Map;
    for await (const file of await vscode.workspace.findFiles(new vscode.RelativePattern(fakeProject.localPath!, "**/*"))) {
        const path = posix.join(basename(fakeProject.localPath!.path), posix.relative(fakeProject.localPath!.path, file.path));
        localFiles.set(path, { date: "unused", md5: VscodeTools.md5Hash(file) });
    }
    return localFiles;
}

async function getLocalFilesInfoForSelected(selectedFiles: vscode.Uri[]) {
    const localFiles = await getLocalFilesInfo();
    const selectedPaths = selectedFiles.map(file => posix.join(basename(fakeProject.localPath!.path), posix.relative(fakeProject.localPath!.path, file.path)));
    for (const path of localFiles.keys()) {
        if (!selectedPaths.some(selected => selected === path || path.startsWith(selected+'/'))) {
            localFiles.delete(path);
        }
    }
    return localFiles;
}

async function getRemoteFilesInfo() {
    const remoteFiles: FilesInfo = new Map;

    //Get dates
    const stat = (await instance.getConnection()?.sendCommand({
        directory: fakeProject.remotePath,
        command: `/QOpenSys/usr/bin/find . -type f -exec ${instance.getConnection()?.remoteFeatures.stat} '{}' --printf="%n %s\\n" \\;`
    }));
    assert.strictEqual(0, stat?.code, "Remote stat call failed");
    stat?.stdout.split("\n")
        .map(line => line.split(" "))
        .forEach(([file, date]) => remoteFiles.set(file.substring(2), { date, md5: "" }));

    //Get md5 sums
    const md5sum = (await instance.getConnection()?.sendCommand({
        directory: fakeProject.remotePath,
        command: `/QOpenSys/usr/bin/find . -type f -exec ${instance.getConnection()?.remoteFeatures.openssl} dgst -md5 {} + | sed 's#^MD5(\\./\\(.*\\))= #\\1,#'`
    }));
    assert.ok(md5sum);
    assert.strictEqual(0, md5sum.code, "Remote md5 listing failed");
    md5sum.stdout.split("\n")
        .map(line => line.split(','))
        .forEach(([file, md5]) => remoteFiles.get(file)!.md5 = md5);

    return remoteFiles;
}

function assertFilesInfoEquals(locals: FilesInfo, remotes: FilesInfo) {
    assert.strictEqual(locals.size, remotes.size, `Local (${locals.size}) and remote (${remotes.size}) files counts don't match`);
    locals.forEach((info, file) => {
        const remoteFile = remotes.get(file);
        assert.ok(remoteFile, "Local file not found in remote files list");
        assert.strictEqual(info.md5, remoteFile.md5, "Remote file hash doesn't match local's");
    });
}
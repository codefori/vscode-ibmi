import { ExtensionContext, l10n, ProgressLocation, Uri, window, workspace } from "vscode";
import IBMi, { MemberParts } from "../../api/IBMi";
import { instance } from "../../instantiate";
import { onCodeForIBMiConfigurationChange } from "../../config/Configuration";
import { parseFSOptions } from "./QSysFs";

export enum LockState {
  SHARED_READ = `*SHRRD`,
  SHARED_UPDATE = `*SHRUPD`,
  SHARED_NO_UPDATE = `*SHRNUP`,
  EXCLUSIVE_ALLOW_READ = `*EXCLRD`,
  EXCLUSIVE_NO_READ = `*EXCL`
}
export type MemberLockInfo = {
  lockType: string
  lockState: string
  lockStatus: string
  applicationName?: string
}

/** User -> Job name -> Locks held by that job */
export type MemberLocksByUser = Map<string, Map<string, MemberLockInfo[]>>;

export class MemberLocks {
  private static readonly locks: Map<string, string> = new Map(); // Member -> Deallocate lock command
  private static readonly acquiring: Map<string, Promise<void>> = new Map(); // Member -> Allocate lock promise

  initialize(context: ExtensionContext) {
    instance.subscribe(
      context,
      'connected',
      `Lock open members`,
      () => {
        this.lockOpenMembers();
      });

    instance.subscribe(
      context,
      'disconnected',
      `Release all locks`,
      () => {
        this.deallocateAll(undefined);
      });

    context.subscriptions.push(
      workspace.onDidCloseTextDocument(doc => {
        if (doc.uri.scheme !== `member`) {
          return;
        }

        const connection = instance.getConnection();
        if (!connection) {
          return;
        }

        const config = connection.getConfig();
        if (!config.lockMembers) {
          return;
        }

        try {
          this.deallocate(connection, doc.uri);
        } catch { }
      }),


      onCodeForIBMiConfigurationChange("connectionSettings", () => {
        const connection = instance.getConnection();
        const config = connection?.getConfig();

        if (config?.lockMembers) {
          this.lockOpenMembers();
        } else {
          this.deallocateAll(connection);
        }
      })
    );
  }

  private async lockOpenMembers(): Promise<void> {
    const connection = instance.getConnection();
    if (!connection) {
      return;
    }

    const config = connection.getConfig();
    if (!config.lockMembers) {
      return;
    }

    const openMemberTextDocuments = workspace.textDocuments
      .filter(doc => doc.uri.scheme === `member` && !doc.isClosed);

    for (const doc of openMemberTextDocuments) {
      try {
        await this.allocate(connection, doc.uri);
      } catch { }
    }
  }

  private memberKey(memberParts: MemberParts, lockState: string): string {
    return `${memberParts.library}/${memberParts.file}/${memberParts.name}:${lockState}`;
  }

  /**
   * Allocates an exclusive lock on a member using ALCOBJ.
   * @returns `true` if the lock was successfully acquired, `false` otherwise.
   */
  async allocate(connection: IBMi, uri: Uri): Promise<void> {
    const memberParts = connection.parserMemberPath(uri.path);
    const fsOptions = parseFSOptions(uri);
    const lockState = fsOptions.readonly ? LockState.SHARED_READ : LockState.EXCLUSIVE_ALLOW_READ;

    // Check if there is an existing lock
    const memberKey = this.memberKey(memberParts, lockState);
    if (MemberLocks.locks.get(memberKey)) {
      return;
    }

    // Check if there is a lock still being acquired
    const existingLock = MemberLocks.acquiring.get(memberKey);
    if (existingLock) {
      return existingLock;
    }

    try {
      const allocateCommand = `QSYS/ALCOBJ OBJ((${memberParts.library}/${memberParts.file} *FILE ${lockState} ${memberParts.name})) SCOPE(*JOB) WAIT(0)`;
      const allocatePromise = connection.runCL(allocateCommand).then(result => {
        if (result.success) {
          const deallocateCommand = `QSYS/DLCOBJ OBJ((${memberParts.library}/${memberParts.file} *FILE ${lockState} ${memberParts.name})) SCOPE(*JOB)`;
          MemberLocks.locks.set(memberKey, deallocateCommand);
          return;
        } else {
          throw new Error(result.error);
        }
      });

      MemberLocks.acquiring.set(memberKey, allocatePromise);

      return await allocatePromise;
    } finally {
      MemberLocks.acquiring.delete(memberKey);
    }
  }

  /**
   * Deallocates an exclusive lock on a member using DLCOBJ.
   * @returns `true` if the lock was successfully released, `false` otherwise.
   */
  async deallocate(connection: IBMi, uri: Uri): Promise<void> {
    const memberParts = connection.parserMemberPath(uri.path);
    const fsOptions = parseFSOptions(uri);
    const lockState = fsOptions.readonly ? LockState.SHARED_READ : LockState.EXCLUSIVE_ALLOW_READ;

    // Check if there is an existing lock
    const memberKey = this.memberKey(memberParts, lockState);
    const deallocateCommand = MemberLocks.locks.get(memberKey);
    if (!deallocateCommand) {
      return;
    }

    const result = await connection.runCL(deallocateCommand);
    if (result.success) {
      MemberLocks.locks.delete(memberKey);
    }
  }

  /**
   * Deallocates all currently held locks.
   */
  async deallocateAll(connection: IBMi | undefined): Promise<void> {
    const deallocateCommands = [...MemberLocks.locks.values()];
    MemberLocks.locks.clear();
    if (connection) {
      await Promise.all(deallocateCommands.map(deallocateCommand =>
        connection.runCL(deallocateCommand).catch(() => { })
      ));
    }
  }

  /**
   * Retrieves the locks currently held on a member.
   * @returns The locks grouped by user, then by job.
   */
  async getLocks(connection: IBMi, uri: Uri): Promise<MemberLocksByUser> {
    const memberParts = connection.parserMemberPath(uri.path);
    const rows = await connection.runSQL(/* sql */ `
      SELECT USER AS USER,
             JOB_NAME AS JOB,
             MEMBER_LOCK_TYPE AS TYPE,
             LOCK_STATE AS STATE,
             LOCK_STATUS AS STATUS,
             (SELECT V_CLIENT_APPLNAME FROM TABLE(QSYS2.GET_JOB_INFO(JOB_NAME))) AS APPLICATION_NAME
        FROM QSYS2.OBJECT_LOCK_INFO
       WHERE SYSTEM_OBJECT_SCHEMA = '${connection.sysNameInAmerican(memberParts.library)}'
         AND SYSTEM_OBJECT_NAME = '${connection.sysNameInAmerican(memberParts.file)}'
         AND OBJECT_TYPE = '*FILE'
         AND SYSTEM_TABLE_MEMBER = '${connection.sysNameInAmerican(memberParts.name)}'
    `);

    const locks: MemberLocksByUser = new Map();
    for (const row of rows) {
      const user = String(row.USER);
      const jobName = String(row.JOB);
      const locksByJob = locks.get(user) ?? new Map<string, MemberLockInfo[]>();
      locksByJob.set(jobName, [
        ...(locksByJob.get(jobName) ?? []),
        {
          lockType: String(row.TYPE),
          lockState: String(row.STATE),
          lockStatus: String(row.STATUS),
          applicationName: this.getApplicationName(row.APPLICATION_NAME ? String(row.APPLICATION_NAME) : undefined)
        }
      ]);
      locks.set(user, locksByJob);
    }

    return locks;
  }

  private getApplicationName(rawAppName?: string): string | undefined {
    if (!rawAppName || !rawAppName.trim()) {
      return;
    }

    const knownApplicationIDs = new Map<string, string>([
      [`IBM.bob-code`, `Code for IBM i - IBM Bob`],
      [`code-for-ibmi`, `Code for IBM i - VS Code`],
    ]);

    const trimmed = rawAppName.trim();
    for (const [id, name] of knownApplicationIDs) {
      if (trimmed.includes(id)) {
        return name;
      }
    }

    return trimmed;
  }

  /**
   * Ends the jobs holding the given locks.
   * @returns The error messages of the jobs that could not be ended.
   */
  async endJobsWithLocks(connection: IBMi, locks: MemberLocksByUser): Promise<string[]> {
    const jobNames = [...new Set([...locks.values()].flatMap(locksByJob => [...locksByJob.keys()]))];
    return window.withProgress({ location: ProgressLocation.Notification, title: l10n.t(`Ending job(s)`) }, async progress => {
      const errors: string[] = [];
      for (const jobName of jobNames) {
        progress.report({ message: jobName, increment: 100 / jobNames.length });
        const result = await connection.runCL(`QSYS/ENDJOB JOB(${jobName}) OPTION(*IMMED)`);
        if (!result.success) {
          errors.push(`${jobName}: ${result.error}`);
        }
      }

      return errors;
    });
  }
}

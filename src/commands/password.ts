import { commands, Disposable, ExtensionContext, extensions, l10n, ProgressLocation, window } from "vscode";
import Instance from "../Instance";
import IBMi from "../api/IBMi";
import { Password } from "../api/password";
import { getStoredPassword, setStoredPassword } from "../config/passwords";
import { getPassword } from "../extension";
import { CustomUI } from "../webviews/CustomUI";

//Days to wait before checking again a password that never expires, in case the profile gets changed
const NO_EXPIRATION_CHECK_INTERVAL = 24;

const access: {
  attemps: { [extensionId: string]: number },
  enabled: boolean
} = {
  attemps: {},
  enabled: true
}

export function registerPasswordCommands(context: ExtensionContext, instance: Instance): Disposable[] {
  instance.subscribe(context, "connected", "Check password expiration", async () => {
    const nextCheck = instance.getStorage()?.getNextPasswordCheck();
    //Never checked or next check is overdue
    const today = new Date();
    if (!nextCheck || today > nextCheck) {
      const daysLeft = await updateNextPasswordCheck(instance);
      const warningDays = instance.getConnection()?.passwordExpirationWarning ?? IBMi.DEFAULT_PASSWORD_EXPIRATION_WARNING;

      //daysLeft is undefined when the password never expires
      if (daysLeft !== undefined && daysLeft <= warningDays) {
        window.showInformationMessage(l10n.t("Your IBM i password will expire in {0} day(s). Do you want to change it now?", daysLeft), { modal: true }, l10n.t("Change password"))
          .then(change => {
            if (change) {
              commands.executeCommand("code-for-ibmi.changePassword");
            }
          });
      }
    }
  });

  return [
    commands.registerCommand(`code-for-ibmi.getPassword.disable`, () => {
      access.enabled = false;
    }),
    commands.registerCommand(`code-for-ibmi.getPassword`, async (extensionId: string, reason?: string, prompt?:string) => {
      if (access.enabled && extensionId) {
        const extension = extensions.getExtension(extensionId);
        const isValid = (extension && extension.isActive);
        if (isValid) {
          const connection = instance.getConnection();
          const storage = instance.getStorage();
          if (connection && storage) {
            const displayName = extension.packageJSON.displayName || extensionId;

            // Some logic to stop spam from extensions.
            access.attemps[extensionId] = access.attemps[extensionId] || 0;
            if (access.attemps[extensionId] > 1) {
              throw new Error(`Password request denied for extension ${displayName}.`);
            }

            const storedPassword = await getPassword(instance.getConnection()!, prompt || `IBM i password requested by ${displayName}`);

            if (storedPassword) {
              let isAuthed = storage.getExtensionAuthorisation(extension.id) !== undefined;

              if (!isAuthed) {
                const detail = `The ${displayName} extension is requesting access to your password for this connection. ${reason ? `\n\nReason: ${reason}` : `The extension did not provide a reason for password access.`}`;
                let done = false;
                let modal = true;

                while (!done) {
                  const options: string[] = [`Allow`];

                  if (modal) {
                    options.push(`View on Marketplace`);
                  } else {
                    options.push(`Deny`);
                  }

                  const result = await window.showWarningMessage(
                    modal ? `Password Request` : detail,
                    {
                      modal,
                      detail,
                    },
                    ...options
                  );

                  switch (result) {
                    case `Allow`:
                      await storage.grantExtensionAuthorisation(extension.id, displayName);
                      isAuthed = true;
                      done = true;
                      break;

                    case `View on Marketplace`:
                      commands.executeCommand('extension.open', extensionId);
                      modal = false;
                      break;

                    default:
                      done = true;
                      break;
                  }
                }
              }

              if (isAuthed) {
                return storedPassword;
              } else {
                access.attemps[extensionId]++;
              }
            }

          } else {
            throw new Error(`Not connected to an IBM i.`);
          }
        }
      }
    }),
    commands.registerCommand("code-for-ibmi.changePassword", async () => {
      const connection = instance.getConnection();
      if (connection) {
        let currentPassword = "";
        let newPassword = "";
        let done = false;
        let error = "";
        while (!done) {
          const form = new CustomUI().addHeading(l10n.t("Change password for {0} on {1}", connection.currentUser, connection.currentHost));
          if (error) {
            form.addParagraph(`<span style="color: var(--vscode-errorForeground)">${error}</span>`);
          }
          const page = (await form.addPassword("currentPassword", l10n.t("Current password"), '', currentPassword)
            .addPassword("newPassword", l10n.t("New password"), '', newPassword)
            .addPassword("newPasswordConfirm", l10n.t("Confirm new password"), '')
            .addButtons({ id: "apply", label: l10n.t("Change password"), requiresValidation: false })
            .loadPage<{ currentPassword: string, newPassword: string, newPasswordConfirm: string }>(l10n.t("Password change")));

          if (page?.data) {
            const data = page.data;
            currentPassword = data.currentPassword;
            newPassword = data.newPassword;
            if (!currentPassword || !newPassword || !data.newPasswordConfirm) {
              error = l10n.t("Every password field must be filled.")
            }
            else if (data.currentPassword === data.newPassword) {
              error = l10n.t("New password must be different from the current one.")
            }
            else if (data.newPassword !== data.newPasswordConfirm) {
              error = l10n.t("New password field and confirmation field don't match.")
            }
            else {
              try {
                await window.withProgress({ title: l10n.t("Changing password..."), location: ProgressLocation.Notification }, async () => await Password.changePassword(connection, currentPassword, newPassword));
                if (await getStoredPassword(context, connection.currentConnectionName)) {
                  //Only save the new password if one was already stored
                  await setStoredPassword(context, connection.currentConnectionName, newPassword);
                }
                await updateNextPasswordCheck(instance);
                window.showInformationMessage(l10n.t("Password successfully changed for {0} on {1}", connection.currentUser, connection.currentHost));
                done = true;
              }
              catch (e: any) {
                error = l10n.t("Password change failed: {0}", e instanceof Error ? e.message : String(e));
              }
            }
          }
          else {
            done = true;
          }
          page?.panel.dispose();
        }
      } else {
        throw new Error(`Not connected to an IBM i.`);
      }
    })
  ]
}

/**
 * Computes and stores the date of the next password expiration check.
 * @returns the number of days left before the password expires (0 if it expires today) or `undefined` if it never expires.
 */
async function updateNextPasswordCheck(instance: Instance): Promise<number | undefined> {
  const connection = instance.getConnection();
  if (connection) {
    const daysLeft = (await Password.getPasswordExpiration(connection))?.daysLeft;
    const warningDays = connection.passwordExpirationWarning ?? IBMi.DEFAULT_PASSWORD_EXPIRATION_WARNING;

    let whenNextDay;
    if (daysLeft === undefined) {
      whenNextDay = NO_EXPIRATION_CHECK_INTERVAL;
    }
    else if (daysLeft <= warningDays) {
      whenNextDay = 1; // Within warning period: check every day
    }
    else {
      whenNextDay = daysLeft - warningDays; // Check again when we reach the warning period
    }

    //Check from midnight, so the time of the current connection doesn't delay the next check
    const nextCheck = new Date();
    nextCheck.setHours(0, 0, 0, 0);
    nextCheck.setDate(nextCheck.getDate() + whenNextDay);
    await instance.getStorage()?.setNextPasswordCheck(nextCheck.getTime());
    return daysLeft;
  }
}

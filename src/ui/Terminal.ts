
import path from 'path';
import vscode, { commands } from 'vscode';
import IBMi from '../api/IBMi';
import { Tools } from '../api/Tools';
import { instance } from '../instantiate';

const PASE_INIT_FLAG = 'C4IINIT';
const PASE_INIT_TIMEOUT = 5000;

function getOrDefaultToUndefined(value: string) {
  if (value && value !== `default`) {
    return value;
  }
}

export namespace Terminal {
  export enum TerminalType {
    PASE = "PASE",
    _5250 = "5250"
  }

  const typeItems = Object.values(TerminalType).map(entry => {
    return {
      label: entry,
      type: entry
    }
  });

  type TerminalSettings = {
    type: TerminalType
    location: vscode.TerminalLocation
    encoding?: string
    terminal?: string
    name?: string
    connectionString?: string
    currentDirectory?: string
  }

  let terminalCount = 0;

  export const MINIMUM_SCROLLBACK = 10000;

  export async function checkScrollback() {
    if (IBMi.connectionManager.get(`checkTerminalScrollback`) === false) {
      return;
    }

    const terminalConfig = vscode.workspace.getConfiguration(`terminal.integrated`);
    const currentScrollback = terminalConfig.get<number>(`scrollback`);
    if (typeof currentScrollback !== `number` || currentScrollback >= MINIMUM_SCROLLBACK) {
      return;
    }

    const update = vscode.l10n.t(`Update`);
    const dontAskAgain = vscode.l10n.t(`Don't ask again`);

    const choice = await vscode.window.showInformationMessage(
      vscode.l10n.t(`Terminal scrollback is too low`),
      {
        modal: true,
        detail: vscode.l10n.t(
          `VS Code's terminal scrollback is currently {0} lines. Code for IBM i recommends at least {1} lines to prevent spooled files from being truncated. Would you like to update this setting?`,
          currentScrollback,
          MINIMUM_SCROLLBACK
        )
      },
      update,
      dontAskAgain
    );

    if (choice === update) {
      const target = terminalConfig.inspect<number>(`scrollback`)?.workspaceValue !== undefined
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;
      try {
        await terminalConfig.update(`scrollback`, MINIMUM_SCROLLBACK, target);
        vscode.window.showInformationMessage(vscode.l10n.t(`Terminal scrollback updated to {0} lines.`, MINIMUM_SCROLLBACK));
      } catch (error: any) {
        vscode.window.showErrorMessage(vscode.l10n.t(`Failed to update terminal scrollback setting: {0}`, error?.message || String(error)));
      }
    } else if (choice === dontAskAgain) {
      try {
        const ibmiConfig = vscode.workspace.getConfiguration(`code-for-ibmi`);
        if (ibmiConfig.inspect<boolean>(`checkTerminalScrollback`)?.workspaceValue !== undefined) {
          await ibmiConfig.update(`checkTerminalScrollback`, false, vscode.ConfigurationTarget.Workspace);
        } else {
          await IBMi.connectionManager.set(`checkTerminalScrollback`, false);
        }
      } catch (error: any) {
        vscode.window.showErrorMessage(vscode.l10n.t(`Failed to disable the terminal scrollback check: {0}`, error?.message || String(error)));
      }
    }
  }

  function setHalted(state: boolean) {
    commands.executeCommand(`setContext`, `code-for-ibmi:term5250Halted`, state);
  }

  const BACKSPACE = 127;
  const RESET = 18;
  const ATTENTION = 1;
  const TAB = 9;

  export function registerTerminalCommands(context: vscode.ExtensionContext) {
    return [
      vscode.commands.registerCommand(`code-for-ibmi.launchTerminalPicker`, () => {
        return selectAndOpen(context);
      }),

      vscode.commands.registerCommand(`code-for-ibmi.openTerminalHere`, async (ifsNode) => {
        const content = instance.getConnection()?.getContent();
        if (content) {
          const ifsPath = (await content.isDirectory(ifsNode.path)) ? ifsNode.path : path.dirname(ifsNode.path);
          await selectAndOpen(context, { openType: TerminalType.PASE, currentDirectory: ifsPath });
        }
      }),

      vscode.commands.registerCommand(`code-for-ibmi.term5250.resetPosition`, () => {
        const term = vscode.window.activeTerminal;
        if (term) {
          term.sendText(Buffer.from([RESET, TAB]).toString(), false);
          setHalted(false);
        }
      })
    ];
  }

  async function selectAndOpen(context: vscode.ExtensionContext, options?: { openType?: TerminalType, currentDirectory?: string }) {
    const connection = instance.getConnection();
    if (connection) {
      const configuration = connection.getConfig();
      const type = options?.openType || (await vscode.window.showQuickPick(typeItems, {
        placeHolder: `Select a terminal type`
      }))?.type;

      if (type) {
        const terminalSettings: TerminalSettings = {
          type,
          location: IBMi.connectionManager.get<boolean>(`terminals.${type.toLowerCase()}.openInEditorArea`) ? vscode.TerminalLocation.Editor : vscode.TerminalLocation.Panel,
          connectionString: configuration.connectringStringFor5250,
          currentDirectory: options?.currentDirectory
        };

        if (terminalSettings.type === TerminalType._5250) {
          if (!connection.remoteFeatures.tn5250) {
            vscode.window.showErrorMessage(`5250 terminal is not supported. Please install tn5250 via yum on the remote system.`);
            return;
          }

          terminalSettings.encoding = getOrDefaultToUndefined(configuration.encodingFor5250);
          terminalSettings.terminal = getOrDefaultToUndefined(configuration.terminalFor5250);

          if (configuration.setDeviceNameFor5250) {
            terminalSettings.name = await vscode.window.showInputBox({
              prompt: `Enter a device name for the terminal.`,
              value: ``,
              placeHolder: `Blank for default.`
            }) || undefined;
          }

          // This makes it so the function keys continue to work in the terminal instead of sending them as VS Code commands
          vscode.workspace.getConfiguration().update(`terminal.integrated.sendKeybindingsToShell`, true, true);
        }

        return createTerminal(context, connection, terminalSettings);
      }
    }
  }

  const HALTED = ` II`;

  async function createTerminal(context: vscode.ExtensionContext, connection: IBMi, terminalSettings: TerminalSettings) {
    let ready = terminalSettings.type === TerminalType._5250;
    const writeEmitter = new vscode.EventEmitter<string>();
    const channel = await connection.client!.requestShell({ term: "xterm" });
    let pending = ``;
    let initTimeout: NodeJS.Timeout | undefined;
    const setReady = (output: string) => {
      ready = true;
      clearTimeout(initTimeout);
      pending = ``;
      writeEmitter.fire(output);
    };
    channel.on(`data`, (data: Buffer) => {
      const dataString = data.toString();
      if (ready) {
        if (dataString.includes(HALTED)) {
          setHalted(true);
        }
        writeEmitter.fire(dataString);
      } else {
        pending += dataString;
        const flagIndex = pending.indexOf(PASE_INIT_FLAG);
        if (flagIndex >= 0) {
          // trimStart: remove any \r\n following the flag
          setReady(pending.substring(flagIndex + PASE_INIT_FLAG.length).trimStart());
        }
      }
    });

    let emulatorTerminal: vscode.Terminal | undefined;
    await new Promise((resolve) => {
      emulatorTerminal = vscode.window.createTerminal({
        name: `IBM i ${terminalSettings.type}: ${connection.getConfig().name}`,
        location: terminalSettings.location,
        pty: {
          onDidWrite: writeEmitter.event,
          open: resolve,
          close: () => {
            channel.close();
          },
          handleInput: (data: string) => {
            if (terminalSettings.type === TerminalType._5250) {
              const buffer = Buffer.from(data);

              switch (buffer[0]) {
                case BACKSPACE: //Backspace
                  //Move back one, space, move back again - deletes a character
                  channel.stdin.write(Buffer.from([
                    27, 79, 68, //Move back one
                    27, 91, 51, 126 //Delete character
                  ]));
                  break;

                default:
                  if (buffer[0] === RESET || buffer[0] === ATTENTION) {
                    setHalted(false);
                  }

                  channel.stdin.write(data);
                  break;
              }
            } else {
              channel.stdin.write(data);
            }
          },
          setDimensions: (dim: vscode.TerminalDimensions) => {
            channel.setWindow(dim.rows, dim.columns, 500, 500);
          }
        },
      });
    })

    if (emulatorTerminal) {
      emulatorTerminal!.show(false);
      channel.on(`close`, () => {
        clearTimeout(initTimeout);
        channel.destroy();
        writeEmitter.dispose();
      });
      channel.on(`exit`, (code: number, signal: any, coreDump: boolean, desc: string) => {
        writeEmitter.fire(`----------\r\n`);
        if (code === 0) {
          writeEmitter.fire(`Completed successfully.\r\n`);
        }
        else if (code) {
          writeEmitter.fire(`Exited with error code ${code}.\r\n`);
        }
        else {
          writeEmitter.fire(`Exited with signal ${signal}.\r\n`);
        }
      });
      channel.on(`error`, (err: Error) => {
        vscode.window.showErrorMessage(`Connection error: ${err.message}`);
        emulatorTerminal!.dispose();
        channel.destroy();
      });

      if (terminalSettings.type === TerminalType._5250) {
        channel.write([
          `/QOpenSys/pkgs/bin/tn5250`,
          terminalSettings.encoding ? `map=${terminalSettings.encoding}` : ``,
          terminalSettings.terminal ? `env.TERM=${terminalSettings.terminal}` : ``,
          terminalSettings.name ? `env.DEVNAME=${terminalSettings.name}` : ``,
          terminalSettings.connectionString || `+uninhibited localhost`,
          `\n`
        ].join(` `));
      } else {
        const initialCommands = [`echo "C4I""INIT"`];
        if (terminalSettings.currentDirectory) {
          initialCommands.push(`cd ${Tools.escapePath(terminalSettings.currentDirectory)}`);
        }
        initialCommands.push(`echo -e "\\0033[0;32mTerminal started, thanks for using \\0033[0;34mCode for IBM i. \\0033[0;32mCurrent directory is \\0033[0;34m"$(pwd)"\\0033[0m."`);
        channel.write(`${initialCommands.join('; ')}\n`);
        // Display something on the terminal anyway
        initTimeout = setTimeout(() => setReady(pending), PASE_INIT_TIMEOUT);
      }

      instance.subscribe(
        context,
        'disconnected',
        `Dispose Terminal ${terminalCount++}`,
        () => emulatorTerminal!.dispose(),
        true);

      return emulatorTerminal;
    }
  }
}
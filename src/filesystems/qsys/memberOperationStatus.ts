import vscode from "vscode";

type MemberAction = "load" | "save";

interface MemberOperation {
  action: MemberAction;
  path: string;
  name: string;
  startedAt: number;
}

/** Report actual provider reads/writes, rather than editor dirty or cached-tab state. */
export class MemberOperationStatus implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(`code-for-ibmi.memberOperations`, vscode.StatusBarAlignment.Left, 10);
  private readonly active = new Map<symbol, MemberOperation>();
  private hideTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private enabled = true;

  constructor() {
    this.item.name = vscode.l10n.t(`IBM i member operations`);
  }

  setEnabled(enabled: boolean) {
    if (this.disposed || this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      this.clearTimer();
      this.active.clear();
      this.item.hide();
    }
  }

  async run<T>(action: MemberAction, uri: vscode.Uri, operation: () => Promise<T>): Promise<T> {
    if (this.disposed || !this.enabled) return operation();

    const token = Symbol();
    this.clearTimer();
    this.active.set(token, {
      action,
      path: uri.path,
      name: uri.path.split(`/`).at(-1) || uri.path,
      startedAt: Date.now(),
    });
    this.showActive();

    try {
      const result = await operation();
      this.finish(token, false);
      return result;
    } catch (error) {
      this.finish(token, true);
      throw error;
    }
  }

  private showActive() {
    const operations = [...this.active.values()];
    // Keep a pending save visible even if another member starts loading.
    const current = operations.find(operation => operation.action === `save`) || operations[0];
    let text = current.action === `save`
      ? vscode.l10n.t(`IBM i: Saving {0}`, current.name)
      : vscode.l10n.t(`IBM i: Loading {0}`, current.name);
    if (operations.length > 1) text = vscode.l10n.t(`{0} ({1} active)`, text, operations.length);

    this.item.text = `$(sync~spin) ${text}`;
    this.item.tooltip = operations.map(operation => operation.action === `save`
      ? vscode.l10n.t(`Saving member {0} to IBM i`, operation.path)
      : vscode.l10n.t(`Loading member {0} from IBM i`, operation.path)).join(`\n`);
    this.item.show();
  }

  private finish(token: symbol, failed: boolean) {
    const operation = this.active.get(token);
    this.active.delete(token);
    if (this.disposed || !operation) return;

    if (this.active.size) {
      this.showActive();
      return;
    }

    if (failed) {
      this.item.text = `$(error) ${operation.action === `save`
        ? vscode.l10n.t(`IBM i: Save failed — {0}`, operation.name)
        : vscode.l10n.t(`IBM i: Load failed — {0}`, operation.name)}`;
      this.item.tooltip = vscode.l10n.t(`Member operation failed for {0}. See the error notification or Code for IBM i output for details.`, operation.path);
    } else {
      this.item.text = `$(check) ${operation.action === `save`
        ? vscode.l10n.t(`IBM i: Saved {0}`, operation.name)
        : vscode.l10n.t(`IBM i: Loaded {0}`, operation.name)}`;
      this.item.tooltip = operation.action === `save`
        ? vscode.l10n.t(`Last member save to IBM i completed: {0} ({1} ms)`, operation.path, Date.now() - operation.startedAt)
        : vscode.l10n.t(`Last member load from IBM i completed: {0} ({1} ms)`, operation.path, Date.now() - operation.startedAt);
      this.hideTimer = setTimeout(() => {
        this.hideTimer = undefined;
        this.item.hide();
      }, 4000);
    }
    this.item.show();
  }

  private clearTimer() {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = undefined;
  }

  dispose() {
    this.disposed = true;
    this.clearTimer();
    this.active.clear();
    this.item.dispose();
  }
}

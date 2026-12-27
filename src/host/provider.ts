import * as vscode from 'vscode';
import { DEFAULT_PREFERENCES, type LengthUnit, type ModelFormat, type PageConfig, type Preferences, type ToHost, type ToPage, type ViewerCommand } from '../protocol';

/** Prefix of commands, settings and editor types. */
const ID = 'easy3dViewer';
const PREFERENCES_KEY = 'preferences';

export interface OpenViewer {
  uri: vscode.Uri;
  document: vscode.CustomDocument;
  panel: vscode.WebviewPanel;
  post(message: ToPage): void;
  /** Sends the file to the page, after any earlier load has finished. */
  load(reload: boolean): Promise<void>;
  status: { text: string; tooltip: string };
}

/** Registers one editor per file format, and the commands they share. */
export function registerViewers(context: vscode.ExtensionContext, providers: ViewerProvider[]): void {
  const command = (name: string, run: (...args: never[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(`${ID}.${name}`, run));
  const active = () => providers.map((p) => p.active).find((v) => v);

  for (const provider of providers) {
    context.subscriptions.push(
      provider,
      vscode.window.registerCustomEditorProvider(provider.viewType, provider, {
        supportsMultipleEditorsPerDocument: true,
        // Switching back to a tab is instant and keeps the view as it was.
        webviewOptions: { retainContextWhenHidden: true },
      }),
    );
  }
  const everyFormat: ViewerCommand[] = ['fit', 'saveImage', 'copyImage', 'measure', 'section', 'togglePanel'];
  for (const name of everyFormat) command(name, () => active()?.post({ type: 'command', command: name }));
  const only3mf: ViewerCommand[] = ['exportStl', 'move', 'arrange'];
  for (const name of only3mf) command(name, () => providers.find((p) => p.format === '3mf')?.active?.post({ type: 'command', command: name }));

  command('open', async (target?: vscode.Uri, all?: vscode.Uri[]) => {
    let files = all?.length ? all : target ? [target] : [];
    if (!files.length) files = (await vscode.window.showOpenDialog({ canSelectMany: true, filters: { '3D models': providers.map((p) => p.format) } })) ?? [];
    for (const uri of files) {
      const provider = providers.find((p) => uri.path.toLowerCase().endsWith(`.${p.format}`));
      if (provider) await vscode.commands.executeCommand('vscode.openWith', uri, provider.viewType, { preview: files.length === 1 });
    }
  });
  command('openExternally', (target?: vscode.Uri) => {
    const uri = target ?? active()?.uri;
    if (uri) return openExternally(uri);
  });
}

async function openExternally(uri: vscode.Uri): Promise<void> {
  if (uri.scheme !== 'file' || vscode.env.uiKind === vscode.UIKind.Web || vscode.env.remoteName) {
    void vscode.window.showInformationMessage('Only files on this computer can be opened in another app.');
    return;
  }
  if (!(await vscode.env.openExternal(uri))) await vscode.commands.executeCommand('revealFileInOS', uri);
}

/**
 * Files arrive as a Node Buffer, which the webview channel would turn into JSON.
 * Only a plain Uint8Array that owns its memory is passed on as binary data.
 */
function plainBytes(bytes: Uint8Array): Uint8Array {
  const whole = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
  return whole ? new Uint8Array(bytes.buffer) : new Uint8Array(bytes);
}

export class ViewerProvider implements vscode.CustomReadonlyEditorProvider, vscode.Disposable {
  protected readonly viewers = new Set<OpenViewer>();
  readonly viewType: string;
  private readonly statusItem: vscode.StatusBarItem;

  constructor(
    protected readonly context: vscode.ExtensionContext,
    readonly format: ModelFormat,
  ) {
    this.viewType = `${ID}.${format}`;
    this.statusItem = vscode.window.createStatusBarItem(`${ID}.${format}.size`, vscode.StatusBarAlignment.Right, 100);
    this.statusItem.name = `${format.toUpperCase()} model size`;
    this.statusItem.command = `${ID}.togglePanel`;
  }

  dispose(): void {
    this.statusItem.dispose();
  }

  get active(): OpenViewer | undefined {
    return [...this.viewers].find((v) => v.panel.active);
  }

  openCustomDocument(uri: vscode.Uri, _open?: vscode.CustomDocumentOpenContext): vscode.CustomDocument | Promise<vscode.CustomDocument> {
    return { uri, dispose: () => {} };
  }

  /** For formats that can be edited. */
  protected canEdit(_uri: vscode.Uri): boolean {
    return false;
  }
  protected received(_viewer: OpenViewer, _message: ToHost): void {}
  /** Says whether a file that changed on disk should be loaded again. */
  protected async shouldReload(_viewer: OpenViewer): Promise<boolean> {
    return true;
  }

  resolveCustomEditor(document: vscode.CustomDocument, panel: vscode.WebviewPanel): void {
    const { uri } = document;
    const dist = vscode.Uri.joinPath(this.context.extensionUri, 'dist');
    panel.webview.options = { enableScripts: true, localResourceRoots: [dist] };

    let queue = Promise.resolve();
    const viewer: OpenViewer = { uri, document, panel, post: (m) => void panel.webview.postMessage(m), load: (reload) => (queue = queue.then(() => (this.viewers.has(viewer) ? this.send(viewer, reload) : undefined))), status: { text: '', tooltip: '' } };
    this.viewers.add(viewer);


    const disposables: vscode.Disposable[] = [
      panel.webview.onDidReceiveMessage((message: ToHost) => {
        switch (message.type) {
          case 'ready':
          case 'retry':
            void viewer.load(false);
            break;
          case 'preferences':
            void this.context.globalState.update(PREFERENCES_KEY, message.preferences);
            break;
          case 'status':
            viewer.status = message;
            this.updateStatus();
            break;
          case 'camera':
            this.syncCompared(viewer, message);
            break;
          case 'save':
            void this.save(uri, message.kind, message.bytes);
            break;
          case 'openExternally':
            void openExternally(uri);
            break;
          default:
            this.received(viewer, message);
        }
      }),
      panel.onDidChangeViewState(() => this.updateStatus()),
      ...this.watch(uri, () => void this.shouldReload(viewer).then((yes) => (yes ? viewer.load(true) : undefined)), () => viewer.post({ type: 'deleted' })),
    ];
    panel.onDidDispose(() => {
      this.viewers.delete(viewer);
      for (const d of disposables) d.dispose();
      this.updateStatus();
    });

    panel.webview.html = this.html(panel.webview, dist, uri);
    this.updateStatus();
  }

  private async send(viewer: OpenViewer, reload: boolean): Promise<void> {
    try {
      const { size } = await vscode.workspace.fs.stat(viewer.uri);
      viewer.post({ type: 'reading', size });
      const bytes = await vscode.workspace.fs.readFile(viewer.uri);
      viewer.post({ type: 'load', bytes: plainBytes(bytes), reload });
    } catch (e) {
      const missing = e instanceof vscode.FileSystemError && e.code === 'FileNotFound';
      viewer.post({
        type: 'failed',
        message: missing ? 'This file does not exist' : 'This file could not be opened',
        hint: missing ? 'It may have been moved, renamed or deleted.' : e instanceof Error ? e.message : String(e),
      });
    }
  }

  /** Reports a change once writing has paused, because exporters write large files in many steps. */
  private watch(uri: vscode.Uri, changed: () => void, deleted: () => void): vscode.Disposable[] {
    // Old versions from source control never change.
    if (vscode.workspace.fs.isWritableFileSystem(uri.scheme) !== true) return [];
    // Watching the folder avoids treating brackets in the file name as a pattern.
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.joinPath(uri, '..'), '*'));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (run: () => void) => (touched: vscode.Uri) => {
      if (touched.path !== uri.path) return;
      clearTimeout(timer);
      timer = setTimeout(run, 400);
    };
    return [watcher, watcher.onDidChange(settle(changed)), watcher.onDidCreate(settle(changed)), watcher.onDidDelete(settle(deleted)), { dispose: () => clearTimeout(timer) }];
  }

  /** Two versions of one file next to each other, as in a source control diff, turn together. */
  private syncCompared(from: OpenViewer, message: Extract<ToHost, { type: 'camera' }>): void {
    for (const other of this.viewers) {
      if (other !== from && other.panel.visible && other.uri.path === from.uri.path && other.uri.toString() !== from.uri.toString()) {
        other.post(message);
      }
    }
  }

  private updateStatus(): void {
    const status = this.active?.status;
    if (status?.text) {
      this.statusItem.text = `$(symbol-ruler) ${status.text}`;
      this.statusItem.tooltip = status.tooltip;
      this.statusItem.show();
    } else this.statusItem.hide();
  }

  private async save(source: vscode.Uri, kind: 'png' | 'stl', bytes: Uint8Array): Promise<void> {
    const name = source.path.split('/').pop()!.replace(/\.[^.]*$/, '');
    // A file from source control has no folder to save next to.
    const folder = vscode.workspace.fs.isWritableFileSystem(source.scheme) ? vscode.Uri.joinPath(source, '..') : vscode.workspace.workspaceFolders?.[0]?.uri;
    const target = await vscode.window.showSaveDialog({
      defaultUri: folder && vscode.Uri.joinPath(folder, `${name}.${kind}`),
      filters: kind === 'png' ? { 'PNG picture': ['png'] } : { 'STL model': ['stl'] },
    });
    if (!target) return;
    try {
      await vscode.workspace.fs.writeFile(target, bytes);
    } catch (e) {
      void vscode.window.showErrorMessage(`The file could not be saved: ${e instanceof Error ? e.message : e}`);
      return;
    }
    const saved = target.path.split('/').pop();
    if ((await vscode.window.showInformationMessage(`Saved ${saved}`, 'Open')) === 'Open') await vscode.commands.executeCommand('vscode.open', target);
  }

  private html(webview: vscode.Webview, dist: vscode.Uri, uri: vscode.Uri): string {
    const settings = vscode.workspace.getConfiguration(ID, uri);
    const config: PageConfig = {
      format: this.format,
      preferences: { ...DEFAULT_PREFERENCES, ...this.context.globalState.get<Partial<Preferences>>(PREFERENCES_KEY) },
      upAxis: settings.get<string>('upAxis') === 'Y' ? 'y' : 'z',
      fileUnit: settings.get<LengthUnit>('fileUnit') ?? 'mm',
      fileName: uri.path.split('/').pop() ?? '',
      canEdit: this.canEdit(uri),
      canOpenExternally: uri.scheme === 'file' && vscode.env.uiKind === vscode.UIKind.Desktop && !vscode.env.remoteName,
    };
    const asset = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(dist, file)).toString();
    const attribute = JSON.stringify(config).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    // 'unsafe-inline' is for style attributes only. Scripts load from the extension and nowhere else.
    const csp = `default-src 'none'; script-src ${webview.cspSource}; worker-src blob:; style-src ${webview.cspSource} 'unsafe-inline'; img-src blob:`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${asset('viewer.css')}">
</head>
<body><div id="app" data-config="${attribute}"></div><script src="${asset('viewer.js')}"></script></body>
</html>`;
  }
}

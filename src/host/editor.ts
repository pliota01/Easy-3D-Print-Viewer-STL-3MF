import * as vscode from 'vscode';
import { moveItems, PlacementChanged, sameMatrix, samePlacement, type Matrix, type Placement } from '../package/placement';
import type { Move, ToHost } from '../protocol';
import { type OpenViewer, ViewerProvider } from './provider';

/** A 3MF file together with the moves that are not saved yet. The model itself lives in the page. */
class LayoutDocument implements vscode.CustomDocument {
  /** Where the file on disk puts its objects. Known once a page has read it. */
  placement?: Placement;
  /** Positions that differ from the file, by item. */
  readonly moves = new Map<number, Matrix>();
  /** Another program wrote the file while there were unsaved moves. */
  outdated = false;
  /** Identifies the version written by our own last save. */
  stamp = '';

  constructor(readonly uri: vscode.Uri) {}

  dispose(): void {}

  set(item: number, matrix: Matrix): void {
    const stored = this.placement?.items[item];
    if (!stored) return;
    if (sameMatrix(stored.matrix, matrix)) this.moves.delete(item);
    else this.moves.set(item, matrix);
  }

  get matrices(): Matrix[] {
    return this.placement?.items.map((stored, i) => this.moves.get(i) ?? stored.matrix) ?? [];
  }
}

interface Backup {
  placement: Placement;
  moves: [number, Matrix][];
}

/** Adds moving objects to the viewer, with VS Code's own undo, save, revert and crash recovery. */
export class LayoutEditorProvider extends ViewerProvider implements vscode.CustomEditorProvider<LayoutDocument> {
  private readonly edited = new vscode.EventEmitter<vscode.CustomDocumentEditEvent<LayoutDocument>>();
  readonly onDidChangeCustomDocument = this.edited.event;

  override dispose(): void {
    super.dispose();
    this.edited.dispose();
  }

  override async openCustomDocument(uri: vscode.Uri, open?: vscode.CustomDocumentOpenContext): Promise<LayoutDocument> {
    const document = new LayoutDocument(uri);
    if (open?.backupId) {
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.parse(open.backupId, true));
      const backup = JSON.parse(new TextDecoder().decode(bytes)) as Backup;
      document.placement = backup.placement;
      for (const [item, matrix] of backup.moves) document.set(item, matrix);
    }
    return document;
  }

  protected override canEdit(uri: vscode.Uri): boolean {
    return vscode.workspace.fs.isWritableFileSystem(uri.scheme) === true;
  }

  private viewersOf(document: LayoutDocument): OpenViewer[] {
    return [...this.viewers].filter((v) => v.document === document);
  }

  private show(document: LayoutDocument, viewers = this.viewersOf(document)): void {
    const matrices = document.matrices;
    for (const v of viewers) v.post({ type: 'layout', matrices, dirty: document.moves.size > 0 });
  }

  protected override received(viewer: OpenViewer, message: ToHost): void {
    const document = viewer.document as LayoutDocument;
    switch (message.type) {
      case 'placement':
        this.placementRead(document, viewer, message.placement);
        break;
      case 'edit':
        this.edit(document, viewer, message.label, message.moves);
        break;
      case 'run':
        void vscode.commands.executeCommand({ undo: 'undo', redo: 'redo', save: 'workbench.action.files.save', saveAs: 'workbench.action.files.saveAs' }[message.command]);
        break;
    }
  }

  /** A page has read the file. Moves that were not saved are put back on top of it. */
  private placementRead(document: LayoutDocument, viewer: OpenViewer, placement: Placement): void {
    if (!document.moves.size) {
      document.placement = placement;
      document.outdated = false;
    } else if (samePlacement(document.placement!, placement)) this.show(document, [viewer]);
    else {
      document.moves.clear();
      document.placement = placement;
      document.outdated = false;
      this.show(document);
      void vscode.window.showWarningMessage(`${nameOf(document.uri)} was changed by another program, so moves that were not saved could not be kept.`);
    }
  }

  private edit(document: LayoutDocument, viewer: OpenViewer, label: string, moves: Move[]): void {
    const { placement } = document;
    if (!placement) return;
    for (const m of moves) document.set(m.item, m.after);
    this.show(document, this.viewersOf(document).filter((v) => v !== viewer));
    const go = (side: 'before' | 'after') => () => {
      // The file may have been loaded again since, with other objects in it.
      const now = document.placement!.items;
      if (moves.some((m) => now[m.item]?.objectId !== placement.items[m.item].objectId)) {
        void vscode.window.showInformationMessage('This step belongs to an earlier version of the file, so it was skipped.');
        return;
      }
      for (const m of moves) document.set(m.item, m[side]);
      this.show(document);
    };
    this.edited.fire({ document, label, undo: go('before'), redo: go('after') });
  }

  // ------------------------------------------------------------ files

  protected override async shouldReload(viewer: OpenViewer): Promise<boolean> {
    const document = viewer.document as LayoutDocument;
    if ((await stampOf(document.uri)) === document.stamp) return false; // our own save
    if (!document.moves.size) return true;
    document.outdated = true;
    viewer.post({ type: 'conflict' });
    return false;
  }

  private async write(document: LayoutDocument, target: vscode.Uri, token: vscode.CancellationToken): Promise<void> {
    let bytes = await vscode.workspace.fs.readFile(document.uri);
    if (document.moves.size) {
      try {
        bytes = await moveItems(bytes, document.placement!, document.moves);
      } catch (e) {
        if (!(e instanceof PlacementChanged)) throw e;
        throw new Error('Nothing was saved, because another program changed this file and its objects no longer match. "File: Revert File" loads the new version.');
      }
    }
    if (token.isCancellationRequested) throw new vscode.CancellationError();
    await vscode.workspace.fs.writeFile(target, bytes);
  }

  async saveCustomDocument(document: LayoutDocument, token: vscode.CancellationToken): Promise<void> {
    if (!document.moves.size) return;
    const saved = new Map(document.moves);
    await this.write(document, document.uri, token);
    document.stamp = await stampOf(document.uri);
    // Anything moved while the file was being written stays unsaved.
    const wanted = document.matrices;
    document.placement = { ...document.placement!, items: document.placement!.items.map((item, i) => ({ ...item, matrix: saved.get(i) ?? item.matrix })) };
    wanted.forEach((matrix, i) => document.set(i, matrix));
    for (const v of this.viewersOf(document)) {
      v.post({ type: 'saved' });
      if (document.outdated) void v.load(true);
    }
    document.outdated = false;
  }

  async saveCustomDocumentAs(document: LayoutDocument, target: vscode.Uri, token: vscode.CancellationToken): Promise<void> {
    await this.write(document, target, token);
  }

  async revertCustomDocument(document: LayoutDocument): Promise<void> {
    document.moves.clear();
    if (document.outdated) await Promise.all(this.viewersOf(document).map((v) => v.load(true)));
    else this.show(document);
  }

  async backupCustomDocument(document: LayoutDocument, context: vscode.CustomDocumentBackupContext): Promise<vscode.CustomDocumentBackup> {
    const backup: Backup = { placement: document.placement!, moves: [...document.moves] };
    await vscode.workspace.fs.writeFile(context.destination, new TextEncoder().encode(JSON.stringify(backup)));
    return { id: context.destination.toString(), delete: () => void vscode.workspace.fs.delete(context.destination).then(undefined, () => {}) };
  }
}

const nameOf = (uri: vscode.Uri) => uri.path.split('/').pop() ?? '';

async function stampOf(uri: vscode.Uri): Promise<string> {
  try {
    const { mtime, size } = await vscode.workspace.fs.stat(uri);
    return `${mtime}:${size}`;
  } catch {
    return 'missing';
  }
}

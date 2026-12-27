import type { ExtensionContext } from 'vscode';
import { LayoutEditorProvider } from './host/editor';
import { registerViewers, ViewerProvider } from './host/provider';

export function activate(context: ExtensionContext): void {
  registerViewers(context, [new ViewerProvider(context, 'stl'), new LayoutEditorProvider(context, '3mf')]);
}

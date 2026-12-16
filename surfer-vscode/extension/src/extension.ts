import * as vscode from 'vscode'
import { SurferWaveformViewerEditorProvider } from './surferWaveformViewer'
import { ChiselIntegration } from './chisel/controller'

/** The returned object is the extension API; it exposes the Chisel debug
 *  integration for integration tests. */
export function activate(context: vscode.ExtensionContext) {
  console.log('Surfer has been activated!')
  const chisel = new ChiselIntegration()
  context.subscriptions.push(chisel)
  context.subscriptions.push(SurferWaveformViewerEditorProvider.register(context, chisel))
  return { chisel }
}

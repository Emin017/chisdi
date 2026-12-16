import * as vscode from 'vscode'
import * as fs from 'fs/promises'
import * as path from 'path'
import { spawn } from 'child_process'
import { HglddIndex, SourceHit, waveformPath } from './hgldd/index'
import { loadHgldd } from './hgldd/load'
import { HglddModule, SourceRange } from './hgldd/types'
import { BridgeCommand, wcpBridgeScript } from './bridgeScript'
import { ConnectivityProvider, HierarchyConnectivity } from './connectivity/hierarchy'
import { DriverQuery, VerilogLspClient, VerilogSources } from './connectivity/verilogLsp'
import { ActiveDriver, DriverResult, DriverStep, ValueSource } from './connectivity/activeDriver'
import { SourceResolver } from './sourceResolver'
import { Candidate, LineSignals, SourceLocator } from './sourceLocations'
import { FirrtlLspClient } from './firrtl/firrtlLsp'
import { BundleGrouper, GroupInfo, Placement, bundleTitle } from './grouping'
import { BundleNode, bundleOf, bundleSignals, moduleContents } from './hgldd/bundles'
import { ScalaSources } from './scalaBundles'
import { SessionHost, WaveSession } from './session'
import { CallbackTransport } from './wcp/transport'
import { TcpWcpListener } from './wcp/tcp'
import { WcpEvent } from './wcp/protocol'

const CONFIG = 'surfer.chisel'

/** Without circt-verilog-lsp-server: nothing is known about the Verilog. */
const NO_CONNECTIVITY: ConnectivityProvider = { drivers: async () => [], loads: async () => [] }
const NO_VERILOG_SOURCES: VerilogSources = {
  symbols: async () => undefined,
  uses: async () => [],
  signalsAt: async () => [],
}

/** Handle returned to the waveform editor for one webview. */
export interface WebviewAttachment {
  /** Returns true when the message was a bridge message and is consumed. */
  onMessage(message: { command?: string; [k: string]: unknown }): boolean
}

/** Chisel source <-> waveform navigation on top of HGLDD debug info.
 *
 *  Inert unless `surfer.chisel.hglddPaths` is set: no bridge script is
 *  injected and the waveform viewer behaves exactly as without it. */
export class ChiselIntegration implements vscode.Disposable, SessionHost {
  private readonly output = vscode.window.createOutputChannel('Surfer Chisel Debug')
  private readonly disposables: vscode.Disposable[] = [this.output]
  private readonly sessions = new Set<WaveSession>()
  private activeSession?: WaveSession
  private indexPromise?: Promise<HglddIndex | undefined>
  /** The language servers for the current debug info. */
  private servers?: {
    index: HglddIndex
    verilog: Promise<VerilogLspClient | undefined>
    firrtl: Promise<FirrtlLspClient | undefined>
  }
  private connectivity?: { client: VerilogLspClient; provider: ConnectivityProvider }
  /** Driver queries of the current server, whose replies it caches. */
  private driverQuery?: { client: VerilogLspClient; query: DriverQuery }
  /** The last "Show driver" result, for tests and diagnostics. */
  lastShowDriver?: DriverResult
  private resolver?: SourceResolver
  private locator?: { index: HglddIndex; locator: Promise<SourceLocator> }
  private scala?: { index: HglddIndex; sources: Promise<ScalaSources> }
  private watchers: vscode.Disposable[] = []
  private reloadTimer?: ReturnType<typeof setTimeout>

  constructor() {
    this.disposables.push(
      vscode.commands.registerCommand('surfer.chisel.reloadDebugInfo', () => this.reload(true)),
      vscode.commands.registerCommand('surfer.chisel.addSignalAtCursor', () => this.addSignalAtCursor()),
      vscode.commands.registerCommand('surfer.chisel.groupByBundle', () => this.groupByBundle()),
      vscode.commands.registerCommand('surfer.chisel.openInNativeSurfer', (uri?: vscode.Uri) => this.openInNativeSurfer(uri)),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(CONFIG)) {
          this.reload(false)
        }
      })
    )
    this.watchDebugInfo()
    this.updateContext()
  }

  get enabled(): boolean {
    return this.hglddDirs().length > 0
  }

  /** Script for the `/*SURFER_SETUP_HOOKS*\/` slot, or '' when disabled. */
  bridgeScript(surferJsUri: string): string {
    return this.enabled ? wcpBridgeScript(surferJsUri) : ''
  }

  attachWebview(panel: vscode.WebviewPanel, label: string): WebviewAttachment {
    let transport: CallbackTransport | undefined
    let session: WaveSession | undefined
    let reportedError = false
    const reset = () => {
      transport?.close()
      transport = undefined
      session = undefined
    }
    panel.onDidChangeViewState(() => {
      if (panel.active && session && !session.isClosed) {
        this.activeSession = session
      }
    })
    panel.onDidDispose(reset)

    return {
      onMessage: (message) => {
        switch (message.command) {
          case 'loaded':
            // The page (and Surfer with it) was (re)started; any previous
            // WCP channel is gone.  Let the editor handle the message too.
            reset()
            return false
          case BridgeCommand.Ready: {
            reset()
            const t = new CallbackTransport((json) => {
              void panel.webview.postMessage({ command: BridgeCommand.ToSurfer, message: json })
            })
            transport = t
            session = this.addSession(new WaveSession(label, t, this))
            return true
          }
          case BridgeCommand.FromSurfer:
            if (typeof message.message === 'string') {
              transport?.deliver(message.message)
            }
            return true
          case BridgeCommand.Closed:
            reset()
            return true
          case BridgeCommand.Error:
            this.log(`[${label}] WCP bridge error: ${message.error}`)
            if (!reportedError) {
              reportedError = true
              void vscode.window.showWarningMessage(`Surfer Chisel debug: WCP bridge failed: ${message.error}`)
            }
            return true
          default:
            return false
        }
      },
    }
  }

  log(msg: string): void {
    this.output.appendLine(msg)
  }

  onEvent(session: WaveSession, e: WcpEvent): void {
    this.activeSession = session
    if (e.event === 'goto_declaration') {
      this.gotoDeclaration(session, e.variable).catch((err) => this.fail(`Go to declaration of ${e.variable}`, err))
    } else if (e.event === 'add_drivers' || e.event === 'add_loads') {
      const dir = e.event === 'add_drivers' ? 'drivers' : 'loads'
      this.addConnected(session, e.variable, dir).catch((err) => this.fail(`Add ${dir} of ${e.variable}`, err))
    } else if (e.event === 'goto_group_declaration') {
      this.gotoGroupDeclaration(session, e.id, e.name).catch((err) => this.fail(`Go to declaration of ${e.name}`, err))
    } else if (e.event === 'show_connections') {
      this.showConnections(session, e.id, e.variable).catch((err) => this.fail('Show connections', err))
    } else if (e.event === 'show_driver') {
      this.showDriver(session, e.variable, BigInt(Math.trunc(e.timestamp))).catch((err) => this.fail(`Show driver of ${e.variable}`, err))
    } else if (e.event === 'scope_selected') {
      this.sendVariableGroups(session, e.scope).catch((err) => this.fail(`Bundles of ${e.scope}`, err))
    } else if (e.event === 'add_variable_group') {
      this.addVariableGroup(session, e.scope, e.group).catch((err) => this.fail(`Add ${e.group}`, err))
    } else if (e.event === 'waveforms_loaded') {
      this.log(`[${session.label}] waveforms loaded: ${e.source}`)
      session.groupScopes.clear()
    }
  }

  onClosed(session: WaveSession): void {
    this.sessions.delete(session)
    if (this.activeSession === session) {
      this.activeSession = [...this.sessions].pop()
    }
    this.log(`[${session.label}] WCP connection closed`)
  }

  dispose(): void {
    clearTimeout(this.reloadTimer)
    this.dropServers()
    this.sessions.forEach((s) => s.dispose())
    this.watchers.forEach((w) => w.dispose())
    this.disposables.forEach((d) => d.dispose())
  }

  // ---------------------------------------------------------------- waveform -> source

  private async gotoDeclaration(session: WaveSession, variable: string): Promise<void> {
    const index = await this.getIndex()
    if (!index) {
      return
    }
    const res = index.resolveWaveformPath(variable, this.configuredRootScope())
    if (!res) {
      void vscode.window.showInformationMessage(`Surfer: no Chisel debug info for ${variable}`)
      return
    }
    if (res.instancePath.length > 0) {
      session.learnedRootScope = res.rootScope
    }

    const located = await (await this.getLocator(index)).locate(res)
    const { candidates } = located
    if (candidates.length === 0 || (res.matches.length === 0 && candidates.every((x) => x.role === 'module'))) {
      // Without a rootScope a testbench signal (TOP.tb.cnt) can resolve to
      // the design top by name alone; do not jump to an unrelated module.
      if (res.matches.length === 0) {
        void vscode.window.showInformationMessage(`Surfer: no Chisel debug info for ${variable}`)
      } else {
        void vscode.window.showWarningMessage(
          `Surfer: ${variable} maps to ${res.module.objName}, but none of its source files were found. ` +
            `Check surfer.chisel.sourceRoots / surfer.chisel.pathMappings.`
        )
      }
      return
    }
    const inCode = candidates.filter((x) => x.role !== 'library' && x.role !== 'module')
    let target: Candidate | undefined = candidates[0]
    if (!located.declared && inCode.length > 1) {
      target = await this.pickCandidate(variable, inCode)
      if (!target) {
        return
      }
    }
    await this.reveal(target.file, target.range)
    const where = `${path.basename(target.file)}:${target.range.beginLine}`
    const note =
      target.role === 'library'
        ? ` (no location in your sources; this is the library implementation)`
        : target.role === 'module'
          ? ` (no more precise location is known)`
          : ''
    vscode.window.setStatusBarMessage(`Surfer: ${variable} → ${roleText(target.role)} ${where}${note}`, 10000)
    this.log(`go to ${variable}: ${candidates.map((x) => `${x.role} ${path.basename(x.file)}:${x.range.beginLine}`).join(', ')}`)
  }

  /** Lets the user choose among several places in their code, previewing
   *  each while it is highlighted. */
  private async pickCandidate(variable: string, candidates: Candidate[], title?: string): Promise<Candidate | undefined> {
    interface Item extends vscode.QuickPickItem {
      candidate: Candidate
    }
    const items: Item[] = []
    for (const cand of candidates) {
      const text = await fs
        .readFile(cand.file, 'utf8')
        .then((t) => t.split(/\r?\n/)[cand.range.beginLine - 1]?.trim() ?? '')
        .catch(() => '')
      items.push({
        label: `${roleIcon(cand.role)} ${roleText(cand.role)} ${path.basename(cand.file)}:${cand.range.beginLine}`,
        description: cand.fields ? cand.fields.join(', ') : cand.label,
        detail: text,
        candidate: cand,
      })
    }
    const qp = vscode.window.createQuickPick<Item>()
    qp.title = title ?? `${variable}: where it is assigned, connected and read`
    qp.items = items
    qp.matchOnDetail = true
    qp.onDidChangeActive((active) => {
      const c = active[0]?.candidate
      if (c) {
        void this.reveal(c.file, c.range, true)
      }
    })
    const chosen = await new Promise<Candidate | undefined>((resolve) => {
      qp.onDidAccept(() => resolve(qp.selectedItems[0]?.candidate))
      qp.onDidHide(() => resolve(undefined))
      qp.show()
    })
    qp.dispose()
    return chosen
  }

  private async reveal(file: string, range: SourceRange, preview = false): Promise<void> {
    const uri = vscode.Uri.file(file)
    const pos = new vscode.Position(Math.max(0, range.beginLine - 1), Math.max(0, (range.beginColumn ?? 1) - 1))
    const doc = await vscode.workspace.openTextDocument(uri)
    const visible = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri.toString())
    const editor = await vscode.window.showTextDocument(doc, {
      viewColumn: visible?.viewColumn ?? vscode.ViewColumn.Beside,
      selection: new vscode.Range(pos, pos),
      preserveFocus: preview,
      preview,
    })
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport)
  }

  // ---------------------------------------------------------------- bundle groups

  private grouper(index: HglddIndex, session: WaveSession): BundleGrouper {
    return new BundleGrouper(
      index,
      async (m) => (await this.getLocator(index)).portsOf(m),
      (id, info, members) => {
        session.groups.set(id, info)
        members.forEach((m) => session.grouped.add(m))
      }
    )
  }

  /** Where the waveform scope `scope` sits in the design.  A scope is only
   *  a weak hint for the simulator prefix (selecting `TOP` above the design
   *  resolves to the design's top module with a one-scope prefix), so unlike
   *  a signal path it does not teach the session its root scope. */
  private placeScope(index: HglddIndex, session: WaveSession, scope: string): Placement | undefined {
    const res = index.resolveWaveformPath(`${scope}.x`, this.configuredRootScope() ?? session.learnedRootScope)
    if (!res) {
      return undefined
    }
    return { root: res.root, rootScope: res.rootScope, instancePath: res.instancePath, module: res.module }
  }

  /** Shows the bundles of a scope as groups in Surfer's variable list. */
  private async sendVariableGroups(session: WaveSession, scope: string): Promise<void> {
    const index = await this.getIndex()
    if (!index || !(await session.canGroupVariables())) {
      return
    }
    const at = this.placeScope(index, session, scope)
    const groups = at ? await this.grouper(index, session).variableGroups(at.module) : []
    if (groups.length > 0 || session.groupScopes.has(scope)) {
      await session.setVariableGroups(scope, groups)
    }
    this.log(`[${session.label}] variable list of ${scope}: ${groups.map((g) => g.name).join(', ') || 'no bundles'}`)
  }

  /** A bundle clicked in Surfer's variable list: adds it as a group. */
  private async addVariableGroup(session: WaveSession, scope: string, name: string): Promise<void> {
    const index = await this.getIndex()
    const at = index && this.placeScope(index, session, scope)
    if (!index || !at) {
      return
    }
    const grouper = this.grouper(index, session)
    const node = grouper.findBundle(at.module, name)
    if (!node) {
      void vscode.window.showWarningMessage(`Surfer: the debug info has no bundle ${name} in ${scope}.`)
      return
    }
    await grouper.addBundle(session, at, node, bundleTitle(at, node))
  }

  /** Groups the displayed signals by the Chisel bundles they belong to. */
  private async groupByBundle(): Promise<void> {
    const session = this.currentSession()
    const index = await this.getIndex()
    if (!session || !index) {
      void vscode.window.showWarningMessage('Surfer: no waveform is connected.')
      return
    }
    if (!(await session.canGroup())) {
      void vscode.window.showWarningMessage('Surfer: this Surfer build cannot create groups (it lacks the add_group WCP command).')
      return
    }
    const items = (await session.itemInfo())
      .filter((i) => i.type === 'Variable' && i.path && !session.grouped.has(i.id))
      .map((i) => ({ id: i.id, path: i.path! }))
    const n = await this.grouper(index, session).regroup(session, items, this.configuredRootScope() ?? session.learnedRootScope)
    vscode.window.setStatusBarMessage(`Surfer: grouped ${n} bundle(s)`, 5000)
  }

  /** "Go to declaration" on a group: the bundle's field declaration and its
   *  Bundle class, or the instance declaration and the module class. */
  private async gotoGroupDeclaration(session: WaveSession, id: number, name: string): Promise<void> {
    const index = await this.getIndex()
    const info = session.groups.get(id)
    if (!index || !info) {
      void vscode.window.showInformationMessage(
        `Surfer: "${name}" was not made from Chisel debug info. Use "Surfer: Group Waveform Signals by Chisel Bundle" to make bundle groups.`
      )
      return
    }
    const candidates: Candidate[] = []
    if (info.kind === 'bundle') {
      const def = await this.bundleDefinition(index, info)
      if (def.field) {
        candidates.push({
          file: def.field.file,
          range: { file: def.field.file, beginLine: def.field.line, beginColumn: def.field.column },
          role: 'declared',
          label: `val ${def.field.name}`,
        })
      }
      if (def.type) {
        candidates.push({
          file: def.type.file,
          range: { file: def.type.file, beginLine: def.type.line },
          role: 'declared',
          label: `class ${def.type.name}`,
        })
      }
    } else {
      const parentPath = info.instancePath.slice(0, -1)
      const parent = this.moduleAt(index, info.root, parentPath)
      const inst = parent && index.children(parent).find((c) => c.hdlPath[0] === info.instancePath[info.instancePath.length - 1])
      for (const [range, label] of [
        [inst?.instance.hgl, `instance ${inst?.instance.name}`],
        [info.module.hgl, `class ${info.module.objName}`],
      ] as const) {
        const file = range && this.getResolver().resolve(range.file)
        if (range && file) {
          candidates.push({ file: file.file, range, role: 'declared', label })
        }
      }
    }
    if (candidates.length === 0) {
      void vscode.window.showInformationMessage(`Surfer: found no declaration of ${name} in your sources`)
      return
    }
    const target = candidates.length === 1 ? candidates[0] : await this.pickCandidate(name, candidates, `${name}: declaration`)
    if (target) {
      await this.reveal(target.file, target.range)
      vscode.window.setStatusBarMessage(`Surfer: ${name} → ${target.label}`, 8000)
    }
  }

  /** "Show connections": where a signal, or every field of a bundle or
   *  instance group, is declared, connected, assigned and read. */
  private async showConnections(session: WaveSession, id: number, variable?: string): Promise<void> {
    const index = await this.getIndex()
    if (!index) {
      return
    }
    const locator = await this.getLocator(index)
    let candidates: Candidate[] = []
    let name: string
    if (variable !== undefined) {
      name = variable
      const res = index.resolveWaveformPath(variable, this.configuredRootScope())
      if (!res) {
        void vscode.window.showInformationMessage(`Surfer: no Chisel debug info for ${variable}`)
        return
      }
      const located = await locator.locate(res)
      const seen = new Set<string>()
      for (const c of [...(located.declared ? located.candidates : []), ...(await locator.usesOf(res))]) {
        const key = `${c.file}:${c.range.beginLine}`
        if (!seen.has(key)) {
          seen.add(key)
          candidates.push(c)
        }
      }
    } else {
      const info = session.groups.get(id)
      if (!info) {
        void vscode.window.showInformationMessage(
          'Surfer: this group was not made from Chisel debug info. Use "Surfer: Group Waveform Signals by Chisel Bundle" first.'
        )
        return
      }
      const grouper = this.grouper(index, session)
      const nodes =
        info.kind === 'bundle'
          ? [info.node]
          : moduleContents(index, info.module).flatMap((c) => (c.kind === 'bundle' ? [c.node] : []))
      name = info.kind === 'bundle' ? bundleTitle(info, info.node) : info.instancePath.join('.')
      const fields = (await Promise.all(nodes.map((n) => grouper.fieldSignals(info, n)))).flat()
      candidates = await locator.bundleUsesOf(
        fields.flatMap((f) =>
          f.signals.map((signal) => ({ root: info.root, instancePath: info.instancePath, module: info.module, signal, field: f.field }))
        )
      )
    }
    if (candidates.length === 0) {
      void vscode.window.showInformationMessage(`Surfer: found no connections of ${name} in your sources`)
      return
    }
    const target =
      candidates.length === 1 ? candidates[0] : await this.pickCandidate(name, candidates, `${name}: declaration and connections`)
    if (target) {
      await this.reveal(target.file, target.range)
    }
  }

  private async bundleDefinition(index: HglddIndex, info: GroupInfo & { kind: 'bundle' }) {
    const mod = info.module.hgl && this.getResolver().resolve(info.module.hgl.file)
    if (!mod || !info.module.hgl) {
      return {}
    }
    return (await this.getScala(index)).findBundle(mod.file, info.module.hgl.beginLine, info.node.path)
  }

  /** Scala sources of the design: every directory holding a module's code. */
  private getScala(index: HglddIndex): Promise<ScalaSources> {
    if (this.scala?.index !== index) {
      const dirs = new Set<string>()
      for (const m of index.modules.values()) {
        const f = m.hgl && this.getResolver().resolve(m.hgl.file)
        if (f?.inRoots) {
          dirs.add(path.dirname(f.file))
        }
      }
      const sources = ScalaSources.load([...dirs], {
        readFile: (f) => fs.readFile(f, 'utf8'),
        readdir: (d) => fs.readdir(d, { withFileTypes: true }),
      })
      this.scala = { index, sources }
    }
    return this.scala.sources
  }

  private moduleAt(index: HglddIndex, root: HglddModule, instancePath: string[]): HglddModule | undefined {
    let m: HglddModule | undefined = root
    for (const name of instancePath) {
      const child: { instance: { moduleName?: string } } | undefined = m && index.children(m).find((c) => c.hdlPath[0] === name)
      m = child?.instance.moduleName ? index.modules.get(child.instance.moduleName) : undefined
    }
    return m
  }

  // ---------------------------------------------------------------- drivers / loads

  /** Adds the drivers or loads of a waveform signal, as
   *  circt-verilog-lsp-server describes the emitted Verilog. */
  private async addConnected(session: WaveSession, variable: string, dir: 'drivers' | 'loads'): Promise<void> {
    const index = await this.getIndex()
    if (!index) {
      return
    }
    const res = index.resolveWaveformPath(variable, this.configuredRootScope())
    if (!res) {
      void vscode.window.showInformationMessage(`Surfer: no Chisel debug info for ${variable}`)
      return
    }
    if (res.instancePath.length > 0) {
      session.learnedRootScope = res.rootScope
    }
    const hits = await (await this.getConnectivity(index))[dir](res.root, { instancePath: res.instancePath, signal: res.signal })
    const items = [...new Set(hits.map((h) => waveformPath(res.rootScope, h.instancePath, h.signal)))]
    this.log(`${dir} of ${variable}: ${hits.map((h) => `${[...h.instancePath, h.signal].join('.')} (${h.kind}, line ${h.line})`).join(', ') || 'none'}`)
    if (items.length === 0) {
      void vscode.window.showInformationMessage(`Surfer: found no ${dir} of ${variable}`)
      return
    }
    const ids = await session.addItems(items)
    vscode.window.setStatusBarMessage(`Surfer: added ${ids.length} of ${items.length} ${dir} of ${res.signal}`, 8000)
  }

  /** "Show driver": the statement driving `variable` at `time`, from the
   *  server's view of the design and the waveform's values. */
  private async showDriver(session: WaveSession, variable: string, time: bigint): Promise<void> {
    const index = await this.getIndex()
    if (!index) {
      return
    }
    const res = index.resolveWaveformPath(variable, this.configuredRootScope())
    if (!res) {
      void vscode.window.showInformationMessage(`Surfer: no Chisel debug info for ${variable}`)
      return
    }
    if (res.instancePath.length > 0) {
      session.learnedRootScope = res.rootScope
    }
    const client = await this.getVerilogServer(index)
    if (!client) {
      return
    }
    if (!(await session.canGetValues())) {
      void vscode.window.showInformationMessage('Surfer: this Surfer cannot report signal values (get_values)')
      return
    }
    if (this.driverQuery?.client !== client) {
      this.driverQuery = { client, query: client.driverQuery((m) => this.svFileOf(m)) }
    }
    const source: ValueSource = async (refs, t) => {
      const values = await session.getValues(
        refs.map((r) => waveformPath(res.rootScope, r.instancePath, r.signal)),
        t
      )
      return values.map((v) => (v && v.value ? { bits: v.value, since: v.since === undefined ? undefined : BigInt(v.since) } : undefined))
    }
    const name = (s: { instancePath: string[]; signal: string }) => [...s.instancePath, s.signal].join('.')
    const result = await new ActiveDriver(index, this.driverQuery.query, source).trace(
      res.root,
      { instancePath: res.instancePath, signal: res.signal },
      time
    )
    this.lastShowDriver = result
    for (const s of result.steps) {
      this.log(
        `show driver of ${variable} @ ${time}: ${name(s.at)} <- ${path.basename(s.file)}:${s.line} (${s.kind}, t=${s.time}${
          s.edge ? `, ${s.edge.edge} ${s.edge.signal} @ ${s.edge.time}` : ''
        }) {${s.decisions.join(', ')}} reads [${s.reads.join(', ')}]`
      )
    }
    if (result.kind === 'none') {
      void vscode.window.showInformationMessage(`Surfer: ${result.reason}`)
      return
    }
    const locator = await this.getLocator(index)
    if (result.kind === 'ambiguous') {
      this.log(`show driver of ${variable} @ ${time}: ${result.reason}`)
      const candidates: Candidate[] = []
      for (const c of result.candidates) {
        candidates.push(...locator.sourceCandidates(c.sources, 'driven', name(c.at)))
      }
      void vscode.window.showInformationMessage(`Surfer: cannot tell the active driver of ${res.signal}: ${result.reason}`)
      if (candidates.length > 0) {
        const target = await this.pickCandidate(res.signal, candidates, `${res.signal} @ ${time}: possible drivers`)
        if (target) {
          await this.reveal(target.file, target.range)
        }
      }
      return
    }
    const step: DriverStep = result.steps[result.steps.length - 1]
    const summary = `${name(step.at)} <- ${step.reads.join(', ') || 'constant'}${step.edge ? ` @ ${step.edge.edge} ${step.edge.signal} ${step.edge.time}` : ''}${
      step.decisions.length > 0 ? ` (${step.decisions.join(', ')})` : ''
    }`
    vscode.window.setStatusBarMessage(`Surfer: ${summary}${result.note ? `; ${result.note}` : ''}`, 15000)
    const scala = locator.sourceCandidates(step.sources, 'driven', summary)
    if (scala.length === 0) {
      // Only generated or library code: show the Verilog statement itself.
      await this.reveal(step.file, { file: step.file, beginLine: step.line })
      return
    }
    const target = scala.length === 1 ? scala[0] : await this.pickCandidate(res.signal, scala, `${summary}: source locations`)
    if (target) {
      await this.reveal(target.file, target.range)
    }
  }

  /** Drivers and loads from circt-verilog-lsp-server; nothing without it. */
  private async getConnectivity(index: HglddIndex): Promise<ConnectivityProvider> {
    const client = await this.getVerilogServer(index)
    if (!client) {
      return NO_CONNECTIVITY
    }
    if (this.connectivity?.client !== client) {
      this.connectivity = { client, provider: new HierarchyConnectivity(index, client.netsLoader((m) => this.svFileOf(m))) }
    }
    return this.connectivity.provider
  }

  private getServers(index: HglddIndex) {
    if (this.servers?.index !== index) {
      this.dropServers()
      const verilog = this.startVerilogServer(index).catch((err) =>
        this.serverMissing(`circt-verilog-lsp-server: ${err instanceof Error ? err.message : err}`)
      )
      const firrtl = this.startFirrtlServer().catch((err) =>
        this.serverMissing(`circt-firrtl-lsp-server: ${err instanceof Error ? err.message : err}`)
      )
      this.servers = { index, verilog, firrtl }
    }
    return this.servers
  }

  /** circt-verilog-lsp-server for the current debug info: drivers/loads,
   *  "Show driver" and source locations from the Verilog need it. */
  private getVerilogServer(index: HglddIndex): Promise<VerilogLspClient | undefined> {
    return this.getServers(index).verilog
  }

  /** circt-firrtl-lsp-server over `surfer.chisel.firrtlPaths`, when set. */
  private getFirrtlServer(index: HglddIndex): Promise<FirrtlLspClient | undefined> {
    return this.getServers(index).firrtl
  }

  private serverMissing(message: string): undefined {
    this.log(message)
    void vscode.window.showErrorMessage(`Surfer: ${message}`)
    return undefined
  }

  private async startVerilogServer(index: HglddIndex): Promise<VerilogLspClient> {
    const cfg = vscode.workspace.getConfiguration(CONFIG)
    const server = cfg.get<string>('verilogLspPath', '').trim()
    if (!server) {
      throw new Error('set surfer.chisel.verilogLspPath; drivers/loads, "Show driver" and source locations from the Verilog need it')
    }
    const configured = cfg.get<string>('verilogCommandFile', '').trim()
    const rootSv = index.roots().map((m) => this.svFileOf(m)).find((f) => f !== undefined)
    const commandFile = configured ? this.expand(configured) : rootSv && path.join(path.dirname(rootSv), 'filelist.f')
    if (!commandFile) {
      throw new Error('no command file: set surfer.chisel.verilogCommandFile')
    }
    await fs.access(commandFile)
    const client = await VerilogLspClient.start({ server: this.expand(server), commandFile, log: (m) => this.log(m) })
    if (!client.supportsConnectivity || !client.supportsSignalDrivers || !client.supportsSourceLocations) {
      client.dispose()
      throw new Error(`${server} is too old: build it from the verilog-lsp-connectivity branch of the CIRCT fork`)
    }
    this.log(`circt-verilog-lsp-server ready (${commandFile})`)
    return client
  }

  private async startFirrtlServer(): Promise<FirrtlLspClient | undefined> {
    const cfg = vscode.workspace.getConfiguration(CONFIG)
    const paths = cfg.get<string[]>('firrtlPaths', []).map((p) => this.expand(p))
    if (paths.length === 0) {
      return undefined
    }
    const files: string[] = []
    const collect = async (p: string, depth: number): Promise<void> => {
      const st = await fs.stat(p).catch(() => undefined)
      if (st?.isFile() && p.endsWith('.fir')) {
        files.push(p)
      } else if (st?.isDirectory() && depth < 8) {
        for (const e of await fs.readdir(p)) {
          await collect(path.join(p, e), depth + 1)
        }
      }
    }
    for (const p of paths) {
      await collect(p, 0)
    }
    if (files.length === 0) {
      void vscode.window.showWarningMessage(`Surfer: no *.fir files found in ${paths.join(', ')}`)
      return undefined
    }
    const server = cfg.get<string>('firrtlLspPath', '').trim()
    if (!server) {
      throw new Error('set surfer.chisel.firrtlLspPath to read surfer.chisel.firrtlPaths')
    }
    const client = await FirrtlLspClient.start({ server: this.expand(server), firFiles: files, log: (m) => this.log(m) })
    this.log(`circt-firrtl-lsp-server read ${files.length} FIRRTL file(s) (${client.modules} modules) from ${paths.join(', ')}`)
    return client
  }

  private svFileOf(module: { hdl?: SourceRange }): string | undefined {
    return module.hdl && this.getResolver().resolve(module.hdl.file)?.file
  }

  private dropServers() {
    if (this.servers) {
      // Servers still starting are stopped once they have.
      void this.servers.verilog.then((c) => c?.dispose())
      void this.servers.firrtl.then((c) => c?.dispose())
    }
    this.servers = undefined
    this.connectivity = undefined
    this.driverQuery = undefined
  }

  // ---------------------------------------------------------------- source -> waveform

  private async addSignalAtCursor(): Promise<void> {
    const editor = vscode.window.activeTextEditor
    if (!editor) {
      return
    }
    const session = this.currentSession()
    if (!session) {
      void vscode.window.showWarningMessage(
        'Surfer: no waveform is connected. Open a waveform in Surfer (with surfer.chisel.hglddPaths set) first.'
      )
      return
    }
    const index = await this.getIndex()
    if (!index) {
      return
    }

    const hits = await this.hitsAtCursor(index, editor)
    // Lines that declare nothing (connections like `a.io.x := y`, or
    // expressions): the signals their statements assign and read.
    const lineSignals: LineSignals[] =
      hits.length === 0
        ? await (await this.getLocator(index)).signalsAtLine(editor.document.uri.fsPath, editor.selection.active.line + 1)
        : []
    if (hits.length === 0 && lineSignals.length === 0) {
      void vscode.window.showInformationMessage('Surfer: the debug info has no signals for this source line.')
      return
    }
    const rootScope = this.configuredRootScope() ?? session.learnedRootScope ?? (await this.askRootScope(index, session))
    if (!rootScope) {
      return
    }

    interface Pick extends vscode.QuickPickItem {
      /** Full waveform paths of variables to add. */
      items: string[]
      /** Full waveform path of a scope to add, for instance hits. */
      scope?: string
      /** A bundle to add as nested groups. */
      bundle?: { at: Placement; node: BundleNode }
      /** An instance to add as a group of its bundles and variables. */
      instanceGroup?: { at: Placement; label: string }
    }
    const canGroup = await session.canGroup()
    const picks: Pick[] = []
    for (const hit of hits) {
      for (const loc of index.instanceLocations(hit.module.moduleName)) {
        const instance = [...rootScope, ...loc.path].join('.')
        const at: Placement = { root: loc.root, rootScope, instancePath: loc.path, module: hit.module }
        const node = canGroup && hit.kind === 'variable' ? bundleOf(index, hit.variable) : undefined
        if (node) {
          picks.push({
            label: node.name,
            description: instance,
            detail: `bundle, ${bundleSignals(node).length} signals, shown as a group`,
            items: [],
            bundle: { at, node },
            picked: true,
          })
          continue
        }
        const child = hit.kind === 'instance' && hit.instance.moduleName ? index.modules.get(hit.instance.moduleName) : undefined
        if (canGroup && hit.kind === 'instance' && child) {
          const instancePath = [...loc.path, ...hit.hdlPath]
          picks.push({
            label: `${hit.instance.name}: ${hit.instance.objName ?? hit.instance.moduleName}`,
            description: instance,
            detail: 'the instance as a group of its bundles and variables',
            items: [],
            instanceGroup: { at: { root: loc.root, rootScope, instancePath, module: child }, label: instancePath.join('.') },
            picked: true,
          })
          continue
        }
        if (hit.kind === 'variable') {
          const items = [...new Set(hit.leaves.map((l) => waveformPath(rootScope, loc.path, l.signal)))]
          if (items.length > 0) {
            picks.push({ label: hit.hglPath, description: instance, detail: items.join(', '), items, picked: true })
          }
        } else {
          picks.push({
            label: `${hit.instance.name}: ${hit.instance.objName ?? hit.instance.moduleName}`,
            description: instance,
            detail: 'all signals of the instance',
            items: [],
            scope: [instance, ...hit.hdlPath].join('.'),
            picked: true,
          })
        }
      }
    }
    for (const ls of lineSignals) {
      for (const loc of index.instanceLocations(ls.module.moduleName)) {
        const items = ls.signals.map((s) => waveformPath(rootScope, [...loc.path, ...ls.relPath], s))
        picks.push({
          label: ls.label,
          description: `${roleText(ls.role)} · ${[...rootScope, ...loc.path].join('.')}`,
          detail: items.join(', '),
          items,
          picked: true,
        })
      }
    }
    if (picks.length === 0) {
      void vscode.window.showInformationMessage('Surfer: the module of this line is not instantiated in the design.')
      return
    }
    const chosen =
      picks.length === 1
        ? picks
        : await vscode.window.showQuickPick(picks, { canPickMany: true, title: 'Add to waveform' })
    if (!chosen || chosen.length === 0) {
      return
    }
    const items = [...new Set(chosen.flatMap((p) => p.items))]
    const scopes = [...new Set(chosen.flatMap((p) => (p.scope ? [p.scope] : [])))]
    const ids: number[] = []
    /** How many of `ids` are plain variables (added before any group). */
    let plain = 0
    try {
      // Scopes go through add_scope: add_items would also try each scope
      // path as a variable, which fails and pops up Surfer's log window.
      if (items.length > 0) {
        ids.push(...(await session.addItems(items)))
      }
      for (const scope of scopes) {
        ids.push(...(await session.addScope(scope)))
      }
      const grouper = this.grouper(index, session)
      plain = ids.length
      for (const p of chosen) {
        const id = p.bundle
          ? await grouper.addBundle(session, p.bundle.at, p.bundle.node, bundleTitle(p.bundle.at, p.bundle.node))
          : p.instanceGroup
            ? await grouper.addInstance(session, p.instanceGroup.at, p.instanceGroup.label)
            : undefined
        if (id !== undefined) {
          ids.push(id)
        }
      }
    } catch (err) {
      this.fail('Add to waveform', err)
    }
    // Focus the last plain item.  A focused (unfolded) group would make Surfer
    // put the next added items inside it.
    if (plain > 0 && plain === ids.length) {
      await session.focusItem(ids[plain - 1]).catch(() => undefined)
    }
    this.log(`added ${[...items, ...scopes].join(', ')} -> ids ${JSON.stringify(ids)}`)
    vscode.window.setStatusBarMessage(`Surfer: added ${ids.length} item(s) to the waveform`, 5000)
  }

  /** Debug-info entries for the symbol under the cursor.  The definition is
   *  looked up through the language server (Metals for Scala) so that uses
   *  of a `val` find where it was declared; otherwise the cursor line itself
   *  is used. */
  private async hitsAtCursor(index: HglddIndex, editor: vscode.TextEditor): Promise<SourceHit[]> {
    const doc = editor.document
    const pos = editor.selection.active
    const wordRange = doc.getWordRangeAtPosition(pos)
    const word = wordRange ? doc.getText(wordRange) : ''
    const defs =
      (await vscode.commands
        .executeCommand<(vscode.Location | vscode.LocationLink)[]>('vscode.executeDefinitionProvider', doc.uri, pos)
        .then(undefined, () => undefined)) ?? []

    let hits: SourceHit[] = []
    for (const d of defs) {
      const uri = 'targetUri' in d ? d.targetUri : d.uri
      const range = 'targetUri' in d ? (d.targetSelectionRange ?? d.targetRange) : d.range
      if (uri.scheme === 'file') {
        hits.push(...index.findBySource(uri.fsPath, range.start.line + 1))
      }
    }
    if (hits.length === 0) {
      hits = index.findBySource(doc.uri.fsPath, pos.line + 1)
    }
    // Several declarations can share a line; prefer the one named like the
    // word under the cursor (firtool may have appended `_0` etc.).
    const named = hits.filter((h) => {
      const name = h.kind === 'variable' ? h.variable.name : h.instance.name
      return name === word || name.startsWith(`${word}_`)
    })
    return word !== '' && named.length > 0 ? named : hits
  }

  private async askRootScope(index: HglddIndex, session: WaveSession): Promise<string[] | undefined> {
    const root = index.roots()[0]
    const value = await vscode.window.showInputBox({
      title: 'Waveform scope of the design top',
      prompt:
        `Scope in the waveform that corresponds to module ${root?.moduleName ?? '?'} ` +
        `(Verilator: TOP.<module>; with a testbench e.g. TOP.tb.dut). ` +
        `Set surfer.chisel.rootScope to skip this question, or use "Go to declaration" on any signal first.`,
      value: root ? `TOP.${root.moduleName}` : 'TOP',
    })
    if (!value) {
      return undefined
    }
    session.learnedRootScope = value.split('.')
    return session.learnedRootScope
  }

  /** The session commands act on: the last active or connected one. */
  currentSession(): WaveSession | undefined {
    if (this.activeSession && !this.activeSession.isClosed) {
      return this.activeSession
    }
    return [...this.sessions].reverse().find((s) => !s.isClosed)
  }

  // ---------------------------------------------------------------- native Surfer over TCP

  private async openInNativeSurfer(uri?: vscode.Uri): Promise<void> {
    if (!uri) {
      const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input
      uri = input instanceof vscode.TabInputCustom ? input.uri : undefined
    }
    if (!uri) {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false,
        filters: { Waveforms: ['vcd', 'fst', 'ghw'] },
      })
      uri = picked?.[0]
    }
    if (!uri) {
      return
    }
    const surfer = vscode.workspace.getConfiguration(CONFIG).get<string>('surferPath') || 'surfer'
    const label = `native:${path.basename(uri.fsPath)}`
    const listener = await TcpWcpListener.listen((t) => {
      this.addSession(new WaveSession(label, t, this))
    })
    const proc = spawn(surfer, [uri.fsPath, '--wcp-initiate', String(listener.port)], { stdio: 'ignore' })
    proc.on('error', (err) => {
      void listener.close()
      this.fail(`Starting ${surfer}`, err)
    })
    proc.on('exit', () => void listener.close())
    this.log(`started ${surfer} on ${uri.fsPath}, WCP port ${listener.port}`)
  }

  // ---------------------------------------------------------------- debug info

  private addSession(session: WaveSession): WaveSession {
    this.sessions.add(session)
    this.activeSession = session
    this.log(`[${session.label}] WCP connected`)
    return session
  }

  /** Source locations for the current debug info: the Verilog from
   *  circt-verilog-lsp-server, and the FIRRTL from circt-firrtl-lsp-server
   *  when `surfer.chisel.firrtlPaths` is set. */
  private getLocator(index: HglddIndex): Promise<SourceLocator> {
    if (this.locator?.index !== index) {
      const locator = (async () => {
        const [verilog, firrtl] = await Promise.all([this.getVerilogServer(index), this.getFirrtlServer(index)])
        const sources = verilog ? verilog.verilogSources(() => index.modules.values(), (m) => this.svFileOf(m)) : NO_VERILOG_SOURCES
        return new SourceLocator(index, this.getResolver(), sources, firrtl)
      })()
      this.locator = { index, locator }
    }
    return this.locator.locator
  }

  private getIndex(): Promise<HglddIndex | undefined> {
    if (!this.indexPromise) {
      const promise = this.loadIndex()
      this.indexPromise = promise
      void promise.then((index) => index && this.learnReservedWords(index, promise))
    }
    return this.indexPromise
  }

  /** Bundle and variable names need the words firtool renamed, which
   *  circt-verilog-lsp-server reports.  Nothing waits for it: names are shown
   *  as written until it is up, then the variable lists are redrawn. */
  private async learnReservedWords(index: HglddIndex, promise: Promise<HglddIndex | undefined>) {
    if (!vscode.workspace.getConfiguration(CONFIG).get<string>('verilogLspPath', '').trim()) {
      return // the features that need the server say so when used
    }
    const client = await this.getVerilogServer(index)
    if (client && this.indexPromise === promise) {
      index.reservedWords = client.reservedWords
      this.refreshVariableGroups()
    }
  }

  /** Redraws the bundles in the variable lists of all sessions. */
  private refreshVariableGroups() {
    for (const session of this.sessions) {
      for (const scope of [...session.groupScopes]) {
        this.sendVariableGroups(session, scope).catch((err) => this.fail(`Bundles of ${scope}`, err))
      }
    }
  }

  private async loadIndex(): Promise<HglddIndex | undefined> {
    const dirs = this.hglddDirs()
    if (dirs.length === 0) {
      void vscode.window.showWarningMessage('Surfer: set surfer.chisel.hglddPaths to the directories holding *.dd files.')
      return undefined
    }
    const r = await loadHgldd(dirs)
    r.errors.forEach((e) => this.log(`HGLDD error in ${e.file}: ${e.message}`))
    this.log(
      `loaded ${r.files.length} HGLDD file(s) from ${dirs.join(', ')}: ${r.index.modules.size} modules, ` +
        `roots ${r.index
          .roots()
          .map((m) => m.moduleName)
          .join(', ')}`
    )
    if (r.files.length === 0) {
      void vscode.window.showWarningMessage(`Surfer: no *.dd files found in ${dirs.join(', ')}`)
    }
    return r.index
  }

  /** Context key gating the Chisel menu entries.  (A `config.` clause cannot
   *  be used: an empty array setting still counts as set there.) */
  private updateContext() {
    void vscode.commands.executeCommand('setContext', 'surfer.chisel.enabled', this.enabled)
  }

  private reload(notify: boolean) {
    this.updateContext()
    this.indexPromise = undefined
    this.resolver = undefined
    this.locator = undefined
    this.scala = undefined
    this.dropServers()
    this.watchDebugInfo()
    // Variable lists show bundles of the debug info that was just dropped.
    this.refreshVariableGroups()
    if (notify) {
      void this.getIndex().then((i) => i && vscode.window.setStatusBarMessage('Surfer: Chisel debug info reloaded', 3000))
    }
  }

  private watchDebugInfo() {
    this.watchers.forEach((w) => w.dispose())
    this.watchers = this.hglddDirs().map((dir) => {
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(dir), '**/*.dd'))
      const changed = () => {
        clearTimeout(this.reloadTimer)
        this.reloadTimer = setTimeout(() => {
          this.indexPromise = undefined
          this.log('HGLDD files changed; will reload on next use')
        }, 500)
      }
      w.onDidChange(changed)
      w.onDidCreate(changed)
      w.onDidDelete(changed)
      return w
    })
  }

  private getResolver(): SourceResolver {
    if (!this.resolver) {
      const cfg = vscode.workspace.getConfiguration(CONFIG)
      const roots = [
        ...cfg.get<string[]>('sourceRoots', []).map((p) => this.expand(p)),
        ...(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
      ]
      const mappings: Record<string, string> = {}
      for (const [from, to] of Object.entries(cfg.get<Record<string, string>>('pathMappings', {}))) {
        mappings[from] = this.expand(to)
      }
      this.resolver = new SourceResolver({ roots, mappings })
    }
    return this.resolver
  }

  private hglddDirs(): string[] {
    return vscode.workspace
      .getConfiguration(CONFIG)
      .get<string[]>('hglddPaths', [])
      .map((p) => this.expand(p))
  }

  private configuredRootScope(): string[] | undefined {
    const s = vscode.workspace.getConfiguration(CONFIG).get<string>('rootScope', '').trim()
    return s ? s.split('.') : undefined
  }

  /** Expands `${workspaceFolder}` and makes relative paths absolute against
   *  the first workspace folder. */
  private expand(p: string): string {
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ''
    const s = p.replace(/\$\{workspaceFolder\}/g, ws)
    return path.isAbsolute(s) || !ws ? s : path.join(ws, s)
  }

  private fail(what: string, err: unknown): undefined {
    const msg = err instanceof Error ? err.message : String(err)
    this.log(`${what} failed: ${msg}`)
    void vscode.window.showErrorMessage(`Surfer: ${what} failed: ${msg}`)
    return undefined
  }
}

function roleText(role: Candidate['role']): string {
  switch (role) {
    case 'declared':
      return 'declared at'
    case 'driven':
      return 'assigned at'
    case 'connected':
      return 'connected at'
    case 'used':
      return 'read at'
    case 'library':
      return 'library'
    case 'module':
      return 'module'
  }
}

function roleIcon(role: Candidate['role']): string {
  return { declared: '$(symbol-field)', driven: '$(arrow-left)', connected: '$(plug)', used: '$(eye)', library: '$(library)', module: '$(symbol-class)' }[role]
}

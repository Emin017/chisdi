// circt-verilog-lsp-server, spawned and spoken to directly, so it neither
// needs a language-client dependency nor clashes with other Verilog
// extensions.  Free of `vscode` imports.
//
// The server answers every question about the emitted Verilog: per-module
// connectivity (`circt/moduleConnectivity`), what drives a signal
// (`circt/signalDrivers`), and the source locations firtool's comments give
// (`circt/moduleSymbols`, `circt/signalSources`, `circt/signalsAtSource`).
import * as fs from 'fs/promises'
import * as path from 'path'
import { pathToFileURL, fileURLToPath } from 'url'
import { HglddModule } from '../hgldd/types'
import { Direction, ModuleNets, NetsLoader } from './hierarchy'
import { LspProcess, Requester } from './lspProcess'

export interface Location {
  uri: string
  range: { start: { line: number; character: number } }
}

/** The file and 1-based line of a location. */
export function locationLine(l: Location): { file: string; line: number } {
  return { file: l.uri.startsWith('file:') ? fileURLToPath(l.uri) : l.uri, line: l.range.start.line + 1 }
}

/** Result of `circt/moduleConnectivity` (see VerilogConnectivity.h). */
export interface LspModuleConnectivity {
  module: string
  ports: { name: string; direction: Direction }[]
  declared: string[]
  statements: { lhs: string[]; rhs: string[]; conditions: string[]; procedural: boolean; location: Location }[]
  instances: {
    name: string
    module: string
    location: Location
    ports: { port: string; direction: Direction; signals: string[]; location?: Location }[]
  }[]
}

/** An edge of a procedural block's event control. */
export interface ClockEdge {
  signal: string
  edge: 'posedge' | 'negedge' | 'edge'
}

/** A source location named by firtool's location comments. */
export interface LspSource {
  file: string
  line: number
  column: number
}

/** A statement driving a signal, from `circt/signalDrivers`. */
export interface LspDriver {
  lhs: string[]
  procedural: boolean
  location: Location
  /** Its source locations. */
  sources?: LspSource[]
  /** Edges of the enclosing procedural block's event control. */
  clock?: ClockEdge[]
}

/** A name and its value, as the server evaluated it. */
export interface LspValue {
  name: string
  value: string
}

/** Which driver and operand are active with the values given. */
export interface LspEvaluation {
  /** Per driver: whether its conditions hold; null if unknown. */
  holds?: (boolean | null)[]
  /** The active driver, if the values decide one. */
  active?: number
  /** The operand of its right-hand side the `?:` conditions select. */
  selected?: { names: string[]; name?: string }
  /** Values of the conditions that decided (or, without an active driver,
   *  of all the conditions). */
  decisions: LspValue[]
  /** Values of a `?:` condition that is unknown. */
  undecided?: LspValue[]
}

/** Signal values to evaluate with: bits, most significant first. */
export type Values = Record<string, string>

interface LspNeeds {
  /** Names whose values decide the drivers. */
  needs: string[]
  /** Names among `needs` driven by a child's output port. */
  childPorts: Record<string, { instance: string; port: string }>
  /** Present when values were given. */
  evaluation?: LspEvaluation
}

/** Result of `circt/signalDrivers` for a signal (see VerilogConnectivity.h). */
export interface LspSignalDrivers extends LspNeeds {
  signal: { name: string; direction?: Direction }
  drivers: LspDriver[]
  /** The child output port the signal is connected to. */
  childOutput?: { instance: string; module: string; port: string; location?: Location; sources?: LspSource[] }
}

/** Result of `circt/signalDrivers` for a child instance's port. */
export interface LspPortConnection extends LspNeeds {
  connection: {
    instance: string
    module: string
    port: string
    direction: Direction
    location?: Location
    sources?: LspSource[]
    signal?: string
  }
}

/** What drives one signal of one module, or a child instance's port; with
 *  `values`, which driver is active. */
export interface DriverQuery {
  drivers(module: HglddModule, signal: string, values?: Values): Promise<LspSignalDrivers | undefined>
  instancePort(module: HglddModule, instance: string, port: string, values?: Values): Promise<LspPortConnection | undefined>
}

/** Converts the server's answer to the shape the hierarchy walk uses. */
export function netsFromLsp(c: LspModuleConnectivity, file: string): ModuleNets {
  const line = (l?: Location) => (l ? l.range.start.line + 1 : 0)
  return {
    file,
    ports: new Map(c.ports.map((p) => [p.name, p.direction])),
    declared: new Set(c.declared),
    statements: c.statements.flatMap((s) =>
      s.lhs.map((lhs) => ({
        lhs,
        rhs: new Set(s.rhs),
        conditions: new Set(s.conditions),
        line: line(s.location),
        procedural: s.procedural,
      }))
    ),
    instances: c.instances.map((i) => ({
      instance: i.name,
      module: i.module,
      ports: new Map(i.ports.map((p) => [p.port, { ids: new Set(p.signals), line: line(p.location ?? i.location) }])),
    })),
  }
}

/** A port or declaration with its source locations. */
export interface LspSymbol {
  name: string
  location: Location
  sources: LspSource[]
}

/** Result of `circt/moduleSymbols`. */
export interface LspModuleSymbols {
  module: string
  ports: (LspSymbol & { direction: Direction })[]
  declarations: LspSymbol[]
}

export type LspRole = 'driven' | 'used' | 'connected'

/** A statement or connection that drives, reads or connects a signal. */
export interface LspUse {
  location: Location
  role: LspRole
  sources: LspSource[]
}

/** A signal of a statement or connection located at a source line. */
export interface LspSignalAt {
  module: string
  /** Child instance when the signal is a port of an instance. */
  instance?: string
  signal: string
  role: 'driven' | 'used'
  /** The matching location; only the file name was compared. */
  source: LspSource
}

/** Source locations of the design's Verilog. */
export interface VerilogSources {
  /** Ports of a module, and its declarations of `names` and of the names
   *  firtool made from them (`name_<n>`). */
  symbols(module: HglddModule, names: string[]): Promise<LspModuleSymbols | undefined>
  /** Where `signal` of `module` is driven, read or connected; with
   *  `instance`, the connection of that child's port `signal`. */
  uses(module: HglddModule, signal: string, instance?: string): Promise<LspUse[]>
  /** Signals of every module whose statements are located at `line` of a
   *  file named like `file`. */
  signalsAt(file: string, line: number): Promise<LspSignalAt[]>
}

export interface VerilogLspOptions {
  /** circt-verilog-lsp-server executable. */
  server: string
  /** Command file (firtool's filelist.f) listing the design's files; its
   *  relative entries are resolved against its own directory. */
  commandFile: string
  log?: (msg: string) => void
  timeoutMs?: number
}

/** A running circt-verilog-lsp-server for one design. */
export class VerilogLspClient {
  private readonly opened = new Set<string>()

  /** `request` sends a request; `notify`, when given, a notification. */
  constructor(
    private readonly request: Requester,
    experimental: Record<string, unknown>,
    private readonly notify: (method: string, params: unknown) => void = () => undefined,
    private readonly onDispose: () => void = () => undefined
  ) {
    this.supportsConnectivity = experimental.moduleConnectivityProvider === true
    this.supportsSignalDrivers = experimental.signalDriversProvider === true
    this.supportsSourceLocations = experimental.sourceLocationsProvider === true
    const words = Array.isArray(experimental.reservedWords) ? experimental.reservedWords : []
    this.reservedWords = new Set(words.filter((w): w is string => typeof w === 'string').map((w) => w.toLowerCase()))
  }

  /** Whether the server answers `circt/moduleConnectivity`. */
  readonly supportsConnectivity: boolean
  /** Whether the server answers `circt/signalDrivers`. */
  readonly supportsSignalDrivers: boolean
  /** Whether the server answers the source location requests. */
  readonly supportsSourceLocations: boolean
  /** Words firtool renames names away from (`input` -> `input_0`), lower
   *  case: the comparison is case-insensitive. */
  readonly reservedWords: ReadonlySet<string>

  static async start(options: VerilogLspOptions): Promise<VerilogLspClient> {
    const commandFile = path.resolve(options.commandFile)
    const { server, experimental } = await LspProcess.start({
      command: options.server,
      args: ['-C', commandFile, '--no-debounce'],
      cwd: path.dirname(commandFile),
      name: 'circt-verilog-lsp-server',
      log: options.log,
      timeoutMs: options.timeoutMs,
    })
    const client = new VerilogLspClient(
      (m, p) => server.request(m, p),
      experimental,
      (m, p) => server.notify(m, p),
      () => server.dispose()
    )
    options.log?.(
      `circt-verilog-lsp-server started (connectivity ${client.supportsConnectivity}, drivers ${client.supportsSignalDrivers}, sources ${client.supportsSourceLocations})`
    )
    return client
  }

  /** Connectivity of `moduleName`, defined in `svFile`. */
  async moduleConnectivity(svFile: string, moduleName: string): Promise<LspModuleConnectivity | undefined> {
    const uri = await this.open(svFile)
    const r = await this.request('circt/moduleConnectivity', { textDocument: { uri }, module: moduleName })
    return (r ?? undefined) as LspModuleConnectivity | undefined
  }

  /** What drives `signal` of `moduleName`, defined in `svFile`; with
   *  `values`, which driver is active. */
  async signalDrivers(svFile: string, moduleName: string, signal: string, values?: Values): Promise<LspSignalDrivers | undefined> {
    const uri = await this.open(svFile)
    const r = await this.request('circt/signalDrivers', { textDocument: { uri }, module: moduleName, signal, values })
    return (r ?? undefined) as LspSignalDrivers | undefined
  }

  /** The connection of port `port` of child `instance` in `moduleName`. */
  async instancePort(svFile: string, moduleName: string, instance: string, port: string, values?: Values): Promise<LspPortConnection | undefined> {
    const uri = await this.open(svFile)
    const r = await this.request('circt/signalDrivers', { textDocument: { uri }, module: moduleName, instancePort: { instance, port }, values })
    return (r ?? undefined) as LspPortConnection | undefined
  }

  /** Ports of `moduleName`, defined in `svFile`, and its declarations: of
   *  `names` and the names firtool made from them, or all of them. */
  async moduleSymbols(svFile: string, moduleName: string, names?: string[]): Promise<LspModuleSymbols | undefined> {
    const uri = await this.open(svFile)
    const r = await this.request('circt/moduleSymbols', { textDocument: { uri }, module: moduleName, names })
    return (r ?? undefined) as LspModuleSymbols | undefined
  }

  /** Where `signal` of `moduleName` is driven, read or connected. */
  async signalSources(svFile: string, moduleName: string, signal: string, instance?: string): Promise<LspUse[]> {
    const uri = await this.open(svFile)
    const r = (await this.request('circt/signalSources', { textDocument: { uri }, module: moduleName, signal, instance })) as
      | { uses: LspUse[] }
      | null
    return r?.uses ?? []
  }

  /** Signals of the modules of `svFile` located at `line` of `file`. */
  async signalsAtSource(svFile: string, file: string, line: number): Promise<LspSignalAt[]> {
    const uri = await this.open(svFile)
    const r = await this.request('circt/signalsAtSource', { textDocument: { uri }, file, line })
    return (r ?? []) as LspSignalAt[]
  }

  /** A DriverQuery; replies without values are cached. `svFileOf` locates a
   *  module's file. */
  driverQuery(svFileOf: (module: HglddModule) => string | undefined): DriverQuery {
    const cached = cache()
    return {
      drivers: (module, signal, values) => {
        const file = svFileOf(module)
        if (!file) {
          return Promise.resolve(undefined)
        }
        return values
          ? this.signalDrivers(file, module.moduleName, signal, values)
          : cached(`${module.moduleName}\0${signal}`, () => this.signalDrivers(file, module.moduleName, signal))
      },
      instancePort: (module, instance, port, values) => {
        const file = svFileOf(module)
        if (!file) {
          return Promise.resolve(undefined)
        }
        return values
          ? this.instancePort(file, module.moduleName, instance, port, values)
          : cached(`${module.moduleName}\0${instance}\0${port}`, () => this.instancePort(file, module.moduleName, instance, port))
      },
    }
  }

  /** VerilogSources over the modules `modules`, whose files `svFileOf`
   *  locates; replies are cached. */
  verilogSources(modules: () => Iterable<HglddModule>, svFileOf: (module: HglddModule) => string | undefined): VerilogSources {
    const cached = cache()
    return {
      symbols: (module, names) => {
        const file = svFileOf(module)
        return file
          ? cached(`s\0${module.moduleName}\0${names.join('\0')}`, () => this.moduleSymbols(file, module.moduleName, names))
          : Promise.resolve(undefined)
      },
      uses: async (module, signal, instance) => {
        const file = svFileOf(module)
        if (!file) {
          return []
        }
        return (await cached(`u\0${module.moduleName}\0${instance ?? ''}\0${signal}`, () =>
          this.signalSources(file, module.moduleName, signal, instance)
        ))!
      },
      signalsAt: async (file, line) => {
        const files = new Set<string>()
        for (const m of modules()) {
          const f = svFileOf(m)
          if (f) {
            files.add(f)
          }
        }
        const all = await Promise.all(
          [...files].map((sv) => cached(`a\0${sv}\0${path.basename(file)}\0${line}`, () => this.signalsAtSource(sv, file, line)))
        )
        return all.flatMap((r) => r ?? [])
      },
    }
  }

  /** A loader for HierarchyConnectivity; `svFileOf` locates a module's file. */
  netsLoader(svFileOf: (module: HglddModule) => string | undefined): NetsLoader {
    return async (module) => {
      const file = svFileOf(module)
      if (!file) {
        return undefined
      }
      const c = await this.moduleConnectivity(file, module.moduleName)
      return c ? netsFromLsp(c, fileURLToPath(pathToFileURL(file))) : undefined
    }
  }

  dispose(): void {
    this.onDispose()
  }

  private async open(svFile: string): Promise<string> {
    const uri = pathToFileURL(path.resolve(svFile)).href
    if (!this.opened.has(uri)) {
      this.opened.add(uri)
      const text = await fs.readFile(svFile, 'utf8').catch(() => undefined)
      if (text !== undefined) {
        this.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'verilog', version: 1, text } })
      }
    }
    return uri
  }
}

/** A cache of promises by key; a failed request is tried again next time. */
function cache() {
  const entries = new Map<string, Promise<unknown>>()
  return <T>(key: string, f: () => Promise<T | undefined>): Promise<T | undefined> => {
    let p = entries.get(key) as Promise<T | undefined> | undefined
    if (!p) {
      p = f()
      p.catch(() => entries.delete(key))
      entries.set(key, p)
    }
    return p
  }
}

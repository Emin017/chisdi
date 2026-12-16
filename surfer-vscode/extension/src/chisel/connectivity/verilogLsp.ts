// Per-module connectivity from circt-verilog-lsp-server's
// `circt/moduleConnectivity` request.  Free of `vscode` imports: the server
// is spawned and spoken to directly, so it neither needs a language-client
// dependency nor clashes with other Verilog extensions.
import { ChildProcess, spawn } from 'child_process'
import * as fs from 'fs/promises'
import * as path from 'path'
import { pathToFileURL, fileURLToPath } from 'url'
import { HglddModule } from '../hgldd/types'
import { Direction, ModuleNets, NetsLoader } from './svConnectivity'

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

/** A statement driving a signal, from `circt/signalDrivers`. */
export interface LspDriver {
  lhs: string[]
  procedural: boolean
  location: Location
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
  childOutput?: { instance: string; module: string; port: string; location?: Location }
}

/** Result of `circt/signalDrivers` for a child instance's port. */
export interface LspPortConnection extends LspNeeds {
  connection: { instance: string; module: string; port: string; direction: Direction; location?: Location; signal?: string }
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
  private buffer = Buffer.alloc(0)
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private readonly opened = new Set<string>()
  private exited = false
  private stderrTail = ''

  private constructor(
    private readonly proc: ChildProcess,
    private readonly options: VerilogLspOptions,
    /** Whether the server advertised `circt/moduleConnectivity`. */
    public supportsConnectivity = false,
    /** Whether the server advertised `circt/signalDrivers`. */
    public supportsSignalDrivers = false
  ) {
    proc.stdout!.on('data', (d: Buffer) => this.onData(d))
    proc.stderr!.on('data', (d: Buffer) => {
      this.stderrTail = (this.stderrTail + d.toString()).slice(-4000)
    })
    const fail = (why: string) => {
      this.exited = true
      for (const p of this.pending.values()) {
        p.reject(new Error(`circt-verilog-lsp-server ${why}${this.stderrTail ? `: ${this.stderrTail.slice(-500)}` : ''}`))
      }
      this.pending.clear()
    }
    proc.on('error', (e) => fail(`failed to start (${e.message})`))
    proc.on('exit', (code, signal) => fail(`exited (${signal ?? code})`))
  }

  static async start(options: VerilogLspOptions): Promise<VerilogLspClient> {
    const commandFile = path.resolve(options.commandFile)
    const proc = spawn(options.server, ['-C', commandFile, '--no-debounce'], {
      cwd: path.dirname(commandFile),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const client = new VerilogLspClient(proc, options)
    const init = (await client.request('initialize', { processId: process.pid, rootUri: null, capabilities: {} })) as {
      capabilities?: { experimental?: { moduleConnectivityProvider?: boolean; signalDriversProvider?: boolean } }
    }
    client.supportsConnectivity = init?.capabilities?.experimental?.moduleConnectivityProvider === true
    client.supportsSignalDrivers = init?.capabilities?.experimental?.signalDriversProvider === true
    client.notify('initialized', {})
    options.log?.(`circt-verilog-lsp-server started (connectivity ${client.supportsConnectivity ? 'supported' : 'not supported'})`)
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

  /** A DriverQuery; replies without values are cached. `svFileOf` locates a
   *  module's file. */
  driverQuery(svFileOf: (module: HglddModule) => string | undefined): DriverQuery {
    const cache = new Map<string, Promise<unknown>>()
    const cached = <T>(key: string, f: () => Promise<T | undefined>): Promise<T | undefined> => {
      let p = cache.get(key) as Promise<T | undefined> | undefined
      if (!p) {
        p = f()
        // A failed request is tried again next time.
        p.catch(() => cache.delete(key))
        cache.set(key, p)
      }
      return p
    }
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

  private async open(svFile: string): Promise<string> {
    const uri = pathToFileURL(path.resolve(svFile)).href
    if (!this.opened.has(uri)) {
      const text = await fs.readFile(svFile, 'utf8')
      this.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'verilog', version: 1, text } })
      this.opened.add(uri)
    }
    return uri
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
    if (!this.exited) {
      this.notify('exit', null)
      this.proc.kill()
    }
  }

  private notify(method: string, params: unknown) {
    this.write({ jsonrpc: '2.0', method, params })
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (this.exited) {
      return Promise.reject(new Error('circt-verilog-lsp-server is not running'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method}: no reply from circt-verilog-lsp-server`))
      }, this.options.timeoutMs ?? 30000)
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  private write(msg: object) {
    const body = Buffer.from(JSON.stringify(msg), 'utf8')
    this.proc.stdin!.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]))
  }

  private onData(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    for (;;) {
      const sep = this.buffer.indexOf('\r\n\r\n')
      if (sep < 0) {
        return
      }
      const header = /Content-Length:\s*(\d+)/i.exec(this.buffer.subarray(0, sep).toString())
      if (!header) {
        // Not a header we understand; drop it rather than stalling forever.
        this.buffer = this.buffer.subarray(sep + 4)
        continue
      }
      const len = Number(header[1])
      if (this.buffer.length < sep + 4 + len) {
        return
      }
      const body = this.buffer.subarray(sep + 4, sep + 4 + len).toString('utf8')
      this.buffer = this.buffer.subarray(sep + 4 + len)
      let msg: { id?: number; result?: unknown; error?: { message: string }; method?: string }
      try {
        msg = JSON.parse(body)
      } catch {
        continue
      }
      if (msg.id !== undefined && msg.method === undefined) {
        const p = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) {
          p?.reject(new Error(msg.error.message))
        } else {
          p?.resolve(msg.result)
        }
      }
    }
  }
}

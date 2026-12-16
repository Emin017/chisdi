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

interface Location {
  uri: string
  range: { start: { line: number; character: number } }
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
    public supportsConnectivity = false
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
      capabilities?: { experimental?: { moduleConnectivityProvider?: boolean } }
    }
    client.supportsConnectivity = init?.capabilities?.experimental?.moduleConnectivityProvider === true
    client.notify('initialized', {})
    options.log?.(`circt-verilog-lsp-server started (connectivity ${client.supportsConnectivity ? 'supported' : 'not supported'})`)
    return client
  }

  /** Connectivity of `moduleName`, defined in `svFile`. */
  async moduleConnectivity(svFile: string, moduleName: string): Promise<LspModuleConnectivity | undefined> {
    const uri = pathToFileURL(path.resolve(svFile)).href
    if (!this.opened.has(uri)) {
      const text = await fs.readFile(svFile, 'utf8')
      this.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'verilog', version: 1, text } })
      this.opened.add(uri)
    }
    const r = await this.request('circt/moduleConnectivity', { textDocument: { uri }, module: moduleName })
    return (r ?? undefined) as LspModuleConnectivity | undefined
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

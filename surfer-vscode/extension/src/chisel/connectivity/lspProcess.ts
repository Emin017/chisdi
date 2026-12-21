// A language server run as a child process and spoken to over stdio with
// JSON-RPC.  Free of `vscode` imports, so it works in unit tests and needs no
// language-client dependency.
import { ChildProcess, spawn } from 'child_process'

export interface LspProcessOptions {
  /** Executable and its arguments. */
  command: string
  args: string[]
  cwd?: string
  /** Name for messages, e.g. `circt-verilog-lsp-server`. */
  name: string
  log?: (msg: string) => void
  timeoutMs?: number
}

/** Sends a request and returns its result; tests replace this with recorded
 *  replies. */
export type Requester = (method: string, params: unknown) => Promise<unknown>

export class LspProcess {
  /** Received bytes not yet handled, and their total length. */
  private chunks: Buffer[] = []
  private size = 0
  /** Bytes the message being received needs in all, once its header is in. */
  private needed = 0
  private nextId = 1
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >()
  private exited = false
  private disposed = false
  private stderrTail = ''
  private readonly proc: ChildProcess

  private constructor(private readonly options: LspProcessOptions) {
    this.proc = spawn(options.command, options.args, {
      cwd: options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.proc.stdout!.on('data', (d: Buffer) => this.onData(d))
    // Writing to a server that has just exited fails with EPIPE; the exit
    // itself is reported to the pending requests below.
    this.proc.stdin!.on('error', () => undefined)
    this.proc.stderr!.on('data', (d: Buffer) => {
      this.stderrTail = (this.stderrTail + d.toString()).slice(-4000)
    })
    const fail = (why: string) => {
      this.exited = true
      for (const p of this.pending.values()) {
        p.reject(
          new Error(
            `${options.name} ${why}${this.stderrTail ? `: ${this.stderrTail.slice(-500)}` : ''}`
          )
        )
      }
      this.pending.clear()
    }
    this.proc.on('error', (e) => fail(`failed to start (${e.message})`))
    this.proc.on('exit', (code, signal) => fail(`exited (${signal ?? code})`))
  }

  /** Starts the server and returns it with the `experimental` part of its
   *  capabilities. */
  static async start(
    options: LspProcessOptions
  ): Promise<{ server: LspProcess; experimental: Record<string, unknown> }> {
    const server = new LspProcess(options)
    const init = (await server.request('initialize', {
      processId: process.pid,
      rootUri: null,
      capabilities: {},
    })) as {
      capabilities?: { experimental?: Record<string, unknown> }
    }
    server.notify('initialized', {})
    return { server, experimental: init?.capabilities?.experimental ?? {} }
  }

  notify(method: string, params: unknown): void {
    if (!this.exited) {
      this.write({ jsonrpc: '2.0', method, params })
    }
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.exited) {
      return Promise.reject(new Error(`${this.options.name} is not running`))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method}: no reply from ${this.options.name}`))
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

  /** Stops the server; later calls do nothing. */
  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    if (!this.exited) {
      this.notify('exit', null)
      this.proc.kill()
    }
  }

  private write(msg: object) {
    const body = Buffer.from(JSON.stringify(msg), 'utf8')
    this.proc.stdin!.write(
      Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body])
    )
  }

  private onData(chunk: Buffer) {
    // A large reply (a whole module's connectivity can be hundreds of MB)
    // arrives in 64 KB chunks: keep them apart until the message is complete,
    // as joining them on every chunk takes quadratic time.
    this.chunks.push(chunk)
    this.size += chunk.length
    if (this.size < this.needed) {
      return
    }
    let buffer = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.size)
    this.needed = 0
    for (;;) {
      const sep = buffer.indexOf('\r\n\r\n')
      if (sep < 0) {
        break
      }
      const header = /Content-Length:\s*(\d+)/i.exec(buffer.subarray(0, sep).toString())
      if (!header) {
        // Not a header we understand; drop it rather than stalling forever.
        buffer = buffer.subarray(sep + 4)
        continue
      }
      const len = Number(header[1])
      if (buffer.length < sep + 4 + len) {
        this.needed = sep + 4 + len
        break
      }
      const body = buffer.subarray(sep + 4, sep + 4 + len).toString('utf8')
      buffer = buffer.subarray(sep + 4 + len)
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
    this.chunks = buffer.length > 0 ? [buffer] : []
    this.size = buffer.length
  }
}

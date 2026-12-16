// The language servers in tests: live when their executable is given, else
// replayed from recorded replies, so the tests that use them also run
// without the servers.
//
//   CIRCT_VERILOG_LSP   circt-verilog-lsp-server
//   CIRCT_FIRRTL_LSP    circt-firrtl-lsp-server
//   CHISDI_RECORD_SERVERS=1 with a server: (re)record its replies, e.g. after
//     changing the server or the tests.
import * as assert from 'node:assert/strict'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { fileURLToPath } from 'url'
import { LspProcess, Requester } from '../connectivity/lspProcess'
import { VerilogLspClient } from '../connectivity/verilogLsp'
import { FirrtlLspClient } from '../firrtl/firrtlLsp'

export const VERILOG_SERVER = process.env.CIRCT_VERILOG_LSP
export const FIRRTL_SERVER = process.env.CIRCT_FIRRTL_LSP
const RECORD = process.env.CHISDI_RECORD_SERVERS

/** `skip` option for tests that need the live servers. */
export const needsServers: false | string =
  VERILOG_SERVER && FIRRTL_SERVER ? false : 'set CIRCT_VERILOG_LSP and CIRCT_FIRRTL_LSP to run'

type Replies = Record<string, unknown>

/** File URIs and paths reduced to file names, so that recordings do not
 *  depend on where the fixtures are; object keys sorted. */
function normalize(value: unknown, key?: string): unknown {
  if (typeof value === 'string') {
    if (value.startsWith('file:')) {
      return `test:///${path.basename(fileURLToPath(value))}`
    }
    return key === 'file' && path.isAbsolute(value) ? path.basename(value) : value
  }
  if (Array.isArray(value)) {
    return value.map((v) => normalize(v))
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => [k, normalize(v, k)])
    )
  }
  return value
}

export interface RecordedServer {
  request: Requester
  notify(method: string, params: unknown): void
  /** The `experimental` capabilities of the server. */
  experimental: Record<string, unknown>
  /** Stops the server; when recording, writes the replies. */
  dispose(): Promise<void>
}

/** A server started by `start`, or without it, the replies in `fixture`. */
export async function recordedServer(
  fixture: string,
  start: (() => Promise<{ server: LspProcess; experimental: Record<string, unknown> }>) | undefined
): Promise<RecordedServer> {
  if (!start) {
    const replies = JSON.parse(await fs.readFile(fixture, 'utf8')) as Replies
    return {
      request: async (method, params) => {
        const k = JSON.stringify([method, normalize(params)])
        if (!(k in replies)) {
          throw new Error(
            `no recorded reply for ${k} in ${path.basename(fixture)}; record with the server and CHISDI_RECORD_SERVERS=1`
          )
        }
        return replies[k]
      },
      notify: () => undefined,
      experimental: replies.initialize as Record<string, unknown>,
      dispose: async () => undefined,
    }
  }
  const { server, experimental } = await start()
  const replies: Replies = { initialize: experimental }
  return {
    request: async (method, params) => {
      const reply = await server.request(method, params)
      if (RECORD) {
        replies[JSON.stringify([method, normalize(params)])] = normalize(reply)
      }
      return reply
    },
    notify: (method, params) => server.notify(method, params),
    experimental,
    dispose: async () => {
      server.dispose()
      if (RECORD) {
        const sorted = Object.fromEntries(
          Object.entries(replies).sort(([a], [b]) => (a < b ? -1 : 1))
        )
        await fs.writeFile(fixture, JSON.stringify(sorted, null, 1) + '\n')
      }
    },
  }
}

/** circt-verilog-lsp-server over `files`: live with CIRCT_VERILOG_LSP, else
 *  replayed from `fixture` (required unless `live` is true). */
export async function verilogServer(
  files: string[],
  fixture?: string
): Promise<{ client: VerilogLspClient; dispose(): Promise<void> }> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'chisel-verilog-'))
  const commandFile = path.join(tmp, 'filelist.f')
  await fs.writeFile(commandFile, files.join('\n') + '\n')
  const start =
    VERILOG_SERVER &&
    (() =>
      LspProcess.start({
        command: VERILOG_SERVER,
        args: ['-C', commandFile, '--no-debounce'],
        cwd: tmp,
        name: 'circt-verilog-lsp-server',
      }))
  assert.ok(start || fixture, 'set CIRCT_VERILOG_LSP')
  const rec = await recordedServer(fixture ?? '/dev/null', start || undefined)
  return {
    client: new VerilogLspClient(rec.request, rec.experimental, (m, p) => rec.notify(m, p)),
    dispose: async () => {
      await rec.dispose()
      await fs.rm(tmp, { recursive: true, force: true })
    },
  }
}

/** circt-firrtl-lsp-server over `firFiles`, as verilogServer. */
export async function firrtlServer(
  firFiles: string[],
  fixture?: string
): Promise<{ client: FirrtlLspClient; dispose(): Promise<void> }> {
  const start =
    FIRRTL_SERVER &&
    (() =>
      LspProcess.start({
        command: FIRRTL_SERVER,
        args: firFiles.flatMap((f) => ['--fir', f]),
        name: 'circt-firrtl-lsp-server',
        timeoutMs: 120000,
      }))
  assert.ok(start || fixture, 'set CIRCT_FIRRTL_LSP')
  const rec = await recordedServer(fixture ?? '/dev/null', start || undefined)
  const modules =
    typeof rec.experimental.firrtlModules === 'number' ? rec.experimental.firrtlModules : 0
  return { client: new FirrtlLspClient(rec.request, modules), dispose: () => rec.dispose() }
}

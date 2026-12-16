// Source locations of FIRRTL statements, from circt-firrtl-lsp-server.
//
// firtool drops the location of a plain connection such as
//   alu.io.input.rs1 := io.input.bits.srcBundle.rs1   // FangShanEXU.scala:76
// when it lowers FIRRTL to HW (the connect becomes an operand of the
// instance), so neither the Verilog comments nor HGLDD mention that line.
// The `.fir` Chisel writes still has it; the server reads it with CIRCT's
// FIRRTL parser.  Names are flattened the way firtool names Verilog signals
// (`a.b[0]` -> `a_b_0`); callers must check them against the actual Verilog.
import { LspProcess, Requester } from '../connectivity/lspProcess'
import { SourceRange } from '../hgldd/types'

export interface FirSignalLocation {
  range: SourceRange
  /** `driven`: the statement writes or declares the signal; `used`: reads it. */
  role: 'driven' | 'used'
}

export interface FirSignalAtLine {
  module: string
  /** Child instance when the signal is a port of an instance in `module`. */
  instance?: string
  signal: string
  role: 'driven' | 'used'
}

/** Lookups over the FIRRTL statements of a design. */
export interface FirrtlSources {
  /** Statements of `module` that write or read the Verilog signal `signal`,
   *  or with `instance`, that child's port. */
  locationsOf(module: string, signal: string, instance?: string): Promise<FirSignalLocation[]>
  /** Signals that statements located at `line` of `file` write or read. */
  signalsAt(file: string, line: number): Promise<FirSignalAtLine[]>
}

export interface FirrtlLspOptions {
  /** circt-firrtl-lsp-server executable. */
  server: string
  firFiles: string[]
  log?: (msg: string) => void
  timeoutMs?: number
}

export class FirrtlLspClient implements FirrtlSources {
  constructor(
    private readonly request: Requester,
    /** Number of modules the server read. */
    readonly modules: number,
    private readonly onDispose: () => void = () => undefined
  ) {}

  static async start(options: FirrtlLspOptions): Promise<FirrtlLspClient> {
    const { server, experimental } = await LspProcess.start({
      command: options.server,
      args: options.firFiles.flatMap((f) => ['--fir', f]),
      name: 'circt-firrtl-lsp-server',
      log: options.log,
      // The files are parsed before the server answers `initialize`.
      timeoutMs: options.timeoutMs ?? 120000,
    })
    if (experimental.firrtlLocationsProvider !== true) {
      server.dispose()
      throw new Error(`${options.server} does not support circt/firrtlLocations`)
    }
    const modules = typeof experimental.firrtlModules === 'number' ? experimental.firrtlModules : 0
    return new FirrtlLspClient(
      (m, p) => server.request(m, p),
      modules,
      () => server.dispose()
    )
  }

  async locationsOf(
    module: string,
    signal: string,
    instance?: string
  ): Promise<FirSignalLocation[]> {
    const r = (await this.request('circt/firrtlLocations', { module, signal, instance })) as
      { file: string; line: number; column: number; role: 'driven' | 'used' }[] | null
    return (r ?? []).map((l) => ({
      range: { file: l.file, beginLine: l.line, beginColumn: l.column },
      role: l.role,
    }))
  }

  async signalsAt(file: string, line: number): Promise<FirSignalAtLine[]> {
    return ((await this.request('circt/firrtlSignalsAt', { file, line })) ??
      []) as FirSignalAtLine[]
  }

  dispose(): void {
    this.onDispose()
  }
}

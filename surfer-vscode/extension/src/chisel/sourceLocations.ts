// Chooses source locations for a waveform signal, and signals for a source
// line, from three sources of decreasing precision:
//
//  1. HGLDD variables (where a `val` is declared);
//  2. the FIRRTL statements, from circt-firrtl-lsp-server when FIRRTL files
//     are configured: every connect/node/when with its Scala line, including
//     plain connections such as `alu.io.input.rs1 := ...`, which firtool
//     drops from its output;
//  3. the `// file:line` comments firtool puts on Verilog statements, from
//     circt-verilog-lsp-server.
//
// The signals of a source line come from the FIRRTL alone.
//
// "Precise" means a line in the user's sources that is not a module's class
// line: Chisel attributes everything it cannot place (ports of
// FixedIORawModule, firtool-made copies) to the module, which is no help.
import { LspSource, VerilogSources } from './connectivity/verilogLsp'
import { FirrtlSources } from './firrtl/firrtlLsp'
import { FlatInstance, HglddIndex, WaveformResolution } from './hgldd/index'
import { HglddModule, SourceRange } from './hgldd/types'
import { SourceResolver } from './sourceResolver'

export type LocationRole = 'driven' | 'used' | 'connected'

export type CandidateRole = 'declared' | LocationRole | 'library' | 'module'

export interface Candidate {
  /** Resolved file on this machine. */
  file: string
  range: SourceRange
  role: CandidateRole
  /** Source-level name, when known. */
  label?: string
  /** For a bundle: the fields that this location connects, assigns or reads. */
  fields?: string[]
}

/** A signal of an instance: `instancePath` is the Verilog instance path from
 *  `root` to `module`, which declares `signal`. */
export interface InstanceSignal {
  root: HglddModule
  instancePath: string[]
  module: HglddModule
  signal: string
}

export interface Located {
  /** True when the first candidate is the signal's own declaration in the
   *  user's code, so jumping there needs no choice. */
  declared: boolean
  /** Best first; empty when nothing resolves. */
  candidates: Candidate[]
}

export interface LineSignals {
  /** Module whose instances the signals belong to. */
  module: HglddModule
  /** Verilog instance path below `module` (a child instance's port). */
  relPath: string[]
  signals: string[]
  role: LocationRole
  /** e.g. `alu.input_rs1` */
  label: string
}

const ROLE_ORDER: CandidateRole[] = ['declared', 'driven', 'connected', 'used', 'library', 'module']

export class SourceLocator {
  private moduleLineKeys?: Set<string>

  constructor(
    private readonly index: HglddIndex,
    private readonly resolver: SourceResolver,
    private readonly verilog: VerilogSources,
    private readonly firrtl: FirrtlSources | undefined
  ) {}

  /** Candidate source locations for a resolved waveform signal. */
  async locate(res: WaveformResolution): Promise<Located> {
    const { module, signal } = res
    const declared: Candidate[] = []
    for (const m of res.matches) {
      const c = m.location && this.precise(m.location, 'declared', m.hglPath)
      if (c) {
        declared.push(c)
      }
    }
    if (declared.length === 0) {
      // Signals without an HGLDD variable, such as ports whose debug
      // variable points at a renamed copy: the declaration's comment.
      const symbols = await this.verilog.symbols(module, [signal])
      const decl = symbols && [...symbols.ports, ...symbols.declarations].find((d) => d.name === signal)
      declared.push(...this.sourceCandidates(decl?.sources ?? [], 'declared', signal))
    }
    if (declared.length > 0) {
      return { declared: true, candidates: dedupe(declared) }
    }

    const found = await this.usesOf(res)
    if (found.length > 0) {
      return { declared: false, candidates: sortByRole(dedupe(found)) }
    }

    // Nothing in the user's code: the library location (e.g. chisel3.util.pla
    // for decoder internals), then the module.
    const fallback: Candidate[] = []
    for (const m of res.matches) {
      const file = m.location && this.resolver.resolve(m.location.file)
      if (file && m.location) {
        fallback.push({ file: file.file, range: m.location, role: file.inRoots ? 'module' : 'library', label: m.hglPath })
      }
    }
    const modFile = module.hgl && this.resolver.resolve(module.hgl.file)
    if (modFile && module.hgl) {
      fallback.push({ file: modFile.file, range: module.hgl, role: 'module', label: `module ${module.objName}` })
    }
    return { declared: false, candidates: sortByRole(dedupe(fallback)) }
  }

  /** Where `at` is assigned, connected or read in the user's code (the
   *  parent's connection included, for a port), best first. */
  async usesOf(at: InstanceSignal): Promise<Candidate[]> {
    const { module, signal } = at
    const found: Candidate[] = []
    const parentPath = at.instancePath.slice(0, -1)
    const instance = at.instancePath[at.instancePath.length - 1]
    const parent = instance !== undefined ? this.moduleAt(at.root, parentPath) : undefined
    const instName = parent && this.index.children(parent).find((c) => c.hdlPath.length === 1 && c.hdlPath[0] === instance)
    const add = (range: SourceRange, role: CandidateRole) => {
      const c = this.precise(range, role, signal)
      if (c) {
        found.push(c)
      }
    }
    if (this.firrtl) {
      for (const l of await this.firrtl.locationsOf(module.moduleName, signal)) {
        add(l.range, l.role)
      }
      if (parent && instName) {
        for (const l of await this.firrtl.locationsOf(parent.moduleName, signal, instName.instance.name)) {
          add(l.range, l.role === 'driven' ? 'connected' : l.role)
        }
      }
    }
    for (const use of await this.verilog.uses(module, signal)) {
      use.sources.forEach((s) => add(rangeOf(s), use.role))
    }
    if (parent && instance !== undefined) {
      for (const use of await this.verilog.uses(parent, signal, instance)) {
        use.sources.forEach((s) => add(rangeOf(s), use.role))
      }
    }
    return sortByRole(dedupe(found))
  }

  /** A generated output copy and its port refer to the same FIRRTL write.
   *  Compare columns too: two distinct writes can be on one Scala line. */
  async outputAliasWrite(
    module: HglddModule,
    port: string,
    operand: string,
    sources: LspSource[]
  ): Promise<Candidate | undefined> {
    const firrtl = this.firrtl
    if (!firrtl || this.sourceCandidates(sources, 'driven').length > 0) {
      return undefined
    }
    const write = async (signal: string) => {
      const locations = await firrtl.locationsOf(module.moduleName, signal)
      const writes = locations.filter((l) => l.role === 'driven')
      return writes.length === 1 ? this.precise(writes[0].range, 'driven', signal) : undefined
    }
    const [a, b] = await Promise.all([write(port), write(operand)])
    if (!a || !b || a.file !== b.file || a.range.beginLine !== b.range.beginLine) {
      return undefined
    }
    return a.range.beginColumn === b.range.beginColumn ? a : undefined
  }

  /** Where any of `signals` (fields of one bundle) is assigned, connected or
   *  read; each location lists the fields it involves. */
  async bundleUsesOf(signals: (InstanceSignal & { field: string })[]): Promise<Candidate[]> {
    const byLine = new Map<string, Candidate>()
    for (const s of signals) {
      for (const c of await this.usesOf(s)) {
        const key = `${c.file}:${c.range.beginLine}`
        const existing = byLine.get(key)
        if (!existing) {
          byLine.set(key, { ...c, fields: [s.field] })
        } else {
          if (!existing.fields!.includes(s.field)) {
            existing.fields!.push(s.field)
          }
          if (ROLE_ORDER.indexOf(c.role) < ROLE_ORDER.indexOf(existing.role)) {
            existing.role = c.role
          }
        }
      }
    }
    return sortByRole([...byLine.values()])
  }

  /** Ports of a module, from its Verilog. */
  async portsOf(module: HglddModule): Promise<Set<string>> {
    return new Set((await this.verilog.symbols(module, []))?.ports.map((p) => p.name) ?? [])
  }

  /** The names a module's Verilog declares among `name` and the names
   *  firtool made from it, ports included. */
  private async declaredLike(module: HglddModule, name: string): Promise<Set<string>> {
    const symbols = await this.verilog.symbols(module, [name])
    return new Set(symbols ? [...symbols.ports, ...symbols.declarations].map((d) => d.name) : [])
  }

  /** Signals that the statements at `line` of `file` assign, connect or read,
   *  in every module whose code is in that file.  They come from the FIRRTL
   *  only: without it, nothing is found.  (The Verilog server would have to
   *  compile every module's file to answer, which a large design cannot
   *  afford.) */
  async signalsAtLine(file: string, line: number): Promise<LineSignals[]> {
    const out: LineSignals[] = []
    const push = (module: HglddModule, relPath: string[], signal: string, role: LocationRole) => {
      if (signal.startsWith('_')) {
        return // compiler temporaries are usually not traced by simulators
      }
      const label = [...relPath, signal].join('.')
      const existing = out.find((o) => o.module === module && o.label === label)
      if (!existing) {
        out.push({ module, relPath, signals: [signal], role, label })
      } else if (role === 'driven') {
        existing.role = 'driven'
      }
    }

    if (this.firrtl) {
      for (const hit of await this.firrtl.signalsAt(file, line)) {
        const module = this.index.modules.get(hit.module)
        if (!module) {
          continue
        }
        if (hit.instance !== undefined) {
          const child = this.index.children(module).find((c) => c.instance.name === hit.instance)
          const childModule = child?.instance.moduleName && this.index.modules.get(child.instance.moduleName)
          if (child && childModule && (await this.portsOf(childModule)).has(hit.signal)) {
            push(module, child.hdlPath, hit.signal, hit.role)
          }
        } else {
          const name = verilogName(await this.declaredLike(module, hit.signal), hit.signal)
          if (name) {
            push(module, [], name, hit.role)
          }
        }
      }
    }
    return sortSignals(out)
  }

  /** The locations in the user's code among the source locations of a
   *  Verilog statement, as the server reports them. */
  sourceCandidates(sources: LspSource[], role: CandidateRole, label?: string): Candidate[] {
    return dedupe(
      sources.flatMap((s) => {
        const c = this.precise(rangeOf(s), role, label)
        return c ? [c] : []
      })
    )
  }

  /** A candidate if `range` is in the user's code and not a module line. */
  precise(range: SourceRange, role: CandidateRole, label?: string): Candidate | undefined {
    const file = this.resolver.resolve(range.file)
    if (!file || !file.inRoots || this.moduleLines().has(`${file.file}:${range.beginLine}`)) {
      return undefined
    }
    return { file: file.file, range, role, label }
  }

  private moduleLines(): Set<string> {
    if (!this.moduleLineKeys) {
      this.moduleLineKeys = new Set()
      for (const m of this.index.modules.values()) {
        const file = m.hgl && this.resolver.resolve(m.hgl.file)
        if (file && m.hgl) {
          this.moduleLineKeys.add(`${file.file}:${m.hgl.beginLine}`)
        }
      }
    }
    return this.moduleLineKeys
  }

  private moduleAt(root: HglddModule, instancePath: string[]): HglddModule | undefined {
    let m: HglddModule | undefined = root
    for (const name of instancePath) {
      const child: FlatInstance | undefined = m && this.index.children(m).find((c) => c.hdlPath.length === 1 && c.hdlPath[0] === name)
      m = child?.instance.moduleName ? this.index.modules.get(child.instance.moduleName) : undefined
    }
    return m
  }
}

/** The Verilog name of a FIRRTL signal: the same name, or the one firtool
 *  made unique (`xor` -> `xor_0`) when that is unambiguous. */
function verilogName(declared: Set<string>, name: string): string | undefined {
  if (declared.has(name)) {
    return name
  }
  const renamed = [...declared].filter((d) => d.startsWith(`${name}_`) && /^\d+$/.test(d.slice(name.length + 1)))
  return renamed.length === 1 ? renamed[0] : undefined
}

function rangeOf(s: LspSource): SourceRange {
  return { file: s.file, beginLine: s.line, beginColumn: s.column }
}

function dedupe(cs: Candidate[]): Candidate[] {
  const seen = new Set<string>()
  return cs.filter((c) => {
    const key = `${c.file}:${c.range.beginLine}`
    if (seen.has(key)) {
      return false
    }
    seen.add(key)
    return true
  })
}

function sortByRole(cs: Candidate[]): Candidate[] {
  return [...cs].sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role))
}

function sortSignals(ls: LineSignals[]): LineSignals[] {
  const order: LocationRole[] = ['driven', 'connected', 'used']
  return [...ls].sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role))
}

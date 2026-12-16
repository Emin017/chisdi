// Chooses source locations for a waveform signal, and signals for a source
// line, from three sources of decreasing precision:
//
//  1. HGLDD variables (where a `val` is declared);
//  2. the FIRRTL text, when configured: every connect/node/when with its
//     Scala line, including plain connections such as
//     `alu.io.input.rs1 := ...`, which firtool drops from its output;
//  3. the `// file:line` comments firtool puts on Verilog statements.
//
// "Precise" means a line in the user's sources that is not a module's class
// line: Chisel attributes everything it cannot place (ports of
// FixedIORawModule, firtool-made copies) to the module, which is no help.
import * as path from 'path'
import { FirrtlLocations } from './firrtl/firrtlLocations'
import { FlatInstance, HglddIndex, WaveformResolution } from './hgldd/index'
import { findSvDeclaration } from './hgldd/svsource'
import { LocationRole, statementSources, svLocationsOf, svSignalsAt } from './hgldd/svLocations'
import { HglddModule, SourceRange } from './hgldd/types'
import { ModuleNets, parseModuleNets } from './connectivity/svConnectivity'
import { SourceResolver } from './sourceResolver'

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

interface SvModule {
  nets: ModuleNets
  lines: string[]
}

export class SourceLocator {
  private readonly svCache = new Map<string, Promise<SvModule | undefined>>()
  private moduleLineKeys?: Set<string>

  constructor(
    private readonly index: HglddIndex,
    private readonly resolver: SourceResolver,
    private readonly firrtl: FirrtlLocations | undefined,
    private readonly readFile: (file: string) => Promise<string>
  ) {}

  /** Candidate source locations for a resolved waveform signal. */
  async locate(res: WaveformResolution): Promise<Located> {
    const { module, signal } = res
    const sv = await this.svModule(module)
    const declared: Candidate[] = []
    for (const m of res.matches) {
      const c = m.location && this.precise(m.location, 'declared', m.hglPath)
      if (c) {
        declared.push(c)
      }
    }
    if (sv && declared.length === 0) {
      const decl = findSvDeclaration(sv.lines.join('\n'), module.moduleName, signal)
      decl?.sources.forEach((r) => {
        const c = this.precise(r, 'declared', signal)
        if (c) {
          declared.push(c)
        }
      })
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
      this.firrtl.locationsOf(module.moduleName, signal).forEach((l) => add(l.range, l.role))
      if (parent && instName) {
        this.firrtl
          .locationsOf(parent.moduleName, signal, instName.instance.name)
          .forEach((l) => add(l.range, l.role === 'driven' ? 'connected' : l.role))
      }
    }
    const sv = await this.svModule(module)
    if (sv) {
      svLocationsOf(sv.nets, sv.lines, signal).forEach((l) => add(l.range, l.role))
    }
    const parentSv = parent && (await this.svModule(parent))
    if (parentSv && instance !== undefined) {
      svLocationsOf(parentSv.nets, parentSv.lines, signal, instance).forEach((l) => add(l.range, l.role))
    }
    return sortByRole(dedupe(found))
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
    return new Set((await this.svModule(module))?.nets.ports.keys() ?? [])
  }

  /** Signals that the statements at `line` of `file` assign, connect or read,
   *  in every module whose code is in that file. */
  async signalsAtLine(file: string, line: number): Promise<LineSignals[]> {
    const target = path.resolve(file)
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
      for (const hit of this.firrtl.signalsAt(file, line)) {
        const module = this.index.modules.get(hit.module)
        const sv = module && (await this.svModule(module))
        if (!module || !sv) {
          continue
        }
        if (hit.instance !== undefined) {
          const child = this.index.children(module).find((c) => c.instance.name === hit.instance)
          const childModule = child?.instance.moduleName && this.index.modules.get(child.instance.moduleName)
          const childSv = childModule && (await this.svModule(childModule))
          if (child && childSv && childSv.nets.ports.has(hit.signal)) {
            push(module, child.hdlPath, hit.signal, hit.role)
          }
        } else {
          const name = verilogName(sv.nets, hit.signal)
          if (name) {
            push(module, [], name, hit.role)
          }
        }
      }
    }
    if (out.length > 0) {
      return sortSignals(out)
    }

    // Without FIRRTL (or when it has nothing): the Verilog comments.
    const sameLine = (r: SourceRange) => r.beginLine === line && this.resolver.resolve(r.file)?.file === target
    for (const module of this.index.modules.values()) {
      const sv = await this.svModule(module)
      if (!sv) {
        continue
      }
      for (const hit of svSignalsAt(sv.nets, sv.lines, sameLine)) {
        const relPath =
          hit.instance === undefined
            ? []
            : (this.index.children(module).find((c) => c.hdlPath.length === 1 && c.hdlPath[0] === hit.instance)?.hdlPath ?? [
                hit.instance,
              ])
        push(module, relPath, hit.signal, hit.role)
      }
    }
    return sortSignals(out)
  }

  /** The locations in the user's code of the Verilog statement starting at
   *  `line` of `svFile`, from its location comments. */
  async statementLocations(svFile: string, line: number, role: CandidateRole, label?: string): Promise<Candidate[]> {
    const text = await this.readFile(svFile).catch(() => undefined)
    if (text === undefined) {
      return []
    }
    const found = statementSources(text.split(/\r?\n/), line).flatMap((r) => {
      const c = this.precise(r, role, label)
      return c ? [c] : []
    })
    return dedupe(found)
  }

  /** A candidate if `range` is in the user's code and not a module line. */
  private precise(range: SourceRange, role: CandidateRole, label?: string): Candidate | undefined {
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

  private svModule(module: HglddModule): Promise<SvModule | undefined> {
    let p = this.svCache.get(module.moduleName)
    if (!p) {
      p = (async () => {
        const file = module.hdl && this.resolver.resolve(module.hdl.file)
        if (!file) {
          return undefined
        }
        const text = await this.readFile(file.file)
        const nets = parseModuleNets(text, module.moduleName, file.file, new Set(this.index.modules.keys()))
        return nets && { nets, lines: text.split(/\r?\n/) }
      })().catch(() => undefined)
      this.svCache.set(module.moduleName, p)
    }
    return p
  }
}

/** The Verilog name of a FIRRTL signal: the same name, or the one firtool
 *  made unique (`xor` -> `xor_0`) when that is unambiguous. */
function verilogName(nets: ModuleNets, name: string): string | undefined {
  if (nets.declared.has(name)) {
    return name
  }
  const renamed = [...nets.declared].filter((d) => d.startsWith(`${name}_`) && /^\d+$/.test(d.slice(name.length + 1)))
  return renamed.length === 1 ? renamed[0] : undefined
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

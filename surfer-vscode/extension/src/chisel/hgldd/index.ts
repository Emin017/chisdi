import { Expr, HglddFile, HglddInstance, HglddModule, HglddStruct, HglddVariable, SourceRange } from './types'

/** One HDL signal reachable from a source-level variable. */
export interface SignalLeaf {
  /** Source-level path of the element, e.g. `io.a` or `in[0].x`. */
  hglPath: string
  /** Verilog signal name. */
  signal: string
  /** Whether the signal is the variable's whole value rather than a part. */
  whole: boolean
}

/** An element of a source-level variable; `signal` is absent when firtool
 *  replaced the element by a constant. */
export type ElementLeaf = Omit<SignalLeaf, 'signal'> & { signal?: string }

/** A source-level variable that (partly) carries a given HDL signal. */
export interface SignalMatch {
  variable: HglddVariable
  /** Path of the matched element inside its module, including any inlined
   *  scope prefix, e.g. `in[0].x`. */
  hglPath: string
  /** Best source location for the match. */
  location?: SourceRange
  /** Lower is better: 0 whole variable of the same name, 1 whole variable of
   *  another name, 2 element of an aggregate, 3 declared name only. */
  rank: number
}

export interface WaveformResolution {
  /** Leading waveform scopes up to and including the scope that corresponds
   *  to the root module (e.g. `["TOP", "FangShanTestBench"]`). */
  rootScope: string[]
  /** Root module the hierarchy walk started from. */
  root: HglddModule
  /** Verilog instance names from the root down to `module`. */
  instancePath: string[]
  /** Module whose Verilog body declares `signal`. */
  module: HglddModule
  signal: string
  /** Ranked best-first; may be empty when the signal has no debug info
   *  (callers can then fall back to the Verilog declaration). */
  matches: SignalMatch[]
}

export type SourceHit =
  | { kind: 'variable'; module: HglddModule; variable: HglddVariable; hglPath: string; leaves: SignalLeaf[] }
  | { kind: 'instance'; module: HglddModule; instance: HglddInstance; hdlPath: string[] }

export interface InstanceLocation {
  root: HglddModule
  /** Verilog instance names from the root to the module (empty for a root). */
  path: string[]
}

interface FlatVariable {
  variable: HglddVariable
  /** Inlined-scope prefix, e.g. `inner.` */
  prefix: string
}

export interface FlatInstance {
  instance: HglddInstance
  /** Verilog instance path relative to the module (inlined scopes add none). */
  hdlPath: string[]
}

/** Lookup structure over all `.dd` files of one design. */
export class HglddIndex {
  readonly modules = new Map<string, HglddModule>()
  /** The words firtool renames names away from (`input` -> `input_0`), in
   *  lower case, as circt-verilog-lsp-server reports them; until it has,
   *  legalized names are shown as written. */
  reservedWords: ReadonlySet<string> = new Set()
  readonly structs = new Map<string, HglddStruct>()
  private readonly flatVars = new Map<HglddModule, FlatVariable[]>()
  private readonly flatChildren = new Map<HglddModule, FlatInstance[]>()
  private rootsCache?: HglddModule[]
  private sourceEntries?: SourceHit[]

  constructor(files: HglddFile[]) {
    for (const f of files) {
      for (const m of f.modules) {
        this.modules.set(m.moduleName, m)
      }
      for (const s of f.structs) {
        this.structs.set(s.name, s)
      }
    }
  }

  /** Modules never instantiated by another module, i.e. hierarchy tops. */
  roots(): HglddModule[] {
    if (!this.rootsCache) {
      const instantiated = new Set<string>()
      for (const m of this.modules.values()) {
        for (const c of this.children(m)) {
          if (c.instance.moduleName) {
            instantiated.add(c.instance.moduleName)
          }
        }
      }
      this.rootsCache = [...this.modules.values()].filter((m) => !instantiated.has(m.moduleName))
    }
    return this.rootsCache
  }

  /** Maps a full waveform variable path (`TOP.tb.dut.add0.acc`) to the module
   *  declaring it and the source variables carrying it.
   *
   *  Simulators prefix the design with scopes of their own (`TOP`, a
   *  testbench), which the debug info knows nothing about.  If `rootScope` is
   *  given it is taken as that prefix; otherwise the shortest prefix after
   *  which the remaining scopes form a valid instance path is used. */
  resolveWaveformPath(fullPath: string, rootScope?: string[]): WaveformResolution | undefined {
    const parts = fullPath.split('.')
    const signal = parts.pop()
    if (!signal) {
      return undefined
    }

    const attempt = (rootIdx: number, root: HglddModule): WaveformResolution | undefined => {
      const walk = parts.slice(rootIdx + 1)
      let module = root
      for (const name of walk) {
        const next = this.children(module).find((c) => c.hdlPath.length === 1 && c.hdlPath[0] === name)
        const target = next?.instance.moduleName && this.modules.get(next.instance.moduleName)
        if (!target) {
          return undefined
        }
        module = target
      }
      return {
        rootScope: parts.slice(0, rootIdx + 1),
        root,
        instancePath: walk,
        module,
        signal,
        matches: this.signalMatches(module, signal),
      }
    }

    if (rootScope) {
      if (rootScope.length === 0 || rootScope.length > parts.length) {
        return undefined
      }
      if (!rootScope.every((s, i) => parts[i] === s)) {
        return undefined
      }
      for (const root of this.rootCandidates(rootScope[rootScope.length - 1])) {
        const r = attempt(rootScope.length - 1, root)
        if (r) {
          return r
        }
      }
      return undefined
    }

    for (let i = 0; i < parts.length; i++) {
      for (const root of this.rootCandidates(parts[i])) {
        const r = attempt(i, root)
        if (r) {
          return r
        }
      }
    }
    return undefined
  }

  /** Source variables of `module` that carry the Verilog signal `signal`. */
  signalMatches(module: HglddModule, signal: string): SignalMatch[] {
    const out: SignalMatch[] = []
    for (const { variable, prefix } of this.variables(module)) {
      const location = variable.hgl ?? module.hgl
      let matched = false
      for (const leaf of this.leaves(variable)) {
        if (leaf.signal !== signal) {
          continue
        }
        matched = true
        out.push({
          variable,
          hglPath: prefix + leaf.hglPath,
          location,
          rank: leaf.whole ? (variable.name === signal ? 0 : 1) : 2,
        })
      }
      if (!matched && variable.value === undefined && variable.name === signal) {
        out.push({ variable, hglPath: prefix + variable.name, location, rank: 3 })
      }
    }
    return out.sort((a, b) => a.rank - b.rank)
  }

  /** Every HDL signal reachable from `variable`, with its source-level path. */
  leaves(variable: HglddVariable): SignalLeaf[] {
    return this.elements(variable).filter((e): e is SignalLeaf => e.signal !== undefined)
  }

  /** Like `leaves`, plus the elements firtool replaced by a constant (a
   *  `ready` tied to 1, an unused field), which have no signal. */
  elements(variable: HglddVariable): ElementLeaf[] {
    const out: ElementLeaf[] = []
    if (!variable.value) {
      return out
    }
    if (variable.value.kind === 'sig') {
      return [{ hglPath: variable.name, signal: variable.value.name, whole: true }]
    }
    const constant = (p: string, typeName: string | undefined, arrayLevels: number, depth: number) => {
      const struct = typeName === undefined ? undefined : this.structs.get(typeName)
      if (arrayLevels > 0 || depth > 64) {
        return // the element count of a constant array is not recorded
      }
      if (!struct) {
        out.push({ hglPath: p, whole: false })
        return
      }
      struct.fields.forEach((f) => constant(`${p}.${f.name}`, f.typeName, unpackedLevels(f), depth + 1))
    }
    const walk = (e: Expr, p: string, typeName: string | undefined, arrayLevels: number) => {
      if (e.kind === 'sig') {
        out.push({ hglPath: p, signal: e.name, whole: false })
        return
      }
      if (e.kind === 'const') {
        if (p !== variable.name) {
          constant(p, typeName, arrayLevels, 0)
        }
        return
      }
      if (e.kind !== 'op') {
        return
      }
      if (e.opcode !== "'{") {
        // Some other operator (concatenation, slicing, ...): the operands
        // contribute to the variable but have no element path of their own.
        e.operands.forEach((o) => o.kind !== 'const' && walk(o, p, undefined, 0))
        return
      }
      if (arrayLevels > 0) {
        e.operands.forEach((o, i) => walk(o, `${p}[${i}]`, typeName, arrayLevels - 1))
        return
      }
      const struct = typeName === undefined ? undefined : this.structs.get(typeName)
      if (struct && struct.fields.length === e.operands.length) {
        e.operands.forEach((o, i) => {
          const f = struct.fields[i]
          walk(o, `${p}.${f.name}`, f.typeName, unpackedLevels(f))
        })
        return
      }
      e.operands.forEach((o, i) => walk(o, `${p}[${i}]`, undefined, 0))
    }
    walk(variable.value, variable.name, variable.typeName, unpackedLevels(variable))
    return out
  }

  /** All places `moduleName` is instantiated, as paths from a root. */
  instanceLocations(moduleName: string, limit = 10000): InstanceLocation[] {
    const out: InstanceLocation[] = []
    const visit = (root: HglddModule, m: HglddModule, p: string[], depth: number) => {
      if (out.length >= limit || depth > 256) {
        return
      }
      if (m.moduleName === moduleName) {
        out.push({ root, path: p })
      }
      for (const c of this.children(m)) {
        const sub = c.instance.moduleName && this.modules.get(c.instance.moduleName)
        if (sub) {
          visit(root, sub, [...p, ...c.hdlPath], depth + 1)
        }
      }
    }
    for (const r of this.roots()) {
      visit(r, r, [], 0)
    }
    return out
  }

  /** Variables and instances whose source location covers `line` (1-based)
   *  in `file`.  Files are matched on their longest common path suffix, since
   *  debug info often names paths inside a build sandbox. */
  findBySource(file: string, line: number): SourceHit[] {
    const query = splitPath(file)
    let best = 0
    let hits: SourceHit[] = []
    for (const hit of this.allSourceEntries()) {
      const loc = hit.kind === 'variable' ? hit.variable.hgl : hit.instance.hgl
      if (!loc || line < loc.beginLine || line > (loc.endLine ?? loc.beginLine)) {
        continue
      }
      const score = commonSuffix(query, splitPath(loc.file))
      if (score === 0 || score < best) {
        continue
      }
      if (score > best) {
        best = score
        hits = []
      }
      hits.push(hit)
    }
    return hits
  }

  private rootCandidates(scopeName: string): HglddModule[] {
    // Simulators name the top scope after its module (Verilator: TOP.<module>),
    // so a module of that name is tried before the generic roots.
    const named = this.modules.get(scopeName)
    const roots = this.roots().filter((r) => r !== named)
    return named ? [named, ...roots] : roots
  }

  /** Variables of a module including those of inlined scopes. */
  variables(module: HglddModule): FlatVariable[] {
    let v = this.flatVars.get(module)
    if (!v) {
      this.flatten(module)
      v = this.flatVars.get(module)!
    }
    return v
  }

  /** Non-inlined child instances, looking through inlined scopes. */
  children(module: HglddModule): FlatInstance[] {
    let c = this.flatChildren.get(module)
    if (!c) {
      this.flatten(module)
      c = this.flatChildren.get(module)!
    }
    return c
  }

  private flatten(module: HglddModule) {
    const vars: FlatVariable[] = []
    const kids: FlatInstance[] = []
    const visit = (body: { variables: HglddVariable[]; children: HglddInstance[] }, prefix: string) => {
      for (const variable of body.variables) {
        vars.push({ variable, prefix })
      }
      for (const instance of body.children) {
        if (instance.inlineBody) {
          visit(instance.inlineBody, `${prefix}${instance.name}.`)
        } else {
          kids.push({ instance, hdlPath: [instance.hdlName] })
        }
      }
    }
    visit(module, '')
    this.flatVars.set(module, vars)
    this.flatChildren.set(module, kids)
  }

  private allSourceEntries(): SourceHit[] {
    if (!this.sourceEntries) {
      const entries: SourceHit[] = []
      for (const module of this.modules.values()) {
        for (const { variable, prefix } of this.variables(module)) {
          entries.push({
            kind: 'variable',
            module,
            variable,
            hglPath: prefix + variable.name,
            leaves: this.leaves(variable).map((l) => ({ ...l, hglPath: prefix + l.hglPath })),
          })
        }
        for (const c of this.children(module)) {
          entries.push({ kind: 'instance', module, instance: c.instance, hdlPath: c.hdlPath })
        }
      }
      this.sourceEntries = entries
    }
    return this.sourceEntries
  }
}

function unpackedLevels(v: HglddVariable): number {
  return v.unpackedRange ? Math.floor(v.unpackedRange.length / 2) : 0
}

function splitPath(p: string): string[] {
  return p.split(/[\\/]+/).filter((s) => s !== '' && s !== '.')
}

function commonSuffix(a: string[], b: string[]): number {
  let n = 0
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) {
    n++
  }
  return n
}

/** Joins a waveform path the way Surfer's `full_path_string_no_index` does. */
export function waveformPath(rootScope: string[], instancePath: string[], signal: string): string {
  return [...rootScope, ...instancePath, signal].join('.')
}

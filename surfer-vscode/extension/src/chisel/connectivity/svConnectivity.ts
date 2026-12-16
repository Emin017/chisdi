// Stopgap driver/load analysis over firtool's emitted SystemVerilog.
//
// This is a line-based reading of firtool's own, very regular output format
// (one declaration or assignment per statement, `Mod inst (.port (expr), ...)`
// instances), not a Verilog parser.  It exists so that "Add drivers" / "Add
// loads" work before a connectivity query in circt-verilog-lsp-server is
// available; `ConnectivityProvider` is the seam where that replaces it.
import { FlatInstance, HglddIndex } from '../hgldd/index'
import { HglddModule } from '../hgldd/types'

/** A signal in a particular instance: Verilog instance names from the root. */
export interface SignalRef {
  instancePath: string[]
  signal: string
}

export interface ConnectionHit extends SignalRef {
  /** 1-based line of the statement that relates the two signals. */
  line: number
  /** Verilog file of that statement. */
  file: string
  kind: 'assign' | 'procedural' | 'condition' | 'port'
}

export interface ConnectivityProvider {
  drivers(root: HglddModule, at: SignalRef): Promise<ConnectionHit[]>
  loads(root: HglddModule, at: SignalRef): Promise<ConnectionHit[]>
}

export type Direction = 'input' | 'output' | 'inout' | 'ref'

export interface Statement {
  lhs: string
  /** Identifiers read by the right-hand side. */
  rhs: Set<string>
  /** Identifiers in enclosing `if`/`case` conditions (procedural only). */
  conditions: Set<string>
  line: number
  procedural: boolean
}

export interface InstanceConn {
  instance: string
  module: string
  /** Port name -> identifiers in the connected expression. */
  ports: Map<string, { ids: Set<string>; line: number }>
}

/** What one Verilog module says about its own nets. */
export interface ModuleNets {
  file: string
  ports: Map<string, Direction>
  declared: Set<string>
  statements: Statement[]
  instances: InstanceConn[]
}

const IDENT = /[A-Za-z_][A-Za-z0-9_$]*/g
const SIZED_LITERAL = /\d*'[sS]?[bBoOdDhH][0-9a-fA-FxXzZ_?]+/g

/** Parses `module <name>` out of `svText`.  `knownModules` decides which
 *  `A b (` lines are instances. */
export function parseModuleNets(svText: string, moduleName: string, file: string, knownModules: Set<string>): ModuleNets | undefined {
  const lines = svText.split(/\r?\n/).map((l) => {
    const i = l.indexOf('//')
    return i < 0 ? l : l.slice(0, i)
  })
  const start = lines.findIndex((l) => new RegExp(`^\\s*module\\s+${escapeRe(moduleName)}\\b`).test(l))
  if (start < 0) {
    return undefined
  }
  const nets: ModuleNets = { file, ports: new Map(), declared: new Set(), statements: [], instances: [] }

  // Header: `input [7:0] a,` / continuation `b,` / closing `);`
  let i = start + 1
  let dir: Direction | undefined
  for (; i < lines.length; i++) {
    const code = lines[i]
    const d = /^\s*(input|output|inout)\b/.exec(code)
    if (d) {
      dir = d[1] as Direction
    }
    const name = /([A-Za-z_][\w$]*)\s*,?\s*$/.exec(code.replace(/\)\s*;\s*$/, ''))
    if (dir && name && !/^(input|output|inout|wire|reg|logic|signed)$/.test(name[1])) {
      nets.ports.set(name[1], dir)
      nets.declared.add(name[1])
    }
    if (/\)\s*;/.test(code)) {
      i++
      break
    }
  }

  const conds: { indent: number; ids: Set<string> }[] = []
  let initialDepth = 0
  for (; i < lines.length; i++) {
    let code = lines[i]
    const line = i + 1
    if (/^\s*endmodule\b/.test(code)) {
      break
    }
    if (code.trim() === '' || /^\s*`/.test(code)) {
      continue
    }
    // Skip `initial` blocks: they hold randomized start-up values, not logic.
    if (initialDepth > 0 || /^\s*initial\b/.test(code)) {
      initialDepth += count(code, /\bbegin\b/g) - count(code, /\bend\b/g)
      continue
    }

    // Instance: `Mod inst (` ... `);`
    const inst = /^\s*([A-Za-z_][\w$]*)\s+(?:#\(.*?\)\s+)?([A-Za-z_][\w$]*)\s*\($/.exec(code.trimEnd())
    if (inst && knownModules.has(inst[1])) {
      const conn: InstanceConn = { instance: inst[2], module: inst[1], ports: new Map() }
      for (i++; i < lines.length && !/^\s*\)\s*;/.test(lines[i]); i++) {
        let text = lines[i]
        const portLine = i + 1
        // A connection may wrap; join until its parentheses balance.
        while (balance(text) > 0 && i + 1 < lines.length && !/^\s*\)\s*;/.test(lines[i + 1])) {
          text += ' ' + lines[++i]
        }
        const m = /\.\s*([A-Za-z_][\w$]*)\s*\(([\s\S]*)\)\s*,?\s*$/.exec(text)
        if (m) {
          conn.ports.set(m[1], { ids: identifiers(m[2]), line: portLine })
        }
      }
      nets.instances.push(conn)
      continue
    }

    // Join wrapped statements (`wire x =` / `assign x =` continued below).
    const startsStatement = /^\s*(assign\b|automatic\b|wire\b|reg\b|logic\b|[A-Za-z_][\w$]*\s*(\[[^\]]*\]\s*)*<?=)/.test(code)
    while (startsStatement && !code.includes(';') && i + 1 < lines.length) {
      code += ' ' + lines[++i]
    }

    const indent = code.length - code.trimStart().length
    const trimmed = code.trim()

    // Declarations without and with initializer.
    // `automatic` declares a temporary inside procedural code.
    const decl = /^(?:automatic\s+)?(?:wire|reg|logic)\b(?:\s+signed)?\s*(?:\[[^\]]*\]\s*)*([A-Za-z_][\w$]*)\s*(?:\[[^\]]*\]\s*)*(=\s*([\s\S]*?))?;$/.exec(trimmed)
    if (decl) {
      nets.declared.add(decl[1])
      if (decl[2]) {
        nets.statements.push(stmt(decl[1], decl[3], new Set(), line, false))
      }
      continue
    }
    const assign = /^assign\s+([A-Za-z_][\w$]*)\s*((?:\[[^\]]*\]\s*)*)=\s*([\s\S]*?);$/.exec(trimmed)
    if (assign) {
      // Index expressions on the left (`m[a] = x`) are read, not written.
      nets.statements.push(stmt(assign[1], `${assign[3]} ${assign[2]}`, new Set(), line, false))
      continue
    }

    // Procedural code: track enclosing conditions by indentation.  A bare
    // `end` closes a block but not its `if`: firtool puts the matching
    // `else` on the next line, so leave the condition stack to that line.
    if (/^end\b/.test(trimmed) && !/\belse\b/.test(trimmed)) {
      continue
    }
    const isElse = /^(end\s+)?else\b/.test(trimmed)
    while (conds.length > 0 && (conds[conds.length - 1].indent > indent || (!isElse && conds[conds.length - 1].indent === indent))) {
      conds.pop()
    }
    const cond = /\b(?:if|case[zx]?)\s*\(([\s\S]*)\)/.exec(trimmed)
    let condIds: Set<string> | undefined
    if (cond) {
      condIds = identifiers(balancedPrefix(cond[1]))
      const top = conds[conds.length - 1]
      if (isElse && top && top.indent === indent) {
        condIds.forEach((x) => top.ids.add(x))
      } else {
        conds.push({ indent, ids: condIds })
      }
    }
    const proc = /(?:^|\)\s*|\belse\s+|\bbegin\s+|:\s*)([A-Za-z_][\w$]*)\s*((?:\[[^\]]*\]\s*)*)<?=\s*([^=][\s\S]*?);$/.exec(trimmed)
    if (proc && !/^(assign|automatic|wire|reg|logic|for)\b/.test(trimmed)) {
      const enclosing = new Set<string>()
      for (const c of conds) {
        if (c.indent < indent || c.ids === condIds) {
          c.ids.forEach((x) => enclosing.add(x))
        }
      }
      nets.statements.push(stmt(proc[1], `${proc[3]} ${proc[2]}`, enclosing, line, true))
    }
  }
  return nets
}

/** Produces the per-module connectivity of one module; `known` holds the
 *  names of all modules of the design. */
export type NetsLoader = (module: HglddModule, known: Set<string>) => Promise<ModuleNets | undefined>

/** Drivers and loads across the design: per-module connectivity from a
 *  `NetsLoader`, combined across instance boundaries through the HGLDD
 *  hierarchy. */
export class HierarchyConnectivity implements ConnectivityProvider {
  private readonly cache = new Map<string, Promise<ModuleNets | undefined>>()

  constructor(
    protected readonly index: HglddIndex,
    private readonly loadNets: NetsLoader,
    /** Signals starting with `_` are usually not traced by simulators
     *  (Verilator needs --trace-underscore), so they are looked through up to
     *  this many steps instead of being reported. */
    private readonly internalDepth = 4
  ) {}

  async drivers(root: HglddModule, at: SignalRef): Promise<ConnectionHit[]> {
    return this.follow(root, at, 'drivers')
  }

  async loads(root: HglddModule, at: SignalRef): Promise<ConnectionHit[]> {
    return this.follow(root, at, 'loads')
  }

  private async follow(root: HglddModule, at: SignalRef, dir: 'drivers' | 'loads'): Promise<ConnectionHit[]> {
    const out: ConnectionHit[] = []
    const seen = new Set<string>([key(at)])
    let frontier: SignalRef[] = [at]
    for (let depth = 0; depth <= this.internalDepth && frontier.length > 0; depth++) {
      const next: SignalRef[] = []
      for (const ref of frontier) {
        const step = dir === 'drivers' ? await this.driversStep(root, ref) : await this.loadsStep(root, ref)
        for (const hit of step) {
          if (seen.has(key(hit))) {
            continue
          }
          seen.add(key(hit))
          if (hit.signal.startsWith('_') && depth < this.internalDepth) {
            next.push(hit)
          } else {
            out.push(hit)
          }
        }
      }
      frontier = next
    }
    return out
  }

  private async driversStep(root: HglddModule, at: SignalRef): Promise<ConnectionHit[]> {
    const module = this.moduleAt(root, at.instancePath)
    const nets = module && (await this.nets(module))
    if (!module || !nets) {
      return []
    }
    const hits: ConnectionHit[] = []
    const here = (signal: string, line: number, kind: ConnectionHit['kind']) =>
      hits.push({ instancePath: at.instancePath, signal, line, file: nets.file, kind })

    for (const s of nets.statements) {
      if (s.lhs !== at.signal) {
        continue
      }
      s.rhs.forEach((id) => nets.declared.has(id) && here(id, s.line, s.procedural ? 'procedural' : 'assign'))
      s.conditions.forEach((id) => nets.declared.has(id) && here(id, s.line, 'condition'))
    }
    // Driven by a child instance's output port.
    for (const inst of nets.instances) {
      const child = this.index.modules.get(inst.module)
      const childNets = child && (await this.nets(child))
      for (const [port, conn] of inst.ports) {
        if (conn.ids.has(at.signal) && childNets?.ports.get(port) === 'output') {
          hits.push({ instancePath: [...at.instancePath, inst.instance], signal: port, line: conn.line, file: nets.file, kind: 'port' })
        }
      }
    }
    // An input port is driven by the parent's connection.
    if (nets.ports.get(at.signal) === 'input' && at.instancePath.length > 0) {
      hits.push(...(await this.parentConnection(root, at)))
    }
    return hits
  }

  private async loadsStep(root: HglddModule, at: SignalRef): Promise<ConnectionHit[]> {
    const module = this.moduleAt(root, at.instancePath)
    const nets = module && (await this.nets(module))
    if (!module || !nets) {
      return []
    }
    const hits: ConnectionHit[] = []
    for (const s of nets.statements) {
      if (s.rhs.has(at.signal) || s.conditions.has(at.signal)) {
        hits.push({
          instancePath: at.instancePath,
          signal: s.lhs,
          line: s.line,
          file: nets.file,
          kind: s.rhs.has(at.signal) ? (s.procedural ? 'procedural' : 'assign') : 'condition',
        })
      }
    }
    // Read by a child instance's input port.
    for (const inst of nets.instances) {
      const child = this.index.modules.get(inst.module)
      const childNets = child && (await this.nets(child))
      for (const [port, conn] of inst.ports) {
        if (conn.ids.has(at.signal) && childNets?.ports.get(port) === 'input') {
          hits.push({ instancePath: [...at.instancePath, inst.instance], signal: port, line: conn.line, file: nets.file, kind: 'port' })
        }
      }
    }
    // An output port is read by whatever the parent connects it to.
    if (nets.ports.get(at.signal) === 'output' && at.instancePath.length > 0) {
      hits.push(...(await this.parentConnection(root, at)))
    }
    return hits
  }

  /** Signals of the parent connected to port `at.signal` of instance `at`. */
  private async parentConnection(root: HglddModule, at: SignalRef): Promise<ConnectionHit[]> {
    const parentPath = at.instancePath.slice(0, -1)
    const instName = at.instancePath[at.instancePath.length - 1]
    const parent = this.moduleAt(root, parentPath)
    const nets = parent && (await this.nets(parent))
    const conn = nets?.instances.find((x) => x.instance === instName)?.ports.get(at.signal)
    if (!nets || !conn) {
      return []
    }
    return [...conn.ids]
      .filter((id) => nets.declared.has(id))
      .map((signal) => ({ instancePath: parentPath, signal, line: conn.line, file: nets.file, kind: 'port' as const }))
  }

  private moduleAt(root: HglddModule, path: string[]): HglddModule | undefined {
    return moduleAtPath(this.index, root, path)
  }

  private nets(module: HglddModule): Promise<ModuleNets | undefined> {
    let p = this.cache.get(module.moduleName)
    if (!p) {
      p = this.loadNets(module, new Set(this.index.modules.keys()))
      this.cache.set(module.moduleName, p)
    }
    return p
  }
}

/** The module instantiated at Verilog instance path `path` below `root`. */
export function moduleAtPath(index: HglddIndex, root: HglddModule, path: string[]): HglddModule | undefined {
  let m: HglddModule | undefined = root
  for (const name of path) {
    const child: FlatInstance | undefined = m && index.children(m).find((c) => c.hdlPath.length === 1 && c.hdlPath[0] === name)
    m = child?.instance.moduleName ? index.modules.get(child.instance.moduleName) : undefined
  }
  return m
}

/** Connectivity read from firtool's emitted Verilog (the stopgap). */
export class SvConnectivity extends HierarchyConnectivity {
  constructor(
    index: HglddIndex,
    /** Returns the Verilog text of a module's file, or undefined. */
    readSv: (module: HglddModule) => Promise<{ file: string; text: string } | undefined>,
    internalDepth = 4
  ) {
    super(
      index,
      async (module, known) => {
        const sv = await readSv(module)
        return sv ? parseModuleNets(sv.text, module.moduleName, sv.file, known) : undefined
      },
      internalDepth
    )
  }
}

function stmt(lhs: string, rhs: string, conditions: Set<string>, line: number, procedural: boolean): Statement {
  return { lhs, rhs: identifiers(rhs), conditions, line, procedural }
}

/** Identifiers in an expression, without literals, macros and system calls. */
function identifiers(expr: string): Set<string> {
  const cleaned = expr
    .replace(SIZED_LITERAL, ' ')
    .replace(/`[A-Za-z_][\w$]*/g, ' ')
    .replace(/\$[A-Za-z_][\w$]*/g, ' ')
    .replace(/"(?:[^"\\]|\\.)*"/g, ' ')
  return new Set(cleaned.match(IDENT) ?? [])
}

/** The part of `s` up to the parenthesis closing an already opened one. */
function balancedPrefix(s: string): string {
  let depth = 1
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') {
      depth++
    } else if (s[i] === ')' && --depth === 0) {
      return s.slice(0, i)
    }
  }
  return s
}

function balance(s: string): number {
  return count(s, /\(/g) - count(s, /\)/g)
}

function count(s: string, re: RegExp): number {
  return (s.match(re) ?? []).length
}

function key(r: SignalRef): string {
  return [...r.instancePath, r.signal].join('.')
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Drivers and loads across the design's hierarchy, combining per-module
// connectivity from circt-verilog-lsp-server (`circt/moduleConnectivity`)
// across instance boundaries through the HGLDD hierarchy.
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

export type NetsLoader = (
  module: HglddModule,
  known: Set<string>
) => Promise<ModuleNets | undefined>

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

  private async follow(
    root: HglddModule,
    at: SignalRef,
    dir: 'drivers' | 'loads'
  ): Promise<ConnectionHit[]> {
    const out: ConnectionHit[] = []
    const seen = new Set<string>([key(at)])
    let frontier: SignalRef[] = [at]
    for (let depth = 0; depth <= this.internalDepth && frontier.length > 0; depth++) {
      const next: SignalRef[] = []
      for (const ref of frontier) {
        const step =
          dir === 'drivers' ? await this.driversStep(root, ref) : await this.loadsStep(root, ref)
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
      s.rhs.forEach(
        (id) => nets.declared.has(id) && here(id, s.line, s.procedural ? 'procedural' : 'assign')
      )
      s.conditions.forEach((id) => nets.declared.has(id) && here(id, s.line, 'condition'))
    }
    // Driven by a child instance's output port.
    for (const inst of nets.instances) {
      const child = this.index.modules.get(inst.module)
      const childNets = child && (await this.nets(child))
      for (const [port, conn] of inst.ports) {
        if (conn.ids.has(at.signal) && childNets?.ports.get(port) === 'output') {
          hits.push({
            instancePath: [...at.instancePath, inst.instance],
            signal: port,
            line: conn.line,
            file: nets.file,
            kind: 'port',
          })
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
          hits.push({
            instancePath: [...at.instancePath, inst.instance],
            signal: port,
            line: conn.line,
            file: nets.file,
            kind: 'port',
          })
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
      .map((signal) => ({
        instancePath: parentPath,
        signal,
        line: conn.line,
        file: nets.file,
        kind: 'port' as const,
      }))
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
export function moduleAtPath(
  index: HglddIndex,
  root: HglddModule,
  path: string[]
): HglddModule | undefined {
  let m: HglddModule | undefined = root
  for (const name of path) {
    const child: FlatInstance | undefined =
      m && index.children(m).find((c) => c.hdlPath.length === 1 && c.hdlPath[0] === name)
    m = child?.instance.moduleName ? index.modules.get(child.instance.moduleName) : undefined
  }
  return m
}

function key(r: SignalRef): string {
  return [...r.instancePath, r.signal].join('.')
}

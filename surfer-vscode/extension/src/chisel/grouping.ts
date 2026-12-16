// Shows Chisel bundles as nested waveform groups named by their full source
// path (`io.input` > `io.input.bits` > `io.input.bits.srcBundle`), using the
// `add_group` WCP command of the Surfer fork.
import { BundleNode, bundleOf, moduleContents, portName, sourcePath } from './hgldd/bundles'

export { portName }
import { HglddIndex, waveformPath } from './hgldd/index'
import { HglddModule, HglddVariable } from './hgldd/types'

/** A group in the viewer's variable list (WCP `set_variable_groups`). */
export interface VariableGroup {
  name: string
  variables: string[]
  groups: VariableGroup[]
}

/** What grouping needs from a waveform viewer connection. */
export interface GroupTarget {
  /** Adds variables by full path; returns the ids of those that exist. */
  addItems(items: string[]): Promise<number[]>
  /** Groups items (variables or groups); returns the group's id. */
  addGroup(name: string, items: number[]): Promise<number>
}

/** Where a module instance sits: `instancePath` leads from `root` to
 *  `module`, and `rootScope` is the waveform scope of `root`. */
export interface Placement {
  root: HglddModule
  rootScope: string[]
  instancePath: string[]
  module: HglddModule
}

export type GroupInfo = ({ kind: 'bundle'; node: BundleNode } | { kind: 'instance' }) & Placement

/** A bundle field as signals: the port and HGLDD's signal, which firtool
 *  often makes a copy of the port (`input_x_0`, `_output_x_output`). */
export interface FieldSignals {
  field: string
  signals: string[]
}

export class BundleGrouper {
  constructor(
    private readonly index: HglddIndex,
    /** Ports of a module's Verilog. */
    private readonly portsOf: (module: HglddModule) => Promise<Set<string>>,
    /** Called for every group created, with the ids it holds. */
    private readonly register: (id: number, info: GroupInfo, members: number[]) => void
  ) {}

  /** Adds a bundle's signals and groups them, the top group named `topName`.
   *  With `existing`, signals already displayed (Verilog name -> item id)
   *  are grouped instead of added. */
  async addBundle(
    target: GroupTarget,
    at: Placement,
    node: BundleNode,
    topName: string,
    existing?: Map<string, number>
  ): Promise<number | undefined> {
    const ports = await this.portsOf(at.module)
    const build = async (n: BundleNode, name: string): Promise<number | undefined> => {
      const members: number[] = []
      for (const it of n.items) {
        if (it.kind === 'group') {
          const g = await build(it.node, it.node.name)
          if (g !== undefined) {
            members.push(g)
          }
          continue
        }
        const port = portName(n.variable, it.name)
        // A field firtool made constant has no HGLDD signal: `it.signal` is
        // then the name its port or wire would have, which the dump may lack.
        const signal = ports.has(port) ? port : it.signal
        if (existing) {
          // Both the port and firtool's copy of it may be displayed.
          const copy = it.constant && ports.has(port) && !ports.has(constantCopy(port)) ? constantCopy(port) : undefined
          for (const id of new Set([existing.get(signal), existing.get(it.signal), copy === undefined ? undefined : existing.get(copy)])) {
            if (id !== undefined) {
              members.push(id)
            }
          }
          continue
        }
        if (!signal.startsWith('_')) {
          const id = (await target.addItems([waveformPath(at.rootScope, at.instancePath, signal)]))[0]
          if (id !== undefined) {
            members.push(id)
          }
        }
      }
      if (members.length === 0) {
        return undefined
      }
      const id = await target.addGroup(name, members)
      this.register(id, { kind: 'bundle', node: n, ...at }, members)
      return id
    }
    return build(node, topName)
  }

  /** Adds an instance as a group: its bundles nested, then its other
   *  source-level variables. */
  async addInstance(target: GroupTarget, at: Placement, label: string): Promise<number | undefined> {
    const members: number[] = []
    for (const c of moduleContents(this.index, at.module)) {
      if (c.kind === 'bundle') {
        const g = await this.addBundle(target, at, c.node, c.node.name)
        if (g !== undefined) {
          members.push(g)
        }
      } else if (!c.signal.startsWith('_')) {
        const id = (await target.addItems([waveformPath(at.rootScope, at.instancePath, c.signal)]))[0]
        if (id !== undefined) {
          members.push(id)
        }
      }
    }
    if (members.length === 0) {
      return undefined
    }
    const id = await target.addGroup(label, members)
    this.register(id, { kind: 'instance', ...at }, members)
    return id
  }

  /** Groups already displayed signals by the bundles they belong to.
   *  `items` are variables by id and full waveform path.  Returns the number
   *  of bundles grouped. */
  async regroup(target: GroupTarget, items: { id: number; path: string }[], rootScope?: string[]): Promise<number> {
    const byBundle = new Map<string, { at: Placement; variable: HglddVariable; ids: Map<string, number>; leaves: Set<string> }>()
    for (const item of items) {
      const res = this.index.resolveWaveformPath(item.path, rootScope)
      if (!res) {
        continue
      }
      const leaf = await this.leafFor(res.module, res.signal)
      if (!leaf) {
        continue
      }
      const key = [...res.rootScope, ...res.instancePath, leaf.variable.name].join('.')
      let entry = byBundle.get(key)
      if (!entry) {
        entry = {
          at: { root: res.root, rootScope: res.rootScope, instancePath: res.instancePath, module: res.module },
          variable: leaf.variable,
          ids: new Map(),
          leaves: new Set(),
        }
        byBundle.set(key, entry)
      }
      entry.ids.set(res.signal, item.id)
      entry.leaves.add(leaf.signal)
    }
    let count = 0
    for (const { at, variable, ids, leaves } of byBundle.values()) {
      const node = bundleOf(this.index, variable, '', leaves)
      if (node && (await this.addBundle(target, at, node, bundleTitle(at, node), ids)) !== undefined) {
        count++
      }
    }
    return count
  }

  /** The bundles of a module as groups for Surfer's variable list: each
   *  field as its port and the copy firtool keeps of it. */
  async variableGroups(module: HglddModule): Promise<VariableGroup[]> {
    const ports = await this.portsOf(module)
    const convert = (n: BundleNode): VariableGroup => {
      const group: VariableGroup = { name: n.name, variables: [], groups: [] }
      for (const it of n.items) {
        if (it.kind === 'group') {
          group.groups.push(convert(it.node))
          continue
        }
        const port = portName(n.variable, it.name)
        // `it.signal` is the port's name when the field is constant.
        const copy = it.constant ? (ports.has(constantCopy(port)) ? port : constantCopy(port)) : it.signal
        for (const name of ports.has(port) ? [port, copy] : [it.signal]) {
          if (!group.variables.includes(name)) {
            group.variables.push(name)
          }
        }
      }
      return group
    }
    return moduleContents(this.index, module).flatMap((c) => (c.kind === 'bundle' ? [convert(c.node)] : []))
  }

  /** The bundle of `module` (nested ones included) called `name`. */
  findBundle(module: HglddModule, name: string): BundleNode | undefined {
    const search = (n: BundleNode): BundleNode | undefined => {
      if (n.name === name) {
        return n
      }
      for (const it of n.items) {
        const found = it.kind === 'group' ? search(it.node) : undefined
        if (found) {
          return found
        }
      }
      return undefined
    }
    for (const c of moduleContents(this.index, module)) {
      const found = c.kind === 'bundle' ? search(c.node) : undefined
      if (found) {
        return found
      }
    }
    return undefined
  }

  /** The signals of each field of a bundle, for connection lookups. */
  async fieldSignals(at: Placement, node: BundleNode): Promise<FieldSignals[]> {
    const ports = await this.portsOf(at.module)
    const out: FieldSignals[] = []
    const visit = (n: BundleNode) => {
      for (const it of n.items) {
        if (it.kind === 'group') {
          visit(it.node)
        } else {
          const port = portName(n.variable, it.name)
          out.push({ field: it.name, signals: [...new Set(ports.has(port) ? [port, it.signal] : [it.signal])] })
        }
      }
    }
    visit(node)
    return out
  }

  /** The bundle leaf a Verilog signal of `module` is: by HGLDD's signal, or
   *  by the port firtool names after the field (`input_bits_rs1`). */
  private async leafFor(module: HglddModule, signal: string) {
    const ports = await this.portsOf(module)
    let copy: { variable: HglddVariable; signal: string } | undefined
    for (const { variable } of this.index.variables(module)) {
      for (const l of this.index.elements(variable)) {
        if (l.whole) {
          continue
        }
        const port = portName(variable, sourcePath(l.hglPath, variable, this.index.reservedWords).join('.').replace(/\.\[/g, '['))
        if (l.signal === signal || ((ports.has(signal) || l.signal === undefined) && port === signal)) {
          return { variable, signal: l.signal ?? signal }
        }
        // firtool's copy of a port whose field it made constant.
        if (l.signal === undefined && signal === constantCopy(port) && ports.has(port) && !ports.has(signal)) {
          copy = { variable, signal: port }
        }
      }
    }
    return copy
  }
}

/** The wire firtool keeps beside a port it drives with a constant
 *  (`wire input_ready_0 = 1'h1` for port `input_ready`). */
function constantCopy(port: string): string {
  return `${port}_0`
}

/** Name of a top-level bundle group: the instance path below the design top,
 *  then the bundle's source path, e.g. `dut.exu.alu.io.input`. */
export function bundleTitle(at: Placement, node: BundleNode): string {
  return [...at.instancePath, node.name].join('.')
}

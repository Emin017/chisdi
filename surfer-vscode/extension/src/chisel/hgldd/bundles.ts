// Source-level bundle structure of HGLDD variables, used to show the Verilog
// signals of a Chisel Bundle/Vec as nested groups in the waveform.
import { HglddIndex } from './index'
import { HglddModule, HglddVariable } from './types'

/** The Chisel name of a name firtool may have legalized: firtool renames a
 *  name that is one of `reserved` (lower case; the comparison ignores case)
 *  by appending `_<n>` (`input` -> `input_0`).  Only those are mapped
 *  back, so that a user name such as `data_0` is left alone. */
export function sourceName(name: string, reserved: ReadonlySet<string>): string {
  const m = /^(.*)_\d+$/.exec(name)
  return m && reserved.has(m[1].toLowerCase()) ? m[1] : name
}

/** Whether `variable` is a port of a FixedIORawModule/FixedIOModule, whose
 *  `io` Chisel flattens into the module's ports (`io.input` is port `input`).
 *  Chisel locates those ports at the `IO(...)` call in FixedIOModule.scala. */
export function isFlatIo(variable: HglddVariable): boolean {
  return /[\\/]FixedIOModule\.scala$/.test(variable.hgl?.file ?? '')
}

export type BundleItem =
  | { kind: 'group'; node: BundleNode }
  | {
      kind: 'signal'
      /** HGLDD's signal; for a `constant` field, the port named after it. */
      signal: string
      name: string
      /** firtool replaced the field by a constant, so only its port (if the
       *  variable is a port) can be shown. */
      constant?: boolean
    }

export interface BundleNode {
  /** Source path components, e.g. `["io", "input", "bits"]` or `["in", "[0]"]`. */
  path: string[]
  /** Full source name, e.g. `io.input.bits` or `in[0]`. */
  name: string
  /** Fields in declaration order. */
  items: BundleItem[]
  /** The HGLDD variable the bundle belongs to. */
  variable: HglddVariable
}

/** Joins path components: `["in", "[0]", "x"]` -> `in[0].x`. */
export function joinPath(path: string[]): string {
  return path.reduce((acc, c) => (acc === '' ? c : c.startsWith('[') ? `${acc}${c}` : `${acc}.${c}`), '')
}

/** Splits an HGLDD element path `input_0.bits.rs1` / `in[0].x` into source
 *  components, adding the `io` that FixedIO modules flatten away. */
export function sourcePath(hglPath: string, variable: HglddVariable, reserved: ReadonlySet<string>): string[] {
  const comps = (hglPath.match(/\[\d+\]|[^.[\]]+/g) ?? []).map((c, i) => (i === 0 ? sourceName(c, reserved) : c))
  return isFlatIo(variable) ? ['io', ...comps] : comps
}

/** The Verilog port firtool makes for a bundle field: `io.input.bits.rs1` of
 *  a FixedIO module is port `input_bits_rs1`; `io.a[0]` is `io_a_0`. */
export function portName(variable: HglddVariable, fieldName: string): string {
  const name = isFlatIo(variable) ? fieldName.replace(/^io\./, '') : fieldName
  return name.replace(/\[(\d+)\]/g, '_$1').replace(/\./g, '_')
}

/** The bundle tree of an aggregate variable, or undefined for a scalar.
 *  `only` restricts it to these Verilog signals (e.g. those displayed). */
export function bundleOf(index: HglddIndex, variable: HglddVariable, prefix = '', only?: Set<string>): BundleNode | undefined {
  const leaves = index
    .elements(variable)
    .filter((l) => !l.whole)
    .map((l) => {
      const comps = sourcePath(l.hglPath.slice(prefix.length), variable, index.reservedWords)
      return { comps, signal: l.signal ?? portName(variable, joinPath(comps)), constant: l.signal === undefined }
    })
    .filter((l) => !only || only.has(l.signal))
  if (leaves.length === 0) {
    return undefined
  }
  const rootLen = isFlatIo(variable) ? 2 : 1
  const root: BundleNode = { path: leaves[0].comps.slice(0, rootLen), name: '', items: [], variable }
  root.name = joinPath(root.path)
  for (const leaf of leaves) {
    let node = root
    for (let i = rootLen; i < leaf.comps.length - 1; i++) {
      const path = leaf.comps.slice(0, i + 1)
      let child = node.items.find(
        (it): it is { kind: 'group'; node: BundleNode } => it.kind === 'group' && it.node.path.join('\0') === path.join('\0')
      )?.node
      if (!child) {
        child = { path, name: joinPath(path), items: [], variable }
        node.items.push({ kind: 'group', node: child })
      }
      node = child
    }
    node.items.push({
      kind: 'signal',
      signal: leaf.signal,
      name: joinPath(leaf.comps),
      ...(leaf.constant ? { constant: true } : {}),
    })
  }
  return root
}

/** Bundles and scalar variables of a module, in declaration order. */
export function moduleContents(
  index: HglddIndex,
  module: HglddModule
): ({ kind: 'bundle'; node: BundleNode } | { kind: 'scalar'; signal: string; name: string })[] {
  const out: ({ kind: 'bundle'; node: BundleNode } | { kind: 'scalar'; signal: string; name: string })[] = []
  const seen = new Set<string>()
  for (const { variable, prefix } of index.variables(module)) {
    const node = bundleOf(index, variable)
    if (node) {
      out.push({ kind: 'bundle', node })
      continue
    }
    const whole = index.leaves(variable).find((l) => l.whole)
    if (whole && !seen.has(whole.signal)) {
      seen.add(whole.signal)
      out.push({ kind: 'scalar', signal: whole.signal, name: prefix + sourceName(variable.name, index.reservedWords) })
    }
  }
  return out
}

/** All Verilog signals of a bundle tree. */
export function bundleSignals(node: BundleNode): string[] {
  return node.items.flatMap((it) => (it.kind === 'signal' ? [it.signal] : bundleSignals(it.node)))
}

// Source-level bundle structure of HGLDD variables, used to show the Verilog
// signals of a Chisel Bundle/Vec as nested groups in the waveform.
import { HglddIndex } from './index'
import { HglddModule, HglddVariable } from './types'

/** SystemVerilog keywords firtool renames by appending `_<n>` (`input` ->
 *  `input_0`).  Only these are mapped back, so that a user name such as
 *  `data_0` is left alone. */
const SV_KEYWORDS = new Set(
  (
    'alias always always_comb always_ff always_latch and assert assign assume automatic before begin bind bins ' +
    'binsof bit break buf bufif0 bufif1 byte case casex casez cell chandle checker class clocking cmos config const ' +
    'constraint context continue cover covergroup coverpoint cross deassign default defparam design disable dist do ' +
    'edge else end endcase endmodule event expect export extends extern final first_match for force foreach forever ' +
    'fork function generate genvar global highz0 highz1 if iff ifnone ignore_bins illegal_bins implements implies ' +
    'import incdir include initial inout input inside instance int integer interconnect interface intersect join ' +
    'large let liblist library local localparam logic longint macromodule matches medium modport module nand ' +
    'negedge nettype new nexttime nmos nor noshowcancelled not notif0 notif1 null or output package packed parameter ' +
    'pmos posedge primitive priority program property protected pull0 pull1 pulldown pullup pulsestyle_ondetect ' +
    'pulsestyle_onevent pure rand randc randcase randsequence rcmos real realtime ref reg reject_on release repeat ' +
    'restrict return rnmos rpmos rtran rtranif0 rtranif1 s_always s_eventually s_nexttime s_until s_until_with ' +
    'scalared sequence shortint shortreal showcancelled signed small soft solve specify specparam static string ' +
    'strong strong0 strong1 struct super supply0 supply1 sync_accept_on sync_reject_on table tagged task this ' +
    'throughout time timeprecision timeunit tran tranif0 tranif1 tri tri0 tri1 triand trior trireg type typedef union ' +
    'unique unique0 unsigned until until_with untyped use uwire var vectored virtual void wait wait_order wand weak ' +
    'weak0 weak1 while wildcard wire with within wor xnor xor'
  ).split(' ')
)

/** The Chisel name of a name firtool may have legalized. */
export function sourceName(name: string): string {
  const m = /^(.*)_\d+$/.exec(name)
  return m && SV_KEYWORDS.has(m[1]) ? m[1] : name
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
export function sourcePath(hglPath: string, variable: HglddVariable): string[] {
  const comps = (hglPath.match(/\[\d+\]|[^.[\]]+/g) ?? []).map((c, i) => (i === 0 ? sourceName(c) : c))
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
      const comps = sourcePath(l.hglPath.slice(prefix.length), variable)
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
      out.push({ kind: 'scalar', signal: whole.signal, name: prefix + sourceName(variable.name) })
    }
  }
  return out
}

/** All Verilog signals of a bundle tree. */
export function bundleSignals(node: BundleNode): string[] {
  return node.items.flatMap((it) => (it.kind === 'signal' ? [it.signal] : bundleSignals(it.node)))
}

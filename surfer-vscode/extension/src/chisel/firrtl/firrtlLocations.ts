// Source locations of FIRRTL statements, read from the `.fir` text Chisel
// emits before firtool runs.
//
// firtool drops the location of a plain connection such as
//   alu.io.input.rs1 := io.input.bits.srcBundle.rs1   // FangShanEXU.scala:76
// when it lowers FIRRTL to HW (the connect becomes an operand of the
// instance), so neither the Verilog comments nor HGLDD mention that line.
// The `.fir` still has it:
//   connect alu.input.rs1, input.bits.srcBundle.rs1 @[fangshan/src/FangShanEXU.scala 76:28]
//
// This is a line-based reader for the FIRRTL text Chisel writes (one
// statement per line, `@[file line:col]` locations), not a FIRRTL parser.
// Names are flattened the way firtool names Verilog signals (`a.b[0]` ->
// `a_b_0`); callers must check them against the actual Verilog.
import { SourceRange } from '../hgldd/types'

/** A signal of a module, or a port of one of its child instances. */
export interface FirRef {
  /** Child instance name when the reference is `inst.port...`. */
  instance?: string
  /** Flattened name: `input.bits.rs1` -> `input_bits_rs1`. */
  signal: string
}

export interface FirStatement {
  /** What the statement writes or declares. */
  writes: FirRef[]
  /** What it reads. */
  reads: FirRef[]
  locations: SourceRange[]
  /** 1-based line in the .fir file. */
  firLine: number
}

export interface FirModule {
  name: string
  location?: SourceRange
  ports: Set<string>
  /** Instance name -> module name. */
  instances: Map<string, string>
  statements: FirStatement[]
  /** Node name -> what the node reads, to look through `_T` temporaries. */
  nodeReads: Map<string, FirRef[]>
}

const KEYWORDS = new Set([
  'UInt', 'SInt', 'Clock', 'Reset', 'AsyncReset', 'Analog', 'Probe', 'RWProbe', 'Inst', 'String', 'Integer', 'Bool',
  'Double', 'List', 'Path', 'AnyRef', 'flip', 'mux', 'validif', 'read', 'probe', 'rwprobe', 'force', 'release',
  'force_initial', 'release_initial', 'of', 'with',
])

/** Parses `@[file line:col]` (also `line:{c1,c2}` and several entries). */
export function parseFirInfo(text: string): SourceRange[] {
  const out: SourceRange[] = []
  for (const m of text.matchAll(/@\[([^\]]*)\]/g)) {
    for (const entry of m[1].split(/,\s*(?=[^\s,{}]+\s+\d+:)/)) {
      const e = /^\s*(\S+)\s+(\d+):\{?(\d+)/.exec(entry)
      if (e) {
        out.push({ file: e[1], beginLine: Number(e[2]), beginColumn: Number(e[3]) })
      }
    }
  }
  return out
}

/** Splits `a.b[3].c[i]` into the static path `["a","b","3","c"]`, stopping
 *  at the first dynamic index, and the names used as dynamic indices
 *  (`["i"]`).  firtool names the Verilog signal of a static path by joining it
 *  with `_` (`a_b_3_c`); past a dynamic index there is no single signal, so
 *  the reference stands for the enclosing aggregate. */
function refParts(ref: string): { parts: string[]; indexReads: string[] } {
  const parts: string[] = []
  const indexReads: string[] = []
  let dynamic = false
  for (const m of ref.matchAll(/([A-Za-z_][\w$]*)|\[([^\]]+)\]/g)) {
    if (m[2] !== undefined && !/^\d+$/.test(m[2])) {
      dynamic = true
      indexReads.push(...(m[2].match(/[A-Za-z_][\w$]*/g) ?? []))
    } else if (!dynamic) {
      parts.push(m[1] ?? m[2])
    }
  }
  return { parts, indexReads }
}

/** References read by an expression, e.g. `bits(input.x, 0, 0)` or
 *  `mux(c, a.b, UInt<1>(0h0))`. */
function exprRefs(expr: string, mod: FirModule): FirRef[] {
  const refs: FirRef[] = []
  // Drop literals such as UInt<8>(0h1f) and string arguments first.
  const cleaned = expr
    .replace(/"(?:[^"\\]|\\.)*"/g, ' ')
    .replace(/\b[US]Int<\d+>\(\s*[-\w]*\s*\)/g, ' ')
    .replace(/<[^<>]*>/g, ' ')
  for (const m of cleaned.matchAll(/[A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*|\[[\w.]+\])*/g)) {
    const text = m[0]
    const after = cleaned.slice(m.index! + text.length).trimStart()
    if (after.startsWith('(') || KEYWORDS.has(text)) {
      continue // a primitive operation name (add, bits, ...) or keyword
    }
    const { ref, indexReads } = toRef(text, mod)
    if (ref) {
      refs.push(ref)
    }
    indexReads.forEach((signal) => refs.push({ signal }))
  }
  return refs
}

function toRef(text: string, mod: FirModule): { ref?: FirRef; indexReads: string[] } {
  const { parts, indexReads } = refParts(text)
  if (parts.length > 1 && mod.instances.has(parts[0])) {
    return { ref: { instance: parts[0], signal: parts.slice(1).join('_') }, indexReads }
  }
  return { ref: parts.length > 0 ? { signal: parts.join('_') } : undefined, indexReads }
}

/** Reads all modules of a `.fir` file. */
export function parseFirrtl(text: string): FirModule[] {
  const modules: FirModule[] = []
  let mod: FirModule | undefined
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const at = raw.indexOf('@[')
    const code = (at >= 0 ? raw.slice(0, at) : raw).trim()
    const locations = at >= 0 ? parseFirInfo(raw.slice(at)) : []
    const firLine = i + 1

    const header = /^(?:public\s+)?(module|extmodule)\s+([\w$]+)\b/.exec(code)
    if (header) {
      mod = {
        name: header[2],
        location: locations[0],
        ports: new Set(),
        instances: new Map(),
        statements: [],
        nodeReads: new Map(),
      }
      modules.push(mod)
      continue
    }
    if (!mod || code === '') {
      continue
    }

    let m: RegExpExecArray | null
    if ((m = /^(?:input|output)\s+([\w$]+)\s*:/.exec(code))) {
      mod.ports.add(m[1])
    } else if ((m = /^inst\s+([\w$]+)\s+of\s+([\w$]+)/.exec(code))) {
      mod.instances.set(m[1], m[2])
    } else if ((m = /^node\s+([\w$]+)\s*=\s*(.*)$/.exec(code))) {
      const reads = exprRefs(m[2], mod)
      mod.nodeReads.set(m[1], reads)
      mod.statements.push({ writes: [{ signal: m[1] }], reads, locations, firLine })
    } else if ((m = /^(?:wire|reg)\s+([\w$]+)\s*:/.exec(code))) {
      mod.statements.push({ writes: [{ signal: m[1] }], reads: [], locations, firLine })
    } else if ((m = /^regreset\s+([\w$]+)\s*:[^,]*,(.*)$/.exec(code))) {
      // regreset r : T, clock, reset, init: the reset and init feed r.
      mod.statements.push({ writes: [{ signal: m[1] }], reads: exprRefs(m[2], mod), locations, firLine })
    } else if ((m = /^(?:connect|matchingconnect)\s+(.+?)\s*,\s*(.+)$/.exec(code))) {
      // An index on the left (`connect r[addr], d`) is read, not written.
      const { ref, indexReads } = toRef(m[1], mod)
      const reads = [...exprRefs(m[2], mod), ...indexReads.map((signal) => ({ signal }))]
      mod.statements.push({ writes: ref ? [ref] : [], reads, locations, firLine })
    } else if ((m = /^when\s+(.*?)\s*:$/.exec(code)) || (m = /^else\s+when\s+(.*?)\s*:$/.exec(code))) {
      mod.statements.push({ writes: [], reads: exprRefs(m[1], mod), locations, firLine })
    }
  }
  // Modules of the same name can appear once only; keep the last definition.
  return modules
}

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

/** Lookups over the statements of a design. */
export class FirrtlLocations {
  readonly modules = new Map<string, FirModule>()

  constructor(files: FirModule[][]) {
    for (const mods of files) {
      for (const m of mods) {
        this.modules.set(m.name, m)
      }
    }
  }

  /** Statements of `module` that write or read the Verilog signal `signal`.
   *  Pass `instance` to ask about a port of that child instance instead.
   *
   *  Exact names are preferred.  Without an exact match, a FIRRTL name that
   *  the Verilog name extends counts: an aggregate (`registers` for
   *  `registers_1`, written with a dynamic index) or a name firtool made
   *  unique (`xor` for `xor_0`).  Reads through compiler temporaries count:
   *  `node _T = bits(x, 0, 0)` then `connect y, _T` reads `x` at both lines. */
  locationsOf(module: string, signal: string, instance?: string): FirSignalLocation[] {
    const mod = this.modules.get(module)
    if (!mod) {
      return []
    }
    const exact = (r: FirRef) => r.instance === instance && r.signal === signal
    const containing = (r: FirRef) => r.instance === instance && signal.startsWith(r.signal + '_')
    for (const match of [exact, containing]) {
      const out: FirSignalLocation[] = []
      const seen = new Set<string>()
      for (const s of mod.statements) {
        const role = s.writes.some(match)
          ? 'driven'
          : this.expandReads(mod, s.reads).some(match)
            ? 'used'
            : undefined
        for (const range of role ? s.locations : []) {
          const key = `${role}:${range.file}:${range.beginLine}`
          if (!seen.has(key)) {
            seen.add(key)
            out.push({ range, role: role! })
          }
        }
      }
      if (out.length > 0) {
        return out
      }
    }
    return []
  }

  /** Signals that statements located at `line` of `file` write or read.
   *  Files are matched on their longest common path suffix. */
  signalsAt(file: string, line: number): FirSignalAtLine[] {
    const query = splitPath(file)
    let best = 0
    let out: FirSignalAtLine[] = []
    for (const mod of this.modules.values()) {
      for (const s of mod.statements) {
        for (const loc of s.locations) {
          if (loc.beginLine !== line) {
            continue
          }
          const score = commonSuffix(query, splitPath(loc.file))
          if (score === 0 || score < best) {
            continue
          }
          if (score > best) {
            best = score
            out = []
          }
          for (const w of s.writes) {
            out.push({ module: mod.name, instance: w.instance, signal: w.signal, role: 'driven' })
          }
          for (const r of this.expandReads(mod, s.reads)) {
            out.push({ module: mod.name, instance: r.instance, signal: r.signal, role: 'used' })
          }
        }
      }
    }
    return out
  }

  /** Adds what compiler temporaries (`_T`, `_view__x_T`: nodes whose name
   *  starts with `_`) read.  Named nodes are user `val`s: reading one is not
   *  reading what it was computed from. */
  private expandReads(mod: FirModule, reads: FirRef[], depth = 0): FirRef[] {
    const out: FirRef[] = []
    for (const r of reads) {
      const inner = !r.instance && r.signal.startsWith('_') && depth < 8 ? mod.nodeReads.get(r.signal) : undefined
      out.push(r)
      if (inner) {
        out.push(...this.expandReads(mod, inner, depth + 1))
      }
    }
    return out
  }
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

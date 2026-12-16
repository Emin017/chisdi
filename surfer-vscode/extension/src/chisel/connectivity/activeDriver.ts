// "Show driver": which statement drives a signal at a given time.
//
// The structure comes from circt-verilog-lsp-server's `circt/signalDrivers`
// (a `DriverQuery`): the statements driving one signal with their conditions,
// `?:` trees and clocks, and the definitions of the untraced temporaries they
// read. The values come from the waveform. Combinational logic is decided with
// the values at the cursor. A register's value at the cursor was assigned at
// the last active clock edge, so its conditions are decided with the values
// just before that edge.
//
// Temporaries (`_`-prefixed, usually not traced) are looked through: their
// values are computed from their definitions, and when the selected operand
// is one, the trace continues to its driver. Port connections are followed
// across instances. The trace stops at the first statement whose selected
// operand is anything else.
import { HglddIndex } from '../hgldd/index'
import { HglddModule } from '../hgldd/types'
import {
  Bits,
  ClockEdge,
  Env,
  Expr,
  Truth,
  bitsFromString,
  evaluate,
  formatBits,
  guardHolds,
  namesIn,
  selectedArm,
  truth,
} from './expr'
import { SignalRef, moduleAtPath } from './svConnectivity'
import { DriverQuery, LspConeEntry, LspDriver, Location, locationLine } from './verilogLsp'

/** A signal's value at a time, and when it last changed. */
export interface WaveValue {
  /** MSB first: `0`, `1`, `x`, `z`. */
  bits: string
  since?: bigint
}

/** Values of signals at a time; undefined for signals the waveform lacks. */
export type ValueSource = (refs: SignalRef[], time: bigint) => Promise<(WaveValue | undefined)[]>

export interface DriverStep {
  /** The signal driven. */
  at: SignalRef
  /** The statement, or the port connection, that drives it. */
  file: string
  line: number
  kind: 'assign' | 'procedural' | 'port'
  /** Time whose values decided this step. */
  time: bigint
  /** For registers: the clock edge that assigned the value. */
  edge?: { signal: string; edge: string; time: bigint }
  /** Values that selected this statement and operand, e.g. `reset = 0`. */
  decisions: string[]
  /** Signals read by the selected operand. */
  reads: string[]
}

export interface DriverCandidate {
  at: SignalRef
  file: string
  line: number
}

export type DriverResult =
  /** `steps` ends with the statement to show; earlier steps are the
   *  temporaries and ports passed through. `note` says why the trace stopped
   *  early, if it did. */
  | { kind: 'active'; steps: DriverStep[]; note?: string }
  /** The values do not decide between `candidates`. */
  | { kind: 'ambiguous'; steps: DriverStep[]; reason: string; candidates: DriverCandidate[] }
  | { kind: 'none'; steps: DriverStep[]; reason: string }

/** Steps through temporaries and ports before giving up. */
const MAX_STEPS = 16
/** Depth of definitions followed to compute an untraced temporary. */
const MAX_COMPUTE = 16

export class ActiveDriver {
  private readonly values = new Map<string, InstanceValues>()

  constructor(
    private readonly index: HglddIndex,
    private readonly query: DriverQuery,
    private readonly source: ValueSource
  ) {}

  async trace(root: HglddModule, start: SignalRef, cursor: bigint): Promise<DriverResult> {
    const steps: DriverStep[] = []
    let at = start
    let time = cursor
    let retimed = false
    for (let n = 0; n < MAX_STEPS; n++) {
      const module = moduleAtPath(this.index, root, at.instancePath)
      if (!module) {
        return { kind: 'none', steps, reason: `no debug info for the instance of ${name(at)}` }
      }
      const reply = await this.query.drivers(module, at.signal)
      if (!reply) {
        return {
          kind: 'none',
          steps,
          reason: `${at.signal} is not declared in ${module.moduleName}`,
        }
      }

      const stmts = reply.drivers
      if (stmts.length === 0) {
        if (reply.childOutput) {
          const out = reply.childOutput
          if (out.location) {
            steps.push(portStep(at, out.location, time, [out.port]))
          }
          at = { instancePath: [...at.instancePath, out.instance], signal: out.port }
          continue
        }
        if (reply.signal.direction === 'input' && at.instancePath.length > 0) {
          const parentPath = at.instancePath.slice(0, -1)
          const parent = moduleAtPath(this.index, root, parentPath)
          const port =
            parent &&
            (await this.query.instancePort(
              parent,
              at.instancePath[at.instancePath.length - 1],
              at.signal
            ))
          if (!port) {
            return { kind: 'none', steps, reason: `found no connection of port ${name(at)}` }
          }
          const expr = port.connection.expr
          if (port.connection.location) {
            steps.push(portStep(at, port.connection.location, time, expr ? [...namesIn(expr)] : []))
          }
          const leaf = expr && stripConversions(expr)
          if (leaf?.kind === 'name') {
            at = { instancePath: parentPath, signal: leaf.name }
            continue
          }
          return { kind: 'active', steps }
        }
        const top = at.instancePath.length === 0 && reply.signal.direction === 'input'
        return {
          kind: 'none',
          steps,
          reason: top
            ? `${at.signal} is an input of the top module`
            : `found no driver of ${name(at)}`,
        }
      }

      const candidates = stmts.map((s) => ({ at, ...locationLine(s.location) }))
      // Registers are decided just before the clock edge that assigned them.
      const clock = stmts.find((s) => s.clock && s.clock.length > 0)?.clock
      let sample = time
      let edge: DriverStep['edge']
      if (clock) {
        edge = await this.lastEdge(at.instancePath, clock, time)
        if (!edge) {
          return {
            kind: 'ambiguous',
            steps,
            reason: `no clock edge of ${name(at)} at or before ${time}`,
            candidates,
          }
        }
        sample = edge.time > 0n ? edge.time - 1n : 0n
      }
      const values = this.valuesAt(at.instancePath, sample)
      values.addCone(reply.cone)
      const guardNames = new Set<string>()
      stmts.forEach((s) =>
        s.guards.forEach((g) =>
          ('expr' in g ? [g.expr] : [g.case, ...g.items]).forEach((e) => namesIn(e, guardNames))
        )
      )
      await values.load(guardNames)

      // In a procedural block the last assignment that runs wins.
      const holds = stmts.map((s) => all(s.guards.map((g) => guardHolds(g, values.env))))
      const winner = holds.lastIndexOf(1)
      if (holds.some((h, i) => h === 'x' && i > winner)) {
        return {
          kind: 'ambiguous',
          steps,
          reason: `unknown condition at ${sample}: ${describe(guardNames, values.env).join(', ') || 'no values'}`,
          candidates: candidates.filter((_, i) => holds[i] !== 0),
        }
      }
      if (winner < 0) {
        if (clock && !retimed) {
          // Not assigned at the last edge: the register kept its value. Look
          // at the edge where that value was assigned.
          const [v] = await this.source([at], time)
          if (v?.since !== undefined && edge && v.since < edge.time) {
            time = v.since
            retimed = true
            n--
            continue
          }
        }
        return {
          kind: 'ambiguous',
          steps,
          reason: clock
            ? `${name(at)} kept its value: no assignment ran at the clock edges looked at`
            : `no assignment to ${name(at)} runs at ${sample}`,
          candidates,
        }
      }

      const s: LspDriver = stmts[winner]
      if (!s.rhsExpr) {
        return {
          kind: 'ambiguous',
          steps,
          reason: `the driver of ${name(at)} has no right-hand side`,
          candidates,
        }
      }
      await values.load(namesIn(s.rhsExpr))
      const arm = selectedArm(s.rhsExpr, values.env)
      const decided = new Set<string>()
      s.guards.forEach((g) => namesIn('expr' in g ? g.expr : g.case, decided))
      arm.conditions.forEach((c) => namesIn(c.cond, decided))
      steps.push({
        at,
        ...locationLine(s.location),
        kind: s.procedural ? 'procedural' : 'assign',
        time: sample,
        edge,
        decisions: describe(decided, values.env),
        reads: [...namesIn(arm.leaf)],
      })
      if (arm.undecided) {
        return {
          kind: 'active',
          steps,
          note: `the condition reading ${describe(namesIn(arm.undecided), values.env).join(', ')} is unknown`,
        }
      }
      const leaf = stripConversions(arm.leaf)
      if (leaf.kind === 'name' && leaf.name.startsWith('_')) {
        at = { instancePath: at.instancePath, signal: leaf.name }
        time = sample
        continue
      }
      return { kind: 'active', steps }
    }
    return { kind: 'active', steps, note: `stopped after ${MAX_STEPS} steps` }
  }

  /** The latest edge of `clock` at or before `time`. */
  private async lastEdge(
    instancePath: string[],
    clock: ClockEdge[],
    time: bigint
  ): Promise<DriverStep['edge'] | undefined> {
    let best: DriverStep['edge'] | undefined
    for (const c of clock) {
      const at = { instancePath, signal: c.signal }
      const [now] = await this.source([at], time)
      if (!now || now.since === undefined) {
        continue
      }
      let edgeTime: bigint | undefined
      const level = truth(bitsFromString(now.bits))
      const wanted: Truth | undefined =
        c.edge === 'posedge' ? 1 : c.edge === 'negedge' ? 0 : undefined
      if (wanted === undefined || level === wanted) {
        edgeTime = now.since
      } else if (level !== 'x' && now.since > 0n) {
        // The level changed away at `since`; the wanted edge came before.
        const [before] = await this.source([at], now.since - 1n)
        if (before && before.since !== undefined && truth(bitsFromString(before.bits)) === wanted) {
          edgeTime = before.since
        }
      }
      if (edgeTime !== undefined && (!best || edgeTime > best.time)) {
        best = { signal: c.signal, edge: c.edge, time: edgeTime }
      }
    }
    return best
  }

  private valuesAt(instancePath: string[], time: bigint): InstanceValues {
    const key = `${instancePath.join('.')}@${time}`
    let v = this.values.get(key)
    if (!v) {
      v = new InstanceValues(this.source, instancePath, time)
      this.values.set(key, v)
    }
    return v
  }
}

/** Values of one instance's signals at one time: from the waveform, or
 *  computed from the cone definitions for the signals it lacks. */
class InstanceValues {
  private readonly vals = new Map<string, Bits | undefined>()
  private readonly cone = new Map<string, LspConeEntry>()
  readonly env: Env = (n) => this.vals.get(n)

  constructor(
    private readonly source: ValueSource,
    private readonly instancePath: string[],
    private readonly time: bigint
  ) {}

  addCone(cone: Record<string, LspConeEntry>): void {
    for (const [n, entry] of Object.entries(cone)) {
      if (!this.cone.has(n)) {
        this.cone.set(n, entry)
      }
    }
  }

  /** Loads `names` with a single waveform query: the names, the names their
   *  cone definitions read, and the child ports they are connected to. */
  async load(names: Iterable<string>): Promise<void> {
    const wanted: string[] = []
    const seen = new Set<string>()
    const visit = (n: string, depth: number) => {
      if (seen.has(n) || this.vals.has(n) || depth > MAX_COMPUTE) {
        return
      }
      seen.add(n)
      wanted.push(n)
      const entry = this.cone.get(n)
      if (entry && 'expr' in entry) {
        namesIn(entry.expr).forEach((m) => visit(m, depth + 1))
      }
    }
    for (const n of names) {
      visit(n, 0)
    }
    if (wanted.length === 0) {
      return
    }
    const children = wanted.flatMap((n) => {
      const entry = this.cone.get(n)
      return entry && 'instance' in entry
        ? [{ n, ref: { instancePath: [...this.instancePath, entry.instance], signal: entry.port } }]
        : []
    })
    const got = await this.source(
      [
        ...wanted.map((signal) => ({ instancePath: this.instancePath, signal })),
        ...children.map((c) => c.ref),
      ],
      this.time
    )
    const known = new Map<string, Bits>()
    wanted.forEach((n, i) => {
      const v = got[i]
      if (v) {
        known.set(n, bitsFromString(v.bits))
      }
    })
    children.forEach((c, i) => {
      const v = got[wanted.length + i]
      if (v && !known.has(c.n)) {
        known.set(c.n, bitsFromString(v.bits))
      }
    })
    // The waveform first, then the definitions, in dependency order.
    const resolve = (n: string, depth: number) => {
      if (this.vals.has(n)) {
        return
      }
      // Set first, so that a combinational loop reads x instead of recursing.
      this.vals.set(n, undefined)
      let v = known.get(n)
      const entry = this.cone.get(n)
      if (!v && entry && 'expr' in entry && depth < MAX_COMPUTE) {
        namesIn(entry.expr).forEach((m) => resolve(m, depth + 1))
        v = evaluate(entry.expr, this.env)
      }
      this.vals.set(n, v)
    }
    wanted.forEach((n) => resolve(n, 0))
  }
}

function portStep(at: SignalRef, location: Location, time: bigint, reads: string[]): DriverStep {
  return { at, ...locationLine(location), kind: 'port', time, decisions: [], reads }
}

function all(ts: Truth[]): Truth {
  return ts.includes(0) ? 0 : ts.includes('x') ? 'x' : 1
}

function stripConversions(e: Expr): Expr {
  while (
    e.kind === 'convert' ||
    (e.kind === 'call' && (e.name === '$signed' || e.name === '$unsigned') && e.args.length === 1)
  ) {
    e = e.kind === 'convert' ? e.operand : e.args[0]
  }
  return e
}

function describe(names: Iterable<string>, env: Env): string[] {
  return [...names].map((n) => {
    const v = env(n)
    return `${n} = ${v ? formatBits(v) : '?'}`
  })
}

function name(at: SignalRef): string {
  return [...at.instancePath, at.signal].join('.')
}

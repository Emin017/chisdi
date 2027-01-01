// "Show driver": which statement drives a signal at a given time.
//
// circt-verilog-lsp-server's `circt/signalDrivers` (a `DriverQuery`) says
// which statements drive a signal and which names' values decide between
// them; given those values it evaluates the conditions with slang and says
// which driver and which `?:` operand are active. The values come from the
// waveform.
//
// What depends on waveform time stays here. Combinational logic is decided
// with the values at the cursor. A register's value at the cursor was
// assigned at the last active clock edge, so its conditions are decided with
// the values just before that edge.
//
// Temporaries (`_`-prefixed, usually not traced) are looked through: when the
// selected operand is one, the trace continues to its driver. Port
// connections are followed across instances, and generated output copies
// are transparent when FIRRTL confirms the same write on both sides.
import { HglddIndex } from '../hgldd/index'
import { HglddModule } from '../hgldd/types'
import type { Candidate, SourceLocator } from '../sourceLocations'
import { SignalRef, moduleAtPath } from './hierarchy'
import { ClockEdge, DriverQuery, Location, LspSignalDrivers, LspSource, LspValue, Values, locationLine } from './verilogLsp'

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
  /** Its source locations, from firtool's location comments. */
  sources: LspSource[]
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
  sources: LspSource[]
}

export type DriverResult =
  /** `steps` ends with the statement to show; earlier steps are the
   *  temporaries and ports passed through. `note` says why the trace stopped
   *  early, if it did. `aliasWrite` is the original Scala write shared by
   *  an output and its copy, even if the last step lacks a useful comment. */
  | { kind: 'active'; steps: DriverStep[]; note?: string; aliasWrite?: Candidate }
  /** The values do not decide between `candidates`. */
  | { kind: 'ambiguous'; steps: DriverStep[]; reason: string; candidates: DriverCandidate[] }
  | { kind: 'none'; steps: DriverStep[]; reason: string }

/** Steps through temporaries and ports before giving up. */
const MAX_STEPS = 16

export class ActiveDriver {
  /** Waveform values fetched so far, per instance and time. */
  private readonly fetched = new Map<string, Map<string, string | undefined>>()

  constructor(
    private readonly index: HglddIndex,
    private readonly query: DriverQuery,
    private readonly source: ValueSource,
    private readonly locator?: Pick<SourceLocator, 'outputAliasWrite'>
  ) {}

  async trace(root: HglddModule, start: SignalRef, cursor: bigint): Promise<DriverResult> {
    const steps: DriverStep[] = []
    let at = start
    let time = cursor
    let retimed = false
    let aliasWrite: Candidate | undefined
    for (let n = 0; n < MAX_STEPS; n++) {
      const module = moduleAtPath(this.index, root, at.instancePath)
      if (!module) {
        return { kind: 'none', steps, reason: `no debug info for the instance of ${name(at)}` }
      }
      const reply = await this.query.drivers(module, at.signal)
      if (aliasWrite && !reply?.drivers.length) {
        // The copy has no local statement to evaluate. We still know the write.
        return { kind: 'active', steps, aliasWrite }
      }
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
            steps.push(portStep(at, out.location, out.sources, time, [out.port]))
          }
          at = { instancePath: [...at.instancePath, out.instance], signal: out.port }
          continue
        }
        if (reply.signal.direction === 'input' && at.instancePath.length > 0) {
          const parentPath = at.instancePath.slice(0, -1)
          const parent = moduleAtPath(this.index, root, parentPath)
          const instance = at.instancePath[at.instancePath.length - 1]
          const port = parent && (await this.query.instancePort(parent, instance, at.signal))
          if (!parent || !port) {
            return { kind: 'none', steps, reason: `found no connection of port ${name(at)}` }
          }
          const plain = port.connection.signal
          let reads = plain ? [plain] : port.needs
          if (!plain) {
            // An expression: which of its operands the values select.
            const values = await this.values(parentPath, port.needs, port.childPorts, time)
            reads =
              (await this.query.instancePort(parent, instance, at.signal, values))?.evaluation
                ?.selected?.names ?? reads
          }
          if (port.connection.location) {
            steps.push(portStep(at, port.connection.location, port.connection.sources, time, reads))
          }
          if (plain) {
            at = { instancePath: parentPath, signal: plain }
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

      const candidates = stmts.map((s) => ({ at, ...locationLine(s.location), sources: s.sources ?? [] }))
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
      const values = await this.values(at.instancePath, reply.needs, reply.childPorts, sample)
      const ev = (await this.query.drivers(module, at.signal, values))?.evaluation
      if (!ev) {
        return {
          kind: 'ambiguous',
          steps,
          reason: `circt-verilog-lsp-server did not evaluate the drivers of ${name(at)}`,
          candidates,
        }
      }

      if (ev.active === undefined) {
        const holds = ev.holds ?? []
        if (holds.some((h) => h === null)) {
          return {
            kind: 'ambiguous',
            steps,
            reason: `unknown condition at ${sample}: ${describe(ev.decisions).join(', ') || 'no values'}`,
            candidates: candidates.filter((_, i) => holds[i] !== false),
          }
        }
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

      const s = stmts[ev.active]
      steps.push({
        at,
        ...locationLine(s.location),
        sources: s.sources ?? [],
        kind: s.procedural ? 'procedural' : 'assign',
        time: sample,
        edge,
        decisions: describe(ev.decisions),
        reads: ev.selected?.names ?? [],
      })
      if (ev.undecided) {
        return {
          kind: 'active',
          steps,
          aliasWrite,
          note: `the condition reading ${describe(ev.undecided).join(', ')} is unknown`,
        }
      }
      const next = ev.selected?.name
      if (!next) {
        return { kind: 'active', steps, aliasWrite }
      }
      if (!next.startsWith('_')) {
        if (aliasWrite || ev.decisions.length || !possibleOutputCopy(reply, next)) {
          return { kind: 'active', steps, aliasWrite }
        }
        aliasWrite = await this.locator?.outputAliasWrite(module, at.signal, next, s.sources ?? [])
        if (!aliasWrite) {
          return { kind: 'active', steps }
        }
      }
      at = { instancePath: at.instancePath, signal: next }
      time = sample
    }
    return { kind: 'active', steps, aliasWrite, note: `stopped after ${MAX_STEPS} steps` }
  }

  /** Waveform values of `names` in one instance at one time, with a child
   *  output port's value standing in for a name the waveform lacks. Fetched
   *  in a single query; values fetched before are reused. */
  private async values(
    instancePath: string[],
    names: string[],
    childPorts: Record<string, { instance: string; port: string }>,
    time: bigint
  ): Promise<Values> {
    const key = `${instancePath.join('.')}@${time}`
    let known = this.fetched.get(key)
    if (!known) {
      known = new Map()
      this.fetched.set(key, known)
    }
    const missing = names.filter((n) => !known!.has(n))
    if (missing.length > 0) {
      const children = missing.filter((n) => childPorts[n])
      const got = await this.source(
        [
          ...missing.map((signal) => ({ instancePath, signal })),
          ...children.map((n) => ({
            instancePath: [...instancePath, childPorts[n].instance],
            signal: childPorts[n].port,
          })),
        ],
        time
      )
      missing.forEach((n, i) => known!.set(n, got[i]?.bits))
      children.forEach((n, i) => {
        const v = got[missing.length + i]
        if (known!.get(n) === undefined && v) {
          known!.set(n, v.bits)
        }
      })
    }
    const values: Values = {}
    for (const n of names) {
      const bits = known.get(n)
      if (bits !== undefined) {
        values[n] = bits
      }
    }
    return values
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
      const level = levelOf(now.bits)
      const wanted = c.edge === 'posedge' ? 1 : c.edge === 'negedge' ? 0 : undefined
      if (wanted === undefined || level === wanted) {
        edgeTime = now.since
      } else if (level !== undefined && now.since > 0n) {
        // The level changed away at `since`; the wanted edge came before.
        const [before] = await this.source([at], now.since - 1n)
        if (before && before.since !== undefined && levelOf(before.bits) === wanted) {
          edgeTime = before.since
        }
      }
      if (edgeTime !== undefined && (!best || edgeTime > best.time)) {
        best = { signal: c.signal, edge: c.edge, time: edgeTime }
      }
    }
    return best
  }
}

/** A selected name can also be a mux arm. Require a single continuous
 *  assignment whose only dependency is that name, then check FIRRTL. */
function possibleOutputCopy({ signal, drivers, needs }: LspSignalDrivers, next: string): boolean {
  return signal.direction === 'output' && signal.name !== next &&
    drivers.length === 1 && !drivers[0].procedural && drivers[0].lhs.length === 1 &&
    needs.length === 1 && needs[0] === next
}

/** The level of a one-bit value; undefined for x and z. */
function levelOf(bits: string): 0 | 1 | undefined {
  const b = bits[bits.length - 1]
  return b === '1' || b === 'h' || b === 'H'
    ? 1
    : b === '0' || b === 'l' || b === 'L'
      ? 0
      : undefined
}

function portStep(at: SignalRef, location: Location, sources: LspSource[] | undefined, time: bigint, reads: string[]): DriverStep {
  return { at, ...locationLine(location), sources: sources ?? [], kind: 'port', time, decisions: [], reads }
}

function describe(values: LspValue[]): string[] {
  return values.map((v) => `${v.name} = ${v.value}`)
}

function name(at: SignalRef): string {
  return [...at.instancePath, at.signal].join('.')
}

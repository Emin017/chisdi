// Source locations from the `// file:line:col` comments firtool puts on the
// Verilog statements that assign, read or connect a signal.  The fallback
// when no FIRRTL text is available (see ../firrtl/firrtlLocations.ts).
import { ModuleNets } from '../connectivity/svConnectivity'
import { parseLocationComment } from './svsource'
import { SourceRange } from './types'

export type LocationRole = 'driven' | 'used' | 'connected'

export interface SvLocation {
  range: SourceRange
  role: LocationRole
}

export interface SvSignalAtLine {
  /** Child instance when the signal is a port of an instance. */
  instance?: string
  signal: string
  role: LocationRole
}

/** Locations in the comments of the statement starting at 1-based `line`,
 *  which may continue over the following lines up to its `;`. */
export function statementSources(lines: string[], line: number): SourceRange[] {
  const out: SourceRange[] = []
  for (let i = line - 1; i < lines.length && i < line + 15; i++) {
    const c = lines[i].indexOf('//')
    const code = c >= 0 ? lines[i].slice(0, c) : lines[i]
    if (c >= 0) {
      out.push(...parseLocationComment(lines[i].slice(c + 2)))
    }
    if (code.includes(';')) {
      break
    }
  }
  return out
}

/** Locations of the comments on the single line `line` (instance ports). */
function lineSources(lines: string[], line: number): SourceRange[] {
  const text = lines[line - 1] ?? ''
  const c = text.indexOf('//')
  return c >= 0 ? parseLocationComment(text.slice(c + 2)) : []
}

/** Where `signal` of the module described by `nets` is assigned, read or
 *  connected.  With `instance`, `signal` is a port of that child instance and
 *  the answer is its connection. */
export function svLocationsOf(nets: ModuleNets, lines: string[], signal: string, instance?: string): SvLocation[] {
  const out: SvLocation[] = []
  const add = (ranges: SourceRange[], role: LocationRole) => ranges.forEach((range) => out.push({ range, role }))
  if (instance !== undefined) {
    const port = nets.instances.find((i) => i.instance === instance)?.ports.get(signal)
    if (port) {
      add(lineSources(lines, port.line), 'connected')
    }
    return out
  }
  for (const s of nets.statements) {
    if (s.lhs === signal) {
      add(statementSources(lines, s.line), 'driven')
    } else if (s.rhs.has(signal) || s.conditions.has(signal)) {
      add(statementSources(lines, s.line), 'used')
    }
  }
  for (const inst of nets.instances) {
    for (const conn of inst.ports.values()) {
      if (conn.ids.has(signal)) {
        add(lineSources(lines, conn.line), 'connected')
      }
    }
  }
  return out
}

/** Signals of statements whose comments contain a location `matches`
 *  accepts, e.g. the line of a Scala file under the cursor. */
export function svSignalsAt(
  nets: ModuleNets,
  lines: string[],
  matches: (r: SourceRange) => boolean
): SvSignalAtLine[] {
  const out: SvSignalAtLine[] = []
  for (const s of nets.statements) {
    if (statementSources(lines, s.line).some(matches)) {
      out.push({ signal: s.lhs, role: 'driven' })
      s.rhs.forEach((signal) => out.push({ signal, role: 'used' }))
    }
  }
  for (const inst of nets.instances) {
    for (const [port, conn] of inst.ports) {
      if (lineSources(lines, conn.line).some(matches)) {
        out.push({ instance: inst.instance, signal: port, role: 'driven' })
        conn.ids.forEach((signal) => out.push({ signal, role: 'used' }))
      }
    }
  }
  return out
}

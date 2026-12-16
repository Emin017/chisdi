import { SourceRange } from './types'

/** Where a signal is declared in emitted Verilog, plus the source locations
 *  firtool attached to that declaration as a trailing comment. */
export interface SvDeclaration {
  /** 1-based line in the Verilog file. */
  line: number
  /** Source locations from the comment; paths are as written by firtool,
   *  usually relative to the directory firtool ran in. */
  sources: SourceRange[]
}

/** Finds the declaration of `signal` inside `module moduleName` and returns
 *  its source-location comment.
 *
 *  This is the fallback for signals that have no HGLDD variable, such as
 *  module ports whose debug variable points at a renamed copy.  It understands
 *  firtool's default comment style (`// a.scala:1:2, :3:4`) and the
 *  `// @[a.scala:1:2]` style.  It is a line-based scan of firtool's own
 *  output format, not a Verilog parser. */
export function findSvDeclaration(svText: string, moduleName: string, signal: string): SvDeclaration | undefined {
  const lines = svText.split(/\r?\n/)
  const start = lines.findIndex((l) => new RegExp(`^\\s*module\\s+${escape(moduleName)}\\b`).test(l))
  if (start < 0) {
    return undefined
  }
  const sig = escape(signal)
  const portLine = new RegExp(`(?:^|[\\s\\]])${sig}\\s*,?\\s*$`)
  const declLine = new RegExp(`^\\s*(?:wire|reg|logic)\\b[^=;]*?[\\s\\]]${sig}\\s*(?:[;=\\[]|$)`)

  let inHeader = true
  for (let i = start; i < lines.length; i++) {
    const [code, comment] = splitComment(lines[i])
    if (i > start && /^\s*endmodule\b/.test(code)) {
      break
    }
    const isDecl = inHeader && i > start ? portLine.test(code) : declLine.test(code)
    if (isDecl) {
      return { line: i + 1, sources: comment === undefined ? [] : parseLocationComment(comment) }
    }
    if (inHeader && /\)\s*;/.test(code)) {
      inHeader = false
    }
  }
  return undefined
}

function splitComment(line: string): [string, string | undefined] {
  const i = line.indexOf('//')
  return i < 0 ? [line, undefined] : [line.slice(0, i), line.slice(i + 2).trim()]
}

/** Parses `a.scala:1:2, :3:4, b.scala:5:{6,7}` or the same wrapped in `@[...]`. */
export function parseLocationComment(comment: string): SourceRange[] {
  let text = comment.trim()
  const wrapped = /^@\[(.*)\]$/.exec(text)
  if (wrapped) {
    text = wrapped[1]
  }
  const out: SourceRange[] = []
  let file = ''
  for (const chunk of text.split(', ')) {
    const m = /^(.*?):(\d+):(\{[\d,\s]+\}|\d+)$/.exec(chunk.trim())
    if (!m) {
      continue
    }
    if (m[1] !== '') {
      file = m[1]
    }
    if (file === '') {
      continue
    }
    const col = parseInt(m[3].replace(/^\{/, ''), 10)
    out.push({ file, beginLine: parseInt(m[2], 10), beginColumn: col })
  }
  return out
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

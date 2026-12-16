// Finds where a Chisel bundle is declared in Scala: the field (`val input =
// Flipped(new ALUInputBundle(...))`) and the Bundle class.  The debug info has
// no usable location for these (ports of FixedIO modules are all located in
// the Chisel library), so this follows the declarations in the source text:
// module class -> its IO bundle class -> field -> field type -> next field...
//
// It reads Scala declarations line by line, the way Chisel code is normally
// written.  It is not a Scala type checker: types it cannot see in the text
// (inferred from a method call, or defined in a library) end the walk, and
// the deepest declaration found so far is returned.
import * as path from 'path'

export interface ScalaClass {
  name: string
  file: string
  /** 1-based line of the `class` keyword. */
  line: number
  /** Last line of the class body (before the next top-level definition). */
  endLine: number
}

export interface ScalaLocation {
  file: string
  line: number
  column: number
}

export interface BundleDefinition {
  /** The declaration of the deepest field reached, e.g. `val srcBundle = ...`. */
  field?: ScalaLocation & { name: string }
  /** The Bundle class of that field, when found in the sources. */
  type?: ScalaClass
}

/** Chisel wrappers whose payload is the `bits` field. */
const WRAPPERS = new Set(['DecoupledIO', 'ReadyValidIO', 'IrrevocableIO', 'ValidIO', 'Valid', 'Decoupled', 'Irrevocable'])

export class ScalaSources {
  private readonly classes = new Map<string, ScalaClass[]>()

  private constructor(private readonly files: Map<string, string[]>) {
    for (const [file, lines] of files) {
      const starts: { name: string; line: number }[] = []
      const topLevel: number[] = []
      lines.forEach((text, i) => {
        if (/^(?:@\w+\s+)*(?:(?:final|abstract|sealed|private|protected|case|implicit)\s+)*(?:class|object|trait)\b/.test(text)) {
          topLevel.push(i + 1)
        }
        const m = /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:final|abstract|sealed|private|protected|case)\s+)*class\s+(\w+)/.exec(text)
        if (m) {
          starts.push({ name: m[1], line: i + 1 })
        }
      })
      for (const s of starts) {
        const next = topLevel.find((l) => l > s.line)
        const cls: ScalaClass = { name: s.name, file, line: s.line, endLine: next ? next - 1 : lines.length }
        this.classes.set(s.name, [...(this.classes.get(s.name) ?? []), cls])
      }
    }
  }

  /** Reads every `*.scala` file below `dirs`. */
  static async load(
    dirs: string[],
    io: { readFile(f: string): Promise<string>; readdir(d: string): Promise<{ name: string; isDirectory(): boolean }[]> }
  ): Promise<ScalaSources> {
    const files = new Map<string, string[]>()
    const visit = async (dir: string, depth: number): Promise<void> => {
      if (depth > 12) {
        return
      }
      const entries = await io.readdir(dir).catch(() => [])
      for (const e of entries) {
        const p = path.join(dir, e.name)
        if (e.isDirectory()) {
          if (!e.name.startsWith('.') && e.name !== 'out' && e.name !== 'target' && e.name !== 'node_modules') {
            await visit(p, depth + 1)
          }
        } else if (e.name.endsWith('.scala') && !files.has(p)) {
          files.set(p, (await io.readFile(p)).split(/\r?\n/))
        }
      }
    }
    for (const d of new Set(dirs.map((d) => path.resolve(d)))) {
      await visit(d, 0)
    }
    return new ScalaSources(files)
  }

  findClass(name: string): ScalaClass | undefined {
    return this.classes.get(name)?.[0]
  }

  /** The class declared at `line` of `file`, or just below it (annotations
   *  such as `@instantiable` come first). */
  classAt(file: string, line: number): ScalaClass | undefined {
    const target = path.resolve(file)
    for (const list of this.classes.values()) {
      for (const c of list) {
        if (c.file === target && c.line >= line && c.line <= line + 5) {
          return c
        }
      }
    }
    return undefined
  }

  /** Follows the source path of a bundle (`["io", "input", "bits",
   *  "srcBundle"]`) from the module class declared at `moduleFile:moduleLine`. */
  findBundle(moduleFile: string, moduleLine: number, comps: string[]): BundleDefinition {
    const moduleClass = this.classAt(moduleFile, moduleLine)
    if (!moduleClass) {
      return {}
    }
    let container: ScalaClass | undefined = moduleClass
    let rest = comps
    // FixedIORawModule(new Interface(...)): `io` is that interface.
    if (rest[0] === 'io') {
      const header = this.text(moduleClass, moduleClass.line, Math.min(moduleClass.endLine, moduleClass.line + 5))
      const fixed = /FixedIO(?:Raw)?Module\s*(?:\[[^\]]*\])?\s*\(\s*new\s+(\w+)/.exec(header)
      if (fixed) {
        container = this.findClass(fixed[1])
        rest = rest.slice(1)
      }
    }

    const result: BundleDefinition = {}
    let payload: string | undefined // type behind a Decoupled/Valid wrapper
    for (const comp of rest) {
      if (comp.startsWith('[')) {
        continue // Vec element: same element type
      }
      if (comp === 'bits' && payload) {
        container = this.findClass(payload)
        payload = undefined
        result.type = container
        continue
      }
      if (!container) {
        break
      }
      const decl = this.findVal(container, comp)
      if (!decl) {
        break
      }
      result.field = { ...decl, name: comp }
      const { type, wrapperPayload } = this.declaredType(decl.text)
      payload = wrapperPayload
      container = type ? this.findClass(type) : undefined
      result.type = container
    }
    return result
  }

  private findVal(cls: ScalaClass, name: string): (ScalaLocation & { text: string }) | undefined {
    const lines = this.files.get(cls.file)!
    const re = new RegExp(`\\b(?:val|def|lazy\\s+val)\\s+(${name})\\b\\s*[:=]`)
    for (let l = cls.line; l <= cls.endLine; l++) {
      const m = re.exec(lines[l - 1])
      if (m) {
        // The declaration continues on the next lines while a parenthesis is
        // open or the line ends in `=` (`val x = Flipped(\n new X(...))`).
        let text = lines[l - 1].replace(/\/\/.*$/, '')
        for (let k = l; k < cls.endLine && (depth(text) > 0 || /[=(,]\s*$/.test(text)); k++) {
          text += ' ' + lines[k].replace(/\/\/.*$/, '')
        }
        return { file: cls.file, line: l, column: m.index + m[0].indexOf(name) + 1, text }
      }
    }
    return undefined
  }

  /** The Bundle class a declaration makes: the type annotation, else the
   *  innermost `new X(...)`; plus the payload of a Decoupled/Valid wrapper. */
  private declaredType(text: string): { type?: string; wrapperPayload?: string } {
    const annotated = /:\s*([A-Z]\w*)(?:\[\s*([A-Z]\w*)[^\]]*\])?\s*=/.exec(text)
    const news = [...text.matchAll(/\bnew\s+([A-Z]\w*)/g)].map((m) => m[1])
    const wrapperCall = /\b(Decoupled|Valid|Irrevocable)\s*\(/.test(text)
    if (annotated && WRAPPERS.has(annotated[1])) {
      return { wrapperPayload: annotated[2] ?? news[news.length - 1] }
    }
    if (wrapperCall && !annotated) {
      return { wrapperPayload: news[news.length - 1] }
    }
    if (annotated && annotated[1] === 'Vec') {
      return { type: annotated[2] ?? news[news.length - 1] }
    }
    return { type: annotated?.[1] ?? news[news.length - 1] }
  }

  private text(cls: ScalaClass, from: number, to: number): string {
    return this.files.get(cls.file)!.slice(from - 1, to).join(' ')
  }
}

/** Open parentheses minus closed ones. */
function depth(text: string): number {
  return (text.match(/\(/g)?.length ?? 0) - (text.match(/\)/g)?.length ?? 0)
}

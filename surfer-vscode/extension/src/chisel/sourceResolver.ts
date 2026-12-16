import * as fs from 'fs'
import * as path from 'path'

export interface ResolvedPath {
  file: string
  /** Whether the file lies under one of the source roots, i.e. is the
   *  user's code rather than a library or build-sandbox copy. */
  inRoots: boolean
}

export interface SourceResolverOptions {
  /** Directories that hold the design's sources, normally the workspace
   *  folders plus `surfer.chisel.sourceRoots`. */
  roots: string[]
  /** Prefix rewrites applied first, e.g. `{ "/build": "/home/me/fangshan" }`. */
  mappings?: Record<string, string>
  exists?: (p: string) => boolean
}

/** Maps file paths found in debug info to files on this machine.
 *
 *  Debug info names files as the compiler saw them: absolute paths inside a
 *  build sandbox (`/build/fangshan/src/A.scala`), or paths relative to the
 *  directory firtool ran in (`fangshan/src/A.scala`).  Resolution tries, in
 *  order: explicit prefix mappings, the path as is, the path relative to each
 *  root, then ever shorter trailing parts of the path under each root. */
export class SourceResolver {
  private readonly roots: string[]
  private readonly mappings: [string, string][]
  private readonly exists: (p: string) => boolean
  private readonly cache = new Map<string, ResolvedPath | null>()

  constructor(options: SourceResolverOptions) {
    this.roots = options.roots.map((r) => path.resolve(r))
    // Longest prefix first so that more specific mappings win.
    this.mappings = Object.entries(options.mappings ?? {}).sort((a, b) => b[0].length - a[0].length)
    this.exists = options.exists ?? defaultExists
  }

  resolve(file: string): ResolvedPath | undefined {
    let hit = this.cache.get(file)
    if (hit === undefined) {
      const found = this.lookup(file)
      hit = found === undefined ? null : { file: found, inRoots: this.isInRoots(found) }
      this.cache.set(file, hit)
    }
    return hit ?? undefined
  }

  private lookup(file: string): string | undefined {
    for (const [from, to] of this.mappings) {
      if (file === from || file.startsWith(from.endsWith('/') ? from : `${from}/`)) {
        const mapped = path.join(to, file.slice(from.length))
        if (this.exists(mapped)) {
          return mapped
        }
      }
    }
    if (path.isAbsolute(file) && this.exists(file)) {
      return path.normalize(file)
    }
    // Nix builds record sources of dependencies (the Chisel library) by their
    // store path inside the build sandbox, e.g. /build/nix/store/<hash>-source/...
    // or nix/store/... relative to it; the store path itself usually exists.
    const store = /(?:^|[\\/])nix[\\/]store[\\/](.*)$/.exec(file)
    if (store) {
      const p = path.join('/nix/store', store[1])
      if (this.exists(p)) {
        return p
      }
    }
    const parts = file.split(/[\\/]+/).filter((p) => p !== '' && p !== '.')
    if (!path.isAbsolute(file)) {
      for (const r of this.roots) {
        const p = path.join(r, ...parts)
        if (this.exists(p)) {
          return p
        }
      }
    }
    for (let k = parts.length - 1; k >= 1; k--) {
      const tail = parts.slice(parts.length - k)
      if (tail.includes('..')) {
        break
      }
      for (const r of this.roots) {
        const p = path.join(r, ...tail)
        if (this.exists(p)) {
          return p
        }
      }
    }
    return undefined
  }

  private isInRoots(file: string): boolean {
    return this.roots.some((r) => file === r || file.startsWith(r.endsWith(path.sep) ? r : r + path.sep))
  }
}

function defaultExists(p: string): boolean {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

import * as fs from 'fs/promises'
import * as path from 'path'
import { HglddIndex } from './index'
import { parseHgldd } from './parse'
import { HglddFile } from './types'

export interface LoadResult {
  index: HglddIndex
  files: string[]
  /** Files that could not be parsed, with the reason. */
  errors: { file: string; message: string }[]
}

/** Loads every `*.dd` file below `dirs` (recursively) into one index. */
export async function loadHgldd(dirs: string[]): Promise<LoadResult> {
  const files: string[] = []
  for (const d of dirs) {
    await collect(path.resolve(d), files, 0)
  }
  const parsed: HglddFile[] = []
  const errors: { file: string; message: string }[] = []
  for (const f of files) {
    try {
      parsed.push(parseHgldd(await fs.readFile(f, 'utf8'), f))
    } catch (e) {
      errors.push({ file: f, message: e instanceof Error ? e.message : String(e) })
    }
  }
  return { index: new HglddIndex(parsed), files, errors }
}

async function collect(dir: string, out: string[], depth: number): Promise<void> {
  if (depth > 16) {
    return
  }
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      await collect(p, out, depth + 1)
    } else if (e.name.endsWith('.dd')) {
      out.push(p)
    }
  }
}

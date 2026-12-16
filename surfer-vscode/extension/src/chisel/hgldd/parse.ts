import * as path from 'path'
import {
  Expr,
  HglddFile,
  HglddInstance,
  HglddModule,
  HglddStruct,
  HglddVariable,
  ScopeBody,
  SourceRange,
} from './types'

/* eslint-disable @typescript-eslint/no-explicit-any */

export class HglddParseError extends Error {}

/** Parses the text of one `.dd` file.
 *
 *  `ddPath` is used to resolve relative entries of `file_info`, which
 *  EmitHGLDD writes relative to the directory the `.dd` file is placed in. */
export function parseHgldd(text: string, ddPath: string): HglddFile {
  let json: any
  try {
    json = JSON.parse(text)
  } catch (e) {
    throw new HglddParseError(`${ddPath}: invalid JSON: ${e}`)
  }
  const header = json?.HGLDD
  if (!header || !Array.isArray(json.objects)) {
    throw new HglddParseError(`${ddPath}: not an HGLDD file (missing "HGLDD" header or "objects")`)
  }

  const ddDir = path.dirname(ddPath)
  const files: string[] = (Array.isArray(header.file_info) ? header.file_info : []).map((f: unknown) =>
    typeof f === 'string' ? (path.isAbsolute(f) ? path.normalize(f) : path.resolve(ddDir, f)) : ''
  )

  const loc = (l: any): SourceRange | undefined => {
    if (!l || typeof l !== 'object' || typeof l.file !== 'number') {
      return undefined
    }
    const file = files[l.file - 1]
    if (!file) {
      return undefined
    }
    // Module-level `hdl_loc` entries may carry only the file.
    return {
      file,
      beginLine: typeof l.begin_line === 'number' ? l.begin_line : 1,
      beginColumn: optNum(l.begin_column),
      endLine: optNum(l.end_line),
      endColumn: optNum(l.end_column),
    }
  }

  const variable = (v: any): HglddVariable => ({
    name: String(v?.var_name ?? ''),
    hgl: loc(v?.hgl_loc),
    hdl: loc(v?.hdl_loc),
    value: v?.value === undefined ? undefined : expr(v.value),
    typeName: typeof v?.type_name === 'string' ? v.type_name : undefined,
    packedRange: numArray(v?.packed_range),
    unpackedRange: numArray(v?.unpacked_range),
  })

  const body = (o: any): ScopeBody => ({
    variables: (Array.isArray(o?.port_vars) ? o.port_vars : []).map(variable),
    children: (Array.isArray(o?.children) ? o.children : []).map(instance),
  })

  const instance = (i: any): HglddInstance => {
    const name = String(i?.name ?? '')
    const inline = i?.module_name === undefined
    return {
      name,
      hdlName: typeof i?.hdl_obj_name === 'string' ? i.hdl_obj_name : name,
      moduleName: inline ? undefined : String(i.module_name),
      objName: typeof i?.obj_name === 'string' ? i.obj_name : undefined,
      hgl: loc(i?.hgl_loc),
      hdl: loc(i?.hdl_loc),
      inlineBody: inline ? body(i) : undefined,
    }
  }

  const modules: HglddModule[] = []
  const structs: HglddStruct[] = []
  for (const o of json.objects) {
    if (o?.kind === 'module') {
      modules.push({
        objName: String(o.obj_name ?? o.module_name ?? ''),
        moduleName: String(o.module_name ?? o.obj_name ?? ''),
        hgl: loc(o.hgl_loc),
        hdl: loc(o.hdl_loc),
        isExtModule: Boolean(o.isExtModule),
        ddFile: ddPath,
        ...body(o),
      })
    } else if (o?.kind === 'struct') {
      structs.push({
        name: String(o.obj_name ?? ''),
        fields: (Array.isArray(o.port_vars) ? o.port_vars : []).map(variable),
        hgl: loc(o.hgl_loc),
      })
    }
  }
  return { path: ddPath, modules, structs }
}

function expr(e: any): Expr {
  if (e && typeof e === 'object') {
    if (typeof e.sig_name === 'string') {
      return { kind: 'sig', name: e.sig_name }
    }
    if (typeof e.opcode === 'string') {
      return {
        kind: 'op',
        opcode: e.opcode,
        operands: (Array.isArray(e.operands) ? e.operands : []).map(expr),
      }
    }
    if (typeof e.bit_vector === 'string') {
      return { kind: 'const', text: e.bit_vector }
    }
    if (typeof e.integer_num === 'number') {
      return { kind: 'const', text: String(e.integer_num) }
    }
  }
  return { kind: 'unknown' }
}

function optNum(x: unknown): number | undefined {
  return typeof x === 'number' ? x : undefined
}

function numArray(x: unknown): number[] | undefined {
  return Array.isArray(x) && x.every((n) => typeof n === 'number') ? (x as number[]) : undefined
}

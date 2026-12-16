// Data model for HGLDD debug info as emitted by CIRCT's `firtool --emit-hgldd`
// (circt/lib/Target/DebugInfo/EmitHGLDD.cpp).  Kept free of any `vscode`
// import so it can be unit-tested with plain Node.

/** A source or HDL location.  Lines and columns are 1-based, as in HGLDD. */
export interface SourceRange {
  /** Path as found in the debug info: absolute, or resolved against the
   *  directory of the `.dd` file it came from.  May point into a build
   *  sandbox (e.g. `/build/...`); mapping it to a workspace file is the
   *  caller's job. */
  file: string
  beginLine: number
  beginColumn?: number
  endLine?: number
  endColumn?: number
}

/** A value expression describing how a source-level variable is assembled
 *  from HDL signals. */
export type Expr =
  | { kind: 'sig'; name: string }
  | { kind: 'op'; opcode: string; operands: Expr[] }
  | { kind: 'const'; text: string }
  | { kind: 'unknown' }

export interface HglddVariable {
  name: string
  hgl?: SourceRange
  hdl?: SourceRange
  value?: Expr
  typeName?: string
  packedRange?: number[]
  unpackedRange?: number[]
}

/** Variables and child instances of a module or of an inlined scope. */
export interface ScopeBody {
  variables: HglddVariable[]
  children: HglddInstance[]
}

export interface HglddInstance {
  /** Source-level instance name. */
  name: string
  /** Instance name in the emitted Verilog (`hdl_obj_name`, else `name`). */
  hdlName: string
  /** Verilog module name; absent for inlined scopes. */
  moduleName?: string
  /** Source-level module name. */
  objName?: string
  hgl?: SourceRange
  hdl?: SourceRange
  /** Present when the instance was inlined into its parent: its contents
   *  live in the parent's Verilog module and have no hierarchy of their own. */
  inlineBody?: ScopeBody
}

export interface HglddModule extends ScopeBody {
  /** Source-level module name. */
  objName: string
  /** Verilog module name. */
  moduleName: string
  hgl?: SourceRange
  hdl?: SourceRange
  isExtModule: boolean
  /** The `.dd` file this module came from. */
  ddFile: string
}

/** A `kind: "struct"` object: the field layout of an aggregate type. */
export interface HglddStruct {
  name: string
  fields: HglddVariable[]
  hgl?: SourceRange
}

export interface HglddFile {
  path: string
  modules: HglddModule[]
  structs: HglddStruct[]
}

// Expression trees from circt-verilog-lsp-server's `circt/moduleConnectivity`
// (`rhsExpr`, `guards`), and their evaluation with four-state signal values.
//
// Values are evaluated the way a simulator would, with x for anything unknown:
// a signal missing from the waveform or an expression the server describes as
// `opaque` is all x, which only matters if it reaches a decision.
//
// Selects use the declared range of what they select from (`valueRange`);
// without one they assume `[N-1:0]`, as firtool declares vectors.

interface Node {
  width: number
  signed: boolean
}

export type Expr = Node &
  (
    | { kind: 'name'; name: string }
    | { kind: 'literal'; value: string }
    | { kind: 'unary'; op: string; operand: Expr }
    | { kind: 'binary'; op: string; left: Expr; right: Expr }
    | { kind: 'ternary'; cond: Expr; ifTrue: Expr; ifFalse: Expr }
    | { kind: 'index'; value: Expr; index: Expr; valueRange?: [number, number] }
    | {
        kind: 'range'
        mode: 'Simple' | 'IndexedUp' | 'IndexedDown'
        value: Expr
        left: Expr
        right: Expr
        valueRange?: [number, number]
      }
    | { kind: 'concat'; operands: Expr[] }
    | { kind: 'replicate'; count: Expr; operand: Expr }
    | { kind: 'convert'; operand: Expr }
    | { kind: 'call'; name: string; args: Expr[] }
    | { kind: 'opaque'; names: string[] }
  )

/** An enclosing condition of a procedural statement: an `if` arm, or a case
 *  item (`default` arms list all items, none of which may match). */
export type Guard =
  | { expr: Expr; taken: boolean }
  | { case: Expr; condition: string; items: Expr[]; default?: boolean }

export interface ClockEdge {
  signal: string
  edge: 'posedge' | 'negedge' | 'edge'
}

/** A four-state value: bits set in `unk` are x (z is treated as x); `val` is
 *  zero there. */
export interface Bits {
  width: number
  val: bigint
  unk: bigint
}

export type Truth = 0 | 1 | 'x'

export type Env = (name: string) => Bits | undefined

const mask = (width: number) => (width <= 0 ? 0n : (1n << BigInt(width)) - 1n)

export function known(width: number, val: bigint): Bits {
  return { width, val: val & mask(width), unk: 0n }
}

export function allX(width: number): Bits {
  return { width, val: 0n, unk: mask(width) }
}

/** Bits written MSB first: `0`, `1`, `h`/`l` as 1/0, anything else as x. */
export function bitsFromString(s: string): Bits {
  let val = 0n
  let unk = 0n
  for (const c of s) {
    val <<= 1n
    unk <<= 1n
    if (c === '1' || c === 'h' || c === 'H') {
      val |= 1n
    } else if (c !== '0' && c !== 'l' && c !== 'L') {
      unk |= 1n
    }
  }
  return { width: s.length, val, unk }
}

export function bitsToString(b: Bits): string {
  let s = ''
  for (let i = b.width - 1; i >= 0; i--) {
    const bit = 1n << BigInt(i)
    s += b.unk & bit ? 'x' : b.val & bit ? '1' : '0'
  }
  return s
}

export function truth(b: Bits): Truth {
  if ((b.val & ~b.unk) !== 0n) {
    return 1
  }
  return b.unk === 0n ? 0 : 'x'
}

function fromTruth(t: Truth, width = 1): Bits {
  return t === 'x' ? allX(width) : known(width, BigInt(t))
}

/** `b` truncated or extended to `width`; sign-extended when `signed`. */
export function resize(b: Bits, width: number, signed: boolean): Bits {
  if (width <= b.width) {
    return { width, val: b.val & mask(width), unk: b.unk & mask(width) }
  }
  const top = 1n << BigInt(b.width - 1)
  const fill = mask(width) & ~mask(b.width)
  if (!signed || b.width === 0) {
    return { width, val: b.val, unk: b.unk }
  }
  return {
    width,
    val: b.val & top ? b.val | fill : b.val,
    unk: b.unk & top ? b.unk | fill : b.unk,
  }
}

/** A known value as an integer, two's complement when `signed`. */
function intValue(b: Bits, signed: boolean): bigint {
  return signed ? asSigned(b.val, b.width) : b.val
}

function asSigned(v: bigint, width: number): bigint {
  return width > 0 && v & (1n << BigInt(width - 1)) ? v - (1n << BigInt(width)) : v
}

/** Position, counted from the least significant end, of index `i` of a value
 *  declared `[left:right]` (`[N-1:0]` when not given). */
function position(i: bigint, range?: [number, number]): bigint {
  if (!range) {
    return i
  }
  const [l, r] = [BigInt(range[0]), BigInt(range[1])]
  return l >= r ? i - r : r - i
}

function slice(b: Bits, lo: bigint, width: number): Bits {
  if (lo < 0n || lo + BigInt(width) > BigInt(b.width)) {
    return allX(width)
  }
  return { width, val: (b.val >> lo) & mask(width), unk: (b.unk >> lo) & mask(width) }
}

/** The names an expression reads. */
export function namesIn(e: Expr, out = new Set<string>()): Set<string> {
  switch (e.kind) {
    case 'name':
      out.add(e.name)
      break
    case 'opaque':
      e.names.forEach((n) => out.add(n))
      break
    case 'literal':
      break
    default:
      for (const child of children(e)) {
        namesIn(child, out)
      }
  }
  return out
}

function children(e: Expr): Expr[] {
  switch (e.kind) {
    case 'unary':
    case 'convert':
      return [e.operand]
    case 'binary':
      return [e.left, e.right]
    case 'ternary':
      return [e.cond, e.ifTrue, e.ifFalse]
    case 'index':
      return [e.value, e.index]
    case 'range':
      return [e.value, e.left, e.right]
    case 'concat':
      return e.operands
    case 'replicate':
      return [e.count, e.operand]
    case 'call':
      return e.args
    default:
      return []
  }
}

export function evaluate(e: Expr, env: Env): Bits {
  switch (e.kind) {
    case 'name': {
      const b = env(e.name)
      return b ? resize(b, e.width, false) : allX(e.width)
    }
    case 'literal':
      return resize(bitsFromString(e.value), e.width, e.signed)
    case 'convert':
      return resize(evaluate(e.operand, env), e.width, e.operand.signed)
    case 'call':
      if ((e.name === '$signed' || e.name === '$unsigned') && e.args.length === 1) {
        return resize(evaluate(e.args[0], env), e.width, e.args[0].signed)
      }
      return allX(e.width)
    case 'concat': {
      let val = 0n
      let unk = 0n
      for (const op of e.operands) {
        const b = evaluate(op, env)
        val = (val << BigInt(b.width)) | b.val
        unk = (unk << BigInt(b.width)) | b.unk
      }
      return resize(
        { width: e.operands.reduce((w, op) => w + op.width, 0), val, unk },
        e.width,
        false
      )
    }
    case 'replicate': {
      const count = evaluate(e.count, env)
      const b = evaluate(e.operand, env)
      if (count.unk !== 0n) {
        return allX(e.width)
      }
      let val = 0n
      let unk = 0n
      for (let i = 0n; i < count.val; i++) {
        val = (val << BigInt(b.width)) | b.val
        unk = (unk << BigInt(b.width)) | b.unk
      }
      return resize({ width: Number(count.val) * b.width, val, unk }, e.width, false)
    }
    case 'unary':
      return unary(e.op, evaluate(e.operand, env), e.width)
    case 'binary':
      return binary(e, evaluate(e.left, env), evaluate(e.right, env))
    case 'ternary': {
      const t = truth(evaluate(e.cond, env))
      const a = t !== 0 ? resize(evaluate(e.ifTrue, env), e.width, e.ifTrue.signed) : undefined
      const b = t !== 1 ? resize(evaluate(e.ifFalse, env), e.width, e.ifFalse.signed) : undefined
      if (a && b) {
        // Unknown condition: bits on which both arms agree are still known.
        const unk = a.unk | b.unk | (a.val ^ b.val)
        return { width: e.width, val: a.val & ~unk, unk: unk & mask(e.width) }
      }
      return (a ?? b)!
    }
    case 'index': {
      const value = evaluate(e.value, env)
      const index = evaluate(e.index, env)
      if (index.unk !== 0n) {
        return allX(e.width)
      }
      const p = position(intValue(index, e.index.signed), e.valueRange)
      return slice(value, p * BigInt(e.width), e.width)
    }
    case 'range': {
      const value = evaluate(e.value, env)
      const left = evaluate(e.left, env)
      const right = evaluate(e.right, env)
      if (left.unk !== 0n || right.unk !== 0n) {
        return allX(e.width)
      }
      const l = intValue(left, e.left.signed)
      const r = intValue(right, e.right.signed)
      // Width of one element of the selected-from value: 1 for a vector,
      // more for the outer dimension of a packed array.
      const range = e.valueRange
      const elems = range ? Math.abs(range[0] - range[1]) + 1 : e.value.width
      const elem = elems > 0 ? e.value.width / elems : 1
      if (!Number.isInteger(elem) || elem <= 0) {
        return allX(e.width)
      }
      const n = BigInt(Math.max(1, Math.round(e.width / elem)))
      // The indices at the two ends of the selection.
      const [a, b] =
        e.mode === 'Simple' ? [l, r] : e.mode === 'IndexedUp' ? [l, l + n - 1n] : [l, l - n + 1n]
      const pa = position(a, range)
      const pb = position(b, range)
      return slice(value, (pa < pb ? pa : pb) * BigInt(elem), e.width)
    }
    case 'opaque':
      return allX(e.width)
  }
}

function unary(op: string, b: Bits, width: number): Bits {
  const m = mask(b.width)
  const any1 = (b.val & ~b.unk) !== 0n
  const all1 = b.unk === 0n && b.val === m
  const any0 = (~b.val & ~b.unk & m) !== 0n
  const not = (t: Truth): Truth => (t === 'x' ? 'x' : t === 1 ? 0 : 1)
  const reduceAnd: Truth = any0 ? 0 : all1 ? 1 : 'x'
  const reduceOr: Truth = any1 ? 1 : b.unk === 0n ? 0 : 'x'
  let parity = 0
  for (let v = b.val; v !== 0n; v >>= 1n) {
    parity ^= Number(v & 1n)
  }
  const reduceXor: Truth = b.unk !== 0n ? 'x' : (parity as Truth)
  switch (op) {
    case 'Plus':
      return resize(b, width, false)
    case 'Minus':
      return b.unk !== 0n ? allX(width) : known(width, -b.val)
    case 'BitwiseNot':
      return resize({ width: b.width, val: ~b.val & ~b.unk & m, unk: b.unk }, width, false)
    case 'BitwiseAnd':
      return fromTruth(reduceAnd, width)
    case 'BitwiseOr':
      return fromTruth(reduceOr, width)
    case 'BitwiseXor':
      return fromTruth(reduceXor, width)
    case 'BitwiseNand':
      return fromTruth(not(reduceAnd), width)
    case 'BitwiseNor':
      return fromTruth(not(reduceOr), width)
    case 'BitwiseXnor':
      return fromTruth(not(reduceXor), width)
    case 'LogicalNot':
      return fromTruth(not(truth(b)), width)
    default:
      return allX(width)
  }
}

function binary(e: Expr & { kind: 'binary' }, l: Bits, r: Bits): Bits {
  const width = e.width
  const m = mask(width)
  const anyUnk = l.unk !== 0n || r.unk !== 0n
  const bothSigned = e.left.signed && e.right.signed
  const lv = bothSigned ? asSigned(l.val, l.width) : l.val
  const rv = bothSigned ? asSigned(r.val, r.width) : r.val
  const compare = (f: (a: bigint, b: bigint) => boolean) =>
    anyUnk ? allX(width) : known(width, f(lv, rv) ? 1n : 0n)
  const logic = (f: (a: Truth, b: Truth) => Truth) => fromTruth(f(truth(l), truth(r)), width)
  switch (e.op) {
    case 'Add':
      return anyUnk ? allX(width) : known(width, l.val + r.val)
    case 'Subtract':
      return anyUnk ? allX(width) : known(width, l.val - r.val)
    case 'Multiply':
      return anyUnk ? allX(width) : known(width, lv * rv)
    case 'Divide':
      return anyUnk || rv === 0n ? allX(width) : known(width, lv / rv)
    case 'Mod':
      return anyUnk || rv === 0n ? allX(width) : known(width, lv % rv)
    case 'Power':
      return anyUnk || rv < 0n ? allX(width) : known(width, lv ** rv)
    case 'BinaryAnd': {
      const one = l.val & r.val
      const zero = (~l.val & ~l.unk) | (~r.val & ~r.unk)
      return { width, val: one & m, unk: ~(one | zero) & m }
    }
    case 'BinaryOr': {
      const one = l.val | r.val
      const zero = ~l.val & ~l.unk & ~r.val & ~r.unk
      return { width, val: one & m, unk: ~(one | zero) & m }
    }
    case 'BinaryXor':
    case 'BinaryXnor': {
      const unk = (l.unk | r.unk) & m
      const x = e.op === 'BinaryXor' ? l.val ^ r.val : ~(l.val ^ r.val)
      return { width, val: x & ~unk & m, unk }
    }
    case 'Equality':
    case 'Inequality': {
      const differ = ((l.val ^ r.val) & ~(l.unk | r.unk)) !== 0n
      const eq: Truth = differ ? 0 : anyUnk ? 'x' : 1
      return fromTruth(e.op === 'Equality' ? eq : eq === 'x' ? 'x' : eq === 1 ? 0 : 1, width)
    }
    case 'CaseEquality':
    case 'CaseInequality': {
      const eq = l.val === r.val && l.unk === r.unk
      return known(width, eq === (e.op === 'CaseEquality') ? 1n : 0n)
    }
    case 'WildcardEquality':
    case 'WildcardInequality': {
      // x bits of the right operand match anything.
      const differ = ((l.val ^ r.val) & ~l.unk & ~r.unk) !== 0n
      const eq: Truth = differ ? 0 : (l.unk & ~r.unk) !== 0n ? 'x' : 1
      return fromTruth(
        e.op === 'WildcardEquality' ? eq : eq === 'x' ? 'x' : eq === 1 ? 0 : 1,
        width
      )
    }
    case 'LessThan':
      return compare((a, b) => a < b)
    case 'LessThanEqual':
      return compare((a, b) => a <= b)
    case 'GreaterThan':
      return compare((a, b) => a > b)
    case 'GreaterThanEqual':
      return compare((a, b) => a >= b)
    case 'LogicalAnd':
      return logic((a, b) => (a === 0 || b === 0 ? 0 : a === 1 && b === 1 ? 1 : 'x'))
    case 'LogicalOr':
      return logic((a, b) => (a === 1 || b === 1 ? 1 : a === 0 && b === 0 ? 0 : 'x'))
    case 'LogicalImplication':
      return logic((a, b) => (a === 0 || b === 1 ? 1 : a === 1 && b === 0 ? 0 : 'x'))
    case 'LogicalEquivalence':
      return logic((a, b) => (a === 'x' || b === 'x' ? 'x' : a === b ? 1 : 0))
    case 'LogicalShiftLeft':
    case 'ArithmeticShiftLeft':
    case 'LogicalShiftRight':
    case 'ArithmeticShiftRight': {
      // The shift amount is always unsigned.
      if (r.unk !== 0n) {
        return allX(width)
      }
      const n = r.val
      if (e.op === 'LogicalShiftLeft' || e.op === 'ArithmeticShiftLeft') {
        return { width, val: (l.val << n) & m, unk: (l.unk << n) & m }
      }
      let val = l.val >> n
      let unk = l.unk >> n
      if (e.op === 'ArithmeticShiftRight' && e.signed && width > 0) {
        // Fill the vacated top bits with the sign bit.
        const top = BigInt(width - 1)
        const fill = n >= BigInt(width) ? m : m & ~(m >> n)
        if ((l.unk >> top) & 1n) {
          unk |= fill
        } else if ((l.val >> top) & 1n) {
          val |= fill
        }
      }
      return { width, val: val & ~unk & m, unk: unk & m }
    }
    default:
      return allX(width)
  }
}

/** Whether a guard holds. */
export function guardHolds(g: Guard, env: Env): Truth {
  if ('expr' in g) {
    const t = truth(evaluate(g.expr, env))
    return t === 'x' ? 'x' : (t === 1) === g.taken ? 1 : 0
  }
  if (g.condition !== 'Normal') {
    // casez/casex/case inside: not described.
    return 'x'
  }
  const sel = evaluate(g.case, env)
  let matched: Truth = 0
  for (const item of g.items) {
    const v = resize(evaluate(item, env), sel.width, false)
    const differ = ((sel.val ^ v.val) & ~(sel.unk | v.unk)) !== 0n
    // A case item compares with ===, but an x in the selector usually means
    // the waveform lacks a value, so it is reported as unknown.
    const m: Truth = differ ? 0 : sel.unk !== 0n || v.unk !== 0n ? 'x' : 1
    if (m === 1) {
      matched = 1
      break
    }
    if (m === 'x') {
      matched = 'x'
    }
  }
  if (g.default) {
    return matched === 'x' ? 'x' : matched === 1 ? 0 : 1
  }
  return matched
}

/** The operand a chain of `?:` selects with the given values. Stops at the
 *  first condition that is unknown and returns it as `undecided`. */
export function selectedArm(
  e: Expr,
  env: Env
): { leaf: Expr; undecided?: Expr; conditions: { cond: Expr; taken: boolean }[] } {
  const conditions: { cond: Expr; taken: boolean }[] = []
  for (;;) {
    if (e.kind === 'convert') {
      e = e.operand
      continue
    }
    if (e.kind !== 'ternary') {
      return { leaf: e, conditions }
    }
    const t = truth(evaluate(e.cond, env))
    if (t === 'x') {
      return { leaf: e, undecided: e.cond, conditions }
    }
    conditions.push({ cond: e.cond, taken: t === 1 })
    e = t === 1 ? e.ifTrue : e.ifFalse
  }
}

/** A value for messages: `0`/`1` for one bit, hex when known, else bits. */
export function formatBits(b: Bits): string {
  if (b.width === 1 || b.unk !== 0n) {
    return bitsToString(b)
  }
  return `0x${b.val.toString(16)}`
}

import { test, describe, before, after } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { loadHgldd } from '../hgldd/load'
import { HglddIndex } from '../hgldd/index'
import { HglddModule } from '../hgldd/types'
import { ActiveDriver, DriverResult, ValueSource } from '../connectivity/activeDriver'
import {
  Bits,
  Expr,
  Guard,
  bitsFromString,
  bitsToString,
  evaluate,
  guardHolds,
  selectedArm,
} from '../connectivity/expr'
import {
  DriverQuery,
  LspPortConnection,
  LspSignalDrivers,
  VerilogLspClient,
} from '../connectivity/verilogLsp'
import { FIXTURES } from './fixtures'

// ------------------------------------------------------------------ evaluator

const node = (width: number, signed = false) => ({ width, signed })
const name = (n: string, width: number): Expr => ({ kind: 'name', name: n, ...node(width) })
const lit = (bits: string, signed = false): Expr => ({
  kind: 'literal',
  value: bits,
  ...node(bits.length, signed),
})
const env =
  (values: Record<string, string>) =>
  (n: string): Bits | undefined =>
    values[n] === undefined ? undefined : bitsFromString(values[n])
const evalBits = (e: Expr, values: Record<string, string> = {}) =>
  bitsToString(evaluate(e, env(values)))

describe('expression evaluation', () => {
  test('reads four-state bits, z as x', () => {
    assert.equal(bitsToString(bitsFromString('01xz')), '01xx')
  })

  test('x only matters where it decides the result', () => {
    const and: Expr = {
      kind: 'binary',
      op: 'BinaryAnd',
      left: name('a', 4),
      right: name('b', 4),
      ...node(4),
    }
    assert.equal(evalBits(and, { a: '0011', b: 'xxx1' }), '00x1')
    const eq: Expr = {
      kind: 'binary',
      op: 'Equality',
      left: name('a', 4),
      right: name('b', 4),
      ...node(1),
    }
    assert.equal(evalBits(eq, { a: '0x00', b: '1000' }), '0', 'known bits differ')
    assert.equal(evalBits(eq, { a: '0x00', b: '0000' }), 'x')
    assert.equal(evalBits(name('missing', 2)), 'xx', 'a signal without a value is x')
  })

  test('an unknown ?: condition keeps the bits both arms agree on', () => {
    const mux: Expr = {
      kind: 'ternary',
      cond: name('c', 1),
      ifTrue: lit('1010'),
      ifFalse: lit('1001'),
      ...node(4),
    }
    assert.equal(evalBits(mux, { c: '1' }), '1010')
    assert.equal(evalBits(mux, { c: 'x' }), '10xx')
  })

  test('selects use the declared range', () => {
    // logic [0:7] asc; asc[2:3] -- index 0 is the most significant bit.
    const asc: Expr = {
      kind: 'range',
      mode: 'Simple',
      value: name('asc', 8),
      left: lit('010'),
      right: lit('011'),
      valueRange: [0, 7],
      ...node(2),
    }
    assert.equal(evalBits(asc, { asc: '10110010' }), '11')
    // logic [7:1] v; v[1] is the least significant bit.
    const bit: Expr = {
      kind: 'index',
      value: name('v', 7),
      index: lit('001'),
      valueRange: [7, 1],
      ...node(1),
    }
    assert.equal(evalBits(bit, { v: '0000001' }), '1')
    // logic [3:0][1:0] arr; arr[2] is bits [5:4].
    const elem: Expr = {
      kind: 'index',
      value: name('arr', 8),
      index: lit('10'),
      valueRange: [3, 0],
      ...node(2),
    }
    assert.equal(evalBits(elem, { arr: '00100100' }), '10')
    // logic [7:0] w; w[2 +: 3] is bits [4:2].
    const up: Expr = {
      kind: 'range',
      mode: 'IndexedUp',
      value: name('w', 8),
      left: lit('010'),
      right: lit('011'),
      valueRange: [7, 0],
      ...node(3),
    }
    assert.equal(evalBits(up, { w: '00011100' }), '111')
  })

  test('signed arithmetic shift fills with the sign bit', () => {
    const shift: Expr = {
      kind: 'binary',
      op: 'ArithmeticShiftRight',
      left: lit('1000', true),
      right: lit('01'),
      ...node(4, true),
    }
    assert.equal(evalBits(shift), '1100')
  })

  test('case items and the default arm', () => {
    const items = [lit('00'), lit('01')]
    const item: Guard = { case: name('sel', 2), condition: 'Normal', items: [items[1]] }
    const dflt: Guard = { case: name('sel', 2), condition: 'Normal', items, default: true }
    assert.equal(guardHolds(item, env({ sel: '01' })), 1)
    assert.equal(guardHolds(dflt, env({ sel: '01' })), 0)
    assert.equal(guardHolds(dflt, env({ sel: '10' })), 1)
    assert.equal(guardHolds(dflt, env({ sel: 'x0' })), 'x')
  })

  test('selectedArm follows ?: through conversions', () => {
    const e: Expr = {
      kind: 'convert',
      operand: {
        kind: 'ternary',
        cond: name('s', 1),
        ifTrue: name('a', 4),
        ifFalse: name('b', 4),
        ...node(4),
      },
      ...node(8),
    }
    const arm = selectedArm(e, env({ s: '0' }))
    assert.deepEqual(arm.leaf, name('b', 4))
    assert.deepEqual(arm.conditions, [{ cond: name('s', 1), taken: false }])
    assert.equal(selectedArm(e, env({ s: 'x' })).undecided?.kind, 'name')
  })
})

// ------------------------------------------------------------------ tracing

/** Value changes per signal (`instance.signal`): [time, bits] in order. */
type Wave = Record<string, [number, string][]>

/** A ValueSource over `wave`, counting its calls. */
function waveSource(wave: Wave): ValueSource & { calls: number } {
  const source = async (refs: { instancePath: string[]; signal: string }[], time: bigint) => {
    source.calls++
    return refs.map((r) => {
      let last: [number, string] | undefined
      for (const change of wave[[...r.instancePath, r.signal].join('.')] ?? []) {
        if (BigInt(change[0]) <= time) {
          last = change
        }
      }
      return last && { bits: last[1], since: BigInt(last[0]) }
    })
  }
  source.calls = 0
  return source
}

const CLOCK: [number, string][] = Array.from({ length: 12 }, (_, t) => [t, t % 2 ? '1' : '0'])

/** Recorded `circt/signalDrivers` replies (see record-signal-drivers.py). */
type Recorded = Record<
  string,
  {
    signals: Record<string, LspSignalDrivers | null>
    ports: Record<string, LspPortConnection | null>
  }
>

function recordedQuery(recorded: Recorded): DriverQuery {
  return {
    drivers: async (m, signal) => recorded[m.moduleName]?.signals[signal] ?? undefined,
    instancePort: async (m, instance, port) =>
      recorded[m.moduleName]?.ports[`${instance}.${port}`] ?? undefined,
  }
}

/** circt-verilog-lsp-server with `circt/signalDrivers`; the live variants are
 *  skipped without it. */
const LSP_SERVER = process.env.CIRCT_VERILOG_LSP

interface Source {
  query: DriverQuery
  dispose(): void
}

async function recorded(file: string): Promise<Source> {
  const json = JSON.parse(await fs.readFile(file, 'utf8')) as Recorded
  return { query: recordedQuery(json), dispose: () => undefined }
}

async function live(files: Record<string, string>): Promise<Source> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'chisel-driver-'))
  const commandFile = path.join(tmp, 'filelist.f')
  await fs.writeFile(commandFile, Object.values(files).join('\n') + '\n')
  const client = await VerilogLspClient.start({ server: LSP_SERVER!, commandFile })
  assert.ok(client.supportsSignalDrivers, 'server does not advertise signalDriversProvider')
  return {
    query: client.driverQuery((m) => files[m.moduleName]),
    dispose: () => {
      client.dispose()
      void fs.rm(tmp, { recursive: true, force: true })
    },
  }
}

/** The last step's signal, line and file name, for compact assertions. */
function last(r: DriverResult) {
  const s = r.steps[r.steps.length - 1]
  return (
    s && {
      at: [...s.at.instancePath, s.at.signal].join('.'),
      line: s.line,
      file: path.basename(s.file),
      reads: s.reads,
    }
  )
}

const M_DIR = path.join(FIXTURES, 'active-driver')
const M_WAVE: Wave = {
  clock: CLOCK,
  reset: [
    [0, '1'],
    [2, '0'],
  ],
  en: [
    [0, '1'],
    [6, '0'],
    [8, 'x'],
  ],
  s: [[0, '1']],
  t: [
    [0, '1'],
    [4, '0'],
  ],
  a: [[0, '0011']],
  b: [[0, '1100']],
  // `_sel_T` and `_GEN` are not traced, as with Verilator's defaults.
  m: [
    [0, '0011'],
    [4, '1100'],
    [6, '0111'],
    [8, 'xxxx'],
  ],
  r: [
    [0, 'xxxx'],
    [1, '0000'],
    [3, '0011'],
    [5, '1100'],
  ],
  q: [
    [0, 'xxxx'],
    [1, '0000'],
    [3, '0011'],
    [5, '1100'],
  ],
}

for (const kind of ['recorded', 'live'] as const) {
  describe(
    `active driver in a firtool-shaped module (${kind})`,
    { skip: kind === 'live' && !LSP_SERVER && 'set CIRCT_VERILOG_LSP to run' },
    () => {
      const root = { moduleName: 'M' } as HglddModule
      let src: Source
      const trace = (signal: string, time: number, wave = M_WAVE) => {
        const values = waveSource(wave)
        // A root-only design: the index is not consulted.
        const tracer = new ActiveDriver({} as HglddIndex, src.query, values)
        return { values, result: tracer.trace(root, { instancePath: [], signal }, BigInt(time)) }
      }
      before(async () => {
        src =
          kind === 'recorded'
            ? await recorded(path.join(M_DIR, 'signal-drivers.json'))
            : await live({ M: path.join(M_DIR, 'M.sv') })
      })
      after(() => src?.dispose())

      test('looks through untraced temporaries to the selected operand', async () => {
        const { values, result } = trace('m', 3)
        const r = await result
        assert.equal(r.kind, 'active')
        assert.deepEqual(
          r.steps.map((s) => [s.at.signal, s.line, s.decisions, s.reads]),
          [
            ['m', 17, ['en = 1'], ['_GEN']],
            ['_GEN', 16, ['_sel_T = 1'], ['a']],
          ]
        )
        assert.equal(values.calls, 1, 'one waveform query for the whole cone')
      })

      test('a computed condition picks the other operand', async () => {
        const r = await trace('m', 4).result
        assert.deepEqual(last(r)?.reads, ['b'])
        assert.deepEqual(r.steps[1].decisions, ['_sel_T = 0'])
      })

      test('a constant operand ends the trace', async () => {
        const r = await trace('m', 6).result
        assert.equal(r.kind, 'active')
        assert.deepEqual(
          r.steps.map((s) => [s.line, s.decisions, s.reads]),
          [[17, ['en = 0'], []]]
        )
      })

      test('an unknown ?: condition stops at its statement', async () => {
        const r = await trace('m', 8).result
        assert.equal(r.kind, 'active')
        assert.equal(r.steps.length, 1)
        assert.match((r as { note?: string }).note ?? '', /en = x/)
      })

      test('a register is decided just before the clock edge, at both clock levels', async () => {
        const inReset = await trace('r', 1).result
        assert.deepEqual(last(inReset), { at: 'r', line: 20, file: 'M.sv', reads: [] })
        assert.deepEqual(inReset.steps[0].edge, { signal: 'clock', edge: 'posedge', time: 1n })
        assert.deepEqual(inReset.steps[0].decisions, ['reset = 1'])

        for (const t of [3, 4]) {
          const r = await trace('r', t).result
          assert.deepEqual(last(r), { at: 'r', line: 22, file: 'M.sv', reads: ['m'] }, `at ${t}`)
          assert.equal(r.steps[0].edge?.time, 3n)
          assert.equal(r.steps[0].time, 2n)
          assert.deepEqual(r.steps[0].decisions, ['reset = 0', 'en = 1'])
        }
      })

      test('a register that kept its value is traced at the edge that assigned it', async () => {
        const r = await trace('r', 7).result
        assert.equal(r.kind, 'active')
        assert.deepEqual(last(r), { at: 'r', line: 22, file: 'M.sv', reads: ['m'] })
        assert.equal(r.steps[0].edge?.time, 5n)
      })

      test('an unknown enable lists the candidates', async () => {
        const r = await trace('r', 9).result
        assert.equal(r.kind, 'ambiguous')
        if (r.kind === 'ambiguous') {
          assert.deepEqual(
            r.candidates.map((c) => c.line),
            [22]
          )
          assert.match(r.reason, /en = x/)
        }
      })

      test('a continuous assignment and a top-level input', async () => {
        assert.deepEqual(last(await trace('q', 5).result), {
          at: 'q',
          line: 24,
          file: 'M.sv',
          reads: ['r'],
        })
        const input = await trace('a', 5).result
        assert.equal(input.kind, 'none')
        assert.match((input as { reason: string }).reason, /input of the top module/)
      })
    }
  )

  describe(
    `active driver across instances (${kind})`,
    { skip: kind === 'live' && !LSP_SERVER && 'set CIRCT_VERILOG_LSP to run' },
    () => {
      let index: HglddIndex
      let root: HglddModule
      let src: Source
      const wave: Wave = {
        clock: CLOCK,
        'add0.clock': CLOCK,
        in_0_x: [[0, '00000001']],
        in_0_x_0: [[0, '00000001']],
        'add0.io_a': [[0, '00000001']],
        'add0.io_b': [[0, '01010101']],
        'add0.acc': [
          [0, 'xxxxxxxx'],
          [1, '01010110'],
        ],
        'add0.out': [
          [0, 'xxxxxxxx'],
          [1, '01010110'],
        ],
        w: [
          [0, 'xxxxxxxx'],
          [1, '01010110'],
        ],
      }
      const trace = (instancePath: string[], signal: string, time: number) =>
        new ActiveDriver(index, src.query, waveSource(wave)).trace(
          root,
          { instancePath, signal },
          BigInt(time)
        )

      before(async () => {
        index = (await loadHgldd([path.join(FIXTURES, 'small/dd')])).index
        root = index.roots()[0]
        const sv = (f: string) => path.join(FIXTURES, 'small/sv', f)
        src =
          kind === 'recorded'
            ? await recorded(path.join(FIXTURES, 'small/signal-drivers.json'))
            : await live({ Top: sv('Top.sv'), Adder: sv('Adder.sv') })
      })
      after(() => src?.dispose())

      test('a wire driven by a child output continues inside the child', async () => {
        const r = await trace([], 'w', 3)
        assert.equal(r.kind, 'active')
        assert.deepEqual(
          r.steps.map((s) => [
            [...s.at.instancePath, s.at.signal].join('.'),
            s.kind,
            path.basename(s.file),
          ]),
          [
            ['w', 'port', 'Top.sv'],
            ['add0.out', 'assign', 'Adder.sv'],
          ]
        )
        assert.deepEqual(last(r)?.reads, ['acc'])
      })

      test('an input port continues at the parent connection', async () => {
        const r = await trace(['add0'], 'io_a', 3)
        assert.deepEqual(
          r.steps.map((s) => [
            [...s.at.instancePath, s.at.signal].join('.'),
            s.kind,
            path.basename(s.file),
          ]),
          [
            ['add0.io_a', 'port', 'Top.sv'],
            ['in_0_x_0', 'assign', 'Top.sv'],
          ]
        )
        assert.deepEqual(last(r)?.reads, ['in_0_x'])
      })

      test("a register in a child uses the child's clock", async () => {
        const r = await trace(['add0'], 'acc', 3)
        assert.equal(r.kind, 'active')
        assert.deepEqual(last(r)?.reads, ['sum'])
        assert.equal(r.steps[0].edge?.time, 3n)
      })
    }
  )
}

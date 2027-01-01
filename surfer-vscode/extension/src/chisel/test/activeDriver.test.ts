import { test, describe, before, after } from 'node:test'
import * as assert from 'node:assert/strict'
import * as path from 'path'
import { loadHgldd } from '../hgldd/load'
import { HglddIndex } from '../hgldd/index'
import { HglddModule } from '../hgldd/types'
import { ActiveDriver, DriverResult, ValueSource } from '../connectivity/activeDriver'
import { DriverQuery } from '../connectivity/verilogLsp'
import { FIXTURES } from './fixtures'
import { FIRRTL_SERVER, VERILOG_SERVER, firrtlServer, verilogServer } from './recordedServer'
import { FirrtlSources } from '../firrtl/firrtlLsp'
import { SourceLocator } from '../sourceLocations'
import { SourceResolver } from '../sourceResolver'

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

interface Source {
  query: DriverQuery
  dispose(): Promise<void>
}

/** circt-verilog-lsp-server over `files` (module name -> file): live with
 *  CIRCT_VERILOG_LSP, else replayed from `fixture` (see recordedServer.ts). */
async function source(files: Record<string, string>, fixture: string): Promise<Source> {
  const { client, dispose } = await verilogServer(Object.values(files), fixture)
  return { query: client.driverQuery((m) => files[m.moduleName]), dispose }
}

const KIND = VERILOG_SERVER ? 'live' : 'recorded'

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

describe(`firtool output copy (${KIND} Verilog, ${FIRRTL_SERVER ? 'live' : 'recorded'} FIRRTL)`, () => {
  const root = { moduleName: 'Copy', hgl: { file: 'Copy.scala', beginLine: 3 } } as HglddModule
  const index = new HglddIndex([])
  index.modules.set(root.moduleName, root)
  const resolver = new SourceResolver({ roots: [M_DIR], exists: (p) => p === path.join(M_DIR, 'Copy.scala') })
  const file = (ext: string) => path.join(M_DIR, `Copy.${ext}`)
  let v: Awaited<ReturnType<typeof verilogServer>>
  let f: Awaited<ReturnType<typeof firrtlServer>>
  before(async () => {
    v = await verilogServer([file('sv')], file('verilog.json'))
    f = await firrtlServer([file('fir')], file('firrtl.json'))
  })
  after(async () => {
    await v?.dispose()
    await f?.dispose()
  })

  const trace = (firrtl?: FirrtlSources) => {
    const sv = () => file('sv')
    const locator = new SourceLocator(index, resolver, v.client.verilogSources(sv), firrtl)
    const values = waveSource({ sel: [[0, '1']] })
    const tracer = new ActiveDriver(index, v.client.driverQuery(sv), values, locator)
    return tracer.trace(root, { instancePath: [], signal: 'out' }, 5n)
  }

  test('follows the copy to the selected mux arm and recovers the Scala write despite module-only comments', async () => {
    const r = await trace(f.client)
    assert.equal(r.kind, 'active')
    assert.deepEqual(r.steps.map((s) => [s.at.signal, s.decisions, s.reads]), [
      ['out', [], ['out_0']],
      ['out_0', ['sel = 1'], ['a']],
    ])
    assert.equal(r.aliasWrite?.file, file('scala'))
    assert.deepEqual(r.aliasWrite?.range, { file: 'Copy.scala', beginLine: 8, beginColumn: 10 })
  })

  test('a selected mux arm is not an output copy, even if the source locations coincide', async () => {
    const query = v.client.driverQuery(() => file('sv'))
    // Present the copy's mux itself as an output, retaining the server's evaluation.
    const tracer = new ActiveDriver(index, {
      ...query,
      drivers: async (module, signal, values) => {
        const r = await query.drivers(module, signal, values)
        return r && { ...r, signal: { name: signal, direction: 'output' } }
      },
    }, waveSource({ sel: [[0, '1']] }), {
      outputAliasWrite: async () => assert.fail('must stop before considering the mux arm an alias'),
    })
    const r = await tracer.trace(root, { instancePath: [], signal: 'out_0' }, 5n)
    assert.deepEqual(last(r)?.reads, ['a'])
  })

  test('the suffix alone, a read, a different column or multiple writes do not establish an alias', async () => {
    const write = { role: 'driven' as const, range: { file: 'Copy.scala', beginLine: 8, beginColumn: 10 } }
    const other = { ...write, range: { ...write.range, beginColumn: 20 } }
    for (const rhs of [undefined, [], [{ ...write, role: 'used' as const }], [other], [write, other]]) {
      const r = await trace(rhs && {
        locationsOf: async (_, signal) => signal === 'out' ? [write] : rhs,
        signalsAt: async () => [],
      })
      assert.equal(r.kind, 'active')
      assert.equal(r.steps.length, 1)
      assert.equal(r.aliasWrite, undefined)
    }
  })
})

for (const kind of [KIND]) {
  describe(`active driver in a firtool-shaped module (${kind})`, {}, () => {
    const root = { moduleName: 'M' } as HglddModule
    let src: Source
    const trace = (signal: string, time: number, wave = M_WAVE) => {
      const values = waveSource(wave)
      // A root-only design: the index is not consulted.
      const tracer = new ActiveDriver({} as HglddIndex, src.query, values)
      return { values, result: tracer.trace(root, { instancePath: [], signal }, BigInt(time)) }
    }
    before(async () => {
      const fixture = path.join(M_DIR, 'signal-drivers.json')
      src = await source({ M: path.join(M_DIR, 'M.sv') }, fixture)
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
  })

  describe(`active driver across instances (${kind})`, {}, () => {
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
      const fixture = path.join(FIXTURES, 'small/signal-drivers.json')
      src = await source({ Top: sv('Top.sv'), Adder: sv('Adder.sv') }, fixture)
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
  })
}

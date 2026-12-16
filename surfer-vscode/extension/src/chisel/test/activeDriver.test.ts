import { test, describe, before, after } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { pathToFileURL } from 'url'
import { loadHgldd } from '../hgldd/load'
import { HglddIndex } from '../hgldd/index'
import { HglddModule } from '../hgldd/types'
import { ActiveDriver, DriverResult, ValueSource } from '../connectivity/activeDriver'
import { DriverQuery, Values, VerilogLspClient } from '../connectivity/verilogLsp'
import { FIXTURES } from './fixtures'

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

/** circt-verilog-lsp-server with `circt/signalDrivers`; the live variants are
 *  skipped without it. */
const LSP_SERVER = process.env.CIRCT_VERILOG_LSP
/** With the server: record its replies into the fixtures the other variants
 *  replay, e.g. after changing the server or the tests. */
const RECORD = LSP_SERVER && process.env.CHISDI_RECORD_SIGNAL_DRIVERS

type Replies = Record<string, unknown>

function key(method: string, module: HglddModule, args: string[], values?: Values): string {
  const sorted =
    values && Object.fromEntries(Object.entries(values).sort(([a], [b]) => (a < b ? -1 : 1)))
  return JSON.stringify([method, module.moduleName, ...args, sorted ?? null])
}

/** Replays recorded replies. */
function replay(replies: Replies): DriverQuery {
  const get = (k: string) => {
    if (!(k in replies)) {
      throw new Error(
        `no recorded reply for ${k}; record with CIRCT_VERILOG_LSP and CHISDI_RECORD_SIGNAL_DRIVERS set`
      )
    }
    return Promise.resolve((replies[k] ?? undefined) as never)
  }
  return {
    drivers: (m, signal, values) => get(key('drivers', m, [signal], values)),
    instancePort: (m, instance, port, values) =>
      get(key('instancePort', m, [instance, port], values)),
  }
}

/** Records `inner`'s replies, with file URIs made `test:///<file name>`. */
function recording(inner: DriverQuery, replies: Replies, files: string[]): DriverQuery {
  const keep = <T>(k: string, reply: T | undefined): T | undefined => {
    let text = JSON.stringify(reply ?? null)
    for (const f of files) {
      text = text.split(pathToFileURL(f).href).join(`test:///${path.basename(f)}`)
    }
    replies[k] = JSON.parse(text)
    return reply
  }
  return {
    drivers: async (m, signal, values) =>
      keep(key('drivers', m, [signal], values), await inner.drivers(m, signal, values)),
    instancePort: async (m, instance, port, values) =>
      keep(
        key('instancePort', m, [instance, port], values),
        await inner.instancePort(m, instance, port, values)
      ),
  }
}

interface Source {
  query: DriverQuery
  dispose(): Promise<void>
}

async function recorded(fixture: string): Promise<Source> {
  const replies = JSON.parse(await fs.readFile(fixture, 'utf8')) as Replies
  return { query: replay(replies), dispose: async () => undefined }
}

async function live(files: Record<string, string>, fixture: string): Promise<Source> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'chisel-driver-'))
  const commandFile = path.join(tmp, 'filelist.f')
  await fs.writeFile(commandFile, Object.values(files).join('\n') + '\n')
  const client = await VerilogLspClient.start({ server: LSP_SERVER!, commandFile })
  assert.ok(client.supportsSignalDrivers, 'server does not advertise signalDriversProvider')
  const query = client.driverQuery((m) => files[m.moduleName])
  const replies: Replies = {}
  return {
    query: RECORD ? recording(query, replies, Object.values(files)) : query,
    dispose: async () => {
      client.dispose()
      await fs.rm(tmp, { recursive: true, force: true })
      if (RECORD) {
        const sorted = Object.fromEntries(
          Object.entries(replies).sort(([a], [b]) => (a < b ? -1 : 1))
        )
        await fs.writeFile(fixture, JSON.stringify(sorted, null, 1) + '\n')
      }
    },
  }
}

const skipFor = (kind: 'recorded' | 'live') =>
  kind === 'live' ? !LSP_SERVER && 'set CIRCT_VERILOG_LSP to run' : RECORD ? 'recording' : false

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
  describe(`active driver in a firtool-shaped module (${kind})`, { skip: skipFor(kind) }, () => {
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
      src =
        kind === 'recorded'
          ? await recorded(fixture)
          : await live({ M: path.join(M_DIR, 'M.sv') }, fixture)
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

  describe(`active driver across instances (${kind})`, { skip: skipFor(kind) }, () => {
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
      src =
        kind === 'recorded'
          ? await recorded(fixture)
          : await live({ Top: sv('Top.sv'), Adder: sv('Adder.sv') }, fixture)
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

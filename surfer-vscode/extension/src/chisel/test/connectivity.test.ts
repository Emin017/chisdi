import { test, describe, before, after } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { loadHgldd } from '../hgldd/load'
import { HglddIndex } from '../hgldd/index'
import { HglddModule } from '../hgldd/types'
import {
  ConnectionHit,
  ConnectivityProvider,
  HierarchyConnectivity,
  SvConnectivity,
  parseModuleNets,
} from '../connectivity/svConnectivity'
import { VerilogLspClient } from '../connectivity/verilogLsp'

import { FIXTURES, FANGSHAN_FIXTURES, needsFangshan } from './fixtures'

/** circt-verilog-lsp-server with the circt/moduleConnectivity request; the
 *  server-backed variants are skipped when it is not given. */
const LSP_SERVER = process.env.CIRCT_VERILOG_LSP
type Kind = 'sv' | 'lsp'
const KINDS: Kind[] = ['sv', 'lsp']

interface Ctx {
  index: HglddIndex
  conn: ConnectivityProvider
  root: HglddModule
  dispose(): void
}

async function setup(dir: string, kind: Kind = 'sv'): Promise<Ctx> {
  const { index } = await loadHgldd([dir])
  const root = index.roots()[0]
  if (kind === 'sv') {
    const conn = new SvConnectivity(index, async (m) => {
      if (!m.hdl) {
        return undefined
      }
      return { file: m.hdl.file, text: await fs.readFile(m.hdl.file, 'utf8') }
    })
    return { index, conn, root, dispose: () => undefined }
  }
  // The fixtures carry no filelist; list every module's file in a temporary one.
  const files = [...new Set([...index.modules.values()].flatMap((m) => (m.hdl ? [m.hdl.file] : [])))]
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'chisel-conn-'))
  const commandFile = path.join(tmp, 'filelist.f')
  await fs.writeFile(commandFile, files.join('\n') + '\n')
  const client = await VerilogLspClient.start({ server: LSP_SERVER!, commandFile })
  assert.ok(client.supportsConnectivity, 'server does not advertise moduleConnectivityProvider')
  const conn = new HierarchyConnectivity(index, client.netsLoader((m) => m.hdl?.file))
  return {
    index,
    conn,
    root,
    dispose: () => {
      client.dispose()
      void fs.rm(tmp, { recursive: true, force: true })
    },
  }
}

const names = (hits: ConnectionHit[]) => hits.map((h) => [...h.instancePath, h.signal].join('.')).sort()

describe('parseModuleNets', () => {
  test('reads ports, declarations, assigns, registers and instances', async () => {
    const top = await fs.readFile(path.join(FIXTURES, 'small/sv/Top.sv'), 'utf8')
    const nets = parseModuleNets(top, 'Top', 'Top.sv', new Set(['Adder', 'Top']))!
    assert.deepEqual([...nets.ports], [
      ['clock', 'input'],
      ['reset', 'input'],
      ['in_0_x', 'input'],
      ['in_0_y', 'input'],
      ['in_1_x', 'input'],
      ['in_1_y', 'input'],
      ['out', 'output'],
    ])
    assert.deepEqual(
      nets.statements.map((s) => `${s.lhs}<-${[...s.rhs].join(',')}`),
      ['in_0_x_0<-in_0_x', 'in_0_y_0<-in_0_y', 'in_1_x_0<-in_1_x', 'in_1_y_0<-in_1_y', 'out<-w']
    )
    assert.equal(nets.instances.length, 1)
    assert.deepEqual([...nets.instances[0].ports.keys()], ['clock', 'reset', 'io_a', 'io_b', 'out'])

    const adder = await fs.readFile(path.join(FIXTURES, 'small/sv/Adder.sv'), 'utf8')
    const a = parseModuleNets(adder, 'Adder', 'Adder.sv', new Set(['Adder', 'Top']))!
    // The register update; the randomized `initial` assignment is ignored.
    assert.deepEqual(
      a.statements.filter((s) => s.lhs === 'acc').map((s) => [s.procedural, [...s.rhs]]),
      [[true, ['sum']]]
    )
  })
})

for (const kind of KINDS) {
const skip = kind === 'lsp' && !LSP_SERVER ? 'set CIRCT_VERILOG_LSP to run' : false

describe(`small design connectivity (${kind})`, { skip }, () => {
  let ctx: Ctx
  before(async () => {
    ctx = await setup(path.join(FIXTURES, 'small/dd'), kind)
  })
  after(() => ctx?.dispose())

  test('drivers within a module and of a register', async () => {
    assert.deepEqual(names(await ctx.conn.drivers(ctx.root, { instancePath: ['add0'], signal: 'acc' })), ['add0.sum'])
    assert.deepEqual(names(await ctx.conn.drivers(ctx.root, { instancePath: ['add0'], signal: 'sum' })), ['add0.io_a', 'add0.io_b'])
  })

  test('an input port is driven from the parent connection', async () => {
    assert.deepEqual(names(await ctx.conn.drivers(ctx.root, { instancePath: ['add0'], signal: 'io_a' })), ['in_0_x_0'])
  })

  test('a wire connected to a child output is driven by that port', async () => {
    assert.deepEqual(names(await ctx.conn.drivers(ctx.root, { instancePath: [], signal: 'w' })), ['add0.out'])
  })

  test('loads follow into child inputs and out of output ports', async () => {
    assert.deepEqual(names(await ctx.conn.loads(ctx.root, { instancePath: [], signal: 'in_0_x_0' })), ['add0.io_a'])
    assert.deepEqual(names(await ctx.conn.loads(ctx.root, { instancePath: ['add0'], signal: 'out' })), ['w'])
    assert.deepEqual(names(await ctx.conn.loads(ctx.root, { instancePath: [], signal: 'w' })), ['out'])
    assert.deepEqual(names(await ctx.conn.loads(ctx.root, { instancePath: ['add0'], signal: 'sum' })), ['add0.acc'])
  })

  test('top-level input ports have no driver inside the design', async () => {
    assert.deepEqual(await ctx.conn.drivers(ctx.root, { instancePath: [], signal: 'in_0_x' }), [])
  })
})

describe(`fangshan connectivity (${kind})`, { skip: skip || needsFangshan }, () => {
  let ctx: Ctx
  before(async () => {
    ctx = await setup(path.join(FANGSHAN_FIXTURES, 'fangshan'), kind)
  })
  after(() => ctx?.dispose())

  test('the root is the testbench', () => {
    assert.equal(ctx.root.moduleName, 'FangShanTestBench')
  })

  test('register drivers include the reset condition', async () => {
    const hits = await ctx.conn.drivers(ctx.root, { instancePath: ['dut', 'reg_0'], signal: 'registers_1' })
    const byKind = (k: string) => hits.filter((h) => h.kind === k).map((h) => h.signal)
    assert.ok(byKind('condition').includes('reset'), JSON.stringify(hits))
    assert.ok(hits.length > 1)
  })

  test('internal `_` signals are looked through', async () => {
    // output_result <- _output_result_output <- (ALU logic): the result
    // should name traced signals, not the underscore temporary.
    const hits = await ctx.conn.drivers(ctx.root, { instancePath: ['dut', 'exu', 'alu'], signal: 'output_result' })
    assert.ok(hits.length > 0)
    assert.ok(hits.every((h) => !h.signal.startsWith('_')), JSON.stringify(names(hits)))
  })

  test('loads of an ALU input reach the adder', async () => {
    const hits = await ctx.conn.loads(ctx.root, { instancePath: ['dut', 'exu', 'alu'], signal: 'input_rs1' })
    assert.ok(names(hits).includes('dut.exu.alu.sum'), JSON.stringify(names(hits)))
  })

  test('the ALU result drives the EXU wire it is connected to', async () => {
    assert.deepEqual(names(await ctx.conn.loads(ctx.root, { instancePath: ['dut', 'exu', 'alu'], signal: 'output_result' })), [
      'dut.exu.res',
    ])
  })
})
}

// The Verilog-text stopgap and the server must agree on every signal of every
// instance; each difference is a bug in one of them.
describe('stopgap and server agree', { skip: LSP_SERVER ? false : 'set CIRCT_VERILOG_LSP to run' }, () => {
  for (const [name, dir, skip] of [
    ['small/dd', path.join(FIXTURES, 'small/dd'), false],
    ['fangshan', path.join(FANGSHAN_FIXTURES, 'fangshan'), needsFangshan],
  ] as const) {
    test(name, { skip }, async () => {
      const sv = await setup(dir, 'sv')
      const lsp = await setup(dir, 'lsp')
      try {
        const diffs: string[] = []
        let compared = 0
        const visit = async (module: HglddModule, instancePath: string[]) => {
          const nets = parseModuleNets(
            await fs.readFile(module.hdl!.file, 'utf8'),
            module.moduleName,
            module.hdl!.file,
            new Set(sv.index.modules.keys())
          )
          for (const signal of nets?.declared ?? []) {
            for (const dir of ['drivers', 'loads'] as const) {
              const a = names(await sv.conn[dir](sv.root, { instancePath, signal }))
              const b = names(await lsp.conn[dir](lsp.root, { instancePath, signal }))
              compared++
              if (JSON.stringify(a) !== JSON.stringify(b)) {
                diffs.push(`${dir} of ${[...instancePath, signal].join('.')}: sv=[${a}] lsp=[${b}]`)
              }
            }
          }
          for (const c of sv.index.children(module)) {
            const child = c.instance.moduleName && sv.index.modules.get(c.instance.moduleName)
            if (child && child.hdl) {
              await visit(child, [...instancePath, ...c.hdlPath])
            }
          }
        }
        await visit(sv.root, [])
        assert.ok(compared > 0)
        assert.deepEqual(diffs, [], `${diffs.length} of ${compared} queries differ`)
      } finally {
        sv.dispose()
        lsp.dispose()
      }
    })
  }
})

describe('left-hand-side indices', () => {
  test('the index of a written element is read', () => {
    // Laid out like firtool output, which is what parseModuleNets reads.
    const sv = [
      'module mem(',
      '  input clock,',
      '        a,',
      '        v',
      ');',
      '  reg m [0:1];',
      '  wire [1:0] n;',
      '  always @(posedge clock)',
      '    m[a] <= v;',
      '  assign n[a] = v;',
      'endmodule',
      '',
    ].join('\n')
    const nets = parseModuleNets(sv, 'mem', 'mem.sv', new Set(['mem']))!
    assert.deepEqual(
      nets.statements.map((s) => [s.lhs, [...s.rhs].sort()]),
      [
        ['m', ['a', 'v']],
        ['n', ['a', 'v']],
      ]
    )
  })
})

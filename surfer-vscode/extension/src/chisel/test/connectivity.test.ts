import { test, describe, before, after } from 'node:test'
import * as assert from 'node:assert/strict'
import * as path from 'path'
import { loadHgldd } from '../hgldd/load'
import { HglddIndex } from '../hgldd/index'
import { HglddModule } from '../hgldd/types'
import { ConnectionHit, ConnectivityProvider, HierarchyConnectivity } from '../connectivity/hierarchy'
import { VerilogLspClient } from '../connectivity/verilogLsp'

import { FIXTURES, FANGSHAN_FIXTURES, needsFangshan } from './fixtures'
import { VERILOG_SERVER, verilogServer } from './recordedServer'

interface Ctx {
  index: HglddIndex
  conn: ConnectivityProvider
  client: VerilogLspClient
  root: HglddModule
  dispose(): Promise<void>
}

/** The design whose debug info is in `dir`, with circt-verilog-lsp-server:
 *  live, or with `fixture`, replayed when the server is not given. */
async function setup(dir: string, fixture?: string): Promise<Ctx> {
  const { index } = await loadHgldd([dir])
  const root = index.roots()[0]
  // The fixtures carry no filelist; list every module's file.
  const files = [...new Set([...index.modules.values()].flatMap((m) => (m.hdl ? [m.hdl.file] : [])))]
  const { client, dispose } = await verilogServer(files, fixture)
  const conn = new HierarchyConnectivity(index, client.netsLoader((m) => m.hdl?.file))
  return { index, conn, client, root, dispose }
}

const names = (hits: ConnectionHit[]) => hits.map((h) => [...h.instancePath, h.signal].join('.')).sort()

describe('small design connectivity', () => {
  let ctx: Ctx
  before(async () => {
    ctx = await setup(path.join(FIXTURES, 'small/dd'), path.join(FIXTURES, 'small/verilog-server.json'))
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

  test('ports and declarations come with their location comments', async () => {
    const top = ctx.root.hdl!.file
    const symbols = (await ctx.client.moduleSymbols(top, 'Top'))!
    assert.deepEqual(
      symbols.ports.map((p) => [p.name, p.direction]),
      [
        ['clock', 'input'],
        ['reset', 'input'],
        ['in_0_x', 'input'],
        ['in_0_y', 'input'],
        ['in_1_x', 'input'],
        ['in_1_y', 'input'],
        ['out', 'output'],
      ]
    )
    const out = symbols.ports.find((p) => p.name === 'out')!
    assert.deepEqual(out.sources, [{ file: 'src/Top.scala', line: 5, column: 15 }])
    assert.ok(symbols.declarations.some((d) => d.name === 'in_0_x_0'))
    const line = (sources: { line: number }[]) => sources[0]?.line
    assert.equal(line(symbols.declarations.find((d) => d.name === 'w')!.sources), 10)
    const adder = (await ctx.client.moduleSymbols(ctx.index.modules.get('Adder')!.hdl!.file, 'Adder'))!
    assert.equal(line(adder.declarations.find((d) => d.name === 'sum')!.sources), 10)
    assert.equal(line(adder.declarations.find((d) => d.name === 'acc')!.sources), 9)
    assert.equal(await ctx.client.moduleSymbols(top, 'Nope'), undefined)
  })
})

describe('fangshan connectivity', { skip: needsFangshan || (!VERILOG_SERVER && 'set CIRCT_VERILOG_LSP to run') }, () => {
  let ctx: Ctx
  before(async () => {
    ctx = await setup(path.join(FANGSHAN_FIXTURES, 'fangshan'))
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


import { test, describe, before, after } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as path from 'path'
import { loadHgldd } from '../hgldd/load'
import { HglddIndex } from '../hgldd/index'
import { SourceResolver } from '../sourceResolver'
import { SourceLocator, Candidate, LineSignals } from '../sourceLocations'
import { FirrtlLspClient } from '../firrtl/firrtlLsp'
import { VerilogLspClient } from '../connectivity/verilogLsp'

import { FANGSHAN_FIXTURES, needsFangshan } from './fixtures'
import { firrtlServer, needsServers, verilogServer } from './recordedServer'

const SRC = path.join(FANGSHAN_FIXTURES, 'fangshan-src')
const EXU = path.join(SRC, 'fangshan/src/FangShanEXU.scala')
const ALU = path.join(SRC, 'fangshan/src/FangShanALU.scala')
const ROOT = ['TOP', 'FangShanTestBench']

const RTL = path.join(FANGSHAN_FIXTURES, 'fangshan')
const skip = needsFangshan || needsServers

// Both servers on the fangshan design, shared by the suites below.
let firrtl: FirrtlLspClient | undefined
let verilog: VerilogLspClient
const stops: (() => Promise<void>)[] = []
async function servers() {
  if (!firrtl) {
    const f = await firrtlServer([path.join(FANGSHAN_FIXTURES, 'fangshan-fir.fir')])
    const v = await verilogServer(fs.readdirSync(RTL).filter((n) => n.endsWith('.sv')).map((n) => path.join(RTL, n)))
    firrtl = f.client
    verilog = v.client
    stops.push(f.dispose, v.dispose)
  }
}
async function stopServers() {
  firrtl = undefined
  await Promise.all(stops.splice(0).map((stop) => stop()))
}
const where = (cs: Candidate[]) => cs.map((c) => `${c.role} ${path.basename(c.file)}:${c.range.beginLine}`)
const signals = (ls: LineSignals[]) => ls.map((l) => `${l.role} ${l.label}`)

describe('circt-firrtl-lsp-server', { skip }, () => {
  before(servers)
  after(stopServers)

  test('a plain connection line names both sides', async () => {
    // alu.io.input.rs1 := io.input.bits.srcBundle.rs1, which firtool drops.
    assert.deepEqual(
      (await firrtl!.signalsAt(EXU, 76)).map((s) => `${s.role} ${s.instance ? s.instance + '.' : ''}${s.signal}`),
      ['driven alu.input_rs1', 'used input_bits_srcBundle_rs1']
    )
  })

  test('an instance port is driven where the parent connects it', async () => {
    assert.deepEqual(
      (await firrtl!.locationsOf('FangShanEXU', 'input_rs1', 'alu')).map((l) => `${l.role} ${l.range.beginLine}`),
      ['driven 76']
    )
  })

  test('elements of a Vec register: declaration, dynamic-index write and read', async () => {
    assert.deepEqual(
      (await firrtl!.locationsOf('FangShanRegistersFile', 'registers_1')).map((l) => `${l.role} ${l.range.beginLine}`),
      ['driven 60', 'driven 63', 'used 66']
    )
    // The index of the write is read.
    assert.deepEqual(
      (await firrtl!.locationsOf('FangShanRegistersFile', 'writeAddr')).map((l) => `${l.role} ${l.range.beginLine}`),
      ['used 63']
    )
  })

  test('firtool-unique names map back (`xor` is Verilog `xor_0`); named vals are not looked through', async () => {
    assert.deepEqual(
      (await firrtl!.locationsOf('FangShanALU', 'xor_0')).map((l) => `${l.role} ${l.range.beginLine}`),
      ['driven 36', 'used 40', 'used 49']
    )
  })
})

for (const withFir of [true, false]) {
  describe(`SourceLocator (${withFir ? 'with' : 'without'} FIRRTL)`, { skip }, () => {
    let index: HglddIndex
    let locator: SourceLocator
    before(async () => {
      await servers()
      index = (await loadHgldd([RTL])).index
      // Older fixtures name the Verilog by its build path; use the copies.
      const hdlDir = path.dirname([...index.modules.values()].find((m) => m.hdl)!.hdl!.file)
      const resolver = new SourceResolver({ roots: [SRC], mappings: { [hdlDir]: RTL } })
      const sources = verilog.verilogSources(
        () => index.modules.values(),
        (m) => m.hdl && resolver.resolve(m.hdl.file)?.file
      )
      locator = new SourceLocator(index, resolver, sources, withFir ? firrtl : undefined)
    })
    after(stopServers)
    const locate = (sig: string) => locator.locate(index.resolveWaveformPath(sig, ROOT)!)

    test('a declared val jumps to its declaration', async () => {
      const r = await locate('TOP.FangShanTestBench.dut.exu.alu.sum')
      assert.equal(r.declared, true)
      assert.deepEqual(where(r.candidates), ['declared FangShanALU.scala:31'])
    })

    test('a port is located at its connection and uses, not the module line', async () => {
      const r = await locate('TOP.FangShanTestBench.dut.exu.alu.input_rs1')
      assert.equal(r.declared, false)
      if (withFir) {
        assert.equal(where(r.candidates)[0], 'connected FangShanEXU.scala:76')
      }
      assert.ok(where(r.candidates).includes('used FangShanALU.scala:31'), where(r.candidates).join(', '))
      assert.ok(r.candidates.every((c) => c.role !== 'module'))
    })

    test('an output port without a debug variable is located where it is assigned', async () => {
      const r = await locate('TOP.FangShanTestBench.dut.exu.alu.output_result')
      if (withFir) {
        assert.equal(where(r.candidates)[0], 'driven FangShanALU.scala:49')
      } else {
        // The Verilog only says "module FangShanALU" for this port.
        assert.deepEqual(where(r.candidates), ['module FangShanALU.scala:24'])
      }
    })

    test('a connection line yields the signals on both sides', async () => {
      const ls = await locator.signalsAtLine(EXU, 76)
      if (withFir) {
        assert.deepEqual(signals(ls), ['driven alu.input_rs1', 'used input_bits_srcBundle_rs1'])
      } else {
        assert.deepEqual(ls, []) // firtool dropped this line
      }
    })

    test('a line with logic (line 78) works from the Verilog comments too', async () => {
      const ls = signals(await locator.signalsAtLine(EXU, 78))
      assert.ok(ls.includes('driven alu.input_isAdd'), ls.join(', '))
      assert.ok(ls.some((s) => s.startsWith('used input_bits_ctrlSigs_aluOpcode')), ls.join(', '))
    })

    test('io.output.result := MuxLookup(aluOp, sum)(...) drives the port and reads the alternatives', async () => {
      const ls = signals(await locator.signalsAtLine(ALU, 49))
      for (const read of ['sum', 'xor_0', 'and_0', 'shiftedRes', 'input_func3Opcode']) {
        assert.ok(ls.includes(`used ${read}`), ls.join(', '))
      }
      // Only the FIRRTL text names the port; in the Verilog it is assigned
      // through an untraced `_` temporary.
      assert.equal(ls[0] === 'driven output_result', withFir)
    })
  })
}

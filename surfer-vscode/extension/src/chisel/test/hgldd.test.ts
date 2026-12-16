// Run with: npm run test:chisel  (plain node:test, no VS Code needed)
import { test, describe, before } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as path from 'path'
import { loadHgldd } from '../hgldd/load'
import { HglddIndex, waveformPath } from '../hgldd/index'
import { findSvDeclaration, parseLocationComment } from '../hgldd/svsource'

import { FIXTURES, FANGSHAN_FIXTURES, needsFangshan } from './fixtures'

describe('small design (Top instantiates Adder as add0)', () => {
  let index: HglddIndex
  before(async () => {
    const r = await loadHgldd([path.join(FIXTURES, 'small/dd')])
    assert.deepEqual(r.errors, [])
    index = r.index
  })

  test('roots exclude instantiated modules', () => {
    assert.deepEqual(
      index.roots().map((m) => m.moduleName),
      ['Top']
    )
  })

  test('resolves a register below a testbench prefix', () => {
    const r = index.resolveWaveformPath('TOP.tb.dut.add0.acc')!
    assert.deepEqual(r.rootScope, ['TOP', 'tb', 'dut'])
    assert.deepEqual(r.instancePath, ['add0'])
    assert.equal(r.module.moduleName, 'Adder')
    assert.equal(r.matches[0].hglPath, 'acc')
    assert.equal(r.matches[0].rank, 0)
    assert.ok(r.matches[0].location!.file.endsWith(path.join('small', 'src', 'Adder.scala')))
    assert.equal(r.matches[0].location!.beginLine, 9)
  })

  test('ranks the same-named variable above aliases of the signal', () => {
    const r = index.resolveWaveformPath('TOP.tb.dut.w')!
    assert.deepEqual(
      r.matches.map((m) => [m.hglPath, m.rank]),
      [
        ['w', 0],
        ['out', 1],
      ]
    )
  })

  test('names elements of a Vec of Bundles', () => {
    const r = index.resolveWaveformPath('TOP.tb.dut.in_1_y_0')!
    assert.equal(r.matches[0].hglPath, 'in[1].y')
    assert.equal(r.matches[0].location!.beginLine, 4)
  })

  test('names Bundle fields of a port', () => {
    const r = index.resolveWaveformPath('TOP.tb.dut.add0.io_b')!
    assert.equal(r.matches[0].hglPath, 'io.b')
  })

  test('resolves the module but finds no variable for an undescribed port', () => {
    const r = index.resolveWaveformPath('TOP.tb.dut.in_0_x')!
    assert.equal(r.module.moduleName, 'Top')
    assert.deepEqual(r.matches, [])
  })

  test('an explicit root scope rejects paths outside the design', () => {
    assert.equal(index.resolveWaveformPath('TOP.tb.cnt', ['TOP', 'tb', 'dut']), undefined)
    assert.equal(index.resolveWaveformPath('TOP.tb.dut.add0.sum', ['TOP', 'tb', 'dut'])!.matches[0].hglPath, 'sum')
  })

  test('unknown hierarchy does not resolve', () => {
    assert.equal(index.resolveWaveformPath('TOP.tb.dut.nope.acc', ['TOP', 'tb', 'dut']), undefined)
  })

  test('finds variables by source line, matching paths by suffix', () => {
    const hits = index.findBySource('/somewhere/else/src/Adder.scala', 9)
    assert.equal(hits.length, 1)
    assert.equal(hits[0].kind, 'variable')
    if (hits[0].kind === 'variable') {
      assert.equal(hits[0].module.moduleName, 'Adder')
      assert.deepEqual(
        hits[0].leaves.map((l) => l.signal),
        ['acc']
      )
    }
  })

  test('finds aggregate leaves and instances by source line', () => {
    const vec = index.findBySource('src/Top.scala', 4)
    const v = vec.find((h) => h.kind === 'variable' && h.variable.name === 'in')
    assert.ok(v && v.kind === 'variable')
    assert.deepEqual(
      v.leaves.map((l) => `${l.hglPath}=${l.signal}`),
      ['in[0].x=in_0_x_0', 'in[0].y=in_0_y_0', 'in[1].x=in_1_x_0', 'in[1].y=in_1_y_0']
    )
    const inst = index.findBySource('src/Top.scala', 7)
    assert.deepEqual(
      inst.map((h) => (h.kind === 'instance' ? h.hdlPath.join('.') : h.kind)),
      ['add0']
    )
  })

  test('does not confuse files with the same basename in other directories', () => {
    assert.deepEqual(index.findBySource('/x/other/Adder.scala', 9).length, 1)
    assert.deepEqual(index.findBySource('/x/Adder.sv', 9), [])
  })

  test('lists instance paths and joins waveform paths', () => {
    const locs = index.instanceLocations('Adder')
    assert.deepEqual(
      locs.map((l) => [l.root.moduleName, l.path]),
      [['Top', ['add0']]]
    )
    assert.equal(waveformPath(['TOP', 'tb', 'dut'], locs[0].path, 'acc'), 'TOP.tb.dut.add0.acc')
  })
})

describe('Verilog declaration fallback', () => {
  const sv = fs.readFileSync(path.join(FIXTURES, 'small/sv/Top.sv'), 'utf8')
  const adder = fs.readFileSync(path.join(FIXTURES, 'small/sv/Adder.sv'), 'utf8')

  test('finds ports in the module header, including continuation lines', () => {
    assert.deepEqual(findSvDeclaration(sv, 'Top', 'in_0_x'), {
      line: 4,
      sources: [{ file: 'src/Top.scala', beginLine: 4, beginColumn: 14 }],
    })
    assert.equal(findSvDeclaration(sv, 'Top', 'reset')!.line, 3)
    assert.equal(findSvDeclaration(sv, 'Top', 'out')!.line, 8)
  })

  test('finds wires and regs in the body', () => {
    assert.equal(findSvDeclaration(sv, 'Top', 'w')!.sources[0].beginLine, 10)
    assert.equal(findSvDeclaration(adder, 'Adder', 'sum')!.sources[0].beginLine, 10)
    assert.equal(findSvDeclaration(adder, 'Adder', 'acc')!.sources[0].beginLine, 9)
  })

  test('returns undefined for unknown signals and modules', () => {
    assert.equal(findSvDeclaration(sv, 'Top', 'nope'), undefined)
    assert.equal(findSvDeclaration(sv, 'Nope', 'w'), undefined)
  })

  test('parses both comment styles, with continuation chunks and column sets', () => {
    assert.deepEqual(parseLocationComment('src/Top.scala:3:7, :10:15'), [
      { file: 'src/Top.scala', beginLine: 3, beginColumn: 7 },
      { file: 'src/Top.scala', beginLine: 10, beginColumn: 15 },
    ])
    assert.deepEqual(parseLocationComment('@[a.mlir:2:{24,25}, b.mlir:1:1]'), [
      { file: 'a.mlir', beginLine: 2, beginColumn: 24 },
      { file: 'b.mlir', beginLine: 1, beginColumn: 1 },
    ])
  })
})

describe('fangshan (real Chisel output, Verilator paths)', { skip: needsFangshan }, () => {
  let index: HglddIndex
  before(async () => {
    const r = await loadHgldd([path.join(FANGSHAN_FIXTURES, 'fangshan')])
    assert.deepEqual(r.errors, [])
    index = r.index
  })

  test('Verilator names the top scope after the module', () => {
    const r = index.resolveWaveformPath('TOP.FangShanTestBench.dut.exu.alu.sum')!
    assert.deepEqual(r.rootScope, ['TOP', 'FangShanTestBench'])
    assert.deepEqual(r.instancePath, ['dut', 'exu', 'alu'])
    assert.equal(r.module.moduleName, 'FangShanALU')
    assert.equal(r.matches[0].location!.file, '/build/fangshan/src/FangShanALU.scala')
    assert.equal(r.matches[0].location!.beginLine, 31)
  })

  test('legalized names still map back (Scala `xor` is Verilog `xor_0`)', () => {
    const r = index.resolveWaveformPath('TOP.FangShanTestBench.dut.exu.alu.xor_0')!
    assert.equal(r.matches[0].hglPath, 'xor_0')
    assert.equal(r.matches[0].location!.beginLine, 36)
  })

  test('FixedIO ports resolve to Bundle fields located in the Chisel library', () => {
    const r = index.resolveWaveformPath('TOP.FangShanTestBench.dut.exu.alu.input_rs1')!
    assert.equal(r.matches[0].hglPath, 'input_0.rs1')
    assert.match(r.matches[0].location!.file, /chisel3\/FixedIOModule\.scala$/)
  })

  test('reverse lookup from a Scala line yields signals in every instance', () => {
    const hits = index.findBySource('/home/u/fangshan/fangshan/src/FangShanALU.scala', 31)
    const sum = hits.find((h) => h.kind === 'variable' && h.variable.name === 'sum')
    assert.ok(sum && sum.kind === 'variable')
    const locs = index.instanceLocations(sum.module.moduleName)
    assert.deepEqual(
      locs.map((l) => waveformPath(['TOP', l.root.moduleName], l.path, sum.leaves[0].signal)),
      ['TOP.FangShanTestBench.dut.exu.alu.sum']
    )
  })
})

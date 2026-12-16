import { test, describe, before, after } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as fsp from 'fs/promises'
import * as path from 'path'
import { loadHgldd } from '../hgldd/load'
import { HglddIndex } from '../hgldd/index'
import { HglddModule } from '../hgldd/types'
import { BundleNode, bundleOf, moduleContents, sourceName } from '../hgldd/bundles'
import { BundleGrouper, GroupInfo, Placement, bundleTitle, portName } from '../grouping'
import { ScalaSources } from '../scalaBundles'

import { FIXTURES, FANGSHAN_FIXTURES, needsFangshan } from './fixtures'

/** The reserved words circt-verilog-lsp-server reports, as recorded. */
const RESERVED: ReadonlySet<string> = new Set(
  (
    JSON.parse(fs.readFileSync(path.join(FIXTURES, 'small/verilog-server.json'), 'utf8')).initialize
      .reservedWords as string[]
  ).map((w) => w.toLowerCase())
)
import { VERILOG_SERVER, verilogServer } from './recordedServer'

const SRC = path.join(FANGSHAN_FIXTURES, 'fangshan-src/fangshan/src')

/** Renders a bundle tree as indented lines. */
function render(n: BundleNode, ind = ''): string[] {
  return [
    `${ind}[${n.name}]`,
    ...n.items.flatMap((it) => (it.kind === 'group' ? render(it.node, ind + '  ') : [`${ind}  ${it.name}=${it.signal}`])),
  ]
}

/** Stands in for Surfer: records adds and groups, hands out ids. */
function fakeSurfer(missing = new Set<string>()) {
  let next = 1
  const log: string[] = []
  return {
    log,
    addItems: async (items: string[]) => {
      const name = items[0].split('.').pop()!
      if (missing.has(name)) {
        return []
      }
      log.push(`add ${items[0]} #${next}`)
      return [next++]
    },
    addGroup: async (name: string, items: number[]) => {
      log.push(`group #${next} "${name}" [${items.join(',')}]`)
      return next++
    },
  }
}

describe('bundle trees', () => {
  let index: HglddIndex
  let small: HglddIndex
  before(async () => {
    if (!needsFangshan) {
      index = (await loadHgldd([path.join(FANGSHAN_FIXTURES, 'fangshan')])).index
      index.reservedWords = RESERVED
    }
    small = (await loadHgldd([path.join(FIXTURES, 'small/dd')])).index
    small.reservedWords = RESERVED
  })
  const bundle = (idx: HglddIndex, module: string, variable: string) =>
    bundleOf(idx, idx.variables(idx.modules.get(module)!).find((v) => v.variable.name === variable)!.variable)!

  test('keyword renames map back to the Chisel name', () => {
    assert.equal(sourceName('input_0', RESERVED), 'input')
    // firtool compares names to the reserved words ignoring case.
    assert.equal(sourceName('Input_0', RESERVED), 'Input')
    assert.equal(sourceName('enum_0', RESERVED), 'enum')
    assert.equal(sourceName('data_0', RESERVED), 'data_0')
    assert.equal(sourceName('input_0', new Set()), 'input_0')
  })

  test('FixedIO ports nest under io with full names', { skip: needsFangshan }, () => {
    assert.deepEqual(render(bundle(index, 'FangShanEXU', 'input_0')), [
      '[io.input]',
      // firtool tied `ready` to 1, so HGLDD has a constant there: the field
      // falls back to the port named after it.
      '  io.input.ready=input_ready',
      '  io.input.valid=input_valid_0',
      '  [io.input.bits]',
      '    [io.input.bits.srcBundle]',
      '      io.input.bits.srcBundle.rs1=input_bits_srcBundle_rs1_0',
      '      io.input.bits.srcBundle.rs2=input_bits_srcBundle_rs2_0',
      '      io.input.bits.srcBundle.rd=input_bits_srcBundle_rd_0',
      '    [io.input.bits.ctrlSigs]',
      '      io.input.bits.ctrlSigs.ebreak=input_bits_ctrlSigs_ebreak_0',
      '      io.input.bits.ctrlSigs.lsuOpcode=input_bits_ctrlSigs_lsuOpcode_0',
      '      io.input.bits.ctrlSigs.aluOpcode=input_bits_ctrlSigs_aluOpcode_0',
      '      io.input.bits.ctrlSigs.func3Opcode=input_bits_ctrlSigs_func3Opcode_0',
    ])
  })

  test('Vec elements become groups named like in Scala', () => {
    assert.deepEqual(render(bundle(small, 'Top', 'in')), [
      '[in]',
      '  [in[0]]',
      '    in[0].x=in_0_x_0',
      '    in[0].y=in_0_y_0',
      '  [in[1]]',
      '    in[1].x=in_1_x_0',
      '    in[1].y=in_1_y_0',
    ])
  })

  test('a module lists bundles and scalar variables', { skip: needsFangshan }, () => {
    const c = moduleContents(index, index.modules.get('FangShanALU')!)
    assert.deepEqual(
      c.slice(0, 5).map((x) => (x.kind === 'bundle' ? `bundle ${x.node.name}` : `scalar ${x.name}`)),
      ['scalar clock', 'scalar reset', 'bundle io.input', 'bundle io.output', 'scalar sum']
    )
  })

  test('port names follow firtool flattening', { skip: needsFangshan }, () => {
    const v = index.variables(index.modules.get('FangShanEXU')!).find((x) => x.variable.name === 'input_0')!.variable
    assert.equal(portName(v, 'io.input.bits.srcBundle.rs1'), 'input_bits_srcBundle_rs1')
  })
})

describe('BundleGrouper', { skip: needsFangshan || (!VERILOG_SERVER && 'set CIRCT_VERILOG_LSP to run') }, () => {
  let index: HglddIndex
  let grouper: BundleGrouper
  const registered = new Map<number, GroupInfo>()
  let at: Placement
  let stop: () => Promise<void>
  after(() => stop?.())
  before(async () => {
    index = (await loadHgldd([path.join(FANGSHAN_FIXTURES, 'fangshan')])).index
    index.reservedWords = RESERVED
    const sv = (m: HglddModule) => path.join(FANGSHAN_FIXTURES, 'fangshan', `${m.moduleName}.sv`)
    const server = await verilogServer([...index.modules.values()].map(sv))
    stop = server.dispose
    const ports = async (m: HglddModule) =>
      new Set((await server.client.moduleSymbols(sv(m), m.moduleName, []))?.ports.map((p) => p.name) ?? [])
    grouper = new BundleGrouper(index, ports, (id, info) => registered.set(id, info))
    at = {
      root: index.modules.get('FangShanTestBench')!,
      rootScope: ['TOP', 'FangShanTestBench'],
      instancePath: ['dut', 'exu', 'alu'],
      module: index.modules.get('FangShanALU')!,
    }
  })

  test('adds ports (not firtool copies) and names groups by full bundle path', async () => {
    const s = fakeSurfer()
    const v = index.variables(at.module).find((x) => x.variable.name === 'output_0')!.variable
    const node = bundleOf(index, v)!
    const id = await grouper.addBundle(s, at, node, bundleTitle(at, node))
    assert.deepEqual(s.log, [
      'add TOP.FangShanTestBench.dut.exu.alu.output_result #1',
      'group #2 "dut.exu.alu.io.output" [1]',
    ])
    assert.equal(id, 2)
    assert.equal(registered.get(2)?.kind, 'bundle')
  })

  test('a Decoupled port keeps the ready firtool made constant', async () => {
    const exu = { ...at, instancePath: ['dut', 'exu'], module: index.modules.get('FangShanEXU')! }
    const v = index.variables(exu.module).find((x) => x.variable.name === 'input_0')!.variable
    const node = bundleOf(index, v)!
    const s = fakeSurfer()
    await grouper.addBundle(s, exu, node, bundleTitle(exu, node))
    assert.deepEqual(s.log.slice(0, 2), [
      'add TOP.FangShanTestBench.dut.exu.input_ready #1',
      'add TOP.FangShanTestBench.dut.exu.input_valid #2',
    ])
    assert.match(s.log[s.log.length - 1], /^group #\d+ "dut\.exu\.io\.input" \[1,2,\d+\]$/)
    const fields = await grouper.fieldSignals(exu, node)
    assert.deepEqual(fields[0], { field: 'io.input.ready', signals: ['input_ready'] })
  })

  test('a whole sub-bundle made constant expands to its ports', () => {
    const lsu = index.modules.get('FangShanLSU')!
    const v = index.variables(lsu).find((x) => x.variable.name === 'axi')!.variable
    const lines = render(bundleOf(index, v)!).map((l) => l.trim())
    assert.ok(lines.includes('io.axi.b.ready=axi_b_ready'), lines.join('\n'))
    assert.ok(lines.includes('io.axi.ar.bits.len=axi_ar_bits_len'), lines.join('\n'))
  })

  test('a constant field absent from the dump is left out', async () => {
    const exu = { ...at, instancePath: ['dut', 'exu'], module: index.modules.get('FangShanEXU')! }
    const v = index.variables(exu.module).find((x) => x.variable.name === 'input_0')!.variable
    const s = fakeSurfer(new Set(['input_ready']))
    await grouper.addBundle(s, exu, bundleOf(index, v)!, 'g')
    assert.ok(!s.log.some((l) => l.includes('input_ready')))
    assert.match(s.log[0], /input_valid #1$/)
  })

  test('signals missing from the dump are left out, not fatal', async () => {
    const s = fakeSurfer(new Set(['input_pc']))
    const v = index.variables(at.module).find((x) => x.variable.name === 'input_0')!.variable
    await grouper.addBundle(s, at, bundleOf(index, v)!, 'g')
    assert.ok(!s.log.some((l) => l.includes('input_pc')))
    assert.match(s.log[s.log.length - 1], /group #6 "g" \[1,2,3,4,5\]/)
  })

  test('an instance becomes a group of its bundles and variables', async () => {
    const s = fakeSurfer()
    const id = await grouper.addInstance(s, at, 'dut.exu.alu')
    const groups = s.log.filter((l) => l.startsWith('group')).map((l) => l.replace(/ \[.*$/, ''))
    // Bundles are nested inside the instance group, named without the
    // instance path; the instance group comes last and holds them.
    assert.deepEqual(groups, ['group #9 "io.input"', 'group #11 "io.output"', 'group #25 "dut.exu.alu"'])
    assert.match(s.log[s.log.length - 1], /\[\d+,\d+,9,11,/)
    assert.equal(registered.get(id!)?.kind, 'instance')
  })

  test('regroups displayed signals by bundle, ignoring others', async () => {
    const s = fakeSurfer()
    const items = [
      { id: 11, path: 'TOP.FangShanTestBench.dut.exu.input_bits_srcBundle_rs1' },
      { id: 12, path: 'TOP.FangShanTestBench.dut.exu.input_bits_srcBundle_rs2' },
      { id: 13, path: 'TOP.FangShanTestBench.dut.exu.input_bits_ctrlSigs_ebreak' },
      { id: 14, path: 'TOP.FangShanTestBench.dut.exu.res' },
      { id: 16, path: 'TOP.FangShanTestBench.dut.exu.input_ready' },
      { id: 15, path: 'TOP.FangShanTestBench.dut.exu.alu.input_rs1' },
    ]
    const n = await grouper.regroup(s, items, ['TOP', 'FangShanTestBench'])
    assert.equal(n, 2)
    assert.deepEqual(s.log, [
      'group #1 "io.input.bits.srcBundle" [11,12]',
      'group #2 "io.input.bits.ctrlSigs" [13]',
      'group #3 "io.input.bits" [1,2]',
      'group #4 "dut.exu.io.input" [16,3]',
      'group #5 "dut.exu.alu.io.input" [15]',
    ])
  })

  test('regrouping takes both the port and the firtool copy of a field', async () => {
    const s = fakeSurfer()
    const EXU = 'TOP.FangShanTestBench.dut.exu'
    const items = [
      { id: 21, path: `${EXU}.input_bits_srcBundle_rs1` },
      { id: 22, path: `${EXU}.input_bits_srcBundle_rs1_0` },
      { id: 23, path: `${EXU}.input_valid_0` },
      { id: 24, path: `${EXU}.input_ready` },
      { id: 25, path: `${EXU}.input_ready_0` },
    ]
    assert.equal(await grouper.regroup(s, items, ['TOP', 'FangShanTestBench']), 1)
    assert.deepEqual(s.log, [
      'group #1 "io.input.bits.srcBundle" [21,22]',
      'group #2 "io.input.bits" [1]',
      'group #3 "dut.exu.io.input" [24,25,23,2]',
    ])
  })

  test('variable-list groups hold each field as port and copy', async () => {
    const ifu = index.modules.get('FangShanIFU')!
    const groups = await grouper.variableGroups(ifu)
    assert.deepEqual(groups, [
      {
        name: 'io.input',
        variables: ['input_ready', 'input_valid', 'input_valid_0'],
        groups: [
          {
            name: 'io.input.bits',
            variables: ['input_bits_read', 'input_bits_read_0', 'input_bits_address', 'input_bits_address_0'],
            groups: [],
          },
        ],
      },
      {
        name: 'io.output',
        variables: ['output_valid', '_output_valid_output'],
        groups: [{ name: 'io.output.bits', variables: ['output_bits_inst', '_output_bits_inst_output'], groups: [] }],
      },
    ])
    assert.equal(grouper.findBundle(ifu, 'io.input.bits')?.name, 'io.input.bits')
    assert.equal(grouper.findBundle(ifu, 'io.nothing'), undefined)
  })
})

describe('Scala bundle declarations', { skip: needsFangshan }, () => {
  let scala: ScalaSources
  before(async () => {
    scala = await ScalaSources.load([SRC], {
      readFile: (f) => fsp.readFile(f, 'utf8'),
      readdir: (d) => fsp.readdir(d, { withFileTypes: true }),
    })
  })
  const find = (file: string, line: number, comps: string[]) => {
    const r = scala.findBundle(path.join(SRC, file), line, comps)
    return [r.field && `val ${r.field.name} ${path.basename(r.field.file)}:${r.field.line}`, r.type && `class ${r.type.name}`]
  }

  test('a FixedIO port bundle: interface field and Bundle class', () => {
    assert.deepEqual(find('FangShanALU.scala', 24, ['io', 'input']), ['val input FangShanALU.scala:16', 'class ALUInputBundle'])
  })

  test('through a DecoupledIO wrapper to a nested bundle', () => {
    assert.deepEqual(find('FangShanEXU.scala', 59, ['io', 'input', 'bits', 'srcBundle']), [
      'val srcBundle FangShanBundle.scala:92',
      'class SrcBundle',
    ])
    assert.deepEqual(find('FangShanEXU.scala', 59, ['io', 'input']), ['val input FangShanEXU.scala:49', undefined])
  })
})

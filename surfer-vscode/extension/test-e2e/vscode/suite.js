// Runs inside the VS Code extension host; started by runner.js.
const vscode = require('vscode')
const path = require('path')
const assert = require('assert')

const ALU = 'TOP.FangShanTestBench.dut.exu.alu'
const ALU_SRC = 'fangshan/src/FangShanALU.scala'
// Set by runner.js; the fangshan fixtures live outside the repository.
const FIXTURES = process.env.CHISDI_FANGSHAN_FIXTURES

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (...a) => console.log('[chisel e2e]', ...a)

/** Polls `fn` until it returns a truthy value; errors count as "not yet". */
async function until(what, fn, ms = 30000) {
  const t0 = Date.now()
  let last
  for (;;) {
    try {
      const v = await fn()
      if (v) {
        return v
      }
    } catch (e) {
      last = e
    }
    if (Date.now() - t0 > ms) {
      throw new Error(`timed out: ${what}${last ? ` (last error: ${last.message})` : ''}`)
    }
    await sleep(250)
  }
}

/** Stands in for Metals: resolves an identifier to the line declaring
 *  `val <identifier>`, answering with a plain Location for some identifiers
 *  and a LocationLink for others, the two shapes definition providers use. */
function registerFakeDefinitionProvider() {
  return vscode.languages.registerDefinitionProvider(
    { pattern: '**/FangShanALU.scala' },
    {
      provideDefinition(doc, pos) {
        const range = doc.getWordRangeAtPosition(pos)
        const word = range && doc.getText(range)
        const line = doc
          .getText()
          .split('\n')
          .findIndex((l) => new RegExp(`\\bval ${word}\\b`).test(l))
        if (!word || line < 0) {
          return undefined
        }
        const target = new vscode.Range(line, 0, line, 0)
        return word === 'xor'
          ? [{ originSelectionRange: range, targetUri: doc.uri, targetRange: target, targetSelectionRange: target }]
          : new vscode.Location(doc.uri, target)
      },
    }
  )
}

async function itemNames(session) {
  const ids = (await session.client.send({ command: 'get_item_list' })).ids
  const info = await session.client.send({ command: 'get_item_info', ids })
  return info.results.map((r) => r.name.split(' ')[0])
}

async function addAtUse(session, editor, useLine, word) {
  const doc = editor.document
  const col = doc.lineAt(useLine - 1).text.search(new RegExp(`\\b${word}\\b`))
  assert.ok(col >= 0, `${word} on line ${useLine}`)
  editor.selection = new vscode.Selection(useLine - 1, col + 1, useLine - 1, col + 1)
  const before = (await itemNames(session)).length
  await vscode.commands.executeCommand('surfer.chisel.addSignalAtCursor')
  const names = await until(`item added for ${word}`, async () => {
    const n = await itemNames(session)
    return n.length > before ? n : undefined
  }, 10000)
  return names[names.length - 1]
}

exports.run = async function () {
  const ext = vscode.extensions.getExtension('surfer-project.surfer')
  const { chisel } = await ext.activate()
  const fixtures = path.join(FIXTURES, 'fangshan')

  // Waveform opens in the Surfer webview; the bridge connects over WCP.
  await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(path.join(fixtures, 'wave.fst')), 'surfer.waveformViewer')
  const session = await until('WCP session from the webview', () => chisel.currentSession())
  const ids = await until('waveform loaded, add_items answered', async () => {
    const r = await session.addItems([`${ALU}.sum`])
    return r.length > 0 ? r : undefined
  })
  log('webview session up; add_items ->', ids)

  const editorAt = (line) =>
    until(`editor at ${ALU_SRC}:${line}`, () => {
      const e = vscode.window.activeTextEditor
      return e && e.document.uri.fsPath.endsWith(ALU_SRC) && e.selection.active.line === line - 1 ? e : undefined
    }, 10000)

  // Waveform -> source.  The event is injected here; the context-menu click
  // that produces it in Surfer is covered by ../bridge-chromium.mjs.
  chisel.onEvent(session, { type: 'event', event: 'goto_declaration', variable: `${ALU}.sum` })
  let editor = await editorAt(31)
  log('goto sum ->', editor.selection.active.line + 1, JSON.stringify(editor.document.lineAt(30).text.trim()))
  assert.deepStrictEqual(session.learnedRootScope, ['TOP', 'FangShanTestBench'])

  // A FixedIO port has no declaration in the user's code (Chisel puts it in
  // the library).  It is offered where it is connected (FIRRTL: the parent's
  // `alu.io.input.rs1 := ...` on line 76, which firtool drops) and read; the
  // connection comes first.
  chisel.onEvent(session, { type: 'event', event: 'goto_declaration', variable: `${ALU}.input_rs1` })
  await sleep(1500)
  await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem')
  editor = await until('editor at FangShanEXU.scala:76', () => {
    const e = vscode.window.activeTextEditor
    return e && e.document.uri.fsPath.endsWith('FangShanEXU.scala') && e.selection.active.line === 75 ? e : undefined
  }, 10000)
  log('goto input_rs1 -> FangShanEXU.scala:76', JSON.stringify(editor.document.lineAt(75).text.trim()))

  // Source -> waveform on that connection line: both sides are added.
  {
    const col = editor.document.lineAt(75).text.indexOf('rs1')
    editor.selection = new vscode.Selection(75, col + 1, 75, col + 1)
    const before = (await itemNames(session)).length
    const done = vscode.commands.executeCommand('surfer.chisel.addSignalAtCursor')
    await sleep(1500)
    await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem')
    await done
    const added = await until('signals of line 76 added', async () => {
      const n = (await itemNames(session)).slice(before)
      return n.length >= 2 ? n : undefined
    }, 10000)
    assert.ok(added.includes('input_rs1') && added.includes('input_bits_srcBundle_rs1'), added.join(','))
    log(`add at connection line 76 -> ${added.join(', ')}`)
  }

  // Back to the ALU for the steps below.
  editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(
    path.join(FIXTURES, 'fangshan-src', ALU_SRC)
  ))

  // Source -> waveform, without a definition provider: the cursor line.
  assert.equal(await addAtUse(session, editor, 37, 'and'), 'and_0')
  log('add at cursor (declaration line) -> and_0')

  // Source -> waveform through a definition provider (as with Metals): the
  // use site on line 34 resolves to the declarations of subResExt / xor.
  const provider = registerFakeDefinitionProvider()
  try {
    assert.equal(await addAtUse(session, editor, 34, 'subResExt'), 'subResExt')
    log('add at use site via Location -> subResExt')
    assert.equal(await addAtUse(session, editor, 40, 'xor'), 'xor_0')
    log('add at use site via LocationLink -> xor_0')
  } finally {
    provider.dispose()
  }

  // An instance declaration adds the whole scope (through add_scope).
  const exuDoc = await vscode.workspace.openTextDocument(
    path.join(FIXTURES, 'fangshan-src/fangshan/src/FangShanEXU.scala')
  )
  const exu = await vscode.window.showTextDocument(exuDoc)
  const line = exuDoc.getText().split('\n').findIndex((l) => /val alu: Instance/.test(l))
  exu.selection = new vscode.Selection(line, 6, line, 6)
  const before = (await itemNames(session)).length
  await vscode.commands.executeCommand('surfer.chisel.addSignalAtCursor')
  const names = await until('alu scope added', async () => {
    const n = await itemNames(session)
    return n.length > before + 1 ? n : undefined
  }, 10000)
  assert.ok(names.slice(before).includes('rightShiftArith'), names.slice(before).join(','))
  log(`add at instance declaration -> ${names.length - before} signals of alu`)

  // Bundle groups: group flat ports by their Chisel bundle, then use the
  // group's "Go to declaration" and "Show connections".
  {
    await session.addItems([`${ALU}.input_rs1`, `${ALU}.input_rs2`, `${ALU}.input_isAdd`])
    await vscode.commands.executeCommand('surfer.chisel.groupByBundle')
    const infos = await session.itemInfo()
    const group = infos.find((i) => i.type === 'Group' && i.name === 'dut.exu.alu.io.input')
    assert.ok(group, `no bundle group among ${infos.filter((i) => i.type === 'Group').map((i) => i.name).join(', ')}`)
    log(`group by bundle -> "${group.name}" (groups: ${infos.filter((i) => i.type === 'Group').map((i) => i.name).join(', ')})`)

    // A Decoupled port: `ready` is tied to 1 here, so HGLDD has a constant
    // for it; it must still be found as the port and grouped with `valid`.
    const EXU = 'TOP.FangShanTestBench.dut.exu'
    const hs = await session.addItems([`${EXU}.input_ready`, `${EXU}.input_valid`])
    assert.equal(hs.length, 2, 'input_ready / input_valid are in the dump')
    await vscode.commands.executeCommand('surfer.chisel.groupByBundle')
    const after = await session.itemInfo()
    const dec = after.find((i) => i.type === 'Group' && i.name === 'dut.exu.io.input')
    assert.ok(dec, `no Decoupled group among ${after.filter((i) => i.type === 'Group').map((i) => i.name).join(', ')}`)
    assert.ok(hs.every((id) => session.grouped.has(id)), 'ready and valid are both in the group')
    log(`decoupled port -> "${dec.name}" holds input_ready and input_valid`)

    // The picker opens after an unknown delay (file reads): keep accepting
    // its first entry until the editor is where that entry leads.
    const pickFirst = (file, line) =>
      until(`picker accepted, editor at ${file}:${line}`, async () => {
        await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem')
        await sleep(400)
        const e = vscode.window.activeTextEditor
        return e && e.document.uri.fsPath.endsWith(file) && e.selection.active.line === line - 1 ? e : undefined
      }, 20000)

    chisel.onEvent(session, { type: 'event', event: 'show_connections', id: group.id })
    const e = await pickFirst('FangShanEXU.scala', 76)
    log(`group show connections -> FangShanEXU.scala:76 ${JSON.stringify(e.document.lineAt(75).text.trim())}`)
  }

  // Bundles in Surfer's variable list.  Selecting a scope and clicking a
  // group happen in Surfer's own UI; their events are injected here.
  {
    const IFU = 'TOP.FangShanTestBench.dut.ifu'
    chisel.onEvent(session, { type: 'event', event: 'scope_selected', scope: IFU })
    await until('variable groups sent for ifu', () => session.groupScopes.has(IFU), 10000)
    log(`scope_selected -> variable list of ${IFU} is grouped`)
    chisel.onEvent(session, { type: 'event', event: 'add_variable_group', scope: IFU, group: 'io.input' })
    const added = await until('ifu io.input added as a group', async () => {
      const infos = await session.itemInfo()
      return infos.find((i) => i.type === 'Group' && i.name === 'dut.ifu.io.input')
    }, 10000)
    assert.equal(session.groups.get(added.id).kind, 'bundle', 'the group carries its Chisel bundle')
    log(`add_variable_group io.input -> "${added.name}"`)

    // Go to declaration on a bundle group opens the declaration the debug
    // info gives for its variable, here a Vec register in a plain Module.
    const REG = 'TOP.FangShanTestBench.dut.reg_0'
    chisel.onEvent(session, { type: 'event', event: 'scope_selected', scope: REG })
    await until('variable groups sent for reg_0', () => session.groupScopes.has(REG), 10000)
    chisel.onEvent(session, { type: 'event', event: 'add_variable_group', scope: REG, group: 'registers' })
    const regs = await until('reg_0 registers added as a group', async () => {
      const infos = await session.itemInfo()
      return infos.find((i) => i.type === 'Group' && /reg_0\.registers$/.test(i.name))
    }, 10000)
    chisel.onEvent(session, { type: 'event', event: 'goto_group_declaration', id: regs.id, name: regs.name })
    const decl = await until('editor at FangShanRegisters.scala:60', () => {
      const e = vscode.window.activeTextEditor
      return e && e.document.uri.fsPath.endsWith('FangShanRegisters.scala') && e.selection.active.line === 59 ? e : undefined
    }, 10000)
    log(`group go to declaration "${regs.name}" -> FangShanRegisters.scala:60 ${JSON.stringify(decl.document.lineAt(59).text.trim())}`)
  }

  // Drivers / loads, from circt-verilog-lsp-server.
  async function addedBy(event, variable) {
    const before = (await itemNames(session)).length
    chisel.onEvent(session, { type: 'event', event, variable })
    await until(`${event} of ${variable}`, async () => {
      const all = await itemNames(session)
      return all.length > before ? all : undefined
    }, 10000)
    await sleep(500) // let the whole batch land
    return (await itemNames(session)).slice(before)
  }
  const drivers = await addedBy('add_drivers', `${ALU}.output_result`)
  assert.ok(['sum', 'shiftedRes', 'xor_0'].every((x) => drivers.includes(x)), drivers.join(','))
  log(`add_drivers output_result -> ${drivers.join(', ')}`)
  const loads = await addedBy('add_loads', 'TOP.FangShanTestBench.dut.exu.res')
  assert.deepStrictEqual(loads, ['output_bits_result'])
  log(`add_loads exu.res -> ${loads.join(', ')}`)

  // Show driver: the statement driving a signal at the cursor time, decided
  // by circt-verilog-lsp-server with the values Surfer reports.
  {
    const DUT = 'TOP.FangShanTestBench.dut'
    const showDriver = async (variable, timestamp) => {
      const before = chisel.lastShowDriver
      chisel.onEvent(session, { type: 'event', event: 'show_driver', variable, timestamp })
      const r = await until(`show_driver ${variable} @ ${timestamp}`, () => chisel.lastShowDriver !== before && chisel.lastShowDriver, 20000)
      assert.equal(r.kind, 'active', JSON.stringify(r, (_, v) => (typeof v === 'bigint' ? `${v}` : v)))
      const step = r.steps[r.steps.length - 1]
      log(`show_driver ${variable} @ ${timestamp} -> ${path.basename(step.file)}:${step.line} {${step.decisions.join(', ')}} reads [${step.reads.join(', ')}]`)
      return step
    }
    const editorAtSv = (file, line) =>
      until(`editor at ${file}:${line}`, () => {
        const e = vscode.window.activeTextEditor
        return e && e.document.uri.fsPath.endsWith(file) && e.selection.active.line === line - 1 ? e : undefined
      }, 10000)

    // A register in reset, decided before the clock edge. FangShan.scala is
    // not among the fixtures, so the Verilog statement opens instead.
    let step = await showDriver(`${DUT}.pc`, 2)
    assert.deepStrictEqual(step.decisions, ['reset = 1'])
    assert.equal(step.edge.time, 1n)
    await editorAtSv('FangShan.sv', 72)
    step = await showDriver(`${DUT}.pc`, 40)
    assert.deepStrictEqual([step.decisions, step.reads, step.edge.time], [['reset = 0'], ['dnpc'], 19n])
    await editorAtSv('FangShan.sv', 74)
    // The condition is an untraced wire fed by a child's output port.
    step = await showDriver(`${DUT}.dnpc`, 1)
    assert.deepStrictEqual([step.decisions, step.reads], [['_exu_output_bits_update = 0'], ['snpc']])
    step = await showDriver(`${DUT}.dnpc`, 11)
    assert.deepStrictEqual([step.decisions, step.reads], [['_exu_output_bits_update = 1'], ['pc']])
    // Several Scala locations on the statement: a quick pick, best first.
    step = await showDriver(`${ALU}.sumRes`, 40)
    assert.deepStrictEqual([step.decisions, step.reads], [['input_isAdd = 1'], ['sum']])
    await sleep(1500)
    await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem')
    await editorAt(31)
  }
  log('ALL OK')
}

// End-to-end test of the Chisel debug integration inside a real VS Code.
//
//   VSCODE_EXECUTABLE=/path/to/electron/code npm run test:chisel-e2e
//
// Needs the Surfer web build in ./surfer (see ../../build_extension.sh) and a
// display; on a headless machine wrap the command in `xvfb-run -a`.
//
// With CIRCT_VERILOG_LSP set to a circt-verilog-lsp-server that supports
// circt/moduleConnectivity, drivers/loads are answered by that server and the
// suite checks it was used; otherwise by the Verilog-text fallback.
//
// VSCODE_EXECUTABLE must be the Electron binary, not the `code` CLI launcher:
// the launcher starts VS Code detached and exits 0 at once, so the suite
// silently never runs while the runner still reports success.  On NixOS that
// binary is `<vscode>/lib/vscode/code`.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { runTests } = require('@vscode/test-electron')

const ext = path.resolve(__dirname, '../..')
const exe = process.env.VSCODE_EXECUTABLE
if (!exe) {
  console.error('Set VSCODE_EXECUTABLE to the VS Code (Electron) executable.')
  process.exit(2)
}
if (!fs.existsSync(path.join(ext, 'surfer', 'surfer_bg.wasm'))) {
  console.error('No Surfer web build in extension/surfer; run build_extension.sh first.')
  process.exit(2)
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'surfer-chisel-e2e-'))
const workspace = path.join(tmp, 'ws')
fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true })

const rtl = path.join(ext, 'test-fixtures/chisel/fangshan')
const lsp = process.env.CIRCT_VERILOG_LSP
const lspSettings = {}
if (lsp) {
  const commandFile = path.join(tmp, 'filelist.f')
  const svs = fs.readdirSync(rtl).filter((f) => f.endsWith('.sv'))
  fs.writeFileSync(commandFile, svs.map((f) => path.join(rtl, f)).join('\n') + '\n')
  // The debug info names the Verilog by its build output path; use the copies
  // next to the fixtures instead, so the result does not depend on that path
  // existing on this machine.
  const ddFile = fs.readdirSync(rtl).find((f) => f.endsWith('.dd') && f !== 'global.dd')
  const hdlFile = JSON.parse(fs.readFileSync(path.join(rtl, ddFile), 'utf8')).HGLDD.file_info[1]
  Object.assign(lspSettings, {
    'surfer.chisel.verilogLspPath': lsp,
    'surfer.chisel.verilogCommandFile': commandFile,
    'surfer.chisel.pathMappings': { [path.dirname(hdlFile)]: rtl },
  })
}
fs.writeFileSync(
  path.join(workspace, '.vscode', 'settings.json'),
  JSON.stringify(
    {
      'surfer.chisel.hglddPaths': [path.join(ext, 'test-fixtures/chisel/fangshan')],
      'surfer.chisel.sourceRoots': [path.join(ext, 'test-fixtures/chisel/fangshan-src')],
      'surfer.chisel.firrtlPaths': [path.join(ext, 'test-fixtures/chisel/fangshan-fir.fir')],
      'security.workspace.trust.enabled': false,
      ...lspSettings,
    },
    null,
    2
  )
)

runTests({
  vscodeExecutablePath: exe,
  extensionDevelopmentPath: ext,
  extensionTestsPath: path.join(__dirname, 'suite.js'),
  extensionTestsEnv: {
    CHISEL_E2E_EXPECT_CONNECTIVITY: lsp ? 'circt-verilog-lsp-server' : 'verilog-text',
  },
  launchArgs: [workspace, '--disable-extensions', '--user-data-dir', path.join(tmp, 'user'), '--skip-welcome', '--skip-release-notes'],
})
  .then(
    () => console.log('chisel e2e: passed'),
    (e) => {
      console.error('chisel e2e: failed', e)
      process.exitCode = 1
    }
  )
  .finally(() => fs.rmSync(tmp, { recursive: true, force: true }))

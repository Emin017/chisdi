// End-to-end test of the Chisel debug integration inside a real VS Code.
//
//   VSCODE_EXECUTABLE=/path/to/electron/code npm run test:chisel-e2e
//
// Needs the Surfer web build in ./surfer (see ../../build_extension.sh) and a
// display; on a headless machine wrap the command in `xvfb-run -a`.
//
// CIRCT_VERILOG_LSP and CIRCT_FIRRTL_LSP must name circt-verilog-lsp-server
// and circt-firrtl-lsp-server, built from the verilog-lsp-connectivity branch
// of the CIRCT fork: the extension reads the Verilog and FIRRTL only through
// them.
//
// The suite runs on the fangshan fixtures, which are not part of the
// repository: set CHISDI_FANGSHAN_FIXTURES to a directory holding
// `fangshan/`, `fangshan-src/` and `fangshan-fir.fir`, as built by
// `nix build github:Emin017/fangshan#fangshan.debug.fixtures` (the commit CI
// uses is FANGSHAN_REV in .github/workflows/vscode-extension.yml).
//
// VSCODE_EXECUTABLE must be the Electron binary, not the `code` CLI launcher:
// the launcher starts VS Code detached and exits 0 at once, so the suite
// silently never runs while the runner still reports success.  On NixOS that
// binary is `<vscode>/lib/vscode/code`.  Without VSCODE_EXECUTABLE, VS Code
// VSCODE_VERSION (default: stable) is downloaded into .vscode-test/, as in CI;
// the downloaded build does not run on NixOS.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { runTests } = require('@vscode/test-electron')

const ext = path.resolve(__dirname, '../..')
const exe = process.env.VSCODE_EXECUTABLE
const fixtures = process.env.CHISDI_FANGSHAN_FIXTURES && path.resolve(process.env.CHISDI_FANGSHAN_FIXTURES)
if (!fixtures || !fs.existsSync(path.join(fixtures, 'fangshan'))) {
  console.error('Set CHISDI_FANGSHAN_FIXTURES to the directory holding the fangshan fixtures.')
  process.exit(2)
}
if (!fs.existsSync(path.join(ext, 'surfer', 'surfer_bg.wasm'))) {
  console.error('No Surfer web build in extension/surfer; run build_extension.sh first.')
  process.exit(2)
}

const verilogLsp = process.env.CIRCT_VERILOG_LSP
const firrtlLsp = process.env.CIRCT_FIRRTL_LSP
if (!verilogLsp || !firrtlLsp) {
  console.error('Set CIRCT_VERILOG_LSP and CIRCT_FIRRTL_LSP to the CIRCT language servers.')
  process.exit(2)
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'surfer-chisel-e2e-'))
const workspace = path.join(tmp, 'ws')
fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true })

const rtl = path.join(fixtures, 'fangshan')
const commandFile = path.join(tmp, 'filelist.f')
const svs = fs.readdirSync(rtl).filter((f) => f.endsWith('.sv'))
fs.writeFileSync(commandFile, svs.map((f) => path.join(rtl, f)).join('\n') + '\n')
const lspSettings = {
  'surfer.chisel.verilogLspPath': verilogLsp,
  'surfer.chisel.verilogCommandFile': commandFile,
  'surfer.chisel.firrtlLspPath': firrtlLsp,
}
// Older fixtures name the Verilog by its absolute build output path; use the
// copies next to them instead, so the result does not depend on that path
// existing on this machine.  fangshan.debug.fixtures names it relatively.
const ddFile = fs.readdirSync(rtl).find((f) => f.endsWith('.dd') && f !== 'global.dd')
const hdlFile = JSON.parse(fs.readFileSync(path.join(rtl, ddFile), 'utf8')).HGLDD.file_info[1]
if (path.isAbsolute(hdlFile)) {
  lspSettings['surfer.chisel.pathMappings'] = { [path.dirname(hdlFile)]: rtl }
}
fs.writeFileSync(
  path.join(workspace, '.vscode', 'settings.json'),
  JSON.stringify(
    {
      'surfer.chisel.hglddPaths': [rtl],
      'surfer.chisel.sourceRoots': [path.join(fixtures, 'fangshan-src')],
      'surfer.chisel.firrtlPaths': [path.join(fixtures, 'fangshan-fir.fir')],
      'security.workspace.trust.enabled': false,
      ...lspSettings,
    },
    null,
    2
  )
)

runTests({
  ...(exe ? { vscodeExecutablePath: exe } : { version: process.env.VSCODE_VERSION || 'stable' }),
  extensionDevelopmentPath: ext,
  extensionTestsPath: path.join(__dirname, 'suite.js'),
  extensionTestsEnv: {
    CHISDI_FANGSHAN_FIXTURES: fixtures,
  },
  launchArgs: [
    workspace,
    '--disable-extensions',
    '--user-data-dir',
    path.join(tmp, 'user'),
    '--skip-welcome',
    '--skip-release-notes',
    // Surfer draws with WebGL.  Without a usable GPU (CI runners), Chromium
    // only runs WebGL on its software renderer when allowed to; otherwise
    // Surfer never starts and never answers the WCP greeting.
    '--enable-unsafe-swiftshader',
  ],
})
  .then(
    () => console.log('chisel e2e: passed'),
    (e) => {
      console.error('chisel e2e: failed', e)
      process.exitCode = 1
    }
  )
  .finally(() => fs.rmSync(tmp, { recursive: true, force: true }))

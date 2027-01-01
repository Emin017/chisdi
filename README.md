# Chisdi

Chisdi is a fork of [Surfer](https://gitlab.com/surfer-project/surfer) for Chisel co-debugging in VS Code: the waveform is connected to your Chisel sources through the HGLDD debug info that `firtool` emits. This part of the README describes the fork; the original Surfer README follows after the divider below.

<img width="1200" height="675" alt="Chisdi demo: bundle groups in Surfer's Variables list, Show connections, Go to declaration and Show driver" src="https://github.com/user-attachments/assets/87f78365-7b42-495c-90a2-dfc15a94b539" />

*Selecting a scope lists its Chisel bundles as groups; clicking `io.input`
adds the bundle to the waveform, and its **Show connections** jumps to where
its fields are connected. On the ALU's `sumRes`, **Go to declaration** opens
`val sumRes = Mux(io.input.isAdd, sum, …)`, and with the cursor at 13 ps
**Show driver** opens `sum`, the arm that was active then (`input_isAdd = 1`).*

## Chisel source-level waveform debugging in VS Code

This fork of the Surfer VS Code extension connects the waveform viewer to your
Chisel sources:

| You do | You get |
|---|---|
| Right-click a signal in Surfer → **Go to declaration** | The Scala line that declared it opens next to the waveform; for ports and other signals without a declaration in your code, a list of the lines that connect, assign and read it |
| Right-click a Scala `val` → **Add Signal at Cursor to Waveform** | Its signal(s) are added to Surfer, in every instance of the module |
| Right-click a connection (`alu.io.input.rs1 := io.input.bits.srcBundle.rs1`) → same command | The signals on both sides are added |
| Right-click an instance declaration (`val alu = Instantiate(...)`) → same command | All signals of that instance are added |
| Right-click a Bundle/Vec `val` or an instance declaration → **Add Signal at Cursor to Waveform** | Its signals are added as nested groups named by the full bundle path (`io.input` > `io.input.bits` > `io.input.bits.srcBundle`) |
| Select a scope in Surfer | Its Variables list shows bundles as collapsible groups; click a group's name to add the whole bundle to the waveform |
| **Surfer: Group Waveform Signals by Chisel Bundle** (Command Palette) | Signals already in the waveform, e.g. added from Surfer's scope tree, are grouped the same way |
| Right-click a bundle group in Surfer → **Go to declaration** | The declaration of the variable the bundle belongs to (`val io = IO(...)`, `val registers = RegInit(...)`), when the debug info places it in your code |
| Right-click a bundle group or a signal → **Show connections** | A list of every place the bundle's fields (or the signal) are connected, assigned and read; pick one to jump there |
| Right-click a signal in Surfer → **Add drivers** / **Add loads** | The signals feeding it, or fed by it, are added (across module boundaries) |
| Place the cursor, then right-click a signal in Surfer → **Show driver** | The code driving it *at the cursor time* opens: the branch that ran, the mux input that was selected |

Waveforms can be shown inside VS Code (the default Surfer editor) or in the
native Surfer application.

Status: experimental, on the `chisel-codebug` branch. It is tested on the
`fangshan` design (Chisel → firtool → Verilator → FST), also in CI (see
[Tests and CI](#tests-and-ci)).

---

### How it works

```
 Chisel (.scala) ──elaborate──▶ FIRRTL ──firtool -g --emit-hgldd──▶  *.sv  +  *.dd (HGLDD)
                                                                      │          │
                                                   simulator (Verilator --trace-fst)
                                                                      ▼          │
                                                                  wave.fst       │
                                                                      │          │
 ┌──────────────────────────── VS Code ──────────────────────────────┼──────────┼───────┐
 │  Surfer (webview or native) ◀── WCP ──▶  extension  ◀── reads ─────┘──────────┘       │
 │                                           │   │                                       │
 │                       Scala editor ◀──────┘   └──▶ circt-{verilog,firrtl}-lsp-server  │
 │                       (+ Metals for go-to-definition)                                 │
 └───────────────────────────────────────────────────────────────────────────────────────┘
```

#### The pieces

- **HGLDD debug info.** With `-g --emit-hgldd`, firtool writes one `.dd` (JSON)
  file per module next to the Verilog. For every source-level variable it
  records the Scala file/line (`hgl_loc`) and which Verilog signals hold its
  value (e.g. Chisel `io.a` is Verilog `io_a`; Scala `xor` is `xor_0`). It also
  records the instance hierarchy. This is the map between the waveform and
  your code.
- **Waveform Control Protocol (WCP).** Surfer's remote-control protocol. The
  extension greets Surfer and announces the events it handles:
  `goto_declaration`, `add_drivers`, `add_loads`, `show_driver`,
  `show_connections`, and for bundle groups `goto_group_declaration`,
  `scope_selected` and `add_variable_group`. Surfer then shows the matching
  entries in its right-click menus and sends an event when one is clicked. The
  extension in turn sends commands that put signals and groups on the waveform
  (`add_items`, `add_scope`, the group commands) and read signal values at
  the cursor (`get_values`). The group commands, `get_values` and all events
  but the first three are added by this fork.
  - In the embedded viewer, WCP runs inside the webview through Surfer's WASM
    entry points. Nothing to configure.
  - For native Surfer, the extension listens on a local TCP port and starts
    `surfer <file> --wcp-initiate <port>`.
- **Path matching.** A waveform path such as `TOP.FangShanTestBench.dut.exu.alu.sum`
  starts with scopes the simulator adds (`TOP`, a testbench). The extension
  finds where the design starts, walks the remaining instance names through the
  HGLDD hierarchy, and looks up the variable whose value is the Verilog signal
  `sum`.
- **Finding your files.** Debug info stores source paths as the compiler saw
  them. Under Nix that is a sandbox path like `/build/fangshan/src/FangShanALU.scala`.
  The extension maps these to files in your workspace (see
  [Source paths](#source-paths)).
- **Choosing a source line.** For a signal the extension tries, in order:
  1. where HGLDD says it is declared, if that is a line in your code;
  2. the lines that connect, assign or read it, from the FIRRTL (if
     configured) and from the `// file:line` comments firtool puts on each
     Verilog statement, as the [CIRCT language servers](#the-circt-language-servers)
     report them;
  3. the Chisel library implementation (e.g. `chisel3.util.pla` for decoder
     internals), then the module line.

  Module class lines are never treated as a precise answer: Chisel attributes
  to the module everything it can't place, such as the ports of
  `FixedIORawModule`.
- **Why the FIRRTL helps.** firtool drops the Scala location of plain
  connections when it lowers FIRRTL to HW (the connect becomes an instance
  operand). `alu.io.input.rs1 := ...` therefore appears in neither the Verilog
  nor HGLDD. The `.fir` Chisel writes still has it, so
  `surfer.chisel.firrtlPaths` recovers these lines; `circt-firrtl-lsp-server`
  reads them with CIRCT's FIRRTL parser. **Add Signal at Cursor** on a line
  that declares nothing (a connection or an expression such as
  `... := io.x(0)`) takes the signals from the FIRRTL only; without
  `firrtlPaths` it warns instead. (The Verilog server would have to compile
  every module's file to answer, which is not practical on a large design.)
- **Scala → waveform.** On a use of a `val`, the extension asks the language
  server (Metals) for its definition, then looks that line up in the debug
  info. Without Metals it uses the line the cursor is on, which works on
  declaration lines.
- **Drivers and loads.** HGLDD has no connectivity, so this comes from the
  emitted Verilog, which `circt-verilog-lsp-server` elaborates with slang
  (`circt/moduleConnectivity`).

  The extension follows signals through ports into parent and child
  instances. It also looks through firtool's `_`-prefixed temporaries, which
  simulators usually don't trace.
- **The active driver at the cursor.** Only the language server can answer
  this. Its `circt/signalDrivers` request returns the statements driving a
  signal and the names whose values decide between them. Surfer supplies those
  values at the cursor time, through a `get_values` WCP command added in this
  fork. The server then evaluates the `if`/`case` conditions and `?:` operators
  with slang's own evaluator, computing untraced temporaries from their
  definitions. The extension handles time: a register is decided with the
  values just before the clock edge that assigned it.

---

### 1. Generate debug info and a waveform

#### firtool flags

Add these to the firtool run that writes your Verilog, and remove
`--strip-debug-info` if you have it:

```sh
firtool Top.fir -g --emit-hgldd --split-verilog \
  -o /abs/path/build/rtl \
  --hgldd-output-dir=/abs/path/build/rtl
```

- **Use absolute paths for both `-o` and `--hgldd-output-dir`.** With relative
  paths firtool writes each `.dd` to `<hgldd-output-dir>/<path of the .sv>`
  (e.g. `rtl/rtl/Top.dd`). It doesn't create that directory, so it fails with
  `cannot open output file`.
- Pointing both at the same directory puts each `Top.dd` next to its `Top.sv`.
  This is also where `circt-verilog-lsp-server` looks for `filelist.f`.
- If your flow lowers in several firtool runs (e.g. `--output-final-mlir`, then
  a second run), pass `-g` to the run that lowers FIRRTL as well, or the debug
  info is gone before the last run.

Pass the flags however your build calls firtool (e.g. your Chisel stage's
firtool options, or your Makefile / Nix expression).

`-O=debug` does not keep more locations: plain connections are lost in every
mode (checked with firtool 1.108 and CIRCT main).

#### Keep the FIRRTL text (recommended)

Keep the `.fir` file Chisel emits next to the Verilog, and point
`surfer.chisel.firrtlPaths` at it. With fangshan:
`nix build .#fangshan.debug.fir -o result-fir` (see below).

- It must come from the same elaboration as the Verilog.
- Re-elaborating is fine for your own code: on fangshan only the generated
  decoder PLA differed between runs, and every statement located in user code
  was identical.

#### Simulator

Dump an FST or VCD. With Verilator use `--trace-fst`. Signals starting with `_`
are not traced unless you add `--trace-underscore`; the extension handles their
absence.

#### Example: fangshan

[fangshan](https://github.com/Emin017/fangshan)'s flake has a debug build of
its testbench, `fangshan.debug`. In a fangshan checkout:

```sh
nix build .#fangshan.debug.rtl -o result-rtl     # *.sv, *.dd and filelist.f
nix build .#fangshan.debug.fir -o result-fir     # the .fir Chisel wrote
nix build .#fangshan.debug.wave -o result-wave   # result-wave/wave.fst
```

- `nix build .#fangshan.debug.verilated` builds the traced emulator, to run it
  yourself: `result/bin/VFangShanTestBench +wave-path=$PWD/wave.fst +dump-start=0 +dump-end=2000`.
- `fangshan.debug.fixtures` puts all of the above, with part of the Scala
  sources, in the layout the extension's tests read (see
  [Tests and CI](#tests-and-ci)).

#### Example: XiangShan

[The XiangShan tutorial](https://github.com/Emin017/chisdi/issues/2) does
the same for a full-size core, the XiangShan RISC-V processor: Verilog with
debug info from its Makefile, a CoreMark waveform, and VS Code set up on the
XiangShan checkout. The Nix flake it uses is in
[`surfer-vscode/docs/xiangshan`](surfer-vscode/docs/xiangshan/flake.nix).

---

### 2. Install the extension

This fork has the same extension id as the official Surfer extension
(`surfer-project.surfer`), so installing it replaces the official one.

#### Build and install a `.vsix`

```sh
cd chisdi/surfer-vscode
./build_extension.sh          # builds Surfer's web version; needs trunk, rustc, the wasm32 target, python3
cd extension
npm install
npm run compile
npx @vscode/vsce package --no-dependencies -o surfer-chisel.vsix
code --install-extension surfer-chisel.vsix
```

On NixOS, run `build_extension.sh` inside
`nix shell nixpkgs#rustc nixpkgs#cargo nixpkgs#trunk nixpkgs#clang nixpkgs#pkg-config nixpkgs#lld nixpkgs#python3`.

#### Or run it without installing

Open `chisdi/surfer-vscode/extension` in VS Code and press **F5**. That starts
an Extension Development Host window with the extension loaded; open your
project in that window.

#### Get the CIRCT language servers (required)

`circt-verilog-lsp-server` and `circt-firrtl-lsp-server` from the CIRCT fork.
On Linux x86-64, download them:

```sh
curl -L https://github.com/Emin017/circt/releases/download/verilog-lsp-server/circt-lsp-servers-linux-x64.tar.gz | tar -xz
```

Or build them, see [The CIRCT language servers](#the-circt-language-servers).

#### Also recommended

- **Metals** (`scalameta.metals`): makes **Add Signal at Cursor** work on uses
  of a `val`, not just on its declaration line.
  - Metals imports a mill build with the mill version in `.mill-version`,
    and with none, with the latest mill. Mill 1.x compiles each `.scala`
    file of a mill 0.11 project such as fangshan as a separate script, which
    fails. Add a `.mill-version` (`0.11.12` for fangshan), and start VS Code
    on the project from its `nix develop` shell so the build's dependencies
    are in place.
- Any extension that gives `.scala` files the `scala` language mode (Metals
  does): the editor context-menu entry only appears in Scala files.

---

### 3. Configure VS Code

Put this in your project's `.vscode/settings.json`, adjusted to your paths:

```jsonc
{
  // Required: where the *.dd files are (searched recursively).
  // Turns the feature on; while empty the extension behaves like stock Surfer.
  "surfer.chisel.hglddPaths": ["${workspaceFolder}/result-rtl"],

  // Recommended: the .fir files Chisel wrote (files or directories).
  "surfer.chisel.firrtlPaths": ["${workspaceFolder}/result-fir"],

  // Optional: where your Scala sources live, if not inside the workspace folder.
  "surfer.chisel.sourceRoots": ["/path/to/more/sources"],

  // Optional: explicit rewrites for paths in the debug info, tried first.
  "surfer.chisel.pathMappings": { "/build": "${workspaceFolder}" },

  // Optional: waveform scope that corresponds to the design's top module.
  // Normally learned automatically (see below).
  "surfer.chisel.rootScope": "TOP.FangShanTestBench",

  // Required: the CIRCT language servers (see below).
  "surfer.chisel.verilogLspPath": "/path/to/circt/build/bin/circt-verilog-lsp-server",
  "surfer.chisel.verilogCommandFile": "",
  // Required with firrtlPaths.
  "surfer.chisel.firrtlLspPath": "/path/to/circt/build/bin/circt-firrtl-lsp-server",

  // Optional: native Surfer executable for "Open Waveform in Native Surfer".
  "surfer.chisel.surferPath": "surfer"
}
```

| Setting | Default | Meaning |
|---|---|---|
| `surfer.chisel.hglddPaths` | `[]` | Directories searched recursively for `*.dd` files. **Required.** |
| `surfer.chisel.firrtlPaths` | `[]` | `.fir` files or directories from the same elaboration. Recommended: adds the Scala lines of plain connections, and **Add Signal at Cursor** needs it on lines that declare nothing. Needs `firrtlLspPath`. |
| `surfer.chisel.sourceRoots` | `[]` | Extra directories holding your sources. The workspace folders are always included. |
| `surfer.chisel.pathMappings` | `{}` | Prefix rewrites for source and Verilog paths in the debug info, e.g. `{"/build": "/home/me/proj"}`. The longest matching prefix wins. |
| `surfer.chisel.rootScope` | `""` | Waveform scope of the design top, e.g. `TOP.FangShanTestBench` or `TOP.tb.dut`. |
| `surfer.chisel.verilogLspPath` | `""` | `circt-verilog-lsp-server`. **Required** for source locations from the Verilog, drivers/loads and **Show driver**. |
| `surfer.chisel.firrtlLspPath` | `""` | `circt-firrtl-lsp-server`, which reads `firrtlPaths`. **Required** when `firrtlPaths` is set. |
| `surfer.chisel.verilogCommandFile` | `""` | Filelist for that server. Defaults to `filelist.f` next to the top module's Verilog. |
| `surfer.chisel.surferPath` | `"surfer"` | Native Surfer executable. |

- **Path expansion:** relative paths and `${workspaceFolder}` are resolved
  against the first workspace folder. This applies to every setting except
  `surferPath`.
- **When settings take effect:** changing a setting reloads the debug info.
  - When `hglddPaths` first becomes non-empty, **reopen** any waveform that
    was already open. Only waveforms opened after that point are connected to
    the extension.
  - Rebuilt `.dd` files are picked up automatically, or use
    **Surfer: Reload Chisel Debug Info**.

#### Source paths

For each path in the debug info, the extension tries in order:

1. `pathMappings`;
2. the path itself, if it exists;
3. the path relative to each source root;
4. shorter and shorter trailing parts of the path under each source root. For
   example, `/build/fangshan/src/FangShanALU.scala` matches
   `<root>/fangshan/src/FangShanALU.scala`.

Usually `sourceRoots` is enough; add `pathMappings` only if two files share a
trailing path.

#### Root scope

Simulators wrap the design in their own scopes: Verilator uses
`TOP.<top module>`, and a testbench adds e.g. `TOP.tb.dut`.

- **Go to declaration / drivers / loads** work this out from the signal's path
  and remember it.
- **Add Signal at Cursor** needs to know it beforehand. If neither the setting
  nor an earlier **Go to declaration** has provided it, you are asked once.

---

### 4. Use it

#### Waveform → source

1. Open the `.fst` / `.vcd`. It opens in Surfer inside VS Code.
2. Add signals as usual, then right-click one → **Go to declaration**.

The Scala file opens beside the waveform at the declaration, and the status
bar says what kind of location it is.

- **Signals without a declaration in your code** (ports, firtool copies such as
  `x_0`): if there is a single place, it opens directly. If there are several,
  a list appears with *connected at*, *assigned at* and *read at* entries, each
  showing the code line and previewed as you move through the list.
- **Signals built entirely inside Chisel library code** (e.g. the decoder's PLA
  wires, `Counter`): the library source opens, read-only from the Nix store,
  and the status bar says so. The debug info records no call site in your
  code for these.

#### Source → waveform

1. Keep the waveform open.
2. In a Scala file, right-click a `val` (its declaration or a use) →
   **Add Signal at Cursor to Waveform**. It is also in the Command Palette.
3. If the module is instantiated several times, or the line declares several
   things, pick the entries you want from the list.

#### Bundles as groups

Ports and other Bundle/Vec values become separate Verilog signals
(`input_bits_srcBundle_rs1`). The extension puts them back together as Surfer
groups:

- **From the source:** **Add Signal at Cursor** on a Bundle `val` adds it as
  nested groups. On an instance declaration (`val alu = Instantiate(...)`) it
  adds the instance as one group holding its bundles and other signals.
- **In Surfer's Variables list:** selecting a scope lists its bundles as
  collapsible groups (`io.input`, with `io.input.bits` nested in it) above the
  signals that belong to no bundle. The arrow opens a group; clicking the
  group's name adds the whole bundle to the waveform as nested groups; clicking
  a single signal adds just that signal, as before. A group holds both the port
  and the copy firtool keeps of it (`input_valid`, `input_valid_0`). Typing in
  the filter opens the groups that contain matches. This applies to the default
  layout with separate Scopes and Variables panels; the combined tree layout
  still lists signals flat.
- **From the waveform:** after adding signals in Surfer, run
  **Surfer: Group Waveform Signals by Chisel Bundle**. Signals that belong to a
  bundle are grouped; others stay as they are.
- **Group names** are the full bundle path. A top-level group starts with the
  instance path, e.g. `dut.exu.alu.io.input`; groups nested in it are named
  `io.input.bits`, `io.input.bits.srcBundle` and so on. Ports of
  `FixedIORawModule` designs get the `io.` that the code uses, and names
  firtool renamed because they are Verilog keywords (`input_0`) show the
  Chisel name (`input`).
- **On a group's right-click menu:**
  - **Go to declaration** opens the declaration HGLDD gives for the variable
    the bundle belongs to, such as `val io = IO(...)`. Nested bundles
    (`io.in.bits`) go to that same variable. Ports of `FixedIORawModule`
    designs have no such line in your code: HGLDD places them in the Chisel
    library, so use **Show connections** for those.
  - **Show connections** lists the lines where the bundle's fields are
    connected, assigned or read, each with the fields it involves.
- **Requirements:** this needs the Surfer build from this fork. Stock Surfer has
  no WCP command to create groups, and the extension falls back to adding
  signals flat. Groups made by hand in Surfer have no Chisel information
  behind them, so their menu entries ask you to regroup instead.

#### Drivers and loads

Right-click a signal in Surfer → **Add drivers** or **Add loads**. The
**Surfer Chisel Debug** output channel lists each result with the Verilog line
it came from.

#### Show driver

Place the cursor in the waveform, then right-click a signal → **Show driver**.
The entry is greyed out without a cursor. The code that drives the signal at
that time opens, and the status bar summarizes why, e.g.
`pc <- dnpc @ posedge clock 19 (reset = 0)`.

- **Registers** are decided with the values just before the last clock edge at
  or before the cursor. If no assignment ran at that edge, the register kept its
  value, so the edge where the value last changed is used instead.
- **Muxes:** the operand the `?:` conditions select is reported. When it is a
  firtool temporary (`_GEN`, `_T_3`), the trace continues to that temporary's
  driver; it stops at the first named signal. Run **Show driver** again on that
  signal to go one step further.
- **Ports** are followed into the child or up to the parent's connection.
  With matching FIRRTL, **Show driver** also looks through generated output
  copies such as `assign out = out_0;` when both names resolve to the same
  unique Scala write. It opens that write and reports the selected operand.
- **Unknown values:** if a condition is x, or its signal is not in the
  waveform and cannot be computed, a list of the possible drivers appears
  instead.
- **Several Scala locations:** firtool often merges several Scala locations
  onto one Verilog statement, so the mux arms cannot always be told apart in
  Scala. A list appears when there are several. If the statement only points
  into library code, the Verilog statement itself opens.
- **Details:** each step of the trace, with its values, is logged in the
  **Surfer Chisel Debug** output channel.

#### Native Surfer

Right-click a waveform file in the Explorer → **Open Waveform in Native Surfer
(Chisel Debug)**. It is also in the Command Palette. All of the above works the
same way.

---

### The CIRCT language servers

The extension reads firtool's Verilog and the FIRRTL only through two CIRCT
language servers:

- **`circt-verilog-lsp-server`** elaborates the Verilog with slang and answers
  drivers/loads, **Show driver**, and the source locations in firtool's
  location comments.
- **`circt-firrtl-lsp-server`** reads the `.fir` files of
  `surfer.chisel.firrtlPaths` with CIRCT's FIRRTL parser.

Released CIRCT has neither the requests the extension uses nor the FIRRTL
server. Linux x86-64 binaries of both are in
[`circt-lsp-servers-linux-x64.tar.gz`](https://github.com/Emin017/circt/releases/download/verilog-lsp-server/circt-lsp-servers-linux-x64.tar.gz)
on the [`verilog-lsp-server` release of the CIRCT fork](https://github.com/Emin017/circt/releases/tag/verilog-lsp-server),
which its CI rebuilds on every push to the branch (`COMMIT` in the archive
names the commit). They are built on Ubuntu 24.04 for a standard Linux
system; on NixOS run them through `programs.nix-ld`, or build them yourself
from the
[`verilog-lsp-connectivity` branch](https://github.com/Emin017/circt/tree/verilog-lsp-connectivity):

```sh
git clone -b verilog-lsp-connectivity https://github.com/Emin017/circt.git
cd circt
git submodule update --init --depth 1 llvm
cmake -G Ninja llvm/llvm -B build \
  -DCMAKE_BUILD_TYPE=Release -DLLVM_ENABLE_ASSERTIONS=ON \
  -DLLVM_TARGETS_TO_BUILD=host -DLLVM_ENABLE_PROJECTS=mlir \
  -DLLVM_EXTERNAL_PROJECTS=circt -DLLVM_EXTERNAL_CIRCT_SOURCE_DIR=$PWD \
  -DLLVM_ENABLE_LLD=ON -DCMAKE_C_COMPILER=clang -DCMAKE_CXX_COMPILER=clang++ \
  -DLLVM_PARALLEL_LINK_JOBS=2 -DCIRCT_SLANG_FRONTEND_ENABLED=ON \
  -DCMAKE_CXX_SCAN_FOR_MODULES=OFF
ninja -C build bin/circt-verilog-lsp-server bin/circt-firrtl-lsp-server
```

- **On NixOS,** run both commands inside
  `nix shell nixpkgs#cmake nixpkgs#ninja nixpkgs#clang nixpkgs#llvmPackages.bintools nixpkgs#python3 nixpkgs#git`.
  - Use `llvmPackages.bintools`, not plain `lld`; otherwise built tools fail
    with `libstdc++.so.6: cannot open shared object file`.
  - `-DCMAKE_CXX_SCAN_FOR_MODULES=OFF` avoids
    `CMAKE_CXX_COMPILER_CLANG_SCAN_DEPS-NOTFOUND: command not found` with
    CMake 4.
- **Optional:** `-DCIRCT_SLANG_USE_THREADS=ON` lets slang parse large
  filelists on several threads. The released binaries are built with it.
- **The branch also fixes two bugs in the stock server** that make it unusable
  on split firtool output:
  - a crash (`Thread pool is not available`) on projects of 4 or more files;
  - `unknown module` errors for files next to the open one.
- **Point the extension at them** with `surfer.chisel.verilogLspPath` and
  `surfer.chisel.firrtlLspPath`. The Verilog server is started with the
  filelist's directory as working directory, so firtool's relative
  `filelist.f` entries resolve.
- **Without them,** the features that need them show an error naming the
  setting; going to an HGLDD declaration still works.

---

### Tests and CI

```sh
cd chisdi/surfer-vscode
python3 prepare.py         # writes extension/package.json (build_extension.sh does this too)
cd extension
npm ci
npm run test:chisel        # type check, then the unit tests
npm run test:chisel-e2e    # the end-to-end suite in a real VS Code
```

- **Unit tests** run without anything else: tests that need a CIRCT server
  replay its recorded replies (`test-fixtures/chisel/**/*.json`).
  - `CIRCT_VERILOG_LSP` and `CIRCT_FIRRTL_LSP` run them against live
    servers instead; add `CHISDI_RECORD_SERVERS=1` to re-record the replies.
  - `CHISDI_FANGSHAN_FIXTURES` adds the tests on fangshan. Point it at
    `nix build github:Emin017/fangshan#fangshan.debug.fixtures -o fangshan-fixtures`.
    Most of them also need the live servers.
- **The end-to-end suite** opens the fangshan waveform in VS Code and drives
  the features through injected WCP events. It needs:
  - `CHISDI_FANGSHAN_FIXTURES`, `CIRCT_VERILOG_LSP` and `CIRCT_FIRRTL_LSP`;
  - the Surfer web build in `extension/surfer` (`build_extension.sh`);
  - a display; on a headless machine wrap the command in `xvfb-run -a`;
  - on NixOS, `VSCODE_EXECUTABLE=<vscode>/lib/vscode/code`. Elsewhere VS Code
    is downloaded.
- **CI** (`.github/workflows/vscode-extension.yml`) runs when a push to
  `chisel-codebug` or `main`, or a pull request, touches the extension or the
  Surfer code it bundles. It builds the fangshan fixtures at a pinned
  fangshan commit and the Surfer web build, downloads both servers from the
  CIRCT fork's release, and runs the type check, ESLint, the unit tests and
  the end-to-end suite.

---

### Troubleshooting

Open the **Surfer Chisel Debug** output channel first (View → Output). It
logs:

- how many modules were loaded and which are the tops;
- the WCP greeting from Surfer;
- every mapping, and every drivers/loads result with its Verilog line.

| Symptom | Likely cause |
|---|---|
| No **Go to declaration** / **Add drivers** in Surfer's menu | `hglddPaths` was empty when the waveform was opened. Set it and reopen the waveform. |
| "circt-verilog-lsp-server: set surfer.chisel.verilogLspPath…" | Set it to the server (see [The CIRCT language servers](#the-circt-language-servers)). |
| "…is too old: build it from the verilog-lsp-connectivity branch…" | The server lacks the requests the extension uses. Use the fork's release or rebuild from the branch. |
| "circt-firrtl-lsp-server: set surfer.chisel.firrtlLspPath to read surfer.chisel.firrtlPaths" | Set `firrtlLspPath`, or remove `firrtlPaths`. |
| Bundle groups show firtool's names (`input_0`) | The Verilog server was not running yet, or is not configured: it reports the words firtool renames. The Variables list is redrawn once it is up; regroup groups already in the waveform. |
| A bundle group's **Go to declaration** says it is located "outside your sources" | The bundle is a port of a `FixedIORawModule` design, which HGLDD places in the Chisel library. Use **Show connections**. |
| "no Chisel debug info for TOP.…" | The signal is outside the design (e.g. the testbench), the `.dd` files are from a different build than the waveform, or `rootScope` is wrong. |
| "…maps to X, but none of its source files were found" | Set `sourceRoots` (or `pathMappings`) so the paths in the debug info resolve. |
| Jumps to the module line | Nothing more precise is known. Set `surfer.chisel.firrtlPaths`; on fangshan that leaves 6 of 633 signals at a module line. |
| Opens a file under `/nix/store` | The signal is created inside Chisel library code; this is its implementation. |
| **Add Signal at Cursor** says "this line declares no signal. Set surfer.chisel.firrtlPaths…" | Set `surfer.chisel.firrtlPaths`: the signals of connections and expressions come from the FIRRTL only. |
| **Add Signal at Cursor** says "no signals for this source line" | The FIRRTL has no statement there (e.g. a comment or blank line), or the `.fir` is from another elaboration. |
| **Add Signal at Cursor** finds nothing on a use of a `val` | Metals is not running, so only the cursor line is checked. Use it on the declaration line, or start Metals. |
| No `.dd` files written | Use absolute paths for `-o` and `--hgldd-output-dir` (see above), and check that `--strip-debug-info` is gone. |
| Native Surfer exits right away on NixOS | Surfer loads its X11/GL libraries at runtime. Run it from an environment that provides them (or unset `WAYLAND_DISPLAY` and put libX11, libxkbcommon, libglvnd and `/run/opengl-driver/lib` on `LD_LIBRARY_PATH`). |
| Surfer's log window pops up after adding signals | A requested signal is not in the dump (e.g. a `_` temporary without `--trace-underscore`). Harmless. |

### Limitations

- **Library-created signals:** signals made inside Chisel library code (decoder
  PLA, `Counter`, ports of `FixedIORawModule`) carry library locations. The
  call site in your code is not recorded anywhere, so the extension can't jump
  there.
- **Bundle declarations:** a bundle group's **Go to declaration** opens the
  variable HGLDD locates, not a nested field's declaration or the Bundle
  class, and nothing for ports of `FixedIORawModule` designs.
- **Bundle fields firtool made constant:** when a field is tied to a constant
  (a `ready` that is always 1, an unused AXI field), the debug info holds the
  constant instead of a signal. The extension then uses the Verilog signal
  named after the field (`io.input.ready` -> `input_ready`), which exists for
  ports. A constant field of an internal wire bundle, or of a `Vec`, usually
  has no signal in the waveform and is left out of the group.
- **Debug info:** only plain `firtool -g` is used. Chisel type names, enums and
  constructor parameters are not shown.
- **Drivers/loads coverage:** tested on firtool-generated Verilog only.
  Hand-written SystemVerilog and generate blocks are untested.
- **Not yet tested end to end:**
  - The **Go to declaration** click inside Surfer and the VS Code side that
    handles it were tested separately, not together in one run.
  - **Add Signal at Cursor** was tested with a stand-in definition provider,
    not with real Metals.
  - With native Surfer, only the connection and adding signals were tested,
    not its right-click menu entries.
- **Interactive simulation** (stepping, breakpoints) is out of scope; this is
  post-simulation debugging on a dumped waveform.

---

<!-- Original Surfer README -->

# Surfer

![Pipeline status](https://gitlab.com/surfer-project/surfer/badges/main/pipeline.svg)
![License](https://img.shields.io/gitlab/license/surfer-project%2Fsurfer)
![Code coverage](https://gitlab.com/surfer-project/surfer/badges/main/coverage.svg)
![Contributors](https://img.shields.io/gitlab/contributors/surfer-project%2Fsurfer)

A waveform viewer with a focus on a snappy usable interface, and extensibility.

![A screenshot of surfer](snapshots/render_readme_screenshot.png)

## Documentation

There are automatically generated [source documentation](https://docs.surfer-project.org/surfer/)
and an extremely early version of [user documentation](https://docs.surfer-project.org/book/).

## Development Discussion

Contributions are more than welcome! The easiest way is to just create an issue
to discuss a change, or just make merge request with your changes directly. If
you want more in-depth discussion we have bi-weekly meetings to coordinate
development, see [meeting notes](https://hackmd.io/k_C-F7CdS9KVSRJu08tKGg) for more details. You
can also hop in our [matrix channel](https://matrix.to/#/#surfer-project:matrix.org) for asynchronous discussions.

## Installation

If you just want to try things out, you can try surfer right in the web-browser
at <https://app.surfer-project.org/>. However, performance is a bit worse than
native, and some features are missing so for day-to-day use it is recommended
to install the native version.

The primary way to install surfer to build it from source which should work on
Linux, Mac and Windows. For convenience we also provide pre-built Linux and Windows
binaries.

If you want to include the [AccessKit](https://accesskit.dev/) integration from eframe,
add `--features accesskit` at the end of any `cargo build` or `cargo install` command.
This is enabled by default for the pre-built binaries.

See [Documentation](https://docs.surfer-project.org/book/#installation) for further instructions.

### WSL support

It is possible to run Surfer in WSL (Windows Subsystem for  Linux). However, there are several [issues](https://gitlab.com/surfer-project/surfer/-/issues/?label_name%5B%5D=platform%3A%20WSL)
reported that most likely are caused by the gui framework used (as in, Surfer cannot really affect it).
These are the suggested solutions if it does not work for you:

1. There is a script, `surfer.sh` in the repository, that can be used to start the Windows version from WSL, avoiding the second caveat mentioned below. Read the instructions in the script. This is the preferred way as the Windows version is faster.
2. Start the Surfer server `surver`, see below, in WSL and open the Windows version using the URL provided from running the previous command.
3. Start Surfer with the environment variable `WAYLAND_DISPLAY` cleared. For example, `WAYLAND_DISPLAY= surfer`.
4. Compile Surfer with a change in `Cargo.toml` as below (replace the line defining `eframe` version, using the current version if the line below has an older version).  Installing `libgtk-3-dev` and/or `zenity` may be required if errors remain (although most likely it is a dependency of that package that is really required).

```toml
  eframe = { version="0.31.1",  features = ["glow", "x11", "default_fonts"], default-features = false}
```

5. Install the VS Code [extension](https://marketplace.visualstudio.com/items?itemName=surfer-project.surfer). This will allow you to just write `code filename.vcd`  and
   start the Windows version of VS Code with the WASM-version of Surfer (if it opens the VCD as text, make sure that you trust the containing folder)

## Configuration

Many aspects of Surfer can be configured.
To learn more about configuration, have a look at our [wiki](https://gitlab.com/surfer-project/surfer/-/wikis/Configuration).

## Server Mode (Surver)

It is possible to run Surfer in client-server mode, where the server, `surver` is started on one computer with one or more waveform files and the waveform viewer is opened on another computer. This avoids having to copy the waveform files. To do this, run

```bash
surver waveform.vcd/fst/ghw
```

and follow the instructions.

It is also possible to start Surfer in server mode, although there are plans to drop this at some stage and only support `surver`

```bash
surfer server --file waveform.vcd/fst/ghw
```

## Development Information

Contributions to Surfer are very welcome! See the
[list of issues](https://gitlab.com/surfer-project/surfer/-/issues) if you do not have any
suggestions on your own. Some basic [development information](https://gitlab.com/surfer-project/surfer/-/wikis/home)
is available.

## Integration

Surfer is designed to be easy to integrate in other projects, especially web
applications. The easiest way to do so is to embed the viewer as an `<iframe>`,
either the publicly hosted `app.surfer-project.org` or a local copy.

A pre-compiled web-assembly build can be downloaded from
`https://gitlab.com/surfer-project/surfer/-/jobs/artifacts/main/download?job=pages_build`

To control the embedded waveform viewer, use the `postMessage` function on the
`iframe`. Information about the API for this can be found in
`surfer/assets/integration.js`. Note that these functions can only be run after Surfer has been
loaded. To ensure this, modify the HTML to replace `/*SURFER_SETUP_HOOKS*/` with JavaScript which
notifies your application that it has loaded, for example, the VSCode plugin
does this using the following snippet

```javascript
const load_notifier = `
    (function() {
        const vscode = acquireVsCodeApi();

        vscode.postMessage({
            command: 'loaded',
        })
    }())`
html = html.replaceAll("/*SURFER_SETUP_HOOKS*/", `${load_notifier}`)
```

It is also possible to embed surfer without an iframe. An example of this can
be found in `https://gitlab.com/surfer-project/orconf2024#`. However, note that
the API for messages is unstable.

## Project Status

Surfer is in a usable state. In fact, if
you are able to take advantage of the extensibility such as with the
[Spade](https://spade-lang.org) integration, you may even prefer it to the alternatives.

As an indication of the status of the project, here is an incomplete list of supported and planned features

- [x] Basic rendering of waves
- [x] Snappy zooming, panning and general interaction
- [x] Waveform file format support
  - [x] VCD loading
  - [x] FST loading
  - [x] GHW loading
- [x] Memory transaction file format support
  - [x] FTR loading
- [x] [Fuzzy completion based command line interface](misc/surfer_ui_trimmed.mp4)
- [x] Bit-vector translation
  - [x] Raw bits
  - [x] Hexadecimal values
  - [x] Unsigned values
  - [x] [Spade](https://spade-lang.org) values
  - [x] Signed values
  - [x] Octal values
  - [x] VHDL nine-valued std_ulogic support
  - [x] ASCII
  - [x] Fixed-point based on bit-index (`fixed_pkg`)
  - [x] Floating-point
    - [x] IEEE 754 binary128 (quad), use feature `f128`, using [f128](https://docs.rs/f128/) (requires gcc)
    - [x] IEEE 754 binary64 (double)
    - [x] IEEE 754 binary32 (single)
    - [x] IEEE 754 binary16 (half), using [half](https://docs.rs/half/)
    - [x] bfloat16, using [half](https://docs.rs/half/)
    - [x] 8-bit E5M2
    - [x] 8-bit E4M3
    - [ ] Based on bit-inded (`float_pkg`)
  - [x] Posit, using [softposit](https://docs.rs/softposit/)
    - [x] 32-bit, two exponent bits
    - [x] 16-bit, one exponent bit
    - [x] 8-bit, no exponent bit
    - [ ] Quire for 32-bit, two exponent bits
    - [x] Quire for 16-bit, one exponent bit
    - [x] Quire for 8-bit, no exponent bit
  - [x] Instruction decoding using [instruction-decoder](https://github.com/ics-jku/instruction-decoder)
    - [x] RV32
    - [x] RV64
    - [x] MIPS
    - [x] LoongArch64 (LA64)
    - [ ] Arm
  - [x] Compressed integers
    - [x] LEB128 (also for other bitwidths than 128)
  - [x] Number of ones
  - [x] Indices of set bits
  - [x] Leading/trailing zeros/ones
  - [x] Identical MSBs
  - [ ] Custom translation via Python API
  - [x] Custom translation via WASM API
- [x] Dividers
- [x] Wave file reloading
- [x] Saving and loading selected waves
- [x] Cursors for measuring time
- [x] Mouse gesture control
- [x] Keyboard commands
  - [ ] Configurable keyboard commands
- [ ] [WAL](https://wal-lang.org) integration
- [x] VS Code [extension](https://marketplace.visualstudio.com/items?itemName=surfer-project.surfer)
- [x] Remote support
  - [x] Serving wave forms from remote server
  - [x] Multi-file support for remote server
  - [ ] Remote control of Surfer
- [x] Scripting
  - [x] Loading of commands on startup
  - [x] Loading of script file/commands in running instance
  - [ ] Logging of commands (generation of log file to be executed later)
- [x] Grouping of variables
- [ ] Computed variables, e.g., `a >= 100`
- [ ] Clock period time unit
- [x] Configurable color schemes
- [x] Analog drawing

## License

Surfer is licensed under the [EUPL-1.2 license](LICENSE-EUPL-1.2.txt).

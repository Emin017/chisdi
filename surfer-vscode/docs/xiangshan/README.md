# Tutorial: debugging XiangShan with Chisdi

This tutorial sets up Chisdi on [XiangShan](https://github.com/OpenXiangShan/XiangShan),
an open-source RISC-V processor written in Chisel. At the end you have a
waveform of the whole SoC open in VS Code, connected to XiangShan's Scala
sources: **Go to declaration** from a waveform signal, **Add Signal at
Cursor** from Scala, bundles as groups, and **Show driver**.

The steps are those of the [main README](../../../README.md), applied to
XiangShan's own build. Three things differ from a small design:

- XiangShan's Makefile tells firtool to write Verilog **without location
  comments**, which Chisdi needs. The firtool options are replaced on the
  make command line ([step 2](#2-generate-the-verilog-with-debug-info)).
- **firtool crashes** while writing XiangShan's debug info, at least
  1.149.0 (the version Chisel downloads) and 1.164.0; the command below
  works around it ([details](#firtool-crashes-while-writing-the-debug-info)).
- The design is large, and so is everything that reads it. Read
  [Sizes](#sizes) first: the language servers need a large machine, and
  some features are too slow on the largest modules
  ([Limits](#limits-on-a-design-this-size)).

**What was checked.** On `DefaultConfig` at XiangShan commit
`1236036327` (Chisel 7.13.0), Chisdi `chisel-codebug` and the CIRCT
language servers of commit `702c6699b`:

- the Nix shell of step 1 was checked on NixOS (mill loads XiangShan's
  build, the language servers start). The builds ran on an Ubuntu server
  with the same mill and JDK, without Nix;
- step 2's `make` command was run with a firtool that has the fix
  described below; the one-thread workaround was run as firtool itself,
  with the arguments Chisel passes it;
- step 3 was run as written (with Verilator 5.034);
- the extension's own code loaded the debug info, the two language servers
  answered every request of the walkthrough in step 5, and the extension's
  Show driver logic produced the table in step 5 from that waveform, with
  the values read from the FST file instead of from Surfer (the numbers are
  in [Sizes](#sizes));
- the walkthrough's clicks in VS Code itself were not run on XiangShan.

---

## 1. Tools

### With Nix

This folder has a flake whose development shell has the tools the steps
below run:

| Tool | Version | Why |
|---|---|---|
| mill | 0.12.17 | XiangShan's `.mill-version`; nixpkgs only has mill 1.x |
| JDK | 21 | mill, Chisel; `JAVA_HOME` is set for Metals |
| Verilator | nixpkgs (5.054) | the `emu` simulator |
| `circt-verilog-lsp-server`, `circt-firrtl-lsp-server` | the CIRCT fork's release | Chisdi's language servers (see the [main README](../../../README.md#the-circt-language-servers)) |
| GNU make, GNU time, git, python3, dtc, sqlite, zlib, zstd | nixpkgs | XiangShan's Makefile and difftest |

firtool is not in the shell. Chisel downloads the version it was released
with (1.149.0 for XiangShan's Chisel 7.13.0) to `~/.cache/llvm-firtool`;
that binary is statically linked and runs on NixOS as is.

Clone XiangShan and enter the shell from the XiangShan directory:

```sh
git clone https://github.com/OpenXiangShan/XiangShan.git
cd XiangShan
nix develop 'github:Emin017/chisdi/chisel-codebug?dir=surfer-vscode/docs/xiangshan'
make init            # XiangShan's submodules
```

- From a Chisdi checkout, `nix develop /path/to/chisdi/surfer-vscode/docs/xiangshan`
  does the same.
- The shell sets `NOOP_HOME` to the current directory when it contains
  `build.mill` and `difftest/`. XiangShan's build needs it.
- With [direnv](https://direnv.net/), an `.envrc` with
  `use flake 'github:Emin017/chisdi/chisel-codebug?dir=surfer-vscode/docs/xiangshan'`
  enters the shell automatically.
- The language servers come from a release archive that the CIRCT fork's CI
  replaces on every push. When `nix develop` reports a hash mismatch for
  `circt-lsp-servers-linux-x64.tar.gz`, update the hash in `flake.nix` as
  its comment says.

### Without Nix

Install the same tools yourself:

- for XiangShan (mill, a JDK, Verilator, a C++ compiler):
  [xs-env](https://github.com/OpenXiangShan/xs-env) and XiangShan's README;
- the two CIRCT language servers:
  [Get the CIRCT language servers](../../../README.md#get-the-circt-language-servers-required).

Then run `export NOOP_HOME=$PWD` and `make init` in the XiangShan directory.

---

## 2. Generate the Verilog with debug info

XiangShan's Makefile passes the firtool options in one variable, `MFC_ARGS`:

```make
MFC_ARGS = --target $(CHISEL_TARGET) \
           --firtool-opt "-O=release --disable-annotation-unknown --lowering-options=explicitBitcast,disallowLocalVariables,disallowPortDeclSharing,locationInfoStyle=none"
...
MFC_ARGS += --split-verilog --dump-fir
```

Chisdi needs two changes:

1. Drop `locationInfoStyle=none`, so that firtool writes its default
   `// <file>.scala:<line>:<col>` comment after each Verilog statement.
   `circt-verilog-lsp-server` reads these comments to map statements back
   to Scala.
2. Add `-g --emit-hgldd --hgldd-output-dir=$NOOP_HOME`, which writes the
   HGLDD debug info, one `.dd` file per module.

Set `MFC_ARGS` on the make command line. A variable given there replaces
the Makefile's, including its `+=` line, so repeat `--split-verilog
--dump-fir`:

```sh
FIRTOOL_OPTS="-O=release --disable-annotation-unknown --lowering-options=explicitBitcast,disallowLocalVariables,disallowPortDeclSharing -g --emit-hgldd --hgldd-output-dir=$NOOP_HOME --mlir-disable-threading"
MFC="--target systemverilog --split-verilog --dump-fir --firtool-opt '$FIRTOOL_OPTS'"

make sim-verilog CONFIG=DefaultConfig MFC_ARGS="$MFC"
```

`--mlir-disable-threading` works around a firtool crash, see
[below](#firtool-crashes-while-writing-the-debug-info); drop it with a
firtool that has the fix
([llvm/circt#11902](https://github.com/llvm/circt/pull/11902)).

- **Why not add options instead?** Options given through `SIM_ARGS` or
  `DEBUG_ARGS` end up *before* the Makefile's on the command line, and for
  `--lowering-options` the last `locationInfoStyle` wins, so the Makefile's
  `none` would still apply. (`make -n sim-verilog` shows the final command.)
  The other arguments the Makefile adds, such as `--llc` and
  `--enable-difftest`, are not part of `MFC_ARGS` and stay.
- **Why `--hgldd-output-dir=$NOOP_HOME`?** The Makefile has firtool write
  the Verilog to the relative directory `build/rtl`, and firtool names each
  `.dd` file `<hgldd-output-dir>/<path of its .sv>`. With the directory make
  runs in, `Rob.dd` lands next to `build/rtl/Rob.sv`. With any other
  directory, firtool stops with `cannot open output file
  '<dir>/build/rtl/....dd'`.
- `top/ArgParser.scala` splits a `--firtool-opt` value on spaces, so no
  option value may contain one.
- **Use the same `MFC_ARGS` for every later make target** that may
  regenerate the Verilog. `make emu` regenerates it when a Scala file is
  newer than `build/rtl/SimTop.sv`; without the variable, the result has no
  debug info.

What you get in `build/rtl`:

| File | |
|---|---|
| `*.sv`, `*.v` | the Verilog, with `// /abs/path/File.scala:line:col` after each statement |
| `*.dd` | HGLDD, one per module (2258 for `DefaultConfig`) |
| `filelist.f` | the Verilog files, read by `circt-verilog-lsp-server` |
| `SimTop.fir` | the FIRRTL Chisel wrote (`--dump-fir`), read by `circt-firrtl-lsp-server` |

Two details of XiangShan's output:

- firtool also writes a `global.dd`, for external modules, into
  `$NOOP_HOME` itself. Chisdi doesn't need it.
- After firtool, the Makefile prepends `git log` and `git diff` as comments
  to `SimTop.sv` (19 lines for a clean checkout). Line numbers that HGLDD
  gives for `SimTop` itself are off by that much; no other file changes
  length.

### firtool crashes while writing the debug info

Without `--mlir-disable-threading`, firtool 1.149.0 (the one Chisel 7.13.0
downloads) and 1.164.0 crash on XiangShan with `-g --emit-hgldd`. Make
stops with

```
circt.stage.phases.Exceptions$FirtoolNonZeroExitCode: .../firtool returned a non-zero exit code.
...
ExitCode:
139
```

after all the Verilog and a few hundred `.dd` files have been written.

- **Cause.** firtool writes the `.dd` files on several threads. While doing
  so, each thread names the struct types it emits in a table shared by all
  files, without a lock. On a design with thousands of files full of
  bundles, two threads eventually modify the table at the same time. The
  fangshan example of the main README, with 9 files, does not hit it.
- **The workaround** is to run firtool on one thread, as in the command
  above. firtool then took 26 minutes and peaked at 71 GB, against 9
  minutes and 39 GB for a fixed firtool with threads on.
- **The fix** is a lock around that table in
  `lib/Target/DebugInfo/EmitHGLDD.cpp`:
  [llvm/circt#11902](https://github.com/llvm/circt/pull/11902), not merged
  or in a firtool release yet. A firtool built with it completes on
  XiangShan with threads on. With such a firtool, drop
  `--mlir-disable-threading` and add `--firtool-binary-path
  /path/to/firtool` to `MFC`.

---

## 3. Build the simulator and dump a waveform

Build the Verilator emulator with FST tracing, using the same `MFC_ARGS`:

```sh
make emu CONFIG=DefaultConfig EMU_TRACE=fst -j$(nproc) MFC_ARGS="$MFC"
```

- `EMU_TRACE=fst` adds `--trace-fst` (`EMU_TRACE=1` gives VCD). Signals
  starting with `_` are not traced unless you add `EMU_TRACE_ALL=1`; Chisdi
  works without them.
- XiangShan's README asks for about 100 GB of memory for Verilator on
  `DefaultConfig`; our build peaked at 23 GB (see [Sizes](#sizes)).
  `MinimalConfig` is smaller; give the same `CONFIG` to every step.

Run CoreMark for its first 5000 cycles and dump them:

```sh
./build/emu -i ready-to-run/coremark-2-iteration.bin \
  --diff ready-to-run/riscv64-nemu-interpreter-so \
  --dump-wave-full -b 0 -e 5000 -C 5000 --wave-path=$NOOP_HOME/build/coremark.fst
```

- **Use `--dump-wave-full`, not `--dump-wave`.** To keep the file small,
  `--dump-wave` samples the design once per cycle, after the rising clock
  edge, so `clock` is `1` throughout the waveform. **Show driver** decides a register with the
  values just before the clock edge that assigned it; without edges in the
  waveform it decides every register with the values at time 0 and reports
  the reset assignment. `--dump-wave-full` dumps after both clock phases,
  so the waveform has two time steps per cycle.
- `-b`/`-e` is the window that is dumped, in cycles; `-C` stops the run
  after that many cycles. Running CoreMark to the end takes much longer
  than its first cycles.
- `--wave-path` names the file (otherwise a timestamped name in `build/`).

This run took 2 minutes and wrote a 31 MB FST. Hardly any instruction
completes in these 5000 cycles: the core boots from the flash, which it
fetches through the uncached path, and the walkthrough below follows that.

---

## 4. Set up VS Code on the XiangShan checkout

Install Chisdi as the [main README](../../../README.md#2-install-the-extension)
describes, then open the XiangShan directory in VS Code from the Nix shell
(`code .`), so that Metals finds mill and the JDK.

The settings take absolute paths, or paths relative to the workspace folder;
a bare program name is not looked up on `PATH`. With Nix, link the language
servers into the checkout:

```sh
nix build 'github:Emin017/chisdi/chisel-codebug?dir=surfer-vscode/docs/xiangshan#circt-lsp-servers' -o result-lsp
```

`.vscode/settings.json` in the XiangShan checkout:

```jsonc
{
  "surfer.chisel.hglddPaths": ["${workspaceFolder}/build/rtl"],
  // Needed on XiangShan, see "Limits" below.
  "surfer.chisel.firrtlPaths": ["${workspaceFolder}/build/rtl/SimTop.fir"],
  // Verilator puts the design under TOP.SimTop.
  "surfer.chisel.rootScope": "TOP.SimTop",
  "surfer.chisel.verilogLspPath": "${workspaceFolder}/result-lsp/bin/circt-verilog-lsp-server",
  "surfer.chisel.firrtlLspPath": "${workspaceFolder}/result-lsp/bin/circt-firrtl-lsp-server",
  // Generated files: keep them out of VS Code's watcher and search.
  "files.watcherExclude": { "**/build/**": true, "**/out/**": true },
  "search.exclude": { "**/build/**": true, "**/out/**": true }
}
```

- `verilogCommandFile` can stay unset: the extension uses `filelist.f` next
  to the root module's Verilog, `build/rtl/filelist.f`.
- **Source paths.** Chisel records absolute source paths, so a build made in
  this checkout needs no mapping. If the Verilog was generated in a
  different directory, for example on a build server, map that directory to
  the checkout (both must be at the same commit):

  ```jsonc
  "surfer.chisel.pathMappings": { "/path/on/the/server/XiangShan": "${workspaceFolder}" }
  ```

- **Metals** is optional: it lets **Add Signal at Cursor** work on uses of a
  `val`, not only on its declaration. XiangShan's `.mill-version` (0.12.17)
  is what the flake provides. Importing XiangShan's build takes a while.

---

## 5. A debugging session

Two modules serve as examples: the reorder buffer (`Rob`, one of the
largest modules) and the IFU's uncached fetch unit (`IfuUncacheUnit`, 144
lines of Scala). Their instances in the waveform:

| Module | Waveform scope |
|---|---|
| `Rob` | `TOP.SimTop.cpu.l_soc.core_with_l2.core.backend.inner_ctrlBlock.rob` |
| `IfuUncacheUnit` | `TOP.SimTop.cpu.l_soc.core_with_l2.core.frontend.inner_ifu.uncacheUnit` |

Open `build/coremark.fst` in VS Code; it opens in Surfer.

**Waveform → source.** In Surfer's scope tree, select the `rob` scope and
add `state`. Right-click it → **Go to declaration**: `Rob.scala` opens at
line 438, `val state = RegInit(s_idle)`. This comes from HGLDD and needs no
server.

**Bundles.** With the `rob` scope selected, Surfer's Variables list shows
Rob's bundles as groups, such as `in` and `out` (`Rob.scala` lines 69–70),
above the plain signals. Click a group's name to add the whole bundle;
right-click it → **Go to declaration** opens the `val`. On `uncacheUnit`, the
group is `io`.

**Source → waveform.**

- In `Rob.scala`, right-click `state` on line 438 → **Add Signal at Cursor
  to Waveform**: `...rob.state` is added. A declaration line is answered
  from HGLDD.
- On line 456, `state := stateNext`, with the cursor on `:=`, the same
  command adds `state` and `stateNext`: a line that declares nothing is
  answered by the FIRRTL server. (With Metals, a cursor on a name adds that
  name's signal, found through its declaration.)
- Don't use it on lines without code, such as comments; see
  [Limits](#limits-on-a-design-this-size).

**Show driver.** `uncacheState` in `IfuUncacheUnit` is the state register
of the uncached fetch: Idle (0), WaitLastCommit (1), SendReq (2), WaitResp
(3). It is set in the arms of a `switch` (`IfuUncacheUnit.scala` lines
85–118) and reset by `when(io.flush)` (line 141); the Verilog server finds
six assignments to it.

1. Add `uncacheState` from the `uncacheUnit` scope. During the boot it goes
   round the four states for each fetch from the flash; in our run the
   first round starts at time 1146.
2. Place the cursor on a change, right-click `uncacheState` → **Show
   driver**. The first request on a module waits for the server to compile
   it: about 10 s for this one, 16 s (and 13 GB) for `Rob`.

What it reports at each change of the first round (the status bar shows the
values that decided it):

| Cursor | Change | Verilog statement | Scala lines offered | Decided by |
|---|---|---|---|---|
| 1146 | Idle → WaitLastCommit | `uncacheState <= shouldWait ? 2'h1 : 2'h2;` | 64, 88, 90 | `io_req_valid = 1`, `shouldWait = 1` |
| 1148 | → SendReq | `uncacheState <= io_isFirstInstr \| io_pipelineEmpty ? 2'h2 : 2'h1;` | 64, 98, 99, 101 | `io_isFirstInstr = 1`, `io_pipelineEmpty = 1` |
| 1150 | → WaitResp | `uncacheState <= {1'h1, io_toUncache_req_ready & io_toUncache_req_valid_0};` | 64, 106, 126 | `_GEN_4 = 1` |
| 1236 | → Idle | `uncacheState <= 2'h0;` | 64 | `_GEN_5 = 1` |

- Each Verilog statement carries the Scala lines firtool merged into it, so
  a short list appears: the `RegInit` (line 64) and the arm that ran. Line 64
  alone, as for the return to Idle, opens directly; firtool kept no other
  location for that constant assignment.
- With the cursor where nothing changed (for example 1240), the register
  kept its value, and Show driver reports the assignment at the last change
  (1236).

---

## Sizes

Measured on `DefaultConfig`, XiangShan commit `1236036327` (Chisel 7.13.0),
on a large Linux server:

| Step | Time | Peak memory |
|---|---|---|
| Chisel elaboration, once mill has compiled XiangShan | about 3 min | 18 GB (the JVM; `JVM_XMX` defaults to 40G) |
| firtool with the options above (one thread) | 26 min | 71 GB |
| firtool with the fix, threads on (a build with assertions) | 9 min | 39 GB |
| firtool with XiangShan's own options, no debug info | 5 min | 14 GB |
| `make emu EMU_TRACE=fst -j96` (Verilator 5.034, then the C++ compile) | 47 min | 23 GB |
| the emu run of step 3 (5000 cycles, 31 MB FST) | 2 min | 1 GB |

| Output | Stock options | With debug info |
|---|---|---|
| Verilog | 259 MB, 5.2M lines | 764 MB, 7.1M lines |
| HGLDD (`*.dd`) | none | 568 MB on disk |
| `SimTop.fir` | 1.55 GB | 1.55 GB |

What reads it in VS Code:

| Who | What | Time | Memory |
|---|---|---|---|
| the extension | loads the 2258 `.dd` files | 5 s | 1 GB heap |
| `circt-firrtl-lsp-server` | reads `SimTop.fir` (9122 modules) | 29 s | 10 GB |
| `circt-verilog-lsp-server` | first module opened, e.g. `Ifu` (parses the whole `filelist.f`) | 12 s | 6 GB |
| | opening `Rob` instead | 16 s | 13 GB |
| | each further module opened | 10–20 s | +4–5 GB |
| | per-signal requests on an opened module (drivers, uses, signals at a line) | 0.2–1 s | |

With the FIRRTL server and `Rob` open in the Verilog server, the two servers
alone take over 20 GB, and every further module adds 4–5 GB. Plan for
64 GB on the machine that runs them. On a laptop, VS Code's Remote - SSH
can run them on the build machine; that was not tested with Chisdi.

---

## Limits on a design this size

The extension asks the Verilog server about one module file at a time, and
the server compiles each file it is asked about once, keeping the result.
On XiangShan that makes some requests too slow, and the extension gives up
on a request after 30 s:

| Feature | On XiangShan |
|---|---|
| Go to declaration, bundle groups | HGLDD, fast |
| Show driver, Show connections | per-signal server requests, under a second once the module is open |
| Add Signal at Cursor on a declaration | HGLDD, fast |
| Add Signal at Cursor on a connection or expression | FIRRTL server, fast; **set `firrtlPaths`** |
| Add drivers / Add loads | `circt/moduleConnectivity`, which returns the whole module: 0.2 s on `Ifu`, 20–40 s on `Ftq`, 250–300 s on `Rob` (and +20 GB). On the largest modules this times out. |

- **Always set `firrtlPaths` on XiangShan.** When the FIRRTL server has no
  signals for a line, for example a comment line, the extension falls back to
  asking the Verilog server about *every* module file (2258), and the server
  would compile each one: at 10 s and 4–5 GB per module (above), that is
  not practical. Without `firrtlPaths`, every connection line takes that
  path.
- The first request on a module the server hasn't opened yet waits for its
  compilation (10–20 s). The server answers one request at a time, so a
  request queued behind a long one (another compilation, or
  `moduleConnectivity` on a large module) can time out. Retry once the
  server is done; the **Surfer Chisel Debug** output channel shows what it
  is doing.

---

## Troubleshooting

| Symptom | Cause |
|---|---|
| `firtool returned a non-zero exit code`, `ExitCode: 139` after the Verilog was written | The firtool crash above. |
| `cannot open output file '.../build/rtl/....dd'` | `--hgldd-output-dir` is not the directory make runs in (`$NOOP_HOME`). |
| No `.dd` files, Verilog without `// ...scala` comments | `MFC_ARGS` was not passed, or `build/rtl/SimTop.sv` was older output and make didn't rerun: `rm -rf build/rtl` and run again. |
| `nix develop`: hash mismatch for `circt-lsp-servers-linux-x64.tar.gz` | The release archive was rebuilt; update the hash in `flake.nix`. |
| "Surfer: … no reply from circt-verilog-lsp-server" | The server is still compiling the module, or the request is `moduleConnectivity` on a very large module. See [Limits](#limits-on-a-design-this-size). |

// Minimal stdio LSP client for poking circt-verilog-lsp-server by hand.
//
//   node test-e2e/lsp-probe.mjs <server> <filelist.f> <file.sv> <method> <word> [occurrence]
//
// Opens <file.sv>, puts the cursor on the given occurrence (0-based) of
// <word> and sends <method> (e.g. textDocument/references), printing the
// result as file:line:col plus the source line.  With the method
// circt/moduleConnectivity, <word> is the module name and the raw JSON result
// is printed.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const [server, filelist, file, method, word, occ = '0'] = process.argv.slice(2)
const text = fs.readFileSync(file, 'utf8')
const lines = text.split('\n')

// Find the requested occurrence of `word` as a whole identifier.
let pos
let seen = 0
for (let l = 0; l < lines.length && !pos; l++) {
  const re = new RegExp(`(?<![\\w$])${word.replace(/[$]/g, '\\$')}(?![\\w$])`, 'g')
  for (const m of lines[l].matchAll(re)) {
    if (seen++ === Number(occ)) {
      pos = { line: l, character: m.index + 1 }
      break
    }
  }
}
if (!pos) {
  console.error(`no occurrence ${occ} of ${word} in ${file}`)
  process.exit(2)
}

const proc = spawn(server, ['-C', filelist, `--source-location-include-dir=${path.dirname(filelist)}`, '--no-debounce'], {
  // Relative filelist entries are resolved against the working directory.
  cwd: path.dirname(path.resolve(filelist)),
  stdio: ['pipe', 'pipe', 'pipe'],
})
let stderr = ''
proc.stderr.on('data', (d) => (stderr += d))

let buf = Buffer.alloc(0)
const waiters = new Map()
proc.stdout.on('data', (d) => {
  buf = Buffer.concat([buf, d])
  for (;;) {
    const sep = buf.indexOf('\r\n\r\n')
    if (sep < 0) return
    const len = Number(/Content-Length: (\d+)/i.exec(buf.subarray(0, sep).toString())[1])
    if (buf.length < sep + 4 + len) return
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString())
    buf = buf.subarray(sep + 4 + len)
    if (msg.id !== undefined && waiters.has(msg.id)) {
      waiters.get(msg.id)(msg)
      waiters.delete(msg.id)
    } else if (msg.method === 'textDocument/publishDiagnostics') {
      const errs = msg.params.diagnostics.filter((x) => x.severity === 1)
      if (errs.length) console.log(`diagnostics: ${errs.length} error(s), first: ${errs[0].message}`)
    }
  }
})
let nextId = 1
const send = (m, params, notify = false) => {
  const body = JSON.stringify({ jsonrpc: '2.0', ...(notify ? {} : { id: nextId }), method: m, params })
  proc.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  if (notify) return Promise.resolve()
  const id = nextId++
  return new Promise((r, rej) => {
    waiters.set(id, r)
    setTimeout(() => rej(new Error(`${m}: no reply in 30s\n${stderr.slice(-2000)}`)), 30000)
  })
}

const uri = pathToFileURL(path.resolve(file)).href
try {
  const init = await send('initialize', { processId: process.pid, rootUri: null, capabilities: {} })
  console.log('capabilities:', Object.keys(init.result.capabilities).join(', '))
  await send('initialized', {}, true)
  await send('textDocument/didOpen', { textDocument: { uri, languageId: 'verilog', version: 1, text } }, true)
  console.log(`${method} at ${path.basename(file)}:${pos.line + 1}:${pos.character} (${word})`)
  const params =
    method === 'circt/moduleConnectivity'
      ? { textDocument: { uri }, module: word }
      : { textDocument: { uri }, position: pos, context: { includeDeclaration: true } }
  const r = await send(method, params)
  if (method === 'circt/moduleConnectivity') {
    console.log(JSON.stringify(r.error ?? r.result, null, 1))
  } else if (r.error) {
    console.log('error:', JSON.stringify(r.error))
  } else {
    for (const loc of [].concat(r.result ?? [])) {
      const f = loc.uri.startsWith('file:') ? fileURLToPath(loc.uri) : loc.uri
      const src = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n')[loc.range.start.line]?.trim() : ''
      console.log(`  ${path.basename(f)}:${loc.range.start.line + 1}:${loc.range.start.character + 1}  ${src}`)
    }
    if (!r.result || r.result.length === 0) console.log('  (empty)')
  }
  await send('shutdown', null)
} catch (e) {
  console.log('FAIL', e.message)
  process.exitCode = 1
} finally {
  proc.kill()
}

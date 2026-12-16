// Checks the TCP transport against a native Surfer started the way the
// "Open Waveform in Native Surfer" command starts it (`--wcp-initiate`).
//
//   npm run compile
//   node test-e2e/native-tcp.mjs <surfer binary> <wave.fst> <signal>
//
// Needs a display (use `xvfb-run -a` on a headless machine).
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const out = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../out/chisel')
const { TcpWcpListener } = require(path.join(out, 'wcp/tcp.js'))
const { WcpClient } = require(path.join(out, 'wcp/client.js'))

const [surfer, wave, signal] = process.argv.slice(2)
let proc
const fail = (msg) => {
  console.log(`FAIL ${msg}`)
  proc?.kill()
  process.exit(1)
}
const within = (ms, p, what) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout: ${what}`)), ms))])

let onClient
const connected = new Promise((r) => (onClient = r))
const listener = await TcpWcpListener.listen((t) => onClient(t))
proc = spawn(surfer, [wave, '--wcp-initiate', String(listener.port)], { stdio: ['ignore', 'ignore', 'pipe'] })
proc.stderr.on('data', (d) => {
  const s = d.toString()
  if (/error|panic/i.test(s)) process.stderr.write(`[surfer] ${s}`)
})
proc.on('exit', (code) => code !== null && code !== 0 && fail(`surfer exited with ${code}`))

try {
  const transport = await within(30000, connected, 'surfer connecting back')
  console.log(`ok   connected on port ${listener.port}`)
  const client = new WcpClient(transport, { events: ['waveforms_loaded', 'goto_declaration'], log: console.log })
  let loadedResolve
  const loaded = new Promise((r) => (loadedResolve = r))
  client.onEvent((e) => e.event === 'waveforms_loaded' && loadedResolve(e))
  const g = await within(10000, client.greet(), 'greeting')
  console.log(`ok   greeting v${g.version}, ${g.commands.length} commands`)
  // The file named on the command line may finish loading before the
  // greeting, in which case no waveforms_loaded event is sent; poll instead.
  const ids = await within(30000, (async () => {
    for (;;) {
      const r = await client.send({ command: 'add_items', items: [signal] }).catch(() => ({ ids: [] }))
      if (r.ids.length > 0) return r.ids
      await new Promise((res) => setTimeout(res, 300))
    }
  })(), 'add_items')
  console.log('ok   add_items', JSON.stringify(ids))
  const info = await client.send({ command: 'get_item_info', ids })
  console.log('ok   get_item_info', JSON.stringify(info.results))
  // Fork extensions, when this Surfer has them.
  if (g.commands.includes('add_group')) {
    const grp = await client.send({ command: 'add_group', name: 'group', items: ids })
    console.log('ok   add_group', JSON.stringify(grp))
  }
  if (g.commands.includes('set_variable_groups')) {
    const scope = signal.split('.').slice(0, -1).join('.')
    const groups = [{ name: 'group', variables: [signal.split('.').pop()], groups: [] }]
    const r = await client.send({ command: 'set_variable_groups', scope, groups })
    console.log('ok   set_variable_groups', JSON.stringify(r))
  }
  void loaded
  client.dispose()
  console.log('PASS')
} catch (e) {
  fail(e.message)
} finally {
  proc.kill()
  await listener.close()
}

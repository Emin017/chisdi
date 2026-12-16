// Drives Surfer's web build (vscode feature) in headless Chromium with the
// extension's WCP bridge script injected, standing in for the VS Code host.
// Unlike the VS Code suite, it can click Surfer's own context menu, so it
// covers the "Go to declaration" -> goto_declaration event path.
//
// Not wired into npm: it needs puppeteer-core, which is not a dependency.
//   npm install --no-save puppeteer-core
//   npm run compile
//   node test-e2e/bridge-chromium.mjs <surfer/dist> <wave.fst> out <chromium> <signal> [shot.png]
// Optional ACTIONS="rclick:x,y;click:x,y;wait:ms;shot:file" drives the UI,
// e.g. ACTIONS="wait:800;rclick:360,87;wait:500;click:418,219;wait:800"
// right-clicks the first added item and picks "Go to declaration".
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const [dist, wave, outDir, chromium, signal, shot] = process.argv.slice(2)
const require = createRequire(path.join(process.cwd(), 'x.js'))
const puppeteer = require('puppeteer-core')
const { wcpBridgeScript, BridgeCommand } = require(path.join(outDir, 'chisel/bridgeScript.js'))
const { WcpClient } = require(path.join(outDir, 'chisel/wcp/client.js'))
const { CallbackTransport } = require(path.join(outDir, 'chisel/wcp/transport.js'))

const fakeHost = `window.__surfer_host_api = { postMessage: (m) => window.__toHost(m) };`
const html = fs
  .readFileSync(path.join(dist, 'index.html'), 'utf8')
  .replace('/*SURFER_SETUP_HOOKS*/', fakeHost + wcpBridgeScript('/surfer.js'))
const types = { '.js': 'text/javascript', '.wasm': 'application/wasm', '.html': 'text/html', '.json': 'application/json' }
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0]
  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.end(html)
  }
  const file = url === '/wave.fst' ? wave : path.join(dist, url)
  if (!fs.existsSync(file)) {
    res.writeHead(404)
    return res.end()
  }
  res.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream' })
  fs.createReadStream(file).pipe(res)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`

const browser = await puppeteer.launch({
  executablePath: chromium,
  headless: true,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--window-size=1400,800'],
  defaultViewport: { width: 1400, height: 800 },
})
const page = await browser.newPage()
page.on('console', (m) => {
  const t = m.text()
  if (/error|panic|chisel/i.test(t)) console.log('[page]', t.slice(0, 300))
})
page.on('pageerror', (e) => console.log('[pageerror]', e.message))

let transport
const ready = new Promise((resolve) => {
  page.exposeFunction('__toHost', (m) => {
    if (m.command === BridgeCommand.Ready) resolve()
    else if (m.command === BridgeCommand.FromSurfer) transport?.deliver(m.message)
    else if (m.command !== 'loaded') console.log('[host] got', JSON.stringify(m).slice(0, 200))
  })
})
await page.goto(base + '/#dev')
const step = async (name, p) => {
  const t0 = Date.now()
  try {
    const v = await Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 20000))])
    console.log(`ok   ${name} (${Date.now() - t0} ms)`, v === undefined ? '' : JSON.stringify(v).slice(0, 300))
    return v
  } catch (e) {
    console.log(`FAIL ${name}: ${e.message}`)
    await browser.close()
    server.close()
    process.exit(1)
  }
}
await step('bridge ready (start_wcp)', ready)
transport = new CallbackTransport((json) =>
  page.evaluate((cmd, msg) => window.postMessage({ command: cmd, message: msg }, '*'), BridgeCommand.ToSurfer, json)
)
const client = new WcpClient(transport, { events: ['waveforms_loaded', 'goto_declaration'], log: console.log })
const events = []
let loadedResolve
const loaded = new Promise((r) => (loadedResolve = r))
client.onEvent((e) => {
  events.push(e)
  if (e.event === 'waveforms_loaded') loadedResolve(e)
})
await step('greeting', client.greet().then((g) => ({ version: g.version, n: g.commands.length })))
await page.evaluate((u) => window.postMessage({ command: 'LoadUrl', url: u }, '*'), base + '/wave.fst')
await step('waveforms_loaded event', loaded)
const added = await step('add_items', client.send({ command: 'add_items', items: [signal] }))
await step('get_item_info', client.send({ command: 'get_item_info', ids: added.ids }))
await step('focus_item', client.send({ command: 'focus_item', id: added.ids[0] }))
// Optional UI actions from ACTIONS env: "rclick:x,y;click:x,y;wait:ms;shot:file"
for (const a of (process.env.ACTIONS ?? "").split(";").filter(Boolean)) {
  const [kind, arg] = a.split(":")
  if (kind === "wait") await new Promise((r) => setTimeout(r, Number(arg)))
  else if (kind === "shot") { await page.screenshot({ path: arg }); console.log("screenshot", arg) }
  else {
    const [x, y] = arg.split(",").map(Number)
    await page.mouse.click(x, y, { button: kind === "rclick" ? "right" : "left" })
    await new Promise((r) => setTimeout(r, 300))
  }
}
await new Promise((r) => setTimeout(r, 500))
await step('unknown signal still answered', client.send({ command: 'add_items', items: ['TOP.nope.x'] }))
if (shot) {
  await new Promise((r) => setTimeout(r, 1000))
  await page.screenshot({ path: shot })
  console.log('screenshot', shot)
}
console.log('events', JSON.stringify(events))
await browser.close()
server.close()

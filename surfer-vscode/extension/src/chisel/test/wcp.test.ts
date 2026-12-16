import { test, describe } from 'node:test'
import * as assert from 'node:assert/strict'
import * as net from 'net'
import { WcpClient, WcpCommandError } from '../wcp/client'
import { CallbackTransport } from '../wcp/transport'
import { TcpTransport, TcpWcpListener } from '../wcp/tcp'
import { WcpEvent } from '../wcp/protocol'

/** A transport pair whose far end is driven by the test, standing in for
 *  Surfer.  Messages the client sends are collected in `sent`. */
function fakeSurfer() {
  const sent: any[] = [] // eslint-disable-line @typescript-eslint/no-explicit-any
  const transport = new CallbackTransport((json) => sent.push(JSON.parse(json)))
  const reply = (msg: object) => transport.deliver(JSON.stringify(msg))
  return { transport, sent, reply }
}

describe('WcpClient', () => {
  test('greets with version 0 and the advertised events', async () => {
    const s = fakeSurfer()
    const client = new WcpClient(s.transport, { events: ['waveforms_loaded', 'goto_declaration'] })
    const greeting = client.greet()
    assert.deepEqual(s.sent, [{ type: 'greeting', version: '0', commands: ['waveforms_loaded', 'goto_declaration'] }])
    s.reply({ type: 'greeting', version: '0', commands: ['add_items', 'set_cursor'] })
    assert.deepEqual((await greeting).commands, ['add_items', 'set_cursor'])
    assert.deepEqual(client.serverCommands, ['add_items', 'set_cursor'])
  })

  test('sends commands in the internally tagged form Surfer expects', async () => {
    const s = fakeSurfer()
    const client = new WcpClient(s.transport, { events: [] })
    const r = client.send({ command: 'add_items', items: ['TOP.a', 'TOP.b'] })
    assert.deepEqual(s.sent, [{ type: 'command', command: 'add_items', items: ['TOP.a', 'TOP.b'] }])
    s.reply({ type: 'response', command: 'add_items', ids: [3, 4] })
    assert.deepEqual((await r).ids, [3, 4])
  })

  test('matches replies to commands in order, errors included', async () => {
    const s = fakeSurfer()
    const client = new WcpClient(s.transport, { events: [] })
    const a = client.send({ command: 'focus_item', id: 9 })
    const b = client.send({ command: 'set_cursor', timestamp: 10 })
    // Surfer reports focus_item failures under the name "remove_items".
    s.reply({ type: 'error', error: 'remove_items', arguments: [], message: 'No waveform loaded' })
    s.reply({ type: 'response', command: 'ack' })
    await assert.rejects(a, (e: unknown) => e instanceof WcpCommandError && e.command === 'focus_item')
    assert.equal((await b).command, 'ack')
  })

  test('events do not consume pending replies', async () => {
    const s = fakeSurfer()
    const client = new WcpClient(s.transport, { events: ['goto_declaration'] })
    const events: WcpEvent[] = []
    client.onEvent((e) => events.push(e))
    const r = client.send({ command: 'reload' })
    s.reply({ type: 'event', event: 'goto_declaration', variable: 'TOP.tb.dut.w' })
    s.reply({ type: 'response', command: 'ack' })
    assert.equal((await r).command, 'ack')
    assert.deepEqual(events, [{ type: 'event', event: 'goto_declaration', variable: 'TOP.tb.dut.w' }])
  })

  test('a timed-out command still absorbs its late reply', async () => {
    const s = fakeSurfer()
    const client = new WcpClient(s.transport, { events: [], timeoutMs: 10 })
    const slow = client.send({ command: 'reload' })
    await assert.rejects(slow, /no reply within/)
    const next = client.send({ command: 'clear' })
    s.reply({ type: 'response', command: 'ack' }) // late reply to reload
    s.reply({ type: 'response', command: 'add_items', ids: [] }) // reply to clear
    assert.equal((await next).command, 'add_items')
  })

  test('closing rejects pending and later commands', async () => {
    const s = fakeSurfer()
    const client = new WcpClient(s.transport, { events: [] })
    const r = client.send({ command: 'reload' })
    s.transport.close()
    await assert.rejects(r, /closed/)
    await assert.rejects(client.send({ command: 'clear' }), /closed/)
    assert.equal(client.isClosed, true)
  })

  test('ignores malformed and unknown messages', async () => {
    const s = fakeSurfer()
    const logs: string[] = []
    const client = new WcpClient(s.transport, { events: [], log: (m) => logs.push(m) })
    const r = client.send({ command: 'reload' })
    s.transport.deliver('{not json')
    s.transport.deliver('{"type":"mystery"}')
    s.reply({ type: 'response', command: 'ack' })
    assert.equal((await r).command, 'ack')
    assert.equal(logs.length, 2)
  })
})

describe('TCP transport', () => {
  test('frames messages with NUL bytes in both directions, across chunk boundaries', async () => {
    let serverSide: TcpTransport | undefined
    const connected = new Promise<void>((resolve) => {
      void TcpWcpListener.listen((t) => {
        serverSide = t
        resolve()
      }).then((l) => {
        listener = l
        // Plays Surfer started with --wcp-initiate: it connects to us.
        surfer = net.connect(l.port, '127.0.0.1')
      })
    })
    let listener: TcpWcpListener | undefined
    let surfer: net.Socket | undefined
    await connected
    const client = new WcpClient(serverSide!, { events: ['goto_declaration'] })

    const fromClient: Buffer[] = []
    surfer!.on('data', (d) => fromClient.push(d))
    const events: WcpEvent[] = []
    client.onEvent((e) => events.push(e))

    const greeting = client.greet()
    const reply = Buffer.from(
      JSON.stringify({ type: 'greeting', version: '0', commands: ['add_items'] }) +
        '\0' +
        JSON.stringify({ type: 'event', event: 'goto_declaration', variable: 'TOP.x' }) +
        '\0'
    )
    // Split mid-message to exercise reassembly.
    surfer!.write(reply.subarray(0, 17))
    await new Promise((r) => setTimeout(r, 20))
    surfer!.write(reply.subarray(17))

    assert.deepEqual((await greeting).commands, ['add_items'])
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(events, [{ type: 'event', event: 'goto_declaration', variable: 'TOP.x' }])

    const sent = Buffer.concat(fromClient).toString('utf8')
    assert.equal(sent, JSON.stringify({ type: 'greeting', version: '0', commands: ['goto_declaration'] }) + '\0')

    const closed = new Promise<void>((r) => serverSide!.onClose(r))
    surfer!.destroy()
    await closed
    assert.equal(client.isClosed, true)
    await listener!.close()
  })
})

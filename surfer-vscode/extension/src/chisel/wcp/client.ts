import { WCP_VERSION, WcpCommand, WcpEvent, WcpEventName, WcpGreeting, WcpResponse, isServerMessage } from './protocol'
import { WcpTransport } from './transport'

export class WcpCommandError extends Error {
  constructor(
    readonly command: string,
    readonly error: string,
    message: string
  ) {
    super(`${command}: ${message}`)
  }
}

interface Pending {
  command: string
  resolve: (r: WcpResponse) => void
  reject: (e: Error) => void
  timer?: ReturnType<typeof setTimeout>
  /** Set once the caller has been answered by a timeout or close; the entry
   *  stays queued so the late reply is still matched to it and dropped. */
  settled: boolean
}

export interface WcpClientOptions {
  /** Events to advertise in the greeting. */
  events: WcpEventName[]
  /** Per-command timeout in milliseconds (0 disables). */
  timeoutMs?: number
  log?: (msg: string) => void
}

/** WCP client side.  In WCP the waveform viewer is the server; this client
 *  greets it, sends commands and receives events.
 *
 *  Surfer answers every command with exactly one `response` or `error`, in
 *  order, and its error names do not always match the command, so replies are
 *  matched to commands first-in first-out. */
export class WcpClient {
  private pending: Pending[] = []
  private eventHandlers: ((e: WcpEvent) => void)[] = []
  private greetingWaiters: ((g: WcpGreeting) => void)[] = []
  private serverGreeting?: WcpGreeting
  private closed = false

  constructor(
    private readonly transport: WcpTransport,
    private readonly options: WcpClientOptions
  ) {
    transport.onMessage((json) => this.onMessage(json))
    transport.onClose(() => this.onClose())
  }

  /** Commands the server listed in its greeting, once greeted. */
  get serverCommands(): string[] | undefined {
    return this.serverGreeting?.commands
  }

  get isClosed(): boolean {
    return this.closed
  }

  /** Sends our greeting and resolves with the server's. */
  greet(): Promise<WcpGreeting> {
    const reply = new Promise<WcpGreeting>((resolve) => this.greetingWaiters.push(resolve))
    this.transport.send(JSON.stringify({ type: 'greeting', version: WCP_VERSION, commands: this.options.events }))
    return reply
  }

  onEvent(handler: (e: WcpEvent) => void): void {
    this.eventHandlers.push(handler)
  }

  send(cmd: WcpCommand): Promise<WcpResponse> {
    if (this.closed) {
      return Promise.reject(new Error(`WCP connection closed; cannot send ${cmd.command}`))
    }
    return new Promise<WcpResponse>((resolve, reject) => {
      const entry: Pending = { command: cmd.command, resolve, reject, settled: false }
      const timeout = this.options.timeoutMs ?? 10000
      if (timeout > 0) {
        entry.timer = setTimeout(() => {
          entry.settled = true
          reject(new Error(`WCP ${cmd.command}: no reply within ${timeout} ms`))
        }, timeout)
      }
      this.pending.push(entry)
      this.transport.send(JSON.stringify({ type: 'command', ...cmd }))
    })
  }

  dispose(): void {
    this.transport.dispose()
    this.onClose()
  }

  private onMessage(json: string) {
    let msg: unknown
    try {
      msg = JSON.parse(json)
    } catch {
      this.options.log?.(`WCP: ignoring malformed message: ${json.slice(0, 200)}`)
      return
    }
    if (!isServerMessage(msg)) {
      this.options.log?.(`WCP: ignoring unknown message: ${json.slice(0, 200)}`)
      return
    }
    switch (msg.type) {
      case 'greeting': {
        this.serverGreeting = msg
        const waiters = this.greetingWaiters
        this.greetingWaiters = []
        waiters.forEach((w) => w(msg))
        break
      }
      case 'event':
        this.eventHandlers.forEach((h) => h(msg))
        break
      case 'response':
      case 'error': {
        const entry = this.pending.shift()
        if (!entry) {
          this.options.log?.(`WCP: unsolicited ${msg.type}: ${json.slice(0, 200)}`)
          return
        }
        clearTimeout(entry.timer)
        if (entry.settled) {
          return
        }
        entry.settled = true
        if (msg.type === 'response') {
          entry.resolve(msg)
        } else {
          entry.reject(new WcpCommandError(entry.command, msg.error, msg.message))
        }
        break
      }
    }
  }

  private onClose() {
    if (this.closed) {
      return
    }
    this.closed = true
    for (const p of this.pending) {
      clearTimeout(p.timer)
      if (!p.settled) {
        p.settled = true
        p.reject(new Error(`WCP connection closed before ${p.command} was answered`))
      }
    }
    this.pending = []
  }
}

import * as net from 'net'
import { WcpTransport } from './transport'

/** WCP over TCP: each message is a JSON document followed by a NUL byte, as
 *  implemented in surfer/libsurfer/src/wcp/wcp_server.rs. */
export class TcpTransport implements WcpTransport {
  private buffer = Buffer.alloc(0)
  private messageHandlers: ((json: string) => void)[] = []
  private closeHandlers: (() => void)[] = []
  private closed = false

  constructor(private readonly socket: net.Socket) {
    socket.on('data', (chunk) => this.onData(chunk))
    socket.on('close', () => this.markClosed())
    socket.on('error', () => this.markClosed())
  }

  send(json: string): void {
    if (!this.closed) {
      this.socket.write(Buffer.concat([Buffer.from(json, 'utf8'), Buffer.from([0])]))
    }
  }

  onMessage(handler: (json: string) => void): void {
    this.messageHandlers.push(handler)
  }

  onClose(handler: () => void): void {
    this.closeHandlers.push(handler)
  }

  dispose(): void {
    this.socket.destroy()
    this.markClosed()
  }

  private onData(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    let nul: number
    while ((nul = this.buffer.indexOf(0)) >= 0) {
      const frame = this.buffer.subarray(0, nul).toString('utf8')
      this.buffer = this.buffer.subarray(nul + 1)
      if (frame.length > 0) {
        this.messageHandlers.forEach((h) => h(frame))
      }
    }
  }

  private markClosed() {
    if (!this.closed) {
      this.closed = true
      this.closeHandlers.forEach((h) => h())
    }
  }
}

/** Listens for Surfer started with `--wcp-initiate <port>` to connect back. */
export class TcpWcpListener {
  private constructor(
    private readonly server: net.Server,
    readonly port: number
  ) {}

  /** Binds to `host:port`; port 0 picks a free port. */
  static async listen(onConnection: (t: TcpTransport) => void, port = 0, host = '127.0.0.1'): Promise<TcpWcpListener> {
    const server = net.createServer((socket) => onConnection(new TcpTransport(socket)))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => {
        server.off('error', reject)
        resolve()
      })
    })
    return new TcpWcpListener(server, (server.address() as net.AddressInfo).port)
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()))
  }
}

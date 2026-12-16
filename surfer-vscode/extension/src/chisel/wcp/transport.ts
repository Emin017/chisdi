/** A bidirectional channel carrying WCP messages as JSON strings, one message
 *  per call.  Framing (e.g. NUL bytes on TCP) is the transport's business. */
export interface WcpTransport {
  send(json: string): void
  onMessage(handler: (json: string) => void): void
  onClose(handler: () => void): void
  dispose(): void
}

/** Transport over an arbitrary message-passing channel, such as a VS Code
 *  webview's `postMessage`.  The owner calls `deliver` for each incoming
 *  message and `close` when the channel goes away. */
export class CallbackTransport implements WcpTransport {
  private messageHandlers: ((json: string) => void)[] = []
  private closeHandlers: (() => void)[] = []
  private closed = false

  constructor(private readonly post: (json: string) => void) {}

  send(json: string): void {
    if (!this.closed) {
      this.post(json)
    }
  }

  onMessage(handler: (json: string) => void): void {
    this.messageHandlers.push(handler)
  }

  onClose(handler: () => void): void {
    this.closeHandlers.push(handler)
  }

  deliver(json: string): void {
    if (!this.closed) {
      this.messageHandlers.forEach((h) => h(json))
    }
  }

  close(): void {
    if (!this.closed) {
      this.closed = true
      this.closeHandlers.forEach((h) => h())
    }
  }

  dispose(): void {
    this.close()
  }
}

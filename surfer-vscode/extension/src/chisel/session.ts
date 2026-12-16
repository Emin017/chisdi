import * as vscode from 'vscode'
import { WcpClient } from './wcp/client'
import { WcpEvent, WcpEventName, WcpItemInfo, WcpValueAt, WcpVariableGroup } from './wcp/protocol'
import { WcpTransport } from './wcp/transport'
import { GroupInfo } from './grouping'

/** Events this extension handles; Surfer shows the matching context-menu
 *  entries only for advertised events. */
const GREETING_TIMEOUT_MS = 15000

export const HANDLED_EVENTS: WcpEventName[] = [
  'waveforms_loaded',
  'goto_declaration',
  'add_drivers',
  'add_loads',
  'goto_group_declaration',
  'show_connections',
  'scope_selected',
  'add_variable_group',
  'show_driver',
]

export interface SessionHost {
  log(msg: string): void
  onEvent(session: WaveSession, e: WcpEvent): void
  onClosed(session: WaveSession): void
}

/** One live WCP connection to a Surfer instance, embedded or native. */
export class WaveSession implements vscode.Disposable {
  readonly client: WcpClient
  /** Waveform scopes that correspond to the design's root module, learned
   *  from resolved signals when not configured. */
  learnedRootScope?: string[]
  /** Groups this extension created, by item id, for their context menu. */
  readonly groups = new Map<number, GroupInfo>()
  /** Items (signals and groups) already placed in one of those groups. */
  readonly grouped = new Set<number>()
  /** Scopes whose variable list shows bundle groups. */
  readonly groupScopes = new Set<string>()
  private ready: Promise<void>

  constructor(
    readonly label: string,
    transport: WcpTransport,
    private readonly host: SessionHost
  ) {
    this.client = new WcpClient(transport, { events: HANDLED_EVENTS, log: (m) => host.log(`[${label}] ${m}`) })
    this.client.onEvent((e) => host.onEvent(this, e))
    transport.onClose(() => host.onClosed(this))
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Surfer did not answer the WCP greeting')), GREETING_TIMEOUT_MS)
    })
    this.ready = Promise.race([this.client.greet(), timeout]).then(
      (g) => {
        clearTimeout(timer)
        host.log(`[${label}] WCP greeting from Surfer, version ${g.version}, commands: ${g.commands.join(', ')}`)
      },
      (e) => {
        host.log(`[${label}] ${e.message}`)
        throw e
      }
    )
    // Keep a failed greeting from surfacing as an unhandled rejection; callers
    // still see it through `ready`.
    this.ready.catch(() => undefined)
  }

  get isClosed(): boolean {
    return this.client.isClosed
  }

  /** Adds variables (or scopes) by full waveform path; returns item ids. */
  async addItems(items: string[], recursive = false): Promise<number[]> {
    await this.ready
    const r = await this.client.send({ command: 'add_items', items, recursive })
    return Array.isArray(r.ids) ? (r.ids as number[]) : []
  }

  /** Adds all variables of a scope (non-recursively); returns item ids. */
  async addScope(scope: string): Promise<number[]> {
    await this.ready
    const r = await this.client.send({ command: 'add_scope', scope, recursive: false })
    return Array.isArray(r.ids) ? (r.ids as number[]) : []
  }

  /** Whether Surfer supports `add_group` (the fork's WCP extension). */
  async canGroup(): Promise<boolean> {
    await this.ready
    return this.client.serverCommands?.includes('add_group') ?? false
  }

  /** Whether Surfer can show groups in its variable list. */
  async canGroupVariables(): Promise<boolean> {
    await this.ready
    return this.client.serverCommands?.includes('set_variable_groups') ?? false
  }

  /** Whether Surfer can report values at a time (`get_values`). */
  async canGetValues(): Promise<boolean> {
    await this.ready
    return this.client.serverCommands?.includes('get_values') ?? false
  }

  /** Values of variables (full waveform paths) at `time`; null for
   *  variables the waveform lacks. */
  async getValues(variables: string[], time: bigint): Promise<(WcpValueAt | null)[]> {
    await this.ready
    if (variables.length === 0) {
      return []
    }
    const r = await this.client.send({ command: 'get_values', variables, timestamp: Number(time) })
    return Array.isArray(r.values) ? (r.values as (WcpValueAt | null)[]) : variables.map(() => null)
  }

  /** Shows the variables of `scope` as these groups in the variable list. */
  async setVariableGroups(scope: string, groups: WcpVariableGroup[]): Promise<void> {
    await this.ready
    await this.client.send({ command: 'set_variable_groups', scope, groups })
    if (groups.length > 0) {
      this.groupScopes.add(scope)
    } else {
      this.groupScopes.delete(scope)
    }
  }

  /** Puts items (signals or groups) into a new group; returns its id. */
  async addGroup(name: string, items: number[]): Promise<number> {
    await this.ready
    const r = await this.client.send({ command: 'add_group', name, items })
    return r.id as number
  }

  async itemInfo(ids?: number[]): Promise<WcpItemInfo[]> {
    await this.ready
    const all = ids ?? ((await this.client.send({ command: 'get_item_list' })).ids as number[])
    if (all.length === 0) {
      return []
    }
    return (await this.client.send({ command: 'get_item_info', ids: all })).results as WcpItemInfo[]
  }

  async focusItem(id: number): Promise<void> {
    await this.ready
    await this.client.send({ command: 'focus_item', id })
  }

  dispose(): void {
    this.client.dispose()
  }
}

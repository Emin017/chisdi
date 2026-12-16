// Waveform Control Protocol (WCP) message shapes, mirroring
// surfer/surfer-wcp/src/proto.rs.  Only the parts this extension uses are
// typed precisely.

export const WCP_VERSION = '0'

/** Events this client can tell Surfer it understands.  Surfer only shows the
 *  matching context-menu entries for events advertised in the greeting. */
export type WcpEventName =
  | 'waveforms_loaded'
  | 'goto_declaration'
  | 'add_drivers'
  | 'add_loads'
  // Extensions in the Surfer fork (surfer-wcp/src/proto.rs):
  | 'goto_group_declaration'
  | 'show_connections'
  | 'scope_selected'
  | 'add_variable_group'
  | 'show_driver'

export type WcpEvent =
  | { type: 'event'; event: 'waveforms_loaded'; source: string }
  | { type: 'event'; event: 'goto_declaration'; variable: string }
  | { type: 'event'; event: 'add_drivers'; variable: string }
  | { type: 'event'; event: 'add_loads'; variable: string }
  | { type: 'event'; event: 'goto_group_declaration'; id: number; name: string }
  | { type: 'event'; event: 'show_connections'; id: number; variable?: string }
  /** A scope became active and Surfer has no variable groups for it. */
  | { type: 'event'; event: 'scope_selected'; scope: string }
  /** A group in the variable list was clicked. */
  | { type: 'event'; event: 'add_variable_group'; scope: string; group: string }
  /** "Show driver" on a variable; `timestamp` is the cursor time. */
  | { type: 'event'; event: 'show_driver'; variable: string; timestamp: number }

export interface WcpGreeting {
  type: 'greeting'
  version: string
  commands: string[]
}

export interface WcpResponse {
  type: 'response'
  command: string
  [key: string]: unknown
}

export interface WcpError {
  type: 'error'
  error: string
  arguments: string[]
  message: string
}

/** Server-to-client message. */
export type WcpServerMessage = WcpGreeting | WcpResponse | WcpError | WcpEvent

/** Client-to-server commands. */
export type WcpCommand =
  | { command: 'add_items'; items: string[]; recursive?: boolean }
  | { command: 'add_variables'; variables: string[] }
  | { command: 'add_scope'; scope: string; recursive?: boolean }
  | { command: 'set_cursor'; timestamp: number | string }
  | { command: 'set_viewport_to'; timestamp: number | string }
  | { command: 'focus_item'; id: number }
  | { command: 'set_item_color'; id: number; color: string }
  | { command: 'remove_items'; ids: number[] }
  /** Fork extension: group items, nesting groups; replies with the group id. */
  | { command: 'add_group'; name: string; items: number[] }
  /** Fork extension: show a scope's variables as groups in the variable list. */
  | { command: 'set_variable_groups'; scope: string; groups: WcpVariableGroup[] }
  | { command: 'get_item_list' }
  /** Fork extension: values at a time, without adding the variables. */
  | { command: 'get_values'; variables: string[]; timestamp: number | string }
  | { command: 'get_item_info'; ids: number[] }
  | { command: 'reload' }
  | { command: 'load'; source: string }
  | { command: 'clear' }
  | { command: 'zoom_to_fit'; viewport_idx: number }

/** One entry of a `get_values` reply: bits (most significant first) and the
 *  time the variable took that value; `since` is absent, and `value` empty,
 *  when it has no value yet. */
export interface WcpValueAt {
  value: string
  since?: number
}

/** One entry of a `get_item_info` reply; `path` is a fork extension. */
export interface WcpItemInfo {
  name: string
  type: string
  id: number
  path?: string
}

export function isServerMessage(x: unknown): x is WcpServerMessage {
  const t = (x as { type?: unknown })?.type
  return t === 'greeting' || t === 'response' || t === 'error' || t === 'event'
}

/** A group of variables of one scope in Surfer's variable list. */
export interface WcpVariableGroup {
  name: string
  /** Variable names within the scope; unknown names are ignored. */
  variables: string[]
  groups: WcpVariableGroup[]
}

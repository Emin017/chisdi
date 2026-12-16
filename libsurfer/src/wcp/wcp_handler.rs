use crate::{
    SystemState, WcpClientCapabilities,
    displayed_item::{DisplayedItem, DisplayedItemRef},
    message::{Message, MessageTarget},
    wave_container::{ScopeRefExt, VariableRef, VariableRefExt},
    wave_data::WaveData,
    wave_source::{LoadOptions, WaveSource, string_to_wavesource},
};

use futures::executor::block_on;
use itertools::Itertools;
use std::sync::atomic::Ordering;
use surfer_translation_types::ScopeRef;
use tracing::{trace, warn};

use num::ToPrimitive;
use surfer_translation_types::VariableValue;
use surfer_wcp::{
    ItemInfo, MarkerInfo, VariableValueAt, WcpCSMessage, WcpCommand, WcpResponse, WcpSCMessage,
};

use super::PendingValues;

/// How long a `get_values` command waits for its variables to load before
/// answering without them.
const VALUES_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

impl SystemState {
    pub fn handle_wcp_commands(&mut self) {
        let Some(receiver) = &mut self.channels.wcp_c2s_receiver else {
            return;
        };

        loop {
            match receiver.try_recv() {
                Ok(command) => {
                    self.wcp_held_messages.push_back(command);
                }
                Err(tokio::sync::mpsc::error::TryRecvError::Empty) => break,
                Err(tokio::sync::mpsc::error::TryRecvError::Disconnected) => {
                    trace!("WCP Command sender disconnected");
                    break;
                }
            }
        }
        // A `get_values` waiting for its variables holds back later messages.
        self.answer_pending_values();
        while self.wcp_pending_values.is_none() {
            let Some(message) = self.wcp_held_messages.pop_front() else {
                break;
            };
            self.handle_wcp_cs_message(&message);
        }
    }

    /// Answers the pending `get_values` command once all its variables are
    /// loaded (or after `VALUES_TIMEOUT`).
    fn answer_pending_values(&mut self) {
        let Some(pending) = &self.wcp_pending_values else {
            return;
        };
        let timed_out = pending.since.elapsed() > VALUES_TIMEOUT;
        let Some(container) = self.user.waves.as_ref().and_then(|w| w.inner.as_waves()) else {
            self.wcp_pending_values = None;
            self.send_error("get_values", vec![], "No waveform loaded");
            return;
        };
        // Times before the start have no values.
        let time = pending.timestamp.to_biguint();
        let mut values = Vec::with_capacity(pending.variables.len());
        for variable in &pending.variables {
            let result = time.as_ref().map(|t| container.query_variable(variable, t));
            values.push(match result {
                // Not loaded yet.
                Some(Ok(None)) if !timed_out => return,
                Some(Ok(Some(query))) => Some(match query.current {
                    Some((since, value)) => {
                        let width = container
                            .variable_meta(variable)
                            .ok()
                            .and_then(|meta| meta.num_bits);
                        VariableValueAt {
                            value: value_bits(&value, width),
                            since: since.to_u64(),
                        }
                    }
                    None => VariableValueAt {
                        value: String::new(),
                        since: None,
                    },
                }),
                // Unknown variables, times before the start, timeouts.
                _ => None,
            });
        }
        self.wcp_pending_values = None;
        self.send_response(WcpResponse::get_values { values });
    }

    fn handle_wcp_cs_message(&mut self, message: &WcpCSMessage) {
        if !self.wcp_greeted_signal.load(Ordering::Relaxed) {
            if let WcpCSMessage::greeting { .. } = message {
            } else {
                self.send_error("WCP server has not received greeting messages", vec![], "");
                return;
            }
        }
        match message {
            WcpCSMessage::command(command) => {
                match command {
                    WcpCommand::get_item_list => {
                        if let Some(waves) = &self.user.waves {
                            let ids: Vec<surfer_wcp::DisplayedItemRef> = self
                                .get_displayed_items(waves)
                                .iter()
                                .map(std::convert::Into::into)
                                .collect_vec();
                            self.send_response(WcpResponse::get_item_list { ids });
                        } else {
                            self.send_error("No waveform loaded", vec![], "No waveform loaded");
                        }
                    }
                    WcpCommand::get_item_info { ids } => {
                        let Some(waves) = &self.user.waves else {
                            self.send_error("remove_items", vec![], "No waveform loaded");
                            return;
                        };
                        let mut items: Vec<ItemInfo> = Vec::new();
                        for id in ids {
                            if let Some(item) = waves.displayed_items.get(&id.into()) {
                                let (name, item_type) = match item {
                                    DisplayedItem::Variable(var) => {
                                        (var.displayed_name(), "Variable".to_string())
                                    }
                                    DisplayedItem::Divider(item) => (
                                        item.name.clone().unwrap_or("Name not found!".to_string()),
                                        "Divider".to_string(),
                                    ),
                                    DisplayedItem::Marker(item) => (
                                        item.name.clone().unwrap_or("Name not found!".to_string()),
                                        "Marker".to_string(),
                                    ),
                                    DisplayedItem::TimeLine(item) => (
                                        item.name.clone().unwrap_or("Name not found!".to_string()),
                                        "TimeLine".to_string(),
                                    ),
                                    DisplayedItem::Placeholder(item) => {
                                        (item.displayed_name(), "Placeholder".to_string())
                                    }
                                    DisplayedItem::Stream(item) => (
                                        item.manual_name
                                            .clone()
                                            .unwrap_or(item.display_name.clone()),
                                        "Stream".to_string(),
                                    ),
                                    DisplayedItem::Group(item) => {
                                        (item.name.clone(), "Group".to_string())
                                    }
                                };
                                let path = match item {
                                    DisplayedItem::Variable(var) => {
                                        Some(var.variable_ref.full_path_string_no_index())
                                    }
                                    _ => None,
                                };
                                items.push(ItemInfo {
                                    name,
                                    t: item_type,
                                    id: *id,
                                    path,
                                });
                            } else {
                                self.send_error(
                                    "get_item_info",
                                    vec![],
                                    &format!("No item with id {id:?}"),
                                );
                                return;
                            }
                        }
                        self.send_response(WcpResponse::get_item_info { results: items });
                    }
                    WcpCommand::add_variables { variables } => {
                        if self.user.waves.is_some() {
                            self.save_current_canvas(format!("Add {} variables", variables.len()));
                        }
                        if let Some(waves) = self.user.waves.as_mut() {
                            let variable_refs = variables
                                .iter()
                                .map(|n| VariableRef::from_hierarchy_string(n))
                                .collect_vec();
                            let (cmd, ids) = waves.add_variables(
                                &self.translators,
                                variable_refs,
                                None,
                                true,
                                false,
                                None,
                            );
                            if let Some(cmd) = cmd {
                                self.load_variables(cmd);
                            }
                            self.send_response(WcpResponse::add_variables {
                                ids: ids.into_iter().map(std::convert::Into::into).collect_vec(),
                            });
                            self.invalidate_draw_commands();
                        } else {
                            self.send_error(
                                "add_variables",
                                vec![],
                                "Can't add signals. No waveform loaded",
                            );
                        }
                    }
                    WcpCommand::add_scope { scope, recursive } => {
                        if self.user.waves.is_some() {
                            self.save_current_canvas(format!("Add scope {scope}"));
                        }
                        let scope = ScopeRef::from_hierarchy_string(scope);
                        let variables = self.get_scope(&scope, *recursive);
                        if let Some(waves) = self.user.waves.as_mut() {
                            let (cmd, ids) = waves.add_variables(
                                &self.translators,
                                variables,
                                None,
                                true,
                                false,
                                None,
                            );
                            if let Some(cmd) = cmd {
                                self.load_variables(cmd);
                            }
                            self.send_response(WcpResponse::add_scope {
                                ids: ids.into_iter().map(std::convert::Into::into).collect_vec(),
                            });
                            self.invalidate_draw_commands();
                        } else {
                            self.send_error("scope_add", vec![], "No waveform loaded");
                        }
                    }
                    WcpCommand::add_items { items, recursive } => {
                        if self.user.waves.is_some() {
                            self.save_current_canvas(format!("Add {} items", items.len()));
                        }

                        let mut variables: Vec<VariableRef> = Vec::new();
                        for item in items {
                            let variable_ref = VariableRef::from_hierarchy_string(item);
                            let scope = ScopeRef::from_hierarchy_string(item);
                            let scope_variables = self.get_scope(&scope, *recursive);
                            variables.push(variable_ref);
                            variables.extend(scope_variables);
                        }

                        if let Some(waves) = self.user.waves.as_mut() {
                            let (cmd, ids) = waves.add_variables(
                                &self.translators,
                                variables,
                                None,
                                true,
                                true,
                                None,
                            );
                            if let Some(cmd) = cmd {
                                self.load_variables(cmd);
                            }
                            self.send_response(WcpResponse::add_items {
                                ids: ids.into_iter().map(std::convert::Into::into).collect_vec(),
                            });
                            self.invalidate_draw_commands();
                        } else {
                            self.send_error(
                                "add_items",
                                vec![],
                                "Can't add items. No waveform loaded",
                            );
                        }
                    }
                    WcpCommand::add_markers { markers } => {
                        if self.user.waves.is_some() {
                            self.save_current_canvas(format!("Add {} markers", markers.len()));
                        }
                        if let Some(waves) = self.user.waves.as_mut() {
                            let mut ids = vec![];
                            for marker in markers {
                                let MarkerInfo {
                                    time,
                                    name,
                                    move_focus,
                                } = marker;
                                if let Some(id) = waves.add_marker(time, name.clone(), *move_focus)
                                {
                                    ids.push(id.into());
                                } else {
                                    self.send_error("add_markers", vec![], "Cannot add marker");
                                    return;
                                }
                            }
                            self.send_response(WcpResponse::add_markers { ids });
                        } else {
                            self.send_error("add_markers", vec![], "No waveform loaded");
                        }
                    }
                    WcpCommand::reload => {
                        self.update(Message::ReloadWaveform(false));
                        self.send_response(WcpResponse::ack);
                    }
                    WcpCommand::set_viewport_to { timestamp } => {
                        self.update(Message::GoToTime(Some(timestamp.clone()), 0));
                        self.send_response(WcpResponse::ack);
                    }
                    WcpCommand::set_viewport_range { start, end } => {
                        self.update(Message::ZoomToRange {
                            start: start.clone(),
                            end: end.clone(),
                            viewport_idx: 0,
                        });
                        self.send_response(WcpResponse::ack);
                    }
                    WcpCommand::set_item_color { id, color } => {
                        let Some(waves) = &self.user.waves else {
                            self.send_error("set_item_color", vec![], "No waveform loaded");
                            return;
                        };

                        if let Some(idx) = waves.get_displayed_item_index(&id.into()) {
                            self.update(Message::ItemColorChange(
                                MessageTarget::Explicit(idx),
                                Some(color.clone()),
                            ));
                            self.send_response(WcpResponse::ack);
                        } else {
                            self.send_error(
                                "set_item_color",
                                vec![],
                                format!("Item {id:?} not found").as_str(),
                            );
                        }
                    }
                    WcpCommand::add_group { name, items } => {
                        if self.user.waves.is_none() {
                            self.send_error("add_group", vec![], "No waveform loaded");
                            return;
                        }
                        self.save_current_canvas(format!("Add group {name}"));
                        let refs = items.iter().map(|id| id.0.into()).collect_vec();
                        let group = self
                            .user
                            .waves
                            .as_mut()
                            .and_then(|waves| waves.group_items(name.clone(), &refs));
                        if let Some(group) = group {
                            self.invalidate_draw_commands();
                            self.send_response(WcpResponse::add_group { id: group.into() });
                        } else {
                            self.send_error(
                                "add_group",
                                vec![name.clone()],
                                "None of the items is displayed",
                            );
                        }
                    }
                    WcpCommand::set_variable_groups { scope, groups } => {
                        if groups.is_empty() {
                            self.variable_groups.remove(scope);
                        } else {
                            self.variable_groups.insert(scope.clone(), groups.clone());
                        }
                        self.send_response(WcpResponse::ack);
                    }
                    WcpCommand::remove_items { ids } => {
                        let Some(_) = self.user.waves.as_mut() else {
                            self.send_error("remove_items", vec![], "No waveform loaded");
                            return;
                        };
                        let msgs = vec![Message::RemoveItems(
                            ids.iter().map(std::convert::Into::into).collect(),
                        )];
                        self.update(Message::Batch(msgs));

                        self.send_response(WcpResponse::ack);
                    }
                    WcpCommand::focus_item { id } => {
                        let Some(waves) = &self.user.waves else {
                            self.send_error("remove_items", vec![], "No waveform loaded");
                            return;
                        };
                        // TODO: Create a `.into` function here instead of unwrapping and wrapping
                        // it to prevent future type errors
                        if let Some(vidx) = waves.get_displayed_item_index(&id.into()) {
                            self.update(Message::FocusItem(vidx));

                            self.send_response(WcpResponse::ack);
                        } else {
                            self.send_error(
                                "focus_item",
                                vec![],
                                format!("No item with ID {id:?}").as_str(),
                            );
                        }
                    }
                    WcpCommand::clear => {
                        if let Some(wave) = &self.user.waves {
                            self.update(Message::RemoveItems(self.get_displayed_items(wave)));
                        }

                        self.send_response(WcpResponse::ack);
                    }
                    WcpCommand::load { source } => {
                        match string_to_wavesource(source) {
                            WaveSource::Url(url) => {
                                self.update(Message::LoadWaveformFileFromUrl(
                                    url,
                                    LoadOptions::Clear,
                                ));
                                self.send_response(WcpResponse::ack);
                            }
                            WaveSource::File(file) => {
                                // FIXME add support for loading transaction files via Message::LoadTransactionFile
                                let msg = Message::LoadFile(file, LoadOptions::Clear);
                                self.update(msg);
                                self.send_response(WcpResponse::ack);
                            }
                            _ => {
                                self.send_error(
                                    "load",
                                    vec![],
                                    format!("{source} is not legal wave source").as_str(),
                                );
                            }
                        }
                    }
                    WcpCommand::zoom_to_fit { viewport_idx } => {
                        self.update(Message::ZoomToFit {
                            viewport_idx: *viewport_idx,
                        });
                        self.send_response(WcpResponse::ack);
                    }
                    WcpCommand::set_cursor { timestamp } => {
                        self.update(Message::CursorSet(timestamp.to_owned()));
                        self.send_response(WcpResponse::ack);
                    }
                    WcpCommand::get_values {
                        variables,
                        timestamp,
                    } => {
                        let Some(container) = self
                            .user
                            .waves
                            .as_mut()
                            .and_then(|w| w.inner.as_waves_mut())
                        else {
                            self.send_error("get_values", vec![], "No waveform loaded");
                            return;
                        };
                        let variables = variables
                            .iter()
                            .map(|v| VariableRef::from_hierarchy_string(v))
                            .collect_vec();
                        match container.load_variables(variables.iter()) {
                            Ok(Some(cmd)) => self.load_variables(cmd),
                            Ok(None) => {}
                            Err(e) => warn!("get_values: failed to load variables: {e:#}"),
                        }
                        self.wcp_pending_values = Some(PendingValues {
                            variables,
                            timestamp: timestamp.clone(),
                            since: web_time::Instant::now(),
                        });
                        self.answer_pending_values();
                    }
                    WcpCommand::shutdown => {
                        warn!("WCP Shutdown message should not reach this place");
                    }
                }
            }
            WcpCSMessage::greeting { version, commands } => {
                if version == "0" {
                    self.wcp_client_capabilities = WcpClientCapabilities::new();
                    if commands.iter().any(|s| s == "waveforms_loaded") {
                        self.wcp_client_capabilities.waveforms_loaded = true;
                    }
                    if commands.iter().any(|s| s == "goto_declaration") {
                        self.wcp_client_capabilities.goto_declaration = true;
                    }
                    if commands.iter().any(|s| s == "add_drivers") {
                        self.wcp_client_capabilities.add_drivers = true;
                    }
                    if commands.iter().any(|s| s == "add_loads") {
                        self.wcp_client_capabilities.add_loads = true;
                    }
                    if commands.iter().any(|s| s == "goto_group_declaration") {
                        self.wcp_client_capabilities.goto_group_declaration = true;
                    }
                    if commands.iter().any(|s| s == "show_connections") {
                        self.wcp_client_capabilities.show_connections = true;
                    }
                    if commands.iter().any(|s| s == "scope_selected") {
                        self.wcp_client_capabilities.scope_selected = true;
                    }
                    if commands.iter().any(|s| s == "add_variable_group") {
                        self.wcp_client_capabilities.add_variable_group = true;
                    }
                    if commands.iter().any(|s| s == "show_driver") {
                        self.wcp_client_capabilities.show_driver = true;
                    }
                    self.wcp_greeted_signal.store(true, Ordering::Relaxed);
                    self.wcp_greeted_signal.store(true, Ordering::Relaxed);
                    self.send_greeting();
                    // A new client knows nothing of the groups of the last one.
                    self.variable_groups.clear();
                    self.notify_scope_selected();
                } else {
                    self.send_error(
                        "greeting",
                        vec![],
                        &format!("Surfer only supports WCP version 0, client requested {version}"),
                    );
                }
            }
        }
    }

    fn send_greeting(&self) {
        let commands = vec![
            "add_variables",
            "set_viewport_to",
            "cursor_set",
            "reload",
            "add_scope",
            "add_items",
            "get_item_list",
            "set_item_color",
            "get_item_info",
            "clear_item",
            "focus_item",
            "clear",
            "load",
            "zoom_to_fit",
            "add_markers",
            "set_viewport_range_to",
            "add_group",
            "set_variable_groups",
            "get_values",
        ]
        .into_iter()
        .map(str::to_string)
        .collect_vec();

        let greeting = WcpSCMessage::create_greeting(0, commands);

        self.channels
            .wcp_s2c_sender
            .as_ref()
            .map(|ch| block_on(ch.send(greeting)));
    }

    fn send_response(&self, result: WcpResponse) {
        self.channels
            .wcp_s2c_sender
            .as_ref()
            .map(|ch| block_on(ch.send(WcpSCMessage::response(result))));
    }

    fn send_error(&self, error: &str, arguments: Vec<String>, message: &str) {
        self.channels.wcp_s2c_sender.as_ref().map(|ch| {
            block_on(ch.send(WcpSCMessage::create_error(
                error.to_string(),
                arguments,
                message.to_string(),
            )))
        });
    }

    fn get_displayed_items(&self, waves: &WaveData) -> Vec<DisplayedItemRef> {
        // TODO check call sites since visible items may now differ from loaded items
        waves
            .items_tree
            .iter_visible()
            .map(|node| node.item_ref)
            .collect_vec()
    }
}

/// A value as bits, most significant first, extended to `width` the way
/// waveform formats do: with `x`/`z` if that is the top bit, else `0`.
fn value_bits(value: &VariableValue, width: Option<u32>) -> String {
    let bits = match value {
        VariableValue::BigUint(v) => v.to_str_radix(2),
        VariableValue::String(s) => s.clone(),
    };
    let width = width.map_or(0, |w| w as usize);
    if bits.len() >= width {
        return bits;
    }
    let fill = bits
        .chars()
        .next()
        .filter(|c| matches!(c, 'x' | 'X' | 'z' | 'Z'))
        .unwrap_or('0');
    let mut out = String::with_capacity(width);
    out.extend(std::iter::repeat_n(fill, width - bits.len()));
    out.push_str(&bits);
    out
}

//! Groups of variables in the variable list, supplied per scope by a WCP
//! client (e.g. the bundles of a hardware construction language).
use std::collections::HashMap;
use std::ops::Range;
use std::sync::atomic::Ordering;

use egui::{RichText, Ui};
use futures::executor::block_on;
use surfer_wcp::{VariableGroup, WcpEvent, WcpSCMessage};

use crate::SystemState;
use crate::hierarchy::VariableListRow;
use crate::message::Message;
use crate::wave_container::{ScopeRef, WaveContainer};

/// One row of a grouped variable list.
#[derive(Debug, PartialEq, Eq, Clone)]
pub(crate) enum GroupedRow {
    Header {
        depth: usize,
        name: String,
        open: bool,
    },
    /// `index` points into the list of variable rows.
    Variable { depth: usize, index: usize },
}

/// Lays out `names` (the variables shown, in display order) as rows: the
/// groups that contain at least one of them, then the variables in no group.
/// The contents of a group are left out unless `is_open` says it is open.
pub(crate) fn grouped_rows(
    groups: &[VariableGroup],
    names: &[&str],
    is_open: &dyn Fn(&str) -> bool,
) -> Vec<GroupedRow> {
    let mut by_name: HashMap<&str, Vec<usize>> = HashMap::new();
    for (index, name) in names.iter().enumerate() {
        by_name.entry(name).or_default().push(index);
    }
    let mut used = vec![false; names.len()];
    let mut rows = vec![];
    for group in groups {
        push_group(group, 0, true, &by_name, &mut used, is_open, &mut rows);
    }
    rows.extend(
        (0..names.len())
            .filter(|index| !used[*index])
            .map(|index| GroupedRow::Variable { depth: 0, index }),
    );
    rows
}

/// Returns whether the group has any variable. Variables are marked used even
/// when the group is not `visible`, so that they do not show up ungrouped.
fn push_group(
    group: &VariableGroup,
    depth: usize,
    visible: bool,
    by_name: &HashMap<&str, Vec<usize>>,
    used: &mut [bool],
    is_open: &dyn Fn(&str) -> bool,
    rows: &mut Vec<GroupedRow>,
) -> bool {
    let open = is_open(&group.name);
    let header = rows.len();
    if visible {
        rows.push(GroupedRow::Header {
            depth,
            name: group.name.clone(),
            open,
        });
    }
    let mut any = false;
    for variable in &group.variables {
        for index in by_name.get(variable.as_str()).into_iter().flatten() {
            if used[*index] {
                continue;
            }
            used[*index] = true;
            any = true;
            if visible && open {
                rows.push(GroupedRow::Variable {
                    depth: depth + 1,
                    index: *index,
                });
            }
        }
    }
    for sub in &group.groups {
        any |= push_group(
            sub,
            depth + 1,
            visible && open,
            by_name,
            used,
            is_open,
            rows,
        );
    }
    if !any && visible {
        rows.truncate(header);
    }
    any
}

impl SystemState {
    fn send_wcp_event(&self, event: WcpEvent) {
        self.channels
            .wcp_s2c_sender
            .as_ref()
            .map(|ch| block_on(ch.send(WcpSCMessage::event(event))));
    }

    /// Tells the WCP client which scope is active, so that it can supply the
    /// variable groups of that scope.
    pub(crate) fn notify_scope_selected(&self) {
        if !self.wcp_greeted_signal.load(Ordering::Relaxed)
            || !self.wcp_client_capabilities.scope_selected
        {
            return;
        }
        let Some(crate::wave_data::ScopeType::WaveScope(scope)) = self
            .user
            .waves
            .as_ref()
            .and_then(|w| w.active_scope.as_ref())
        else {
            return;
        };
        let scope = scope.strs.join(".");
        if !self.variable_groups.contains_key(&scope) {
            self.send_wcp_event(WcpEvent::scope_selected { scope });
        }
    }

    /// The rows of a scope's variable list, when the scope has groups.
    pub(crate) fn grouped_variable_rows(
        &self,
        ui: &Ui,
        scope: &ScopeRef,
        variable_rows: &[VariableListRow],
    ) -> Option<Vec<GroupedRow>> {
        let scope = scope.strs.join(".");
        let groups = self.variable_groups.get(&scope)?;
        // Everything a filter leaves is of interest: show it.
        let filtering = !self.user.variable_filter.name_filter_str.is_empty();
        let names = variable_rows
            .iter()
            .map(|row| row.variable.name.as_str())
            .collect::<Vec<_>>();
        let is_open = |name: &str| {
            filtering || ui.data(|d| d.get_temp::<bool>(group_id(&scope, name)).unwrap_or(false))
        };
        Some(grouped_rows(groups, &names, &is_open))
    }

    pub(crate) fn draw_grouped_variable_rows(
        &self,
        msgs: &mut Vec<Message>,
        wave_container: &WaveContainer,
        ui: &mut Ui,
        scope: &ScopeRef,
        variable_rows: &[VariableListRow],
        rows: &[GroupedRow],
        row_range: Option<&Range<usize>>,
    ) {
        let rows = match row_range {
            Some(range) => &rows[range.start.min(rows.len())..range.end.min(rows.len())],
            None => rows,
        };
        let scope_path = scope.strs.join(".");
        let indent = ui.spacing().indent;
        for row in rows {
            match row {
                GroupedRow::Header { depth, name, open } => {
                    ui.horizontal(|ui| {
                        ui.spacing_mut().item_spacing.x = 0.0;
                        ui.add_space(indent * *depth as f32);
                        let arrow = if *open { "⏷" } else { "⏵" };
                        if ui
                            .add(egui::Button::selectable(false, arrow))
                            .on_hover_text("Show or hide the variables of this group")
                            .clicked()
                        {
                            let id = group_id(&scope_path, name);
                            ui.data_mut(|d| d.insert_temp(id, !*open));
                        }
                        let title = egui::Button::selectable(false, RichText::new(name).strong());
                        if self.wcp_client_capabilities.add_variable_group {
                            if ui
                                .add(title)
                                .on_hover_text("Add the group to the waveform")
                                .clicked()
                            {
                                self.send_wcp_event(WcpEvent::add_variable_group {
                                    scope: scope_path.clone(),
                                    group: name.clone(),
                                });
                            }
                        } else if ui.add(title).clicked() {
                            let id = group_id(&scope_path, name);
                            ui.data_mut(|d| d.insert_temp(id, !*open));
                        }
                    });
                }
                GroupedRow::Variable { depth, index } => {
                    let row = std::slice::from_ref(&variable_rows[*index]);
                    if *depth == 0 {
                        self.draw_variable_rows(msgs, wave_container, ui, row, None, false);
                    } else {
                        ui.horizontal(|ui| {
                            // Line the name up with the title of its group.
                            ui.add_space(indent * *depth as f32 + ARROW_INSET);
                            ui.vertical(|ui| {
                                self.draw_variable_rows(msgs, wave_container, ui, row, None, false);
                            });
                        });
                    }
                }
            }
        }
    }
}

/// How much further right a group's title starts than a variable's name at
/// the same depth, because of the arrow in front of it.
const ARROW_INSET: f32 = 10.0;

fn group_id(scope: &str, name: &str) -> egui::Id {
    egui::Id::unique(("variable_group_open", scope, name))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn group(name: &str, variables: &[&str], groups: Vec<VariableGroup>) -> VariableGroup {
        VariableGroup {
            name: name.to_string(),
            variables: variables.iter().map(ToString::to_string).collect(),
            groups,
        }
    }

    fn header(depth: usize, name: &str, open: bool) -> GroupedRow {
        GroupedRow::Header {
            depth,
            name: name.to_string(),
            open,
        }
    }

    fn var(depth: usize, index: usize) -> GroupedRow {
        GroupedRow::Variable { depth, index }
    }

    fn groups() -> Vec<VariableGroup> {
        vec![
            group(
                "io.input",
                &["input_ready", "input_valid", "input_valid_0"],
                vec![group("io.input.bits", &["input_bits_x", "missing"], vec![])],
            ),
            group("io.unused", &["absent"], vec![]),
        ]
    }

    const NAMES: [&str; 5] = [
        "clock",
        "input_bits_x",
        "input_ready",
        "input_valid",
        "reset",
    ];

    #[test]
    fn closed_groups_hide_their_variables() {
        assert_eq!(
            grouped_rows(&groups(), &NAMES, &|_| false),
            vec![header(0, "io.input", false), var(0, 0), var(0, 4)]
        );
    }

    #[test]
    fn open_groups_nest_and_keep_group_order() {
        assert_eq!(
            grouped_rows(&groups(), &NAMES, &|_| true),
            vec![
                header(0, "io.input", true),
                var(1, 2),
                var(1, 3),
                header(1, "io.input.bits", true),
                var(2, 1),
                var(0, 0),
                var(0, 4),
            ]
        );
        assert_eq!(
            grouped_rows(&groups(), &NAMES, &|name| name == "io.input"),
            vec![
                header(0, "io.input", true),
                var(1, 2),
                var(1, 3),
                header(1, "io.input.bits", false),
                var(0, 0),
                var(0, 4),
            ]
        );
    }

    #[test]
    fn groups_without_shown_variables_are_left_out() {
        // As when a filter keeps only `input_bits_x` and `reset`.
        assert_eq!(
            grouped_rows(&groups(), &["input_bits_x", "reset"], &|_| true),
            vec![
                header(0, "io.input", true),
                header(1, "io.input.bits", true),
                var(2, 0),
                var(0, 1),
            ]
        );
    }
}

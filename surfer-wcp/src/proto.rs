use num::{BigInt, FromPrimitive, ToPrimitive};
use serde::{Deserialize, Deserializer, Serialize, Serializer, de};
use serde_json::Number;

/// A reference to a currently displayed item.
///
/// From the protocol perspective, this can be any integer or a string
/// and what it is is decided by the server, in this case surfer.
/// Since the representation is up to the server, clients cannot generate these on its
/// own, it can only use the ones it has received from the server.
#[derive(Serialize, Deserialize, Debug, PartialEq, Clone, Copy)]
#[serde(transparent)]
pub struct DisplayedItemRef(pub usize);

impl From<&DisplayedItemRef> for DisplayedItemRef {
    fn from(value: &DisplayedItemRef) -> Self {
        DisplayedItemRef(value.0)
    }
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
pub struct ItemInfo {
    pub name: String,
    #[serde(rename = "type")]
    pub t: String,
    pub id: DisplayedItemRef,
    /// Full hierarchical path of a variable, e.g. `top.sub.x`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

/// A named group of variables of one scope, shown in the variable list.
#[derive(Serialize, Deserialize, Debug, PartialEq, Eq, Clone)]
pub struct VariableGroup {
    /// Shown as the group's title; unique within its scope.
    pub name: String,
    /// Names of the variables of the scope that belong to the group.
    /// Names the scope does not have are ignored.
    #[serde(default)]
    pub variables: Vec<String>,
    /// Groups nested in this one.
    #[serde(default)]
    pub groups: Vec<VariableGroup>,
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(tag = "command")]
#[allow(non_camel_case_types)]
pub enum WcpResponse {
    get_item_list {
        ids: Vec<DisplayedItemRef>,
    },
    get_item_info {
        results: Vec<ItemInfo>,
    },
    add_items {
        ids: Vec<DisplayedItemRef>,
    },
    add_variables {
        ids: Vec<DisplayedItemRef>,
    },
    add_scope {
        ids: Vec<DisplayedItemRef>,
    },
    add_markers {
        ids: Vec<DisplayedItemRef>,
    },
    add_group {
        id: DisplayedItemRef,
    },
    /// The values asked for by [`WcpCommand::get_values`], in the same order;
    /// `None` for variables the waveform does not contain.
    get_values {
        values: Vec<Option<VariableValueAt>>,
    },
    ack,
}

/// The value of a variable at a time.
#[derive(Serialize, Deserialize, Debug, PartialEq)]
pub struct VariableValueAt {
    /// Bits, most significant first: `0`, `1`, `x`, `z` (as the waveform
    /// format has them).
    pub value: String,
    /// When the variable took this value. Absent if it has no value yet at
    /// the requested time, in which case `value` is empty.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<u64>,
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(tag = "event")]
#[allow(non_camel_case_types)]
pub enum WcpEvent {
    waveforms_loaded {
        source: String,
    },
    goto_declaration {
        variable: String,
    },
    add_drivers {
        variable: String,
    },
    add_loads {
        variable: String,
    },
    /// "Go to declaration" on a group.
    goto_group_declaration {
        id: DisplayedItemRef,
        name: String,
    },
    /// A scope was made the active one and the server has no variable groups
    /// for it. The client may answer with `set_variable_groups`.
    scope_selected {
        scope: String,
    },
    /// A group in the variable list was clicked: the client is expected to
    /// add its variables to the waveform.
    add_variable_group {
        scope: String,
        group: String,
    },
    /// "Show connections" on a variable (with its full path) or a group.
    show_connections {
        id: DisplayedItemRef,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        variable: Option<String>,
    },
    /// "Show driver" on a variable: the client is expected to show what
    /// drives it at `timestamp`, the cursor time.
    show_driver {
        variable: String,
        #[serde(
            serialize_with = "serialize_timestamp",
            deserialize_with = "deserialize_timestamp"
        )]
        timestamp: BigInt,
    },
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(tag = "type")]
#[allow(non_camel_case_types)]
pub enum WcpSCMessage {
    greeting {
        version: String,
        commands: Vec<String>,
    },
    response(WcpResponse),
    error {
        error: String,
        arguments: Vec<String>,
        message: String,
    },
    event(WcpEvent),
}

impl WcpSCMessage {
    #[must_use]
    pub fn create_greeting(version: usize, commands: Vec<String>) -> Self {
        Self::greeting {
            version: version.to_string(),
            commands,
        }
    }

    #[must_use]
    pub fn create_error(error: String, arguments: Vec<String>, message: String) -> Self {
        Self::error {
            error,
            arguments,
            message,
        }
    }
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
pub struct MarkerInfo {
    #[serde(deserialize_with = "deserialize_timestamp")]
    pub time: BigInt,
    pub name: Option<String>,
    pub move_focus: bool,
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(tag = "command")]
#[allow(non_camel_case_types)]
pub enum WcpCommand {
    /// Responds with [`WcpResponse::get_item_list`] which contains a list of the items
    /// in the currently loaded waveforms
    get_item_list,
    /// Responds with [`WcpResponse::get_item_info`] which contains information about
    /// each item specified in `ids` in the same order as in the `ids` array.
    /// Responds with an error if any of the specified IDs are not items in the currently loaded
    /// waveform.
    get_item_info { ids: Vec<DisplayedItemRef> },
    /// Changes the color of the specified item to the specified color.
    /// Responds with [`WcpResponse::ack`]
    /// Responds with an error if the `id` does not exist in the currently loaded waveform.
    set_item_color { id: DisplayedItemRef, color: String },
    // TODO -- remove add_variables and add_scope
    /// Adds the specified variables to the view.
    /// Responds with [`WcpResponse::add_variables`] which contains a list of the item references
    /// that can be used to reference the added items later
    /// Responds with an error if no waveforms are loaded
    add_variables { variables: Vec<String> },
    /// Adds all variables in the specified scope to the view.
    /// Does so recursively if specified
    /// Responds with [`WcpResponse::add_variables`] which contains a list of the item references
    /// that can be used to reference the added items later
    /// Responds with an error if no waveforms are loaded
    add_scope {
        scope: String,
        #[serde(default)]
        recursive: bool,
    },
    /// Adds the specified variables or variables in the specified scopes to the view.
    /// Does so recursively if specified
    /// Responds with [`WcpResponse::add_items`] which contains a list of the item references
    /// that can be used to reference the added items later
    /// Responds with an error if no waveforms are loaded
    add_items {
        items: Vec<String>,
        #[serde(default)]
        recursive: bool,
    },
    /// Adds the specified markers to the view.
    ///
    /// Responds with [`WcpResponse::add_markers`] which contains a list of the item references
    /// that can be used to reference the added items later
    /// Responds with an error if no waveforms are loaded
    add_markers { markers: Vec<MarkerInfo> },
    /// Puts the specified items into a new group called `name`, placed where
    /// the first of them is. Items that are groups keep their contents, so
    /// groups can be nested by grouping groups.
    /// Responds with [`WcpResponse::add_group`] which contains the reference
    /// of the new group.
    /// Responds with an error if no waveforms are loaded or none of the items
    /// is displayed.
    add_group {
        name: String,
        items: Vec<DisplayedItemRef>,
    },
    /// Shows the variables of `scope` (a `.`-separated path) in the variable
    /// list as these groups; variables in no group are listed after them.
    /// Replaces earlier groups of the scope; an empty list removes them.
    /// Responds with [`WcpResponse::ack`].
    set_variable_groups {
        scope: String,
        groups: Vec<VariableGroup>,
    },
    /// Reloads the waveform from disk if this is possible for the current waveform format.
    ///
    /// If it is not possible, this has no effect.
    /// Responds instantly with [`WcpResponse::ack`]
    /// Once the waveforms have been loaded, a separate event is triggered
    reload,
    /// Moves the viewport to center it on the specified timestamp.
    ///
    /// Does not affect the zoom level.
    /// Responds with [`WcpResponse::ack`]
    set_viewport_to {
        #[serde(deserialize_with = "deserialize_timestamp")]
        timestamp: BigInt,
    },
    /// Moves the viewport to center it on the specified timestamps range.
    ///
    /// Does affect the zoom level.
    /// Responds with [`WcpResponse::ack`]
    set_viewport_range {
        #[serde(deserialize_with = "deserialize_timestamp")]
        start: BigInt,
        #[serde(deserialize_with = "deserialize_timestamp")]
        end: BigInt,
    },
    /// Removes the specified items from the view.
    /// Responds with [`WcpResponse::ack`]
    /// Does not error if some of the IDs do not exist
    remove_items { ids: Vec<DisplayedItemRef> },
    /// Sets the specified ID as the _focused_ item.
    /// Responds with [`WcpResponse::ack`]
    /// Responds with an error if no waveforms are loaded or if the item reference
    /// does not exist
    // FIXME: What does this mean in the context of the protocol in general, feels kind
    // of like a Surfer specific thing. Do we have a use case for it
    focus_item { id: DisplayedItemRef },
    /// Removes all currently displayed items
    /// Responds with [`WcpResponse::ack`]
    clear,
    /// Loads a waveform from the specified file.
    /// Responds instantly with [`WcpResponse::ack`]
    /// Once the file is loaded, a [`WcpEvent::waveforms_loaded`] is emitted.
    load { source: String },
    /// Zooms out fully to fit the whole waveform in the view
    /// Responds instantly with [`WcpResponse::ack`]
    zoom_to_fit { viewport_idx: usize },
    /// Set the cursor to the given time.
    /// Responds instantly with [`WcpResponse::ack`]
    set_cursor {
        #[serde(deserialize_with = "deserialize_timestamp")]
        timestamp: BigInt,
    },
    /// The values of `variables` (full paths) at `timestamp`. Variables are
    /// loaded as needed, without being added to the view.
    /// Responds with [`WcpResponse::get_values`] once they are loaded.
    get_values {
        variables: Vec<String>,
        #[serde(deserialize_with = "deserialize_timestamp")]
        timestamp: BigInt,
    },
    /// Shut down the WCP server.
    // FIXME: What does this mean? Does it kill the server, the current connection or surfer itself?
    shutdown,
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(tag = "type")]
#[allow(non_camel_case_types)]
pub enum WcpCSMessage {
    #[serde(rename = "greeting")]
    greeting {
        version: String,
        commands: Vec<String>,
    },
    command(WcpCommand),
}

impl WcpCSMessage {
    #[must_use]
    pub fn create_greeting(version: usize, commands: Vec<String>) -> Self {
        Self::greeting {
            version: version.to_string(),
            commands,
        }
    }
}

fn serialize_timestamp<S>(timestamp: &BigInt, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    if let Some(t) = timestamp.to_i64() {
        serializer.serialize_i64(t)
    } else if let Some(t) = timestamp.to_u64() {
        serializer.serialize_u64(t)
    } else {
        serializer.serialize_f64(timestamp.to_f64().unwrap_or(f64::NAN))
    }
}

fn deserialize_timestamp<'de, D>(deserializer: D) -> Result<BigInt, D::Error>
where
    D: Deserializer<'de>,
{
    let num = Number::deserialize(deserializer)?;
    if let Some(timestamp) = num.as_u128() {
        Ok(BigInt::from(timestamp))
    } else if let Some(timestamp) = num.as_i128() {
        Ok(BigInt::from(timestamp))
    } else if let Some(timestamp) = num.as_f64() {
        BigInt::from_f64(timestamp).ok_or_else(|| {
            <D::Error as serde::de::Error>::invalid_value(
                serde::de::Unexpected::Float(timestamp),
                &"a finite value",
            )
        })
    } else {
        Err(de::Error::custom(format!(
            "Error during deserialization of timestamp value {num}"
        )))
    }
}

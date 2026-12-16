use crate::displayed_item;
use crate::displayed_item::DisplayedItemRef;

pub mod wcp_handler;

/// A `get_values` command whose variables are still loading.
pub(crate) struct PendingValues {
    pub variables: Vec<crate::wave_container::VariableRef>,
    pub timestamp: num::BigInt,
    pub since: web_time::Instant,
}
#[cfg(not(target_arch = "wasm32"))]
pub mod wcp_server;

impl From<&displayed_item::DisplayedItemRef> for surfer_wcp::DisplayedItemRef {
    fn from(value: &displayed_item::DisplayedItemRef) -> Self {
        surfer_wcp::DisplayedItemRef(value.0)
    }
}

impl From<DisplayedItemRef> for surfer_wcp::DisplayedItemRef {
    fn from(value: DisplayedItemRef) -> Self {
        surfer_wcp::DisplayedItemRef(value.0)
    }
}

impl From<&surfer_wcp::DisplayedItemRef> for DisplayedItemRef {
    fn from(value: &surfer_wcp::DisplayedItemRef) -> Self {
        DisplayedItemRef(value.0)
    }
}

impl From<surfer_wcp::DisplayedItemRef> for DisplayedItemRef {
    fn from(value: surfer_wcp::DisplayedItemRef) -> Self {
        DisplayedItemRef(value.0)
    }
}

use camino::Utf8PathBuf;

use crate::SystemState;
use crate::message::Message;
use crate::tests::snapshot::render_and_compare;
use itertools::Itertools;
use surfer_wcp::{
    MarkerInfo, WcpCSMessage, WcpCommand, WcpEvent, WcpResponse, WcpSCMessage, proto,
};

use eyre::Result;
use eyre::bail;
use futures::Future;
use num::BigInt;
use serde_json::json;
use std::sync::atomic::Ordering;
use tokio::sync::mpsc::{Receiver, Sender};

macro_rules! expect_response {
    ($rx:expr, $expected:pat$(,)?) => {
        let received = tokio::select! {
            result = $rx.recv() => {
                result
            }
            _ = tokio::time::sleep(std::time::Duration::from_secs(1)) => {
                bail!("Timeout waiting for {}", stringify!($expected));
            }
        };

        let Some($expected) = received else {
            bail!(
                "Got unexpected response {received:?} expected {}",
                stringify!(expected)
            );
        };
    };
}

async fn expect_ack(rx: &mut tokio::sync::mpsc::Receiver<WcpSCMessage>) -> Result<()> {
    expect_response! {
        rx, WcpSCMessage::response(WcpResponse::ack)
    }
    Ok(())
}

fn run_wcp_test<C, F>(test_name: String, client: C)
where
    C: Fn(Sender<WcpCSMessage>, Receiver<WcpSCMessage>) -> F + Sync + Send + Clone + 'static,
    F: Future<Output = Result<()>> + Send + Sync,
{
    let test_name = format!("wcp/{test_name}");

    render_and_compare(&Utf8PathBuf::from(test_name), move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();

        // create state and add messages as batch commands
        let mut state = SystemState::new_default_config().unwrap();

        let setup_msgs = vec![
            // hide GUI elements
            Message::SetMenuVisible(false),
            Message::SetSidePanelVisible(false),
            Message::SetToolbarVisible(false),
            Message::SetOverviewVisible(false),
        ];

        for msg in setup_msgs {
            state.update(msg);
        }

        let (runner_tx, mut runner_rx) = tokio::sync::oneshot::channel();

        let (sc_tx, sc_rx) = tokio::sync::mpsc::channel(100);
        state.channels.wcp_s2c_sender = Some(sc_tx);
        let (cs_tx, cs_rx) = tokio::sync::mpsc::channel(100);
        state.channels.wcp_c2s_receiver = Some(cs_rx);
        state.wcp_running_signal.store(true, Ordering::Relaxed);

        {
            let client = client.clone();
            runtime.spawn(async move {
                let result: Result<()> = async { client(cs_tx, sc_rx).await }.await;
                runner_tx.send(result).unwrap();
            });
        }

        runtime.block_on(async {
            // update state until all batch commands have been processed
            loop {
                tokio::select! {
                    _ = tokio::time::sleep(std::time::Duration::from_millis(10)) => {
                        state.handle_async_messages();
                        state.handle_wcp_commands();
                    }
                    exit = &mut runner_rx => {
                        match exit {
                            Ok(Ok(())) => {
                                state.handle_async_messages();
                                state.handle_wcp_commands();
                                break;
                            }
                            Ok(Err(e)) => {
                                panic!("Runner exited with\n{e:#}")
                            }
                            Err(e) => {
                                panic!("Runner disconnected with\n{e:#}")
                            }
                        }
                    }

                }
            }

            state
        })
    });
}

macro_rules! wcp_test {
    ($test_name:ident, ($tx:ident, $rx:ident) $body:tt) => {
        #[test]
        fn $test_name() {
            async fn client($tx: Sender<WcpCSMessage>, mut $rx: Receiver<WcpSCMessage>) -> eyre::Result<()> $body

            run_wcp_test(stringify!($test_name).to_string(), client)
        }
    };
}

async fn send_commands(tx: &Sender<WcpCSMessage>, cmds: Vec<WcpCommand>) -> Result<()> {
    for cmd in cmds {
        tx.send(WcpCSMessage::command(cmd)).await?;
    }
    Ok(())
}

async fn greet(tx: &Sender<WcpCSMessage>, rx: &mut Receiver<WcpSCMessage>) -> Result<()> {
    let commands = vec!["waveforms_loaded", "goto_declaration"]
        .into_iter()
        .map(str::to_string)
        .collect_vec();
    tx.send(WcpCSMessage::greeting {
        version: "0".to_string(),
        commands,
    })
    .await?;

    expect_response!(
        rx,
        WcpSCMessage::greeting {
            version: v,
            commands
        },
    );
    assert_eq!(v, "0");
    let e_commands = vec![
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
    ];
    assert_eq!(commands, e_commands);

    Ok(())
}

async fn load_file(
    tx: &Sender<WcpCSMessage>,
    rx: &mut Receiver<WcpSCMessage>,
    file: &str,
) -> Result<()> {
    greet(tx, rx).await?;

    tx.send(WcpCSMessage::command(proto::WcpCommand::load {
        source: file.to_string(),
    }))
    .await?;
    expect_ack(rx).await?;

    expect_response!(
        rx,
        WcpSCMessage::event(WcpEvent::waveforms_loaded { source })
    );
    assert_eq!(source, file.to_string());

    Ok(())
}

wcp_test! {greeting_works, (tx, rx) {
    greet(&tx, &mut rx).await?;

    Ok(())
}}

wcp_test! {
    loading_waveforms_works,
    (tx, rx) {
        load_file(&tx, &mut rx, "../examples/counter.vcd").await?;

        tx.send(WcpCSMessage::command(
            proto::WcpCommand::add_items{ items: vec![
                "tb._tmp",
                "tb.clk",
                "tb.overflow",
                "tb.reset"
            ].into_iter().map(str::to_string).collect(), recursive: false
        })).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_items{
            ids: indices
        }));

        dbg!(&indices);
        assert_eq!(indices.len(), 4);

        Ok(())
    }
}

wcp_test! {
    add_scope,
    (tx, rx) {
        greet(&tx, &mut rx).await?;

        tx.send(WcpCSMessage::command(proto::WcpCommand::load {
            source: "../examples/counter.vcd".to_string()
        })).await?;
        expect_ack(&mut rx).await?;

        expect_response!(rx, WcpSCMessage::event(WcpEvent::waveforms_loaded{source}));
        assert_eq!(source, "../examples/counter.vcd".to_string());

        tx.send(WcpCSMessage::command(
            proto::WcpCommand::add_items{items: vec!["tb"].into_iter().map(str::to_string).collect(), recursive: false})).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_items{ ids: indices }));

        assert_eq!(indices.len(), 4);

        Ok(())
    }
}

wcp_test! {
    add_scope_recursive,
    (tx, rx) {
        greet(&tx, &mut rx).await?;

        tx.send(WcpCSMessage::command(proto::WcpCommand::load {
            source: "../examples/counter.vcd".to_string()
        })).await?;
        expect_ack(&mut rx).await?;

        expect_response!(rx, WcpSCMessage::event(WcpEvent::waveforms_loaded{source}));
        assert_eq!(source, "../examples/counter.vcd".to_string());

        tx.send(WcpCSMessage::command(
            proto::WcpCommand::add_items{items: vec!["tb"].into_iter().map(str::to_string).collect(), recursive: true})).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_items{ ids: indices }));

        assert_eq!(indices.len(), 8);

        Ok(())
    }
}

wcp_test! {
    add_var_and_scope,
    (tx, rx) {
        greet(&tx, &mut rx).await?;

        tx.send(WcpCSMessage::command(proto::WcpCommand::load {
            source: "../examples/counter.vcd".to_string()
        })).await?;
        expect_ack(&mut rx).await?;

        expect_response!(rx, WcpSCMessage::event(WcpEvent::waveforms_loaded{source}));
        assert_eq!(source, "../examples/counter.vcd".to_string());

        tx.send(WcpCSMessage::command(
            proto::WcpCommand::add_items{items: vec!["tb", "tb.dut.counter"].into_iter().map(str::to_string).collect(), recursive: false})).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_items{ ids: indices }));

        assert_eq!(indices.len(), 5);
        Ok(())
    }
}

wcp_test! {
    add_markers,
    (tx, rx) {
        load_file(&tx, &mut rx, "../examples/counter.vcd").await?;

        send_commands(&tx, vec![
            WcpCommand::add_scope {scope: "tb".to_string(), recursive: false},
            WcpCommand::add_markers { markers: vec![MarkerInfo { time: BigInt::from(100), name: Some("marker".into()), move_focus: false }] },
        ]).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_scope{ ids: _ }));
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_markers{ ids: _ }));
        Ok(())
    }
}

wcp_test! {
    color_variables,
    (tx, rx) {
        load_file(&tx, &mut rx, "../examples/counter.vcd").await?;

        tx.send(WcpCSMessage::command(
            proto::WcpCommand::add_items{ items: vec![
                "tb._tmp",
                "tb.clk",
                "tb.overflow",
                "tb.reset"
            ].into_iter().map(str::to_string).collect(),
            recursive: false
        })).await?;

        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_items{ ids: refs }));

        for (i, c) in [(1, "Gray"), (2, "Yellow"), (3, "Blue")] {
            tx.send(WcpCSMessage::command(
                proto::WcpCommand::set_item_color { id: refs[i], color: c.to_string() }
            )).await?;
            expect_ack(&mut rx).await?;
        }

        Ok(())
    }
}

wcp_test! {
    remove_2_variables,
    (tx, rx) {
        load_file(&tx, &mut rx, "../examples/counter.vcd").await?;

        tx.send(WcpCSMessage::command(
            proto::WcpCommand::add_items{items: vec!["tb"].into_iter().map(str::to_string).collect(), recursive: false})).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_items{ ids: refs }));

        send_commands(&tx, vec![
            WcpCommand::remove_items { ids: vec![refs[1], refs[2]] }
        ]).await?;

        expect_ack(&mut rx).await?;

        Ok(())
    }
}

wcp_test! {
    focus_item,
    (tx, rx) {
        load_file(&tx, &mut rx, "../examples/counter.vcd").await?;

        tx.send(WcpCSMessage::command(
            proto::WcpCommand::add_items{items: vec!["tb"].into_iter().map(str::to_string).collect(), recursive: false})).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_items{ ids: refs }));

        send_commands(&tx, vec![
            WcpCommand::focus_item { id: refs[1] }
        ]).await?;
        expect_ack(&mut rx).await
    }
}

wcp_test! {
    clear,
    (tx, rx) {
        load_file(&tx, &mut rx, "../examples/counter.vcd").await?;

        send_commands(&tx, vec![
            WcpCommand::add_items{items: vec!["tb"].into_iter().map(str::to_string).collect(), recursive: false},
            WcpCommand::clear,
        ]).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_items{ ids: _ }));
        expect_ack(&mut rx).await
    }
}

wcp_test! {
    set_viewport_to,
    (tx, rx) {
        load_file(&tx, &mut rx, "../examples/counter.vcd").await?;

        send_commands(&tx, vec![
            WcpCommand::add_items{items: vec!["tb"].into_iter().map(str::to_string).collect(), recursive: false},
            WcpCommand::set_viewport_to { timestamp: BigInt::from(70) },
        ]).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_items{ ids: _ }));
        expect_ack(&mut rx).await?;
        Ok(())
    }
}

wcp_test! {
    set_viewport_range_to,
    (tx, rx) {
        load_file(&tx, &mut rx, "../examples/counter.vcd").await?;

        send_commands(&tx, vec![
            WcpCommand::add_scope {scope: "tb".to_string(), recursive: false},
            WcpCommand::set_viewport_range { start: BigInt::from(70), end: BigInt::from(120) },
        ]).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_scope{ ids: _ }));
        expect_ack(&mut rx).await?;
        Ok(())
    }
}

wcp_test! {
    zoom_to_fit,
    (tx, rx) {
        load_file(&tx, &mut rx, "../examples/counter.vcd").await?;

        send_commands(&tx, vec![
            WcpCommand::add_items{items: vec!["tb"].into_iter().map(str::to_string).collect(), recursive: false},
            WcpCommand::set_viewport_to { timestamp: BigInt::from(70) },
            WcpCommand::zoom_to_fit { viewport_idx: 0 }
        ]).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_items{ ids: _ }));
        expect_ack(&mut rx).await?;
        expect_ack(&mut rx).await?;

        Ok(())
    }
}

wcp_test! {
    add_group_nests_items,
    (tx, rx) {
        load_file(&tx, &mut rx, "../examples/counter.vcd").await?;

        send_commands(&tx, vec![
            WcpCommand::add_items{items: vec!["tb"].into_iter().map(str::to_string).collect(), recursive: false},
        ]).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_items{ ids: items }));
        assert_eq!(items.len(), 4);

        // Group two variables, then put that group and a third variable into
        // an outer group.
        send_commands(&tx, vec![
            WcpCommand::add_group { name: "inner".to_string(), items: vec![items[1], items[2]] },
        ]).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_group{ id: inner }));
        send_commands(&tx, vec![
            WcpCommand::add_group { name: "outer".to_string(), items: vec![inner, items[3]] },
        ]).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_group{ id: outer }));

        send_commands(&tx, vec![WcpCommand::get_item_list]).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::get_item_list{ ids: order }));
        // The outer group takes the place of its first member.
        assert_eq!(order, vec![items[0], outer, inner, items[1], items[2], items[3]]);

        send_commands(&tx, vec![WcpCommand::get_item_info { ids: vec![outer, inner] }]).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::get_item_info{ results: info }));
        assert_eq!(info.iter().map(|i| (i.name.as_str(), i.t.as_str())).collect_vec(),
                   vec![("outer", "Group"), ("inner", "Group")]);

        // Items added afterwards are appended at the top level, not inside a group.
        send_commands(&tx, vec![
            WcpCommand::add_items{items: vec!["tb.reset"].into_iter().map(str::to_string).collect(), recursive: false},
        ]).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_items{ ids: more }));
        send_commands(&tx, vec![WcpCommand::get_item_list]).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::get_item_list{ ids: order }));
        assert_eq!(order.last(), more.first());

        // Unknown items are an error, not a panic.
        send_commands(&tx, vec![
            WcpCommand::add_group { name: "none".to_string(), items: vec![proto::DisplayedItemRef(999)] },
        ]).await?;
        expect_response!(rx, WcpSCMessage::error{ error: e, arguments: _, message: _ });
        assert_eq!(e, "add_group");

        Ok(())
    }
}

wcp_test! {
    get_item_info,
    (tx, rx) {
        load_file(&tx, &mut rx, "../examples/counter.vcd").await?;

        send_commands(&tx, vec![
            WcpCommand::add_items{items: vec!["tb"].into_iter().map(str::to_string).collect(), recursive: false},
        ]).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_items{ ids: items }));

        send_commands(&tx, vec![
            WcpCommand::get_item_info { ids: items }
        ]).await?;

        expect_response!(rx, WcpSCMessage::response(WcpResponse::get_item_info{ results: info }));
        let expected = vec![
             proto::ItemInfo { name: "_tmp".to_string(),
                 t: "Variable".to_string(),
                 id: proto::DisplayedItemRef(1),
                 path: Some("tb._tmp".to_string())
             },
             proto::ItemInfo { name: "clk".to_string(),
                 t: "Variable".to_string(),
                 id: proto::DisplayedItemRef(2),
                 path: Some("tb.clk".to_string())
             },
             proto::ItemInfo { name: "overflow".to_string(),
                 t: "Variable".to_string(),
                 id: proto::DisplayedItemRef(3),
                 path: Some("tb.overflow".to_string())
             },
             proto::ItemInfo { name: "reset".to_string(),
                 t: "Variable".to_string(),
                 id: proto::DisplayedItemRef(4),
                 path: Some("tb.reset".to_string())
             },
        ];
        assert_eq!(info, expected);

        Ok(())
    }
}

wcp_test! {
    get_item_info_invalid_id,
    (tx, rx) {
        load_file(&tx, &mut rx, "../examples/counter.vcd").await?;

        send_commands(&tx, vec![
            WcpCommand::add_items{items: vec!["tb"].into_iter().map(str::to_string).collect(), recursive: false},
        ]).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_items{ ids: _ }));

        send_commands(&tx, vec![
            WcpCommand::get_item_info { ids: vec![proto::DisplayedItemRef(usize::MAX)] }
        ]).await?;

        expect_response!(rx, WcpSCMessage::error{error, arguments: _, message});
        assert_eq!(error, "get_item_info");
        assert_eq!(message, "No item with id DisplayedItemRef(18446744073709551615)");

        Ok(())
    }
}

wcp_test! {
    no_greeting,
    (tx, rx) {
        send_commands(&tx, vec![
            WcpCommand::clear,
        ]).await?;
        expect_response!(rx, WcpSCMessage::error{error, ..});
        assert_eq!(error, "WCP server has not received greeting messages");

        Ok(())
    }
}

// add_variables and add_scope are deprecated
// TODO -- remove these commands and tests
wcp_test! {
    deprecated_add_variables,
    (tx, rx) {
        load_file(&tx, &mut rx, "../examples/counter.vcd").await?;

        tx.send(WcpCSMessage::command(
            proto::WcpCommand::add_variables { variables: vec![
                "tb._tmp",
                "tb.clk",
                "tb.overflow",
                "tb.reset"
            ].into_iter().map(str::to_string).collect()
        })).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_variables{
            ids: indices
        }));

        assert_eq!(indices.len(), 4);

        Ok(())
    }
}

wcp_test! {
    deprecated_add_scope,
    (tx, rx) {
        greet(&tx, &mut rx).await?;

        tx.send(WcpCSMessage::command(proto::WcpCommand::load {
            source: "../examples/counter.vcd".to_string()
        })).await?;
        expect_ack(&mut rx).await?;

        expect_response!(rx, WcpSCMessage::event(WcpEvent::waveforms_loaded{source}));
        assert_eq!(source, "../examples/counter.vcd".to_string());

        tx.send(WcpCSMessage::command(
            proto::WcpCommand::add_scope {scope: "tb".to_string(), recursive: false})).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_scope{ ids: indices }));

        assert_eq!(indices.len(), 4);

        Ok(())
    }
}

wcp_test! {
    deprecated_add_scope_recursive,
    (tx, rx) {
        greet(&tx, &mut rx).await?;

        tx.send(WcpCSMessage::command(proto::WcpCommand::load {
            source: "../examples/counter.vcd".to_string()
        })).await?;
        expect_ack(&mut rx).await?;

        expect_response!(rx, WcpSCMessage::event(WcpEvent::waveforms_loaded{source}));
        assert_eq!(source, "../examples/counter.vcd".to_string());

        tx.send(WcpCSMessage::command(
            proto::WcpCommand::add_scope {scope: "tb".to_string(), recursive: true})).await?;
        expect_response!(rx, WcpSCMessage::response(WcpResponse::add_scope{ ids: indices }));

        assert_eq!(indices.len(), 8);

        Ok(())
    }
}

wcp_test! {
    set_variable_groups_is_acknowledged,
    (tx, rx) {
        load_file(&tx, &mut rx, "../examples/counter.vcd").await?;
        send_commands(
            &tx,
            vec![WcpCommand::set_variable_groups {
                scope: "tb".to_string(),
                groups: vec![proto::VariableGroup {
                    name: "bus".to_string(),
                    variables: vec!["clk".to_string(), "no_such_variable".to_string()],
                    groups: vec![proto::VariableGroup {
                        name: "bus.inner".to_string(),
                        variables: vec!["reset".to_string()],
                        groups: vec![],
                    }],
                }],
            }],
        )
        .await?;
        expect_ack(&mut rx).await?;
        Ok(())
    }
}

wcp_test! {
    get_values_loads_without_adding,
    (tx, rx) {
        load_file(&tx, &mut rx, "../examples/counter.vcd").await?;
        send_commands(
            &tx,
            vec![
                WcpCommand::get_values {
                    variables: vec![
                        "tb.dut.counter".to_string(),
                        "tb.clk".to_string(),
                        "tb._tmp".to_string(),
                        "tb.no_such_variable".to_string(),
                    ],
                    timestamp: BigInt::from(135),
                },
                // Answered after get_values, which waits for its variables.
                WcpCommand::get_item_list,
                WcpCommand::get_values {
                    variables: vec!["tb.clk".to_string()],
                    timestamp: BigInt::from(-5),
                },
            ],
        )
        .await?;

        expect_response!(rx, WcpSCMessage::response(WcpResponse::get_values { values }));
        let values = values
            .into_iter()
            .map(|v| v.map(|v| (v.value, v.since)))
            .collect_vec();
        assert_eq!(
            values,
            vec![
                Some(("0010".to_string(), Some(130))),
                Some(("1".to_string(), Some(130))),
                Some(("x".to_string(), Some(0))),
                None,
            ]
        );

        expect_response!(rx, WcpSCMessage::response(WcpResponse::get_item_list { ids }));
        assert!(ids.is_empty(), "get_values must not add items, got {ids:?}");

        expect_response!(rx, WcpSCMessage::response(WcpResponse::get_values { values }));
        assert_eq!(values, vec![None]);

        Ok(())
    }
}

#[test]
fn show_driver_carries_the_cursor_as_a_number() {
    let event = WcpSCMessage::event(WcpEvent::show_driver {
        variable: "tb.dut.counter".to_string(),
        timestamp: BigInt::from(130),
    });
    let value = serde_json::to_value(&event).unwrap();
    assert_eq!(
        value,
        json!({"type": "event", "event": "show_driver", "variable": "tb.dut.counter", "timestamp": 130})
    );
    assert_eq!(
        serde_json::from_value::<WcpSCMessage>(value).unwrap(),
        event
    );
}

#[test]
fn get_values_round_trip() {
    let command: WcpCSMessage = serde_json::from_value(json!({
        "type": "command", "command": "get_values",
        "variables": ["tb.clk", "tb.nope"], "timestamp": 135
    }))
    .unwrap();
    assert_eq!(
        command,
        WcpCSMessage::command(WcpCommand::get_values {
            variables: vec!["tb.clk".to_string(), "tb.nope".to_string()],
            timestamp: BigInt::from(135),
        })
    );

    let response = WcpSCMessage::response(WcpResponse::get_values {
        values: vec![
            Some(proto::VariableValueAt {
                value: "1".to_string(),
                since: Some(130),
            }),
            None,
        ],
    });
    assert_eq!(
        serde_json::to_value(&response).unwrap(),
        json!({"type": "response", "command": "get_values",
               "values": [{"value": "1", "since": 130}, null]})
    );
}

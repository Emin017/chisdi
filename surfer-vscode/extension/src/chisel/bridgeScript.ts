/** Webview <-> extension message commands used by the WCP bridge. */
export const BridgeCommand = {
  /** webview -> host: WCP channel is set up, the host may greet. */
  Ready: 'chiselWcpReady',
  /** webview -> host: a server-to-client WCP message (JSON string). */
  FromSurfer: 'chiselWcpFromSurfer',
  /** host -> webview: a client-to-server WCP message (JSON string). */
  ToSurfer: 'chiselWcpToSurfer',
  /** webview -> host: the bridge failed; `error` carries the reason. */
  Error: 'chiselWcpError',
  /** webview -> host: Surfer closed its end of the WCP channel. */
  Closed: 'chiselWcpClosed',
} as const

/** JavaScript appended to Surfer's `/*SURFER_SETUP_HOOKS*\/` slot, which runs
 *  inside the page's module script after the WASM module was initialised.
 *
 *  The WCP entry points (`start_wcp`, `next_wcp_sc_message`,
 *  `handle_wcp_cs_message`) are exported by `surfer.js` but not put on
 *  `window`, so they are reached by importing `surfer.js` again: the same URL
 *  yields the same, already initialised, module instance.
 *
 *  Must run after the stock hook, which stores the VS Code API handle on
 *  `window.__surfer_host_api` (`acquireVsCodeApi` may be called only once). */
export function wcpBridgeScript(surferJsUri: string): string {
  const C = BridgeCommand
  return `
        (function () {
            const host = window.__surfer_host_api;
            if (!host) { console.error('chisel WCP bridge: VS Code API handle missing'); return; }
            const report = (e) => host.postMessage({ command: '${C.Error}', error: String(e && e.message || e) });
            let surfer;
            const queued = [];
            const toSurfer = (msg) => surfer.handle_wcp_cs_message(msg).catch(report);
            // Registered before the import resolves so no host message is lost.
            window.addEventListener('message', (event) => {
                if (event.data?.command !== '${C.ToSurfer}') { return; }
                if (surfer) { toSurfer(event.data.message); } else { queued.push(event.data.message); }
            });
            import(${JSON.stringify(surferJsUri)}).then(async (mod) => {
                if (typeof mod.start_wcp !== 'function' || typeof mod.next_wcp_sc_message !== 'function') {
                    throw new Error('this Surfer build does not export the WCP entry points');
                }
                surfer = mod;
                await mod.start_wcp();
                host.postMessage({ command: '${C.Ready}' });
                queued.splice(0).forEach(toSurfer);
                // next_wcp_sc_message holds a lock while waiting: run exactly one pump.
                for (;;) {
                    const msg = await mod.next_wcp_sc_message();
                    if (msg === undefined || msg === null) { break; }
                    host.postMessage({ command: '${C.FromSurfer}', message: msg });
                }
                host.postMessage({ command: '${C.Closed}' });
            }).catch(report);
        }());`
}

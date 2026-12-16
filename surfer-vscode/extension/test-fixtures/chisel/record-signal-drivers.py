#!/usr/bin/env python3
"""Records circt-verilog-lsp-server's `circt/signalDrivers` replies for every
declared signal and every instance port of the given modules, so that the
"Show driver" tests run without the server.

  record-signal-drivers.py SERVER OUT.json FILE.sv:MODULE...

Output: {module: {"signals": {name: reply}, "ports": {"inst.port": reply}}}.
All files are compiled together (through a command file), and locations are
written with `test:///<file name>` URIs.
"""
import json
import os
import subprocess
import sys
import tempfile


def run(server, files, requests):
    """Runs the server in -lit-test mode on a command file listing `files`;
    returns {id: result}."""
    msgs = [{"jsonrpc": "2.0", "id": 0, "method": "initialize",
             "params": {"processId": 1, "rootPath": "v", "capabilities": {}, "trace": "off"}}]
    for path in files:
        msgs.append({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {"textDocument": {
            "uri": uri(path), "languageId": "verilog", "version": 1, "text": open(path).read()}}})
    for i, (method, params) in enumerate(requests):
        msgs.append({"jsonrpc": "2.0", "id": 100 + i, "method": method, "params": params})
    msgs += [{"jsonrpc": "2.0", "id": 99, "method": "shutdown"}, {"jsonrpc": "2.0", "method": "exit"}]
    with tempfile.TemporaryDirectory() as tmp:
        command_file = os.path.join(tmp, "filelist.f")
        with open(command_file, "w") as f:
            f.write("".join(os.path.abspath(p) + "\n" for p in files))
        out = subprocess.run([server, "-lit-test", "-C", command_file],
                             input=("\n// -----\n".join(json.dumps(m) for m in msgs) + "\n").encode(),
                             capture_output=True, check=True).stdout.decode()
    for path in files:
        out = out.replace(json.dumps("file://" + os.path.abspath(path)), json.dumps(test_uri(path)))
    dec, results, i = json.JSONDecoder(), {}, 0
    while (j := out.find("{", i)) >= 0:
        try:
            obj, i = dec.raw_decode(out, j)
        except ValueError:
            i = j + 1
            continue
        if isinstance(obj, dict) and isinstance(obj.get("id"), int) and obj["id"] >= 100 and "result" in obj:
            results[obj["id"] - 100] = obj["result"]
    return results


def uri(path):
    return "file://" + os.path.abspath(path)


def test_uri(path):
    return "test:///" + os.path.basename(path)


def main():
    server, out, *specs = sys.argv[1:]
    pairs = [s.split(":") for s in specs]
    files = list(dict.fromkeys(p for p, _ in pairs))
    shapes = run(server, files, [("circt/moduleConnectivity", {"textDocument": {"uri": uri(p)}, "module": m})
                                 for p, m in pairs])
    requests, keys = [], []
    for i, (path, module) in enumerate(pairs):
        doc = {"textDocument": {"uri": uri(path)}, "module": module}
        for name in shapes[i]["declared"]:
            requests.append(("circt/signalDrivers", dict(doc, signal=name)))
            keys.append((module, "signals", name))
        for inst in shapes[i]["instances"]:
            for port in inst["ports"]:
                requests.append(("circt/signalDrivers",
                                 dict(doc, instancePort={"instance": inst["name"], "port": port["port"]})))
                keys.append((module, "ports", f"{inst['name']}.{port['port']}"))
    replies = run(server, files, requests)
    result = {}
    for i, (module, kind, key) in enumerate(keys):
        result.setdefault(module, {"signals": {}, "ports": {}})[kind][key] = replies[i]
    with open(out, "w") as f:
        json.dump(result, f, indent=1, sort_keys=True)
        f.write("\n")


if __name__ == "__main__":
    main()

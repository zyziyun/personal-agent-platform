#!/usr/bin/env python3
"""pa-kb: read the personal knowledge base and send proposals to its maintainer (Personal Agent)."""
import json, os, sys, urllib.request

CONFIG = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.json")
USAGE = """usage:
  pa-kb.py search <words> [--domain D] [--kind K] [--limit N]
  pa-kb.py get <node id>
  pa-kb.py neighbors <node id> [--depth 1|2]
  pa-kb.py source <source id>
  pa-kb.py libraries
  pa-kb.py propose '<json: {"type","task","target","library","text","reason","evidence":[{"quote","path"|"url"}]}>'
  pa-kb.py status <proposal id>"""

def call(tool, args):
    try:
        url = json.load(open(CONFIG))["url"]
    except Exception:
        sys.exit("pa-kb: the knowledge base is not connected in this sandbox (KB_NOT_CONFIGURED)")
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": args}}).encode()
    req = urllib.request.Request(url, data=body, headers={"content-type": "application/json", "accept": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as res:
        result = json.load(res).get("result", {})
    text = "".join(c.get("text", "") for c in result.get("content", []))
    print(text)
    sys.exit(1 if result.get("isError") else 0)

def flags(argv):
    out, rest, i = {}, [], 0
    while i < len(argv):
        if argv[i].startswith("--") and i + 1 < len(argv):
            out[argv[i][2:]] = argv[i + 1]; i += 2
        else:
            rest.append(argv[i]); i += 1
    return out, rest

def main():
    if len(sys.argv) < 2:
        sys.exit(USAGE)
    cmd, (opts, rest) = sys.argv[1], flags(sys.argv[2:])
    if cmd == "search":
        args = {"query": " ".join(rest)}
        for k in ("domain", "kind"):
            if k in opts: args[k] = opts[k]
        if "limit" in opts: args["limit"] = int(opts["limit"])
        call("kb_search", args)
    elif cmd == "get" and rest:
        call("kb_get", {"id": rest[0]})
    elif cmd == "neighbors" and rest:
        call("kb_neighbors", {"id": rest[0], "depth": int(opts.get("depth", "1"))})
    elif cmd == "source" and rest:
        call("kb_source", {"id": rest[0]})
    elif cmd == "libraries":
        call("kb_libraries", {})
    elif cmd == "propose" and rest:
        call("kb_propose", json.loads(rest[0]))
    elif cmd == "status" and rest:
        call("kb_propose_status", {"id": rest[0]})
    else:
        sys.exit(USAGE)

if __name__ == "__main__":
    main()

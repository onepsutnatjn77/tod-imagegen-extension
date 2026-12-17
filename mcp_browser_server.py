"""Stdio MCP server exposing TodBotAgent Extension Dev Mode browser tools."""
import base64
import json
import mimetypes
from pathlib import Path
import sys
import urllib.error
import urllib.request

BRIDGE_URL = "http://127.0.0.1:5683"
CONFIG_PATH = Path(__file__).resolve().parent / "bridge-config.json"


def _load_token():
    data = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    return data["token"]


def _bridge_call(path, method="GET", body=None, timeout=35):
    headers = {"X-Bridge-Token": _load_token()}
    raw = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        raw = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(BRIDGE_URL + path, data=raw, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        text = exc.read().decode("utf-8", errors="replace")
        try:
            payload = json.loads(text)
        except Exception:
            payload = {"ok": False, "error": text or f"http_{exc.code}"}
        return exc.code, payload


def _exec_dev(action, params=None, timeout_s=30):
    status, payload = _bridge_call(
        "/api/dev/exec",
        method="POST",
        body={"action": action, "params": params or {}, "timeout_s": timeout_s},
        timeout=max(10, float(timeout_s) + 5),
    )
    if status != 200 or not payload.get("ok"):
        err = payload.get("error") or f"dev_http_{status}"
        if err == "dev_mode_not_connected":
            raise RuntimeError(
                "Extension Dev Mode chưa được bật hoặc Chrome chưa kết nối. "
                "Hãy mở popup extension TodBotAgent ImageGen -> bật công tắc 'Dev Mode'."
            )
        raise RuntimeError(str(err))
    return payload.get("data")


TOOLS = [
    {
        "name": "browser_status",
        "description": "Check whether the TodBotAgent bridge (127.0.0.1:5683) and Chrome Extension Dev Mode are online.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "browser_list_tabs",
        "description": "List open tabs in Chrome (id, title, url, active, status).",
        "inputSchema": {
            "type": "object",
            "properties": {"currentWindow": {"type": "boolean"}},
            "additionalProperties": False,
        },
    },
    {
        "name": "browser_open_tab",
        "description": "Open a URL in a new tab, or focus/navigate/reload an existing tab by tabId.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "url": {"type": "string"},
                "tabId": {"type": "integer"},
                "active": {"type": "boolean"},
                "reload": {"type": "boolean"},
                "waitForLoad": {"type": "boolean"},
                "timeoutMs": {"type": "integer"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "browser_close_tab",
        "description": "Close a Chrome tab by tabId or urlIncludes.",
        "inputSchema": {
            "type": "object",
            "properties": {"tabId": {"type": "integer"}, "urlIncludes": {"type": "string"}},
            "additionalProperties": False,
        },
    },
    {
        "name": "browser_read_dom",
        "description": "Read structured DOM state from a tab (editors, file inputs, buttons, images, alerts, and optional CSS selector matches).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "tabId": {"type": "integer"},
                "urlIncludes": {"type": "string"},
                "selector": {"type": "string"},
                "limit": {"type": "integer"},
                "minImageSize": {"type": "integer"},
                "includeText": {"type": "boolean"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "browser_get_html",
        "description": "Read innerHTML or outerHTML of a DOM selector in a tab.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "tabId": {"type": "integer"},
                "urlIncludes": {"type": "string"},
                "selector": {"type": "string"},
                "outer": {"type": "boolean"},
                "maxChars": {"type": "integer"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "browser_click",
        "description": "Click an element in a tab by CSS selector, visible text regex, or ariaLabel regex.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "tabId": {"type": "integer"},
                "urlIncludes": {"type": "string"},
                "selector": {"type": "string"},
                "text": {"type": "string"},
                "ariaLabel": {"type": "string"},
                "index": {"type": "integer"},
                "overlayOnly": {"type": "boolean"},
                "mouseEvents": {"type": "boolean"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "browser_type",
        "description": "Type or insert text into an input, textarea, or contenteditable/ProseMirror editor.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "tabId": {"type": "integer"},
                "urlIncludes": {"type": "string"},
                "selector": {"type": "string"},
                "text": {"type": "string"},
                "clearFirst": {"type": "boolean"},
                "pressEnter": {"type": "boolean"},
            },
            "required": ["text"],
            "additionalProperties": False,
        },
    },
    {
        "name": "browser_press_key",
        "description": "Dispatch a keyboard key event (e.g. Escape, Enter, Tab) to the active element or selector.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "tabId": {"type": "integer"},
                "urlIncludes": {"type": "string"},
                "selector": {"type": "string"},
                "key": {"type": "string"},
            },
            "required": ["key"],
            "additionalProperties": False,
        },
    },
    {
        "name": "browser_scroll",
        "description": "Scroll the page or a container selector (top, bottom, intoView, or byX/byY).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "tabId": {"type": "integer"},
                "urlIncludes": {"type": "string"},
                "selector": {"type": "string"},
                "to": {"type": "string", "enum": ["top", "bottom", "intoView"]},
                "byX": {"type": "integer"},
                "byY": {"type": "integer"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "browser_wait_for",
        "description": "Wait for a CSS selector or body text regex to appear (or disappear if absent=true).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "tabId": {"type": "integer"},
                "urlIncludes": {"type": "string"},
                "selector": {"type": "string"},
                "text": {"type": "string"},
                "absent": {"type": "boolean"},
                "timeoutMs": {"type": "integer"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "browser_upload_file",
        "description": "Upload a local file (by filePath or base64) into an <input type=file> or paste it into an editor.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "tabId": {"type": "integer"},
                "urlIncludes": {"type": "string"},
                "selector": {"type": "string"},
                "mode": {"type": "string", "enum": ["input", "paste"]},
                "filePath": {"type": "string"},
                "base64": {"type": "string"},
                "name": {"type": "string"},
                "mime": {"type": "string"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "browser_eval",
        "description": "Evaluate JavaScript in a tab via Chrome Debugger Runtime.evaluate (supports async/await and CSP-strict sites).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "tabId": {"type": "integer"},
                "urlIncludes": {"type": "string"},
                "code": {"type": "string"},
                "wrapAsync": {"type": "boolean"},
            },
            "required": ["code"],
            "additionalProperties": False,
        },
    },
    {
        "name": "browser_screenshot",
        "description": "Capture a PNG screenshot of a tab (works for active or background tabs).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "tabId": {"type": "integer"},
                "urlIncludes": {"type": "string"},
                "background": {"type": "boolean"},
                "savePath": {"type": "string"},
            },
            "additionalProperties": False,
        },
    },
]


def handle_tool_call(name, args):
    args = args or {}
    if name == "browser_status":
        try:
            _, health = _bridge_call("/health", method="GET", timeout=5)
        except Exception as exc:
            return {"content": [{"type": "text", "text": json.dumps({"bridge_online": False, "error": str(exc)})}]}
        return {"content": [{"type": "text", "text": json.dumps({"bridge_online": True, **health}, ensure_ascii=False, indent=2)}]}

    if name == "browser_upload_file":
        params = dict(args)
        file_path = params.pop("filePath", None)
        if file_path:
            p = Path(file_path)
            raw = p.read_bytes()
            params["base64"] = base64.b64encode(raw).decode("ascii")
            params.setdefault("name", p.name)
            params.setdefault("mime", mimetypes.guess_type(p.name)[0] or "image/png")
        data = _exec_dev("upload_file", params, timeout_s=30)
        return {"content": [{"type": "text", "text": json.dumps(data, ensure_ascii=False, indent=2)}]}

    if name == "browser_screenshot":
        save_path = args.get("savePath")
        params = {k: v for k, v in args.items() if k != "savePath"}
        data = _exec_dev("screenshot", params, timeout_s=30)
        b64 = data.get("base64", "")
        mime = data.get("mime", "image/png")
        content = [{"type": "image", "data": b64, "mimeType": mime}]
        if save_path:
            out = Path(save_path)
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_bytes(base64.b64decode(b64))
            content.append({"type": "text", "text": f"Saved screenshot to {out}"})
        return {"content": content}

    action_map = {
        "browser_list_tabs": ("list_tabs", 15),
        "browser_open_tab": ("open_tab", 30),
        "browser_close_tab": ("close_tab", 15),
        "browser_read_dom": ("read_dom", 20),
        "browser_get_html": ("get_html", 20),
        "browser_click": ("click", 20),
        "browser_type": ("type_text", 20),
        "browser_press_key": ("press_key", 15),
        "browser_scroll": ("scroll", 15),
        "browser_wait_for": ("wait_for", 65),
        "browser_eval": ("eval_js", 35),
    }
    if name not in action_map:
        raise ValueError(f"Unknown tool: {name}")
    action, timeout_s = action_map[name]
    data = _exec_dev(action, args, timeout_s=timeout_s)
    return {"content": [{"type": "text", "text": json.dumps(data, ensure_ascii=False, indent=2)}]}


def handle_request(msg):
    method = msg.get("method")
    msg_id = msg.get("id")
    params = msg.get("params") or {}

    if method == "initialize":
        proto = params.get("protocolVersion") or "2024-11-05"
        return {
            "jsonrpc": "2.0",
            "id": msg_id,
            "result": {
                "protocolVersion": proto,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": "todbot-browser-mcp", "version": "1.0.0"},
            },
        }
    if method == "notifications/initialized":
        return None
    if method == "ping":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {"tools": TOOLS}}
    if method == "tools/call":
        try:
            result = handle_tool_call(params.get("name"), params.get("arguments"))
            return {"jsonrpc": "2.0", "id": msg_id, "result": result}
        except Exception as exc:
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {"isError": True, "content": [{"type": "text", "text": str(exc)}]},
            }
    if msg_id is None:
        return None
    return {
        "jsonrpc": "2.0",
        "id": msg_id,
        "error": {"code": -32601, "message": f"Method not found: {method}"},
    }


def main():
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            continue
        resp = handle_request(msg)
        if resp is not None:
            sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()

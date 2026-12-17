"""Offline tests for DevCommandQueue and stdio MCP browser server."""
import threading
import time

from bridge import DevCommandQueue
import mcp_browser_server as mcp

# 1. DevCommandQueue rejects commands when Dev Mode is not connected
dq = DevCommandQueue()
try:
    dq.exec('list_tabs', {}, timeout_s=2)
    raise AssertionError('Expected ConnectionError when dev mode disconnected')
except ConnectionError as exc:
    assert 'dev_mode_not_connected' in str(exc)

# 2. DevCommandQueue round-trip claim -> resolve -> exec return
result_holder = {}

def claimer():
    cmd = dq.claim_connected(lambda: True, wait=3)
    assert cmd is not None and cmd['action'] == 'read_dom'
    assert dq.resolve(cmd['id'], {'ok': True, 'data': {'title': 'Google Flow'}}) is True

t = threading.Thread(target=claimer, daemon=True)
t.start()
time.sleep(0.05)
out = dq.exec('read_dom', {'urlIncludes': 'flow.google.com'}, timeout_s=3)
t.join(timeout=2)
assert out == {'ok': True, 'data': {'title': 'Google Flow'}}

# 3. MCP JSON-RPC protocol handlers
init_resp = mcp.handle_request({'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': '2025-03-26'}})
assert init_resp['result']['serverInfo']['name'] == 'todbot-browser-mcp'
tools_resp = mcp.handle_request({'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list', 'params': {}})
tool_names = {tool['name'] for tool in tools_resp['result']['tools']}
assert {'browser_status', 'browser_list_tabs', 'browser_read_dom', 'browser_click', 'browser_type', 'browser_upload_file', 'browser_eval', 'browser_screenshot'}.issubset(tool_names)

print('PASS DevCommandQueue and MCP browser server protocol checks')

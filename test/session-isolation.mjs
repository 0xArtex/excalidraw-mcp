// Two MCP clients on one server must never land in each other's diagram.
// Run with: npm test   (builds the server, then starts it on a spare port)
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// Ask the system for a port nobody is using
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(String(port)));
    });
  });
}

const PORT = process.env.TEST_PORT || await freePort();
const base = `http://127.0.0.1:${PORT}`;
const CALL_TIMEOUT_MS = 8000;

const server = spawn(process.execPath, [path.join(root, 'dist', 'server.js')], {
  cwd: root,
  env: { ...process.env, PORT, HOST: '127.0.0.1', PUBLIC_URL: base },
  stdio: 'ignore'
});

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('server did not start');
}

async function connect(kind, endpoint) {
  const client = new Client({ name: `test-${kind}`, version: '0.0.0' });
  const url = new URL(`${base}${endpoint}`);
  const transport = kind === 'sse'
    ? new SSEClientTransport(url)
    : new StreamableHTTPClientTransport(url);
  await client.connect(transport);
  return client;
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS });
  const text = result.content?.[0]?.text || '';
  assert.ok(!result.isError, `${name} failed: ${text}`);
  return text;
}

async function startDiagram(client) {
  const text = await call(client, 'start_diagram');
  const match = text.match(/\/canvas\/([a-z0-9]+)/);
  assert.ok(match, `no canvas link in: ${text}`);
  return match[1];
}

async function elementTexts(sessionId) {
  const res = await fetch(`${base}/api/sessions/${sessionId}/elements`);
  const body = await res.json();
  return (body.elements || []).map(el => el.label?.text || el.text);
}

const rect = text => ({ type: 'rectangle', x: 0, y: 0, width: 100, height: 50, text });

// Two clients start a diagram each, then draw in turn. Each drawing must
// show up in its own diagram and nowhere else.
async function twoClientsStayApart(label, kind, endpoint) {
  const clients = [];
  try {
    const a = await connect(kind, endpoint);
    clients.push(a);
    const b = await connect(kind, endpoint);
    clients.push(b);
    const sessionA = await startDiagram(a);
    const sessionB = await startDiagram(b);
    assert.notEqual(sessionA, sessionB, 'both clients got the same diagram');

    await call(a, 'create_element', rect('from A'));
    await call(b, 'batch_create_elements', { elements: [rect('from B')] });
    await call(a, 'create_element', rect('from A again'));

    assert.deepEqual(await elementTexts(sessionA), ['from A', 'from A again']);
    assert.deepEqual(await elementTexts(sessionB), ['from B']);
    console.log(`ok   ${label}`);
    return true;
  } catch (error) {
    console.log(`FAIL ${label}: ${error.message}`);
    return false;
  } finally {
    await Promise.allSettled(clients.map(client => client.close()));
  }
}

// A legacy message without a known connection id must be refused, not handed
// to whichever client connected last.
async function strayLegacyMessageIsRefused() {
  const label = 'legacy /sse/message refuses an unknown connection';
  let listener;
  try {
    listener = await connect('sse', '/sse');
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const headers = { 'Content-Type': 'application/json' };
    const none = await fetch(`${base}/sse/message`, { method: 'POST', headers, body });
    const wrong = await fetch(`${base}/sse/message?sessionId=not-a-real-one`, { method: 'POST', headers, body });
    assert.ok(none.status >= 400, `no id was accepted (${none.status})`);
    assert.ok(wrong.status >= 400, `unknown id was accepted (${wrong.status})`);
    console.log(`ok   ${label}`);
    return true;
  } catch (error) {
    console.log(`FAIL ${label}: ${error.message}`);
    return false;
  } finally {
    await listener?.close().catch(() => {});
  }
}

let passed = 0;
let total = 0;
try {
  await waitForServer();
  const results = [
    await twoClientsStayApart('/mcp keeps two clients apart', 'http', '/mcp'),
    await twoClientsStayApart('POST /sse keeps two clients apart', 'http', '/sse'),
    await twoClientsStayApart('legacy GET /sse keeps two clients apart', 'sse', '/sse'),
    await strayLegacyMessageIsRefused()
  ];
  total = results.length;
  passed = results.filter(Boolean).length;
} finally {
  server.kill();
}

console.log(`${passed}/${total} passed`);
process.exit(passed === total && total > 0 ? 0 : 1);

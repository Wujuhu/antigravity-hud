import test from 'node:test';
import assert from 'node:assert/strict';

import {
  listCdpTargets,
  pushExpressionToTargets,
  removeExpressionFromInjectedPorts,
} from '../sidecars/agy_hud/backend/cdp_bridge.mjs';

function mockWebSocket(t, socketClass) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: socketClass });
  t.after(() => Object.defineProperty(globalThis, 'WebSocket', original));
}

test('a reused port only exposes Antigravity main windows to the HUD', async (t) => {
  const hostPage = {
    type: 'page', title: 'Workspace - Antigravity', url: 'http://127.0.0.1:6277/',
    webSocketDebuggerUrl: 'ws://127.0.0.1:6274/devtools/page/1',
  };
  const pages = [
    hostPage,
    { ...hostPage, url: 'https://localhost:6277/c/123', title: 'Antigravity' },
    { ...hostPage, url: 'app://-/index.html', title: 'Codex' },
    { ...hostPage, url: 'app://-/index.html' },
    { ...hostPage, url: 'file:///other/index.html' },
    { ...hostPage, url: 'https://example.org/' },
    { ...hostPage, url: 'http://localhost:6277/agy_hud/' },
    { ...hostPage, title: 'Antigravity HUD setup - Codex' },
    { ...hostPage, type: 'iframe' },
    { ...hostPage, type: 'webview' },
    { ...hostPage, webSocketDebuggerUrl: 'ws://127.0.0.1:9229/devtools/page/2' },
  ];
  t.mock.method(globalThis, 'fetch', async () => Response.json(pages));
  const result = await listCdpTargets(6274);
  assert.deepEqual(result.targets, pages.slice(0, 2));
});

test('preselected targets cannot bypass the host check or receive a HUD snapshot', async () => {
  let snapshots = 0;
  const result = await pushExpressionToTargets({
    port: 9229,
    targetsOverride: [{
      type: 'page', title: 'Codex', url: 'app://-/index.html',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9229/devtools/page/id',
    }],
    buildExpressionForTarget: () => { snapshots += 1; return ''; },
  });
  assert.equal(snapshots, 0);
  assert.equal(result.targetCount, 0);
  assert.equal(result.connected, false);
});

test('a WebSocket opening after CDP is disabled cannot send the old injection', async (t) => {
  const connected = Promise.withResolvers();
  const messages = [];
  class FakeWebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = FakeWebSocket.CONNECTING;

    constructor() {
      super();
      connected.resolve(this);
    }

    send(message) {
      messages.push(message);
      this.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ id: 1, result: { result: { value: { mounted: true } } } }),
      }));
    }

    close() {
      this.readyState = 3;
    }
  }

  mockWebSocket(t, FakeWebSocket);
  let enabled = true;
  const injectedPorts = new Set();
  const pending = pushExpressionToTargets({
    port: 43121,
    injectedPorts,
    targetsOverride: [{
      type: 'page', title: 'Antigravity', url: 'http://127.0.0.1:6277/',
      webSocketDebuggerUrl: 'ws://127.0.0.1:43121/devtools/page/id',
    }],
    expression: 'mountHud()',
    shouldEvaluate: () => enabled,
  });
  const socket = await connected.promise;
  enabled = false;
  socket.readyState = FakeWebSocket.OPEN;
  socket.dispatchEvent(new Event('open'));

  assert.equal((await pending).injectedCount, 0);
  assert.equal(injectedPorts.size, 0);
  assert.deepEqual(messages, []);
});

test('CDP cleanup visits each injected port, including a send acknowledged after disable', async (t) => {
  const injectedPorts = new Set();
  const ports = [43121, 43122];
  const probes = [];
  const removes = [];
  let enabled = true;
  let cleanupBlocked = true;
  const target = (port) => ({
    type: 'page', title: 'Antigravity', url: 'file:///antigravity/index.html',
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/id`,
  });
  t.mock.method(globalThis, 'fetch', async (url) => {
    const port = Number(new URL(url).port);
    probes.push(port);
    return new Response(JSON.stringify([target(port)]));
  });
  class FakeWebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = FakeWebSocket.CONNECTING;

    constructor(url) {
      super();
      this.port = Number(new URL(url).port);
      queueMicrotask(() => {
        this.readyState = FakeWebSocket.OPEN;
        this.dispatchEvent(new Event('open'));
      });
    }

    send(message) {
      const expression = JSON.parse(message).params.expression;
      if (expression === 'removeHud()') removes.push(this.port);
      if (expression === 'mountHud()' && this.port === ports[1]) {
        enabled = false;
      }
      const ok = expression !== 'removeHud()' || this.port !== ports[0] || !cleanupBlocked;
      this.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ id: 1, result: { result: { value: { ok, mounted: true } } } }),
      }));
    }

    close() { this.readyState = 3; }
  }
  mockWebSocket(t, FakeWebSocket);

  for (const port of ports) {
    const status = await pushExpressionToTargets({
      port, injectedPorts, targetsOverride: [target(port)],
      expression: 'mountHud()', shouldEvaluate: () => enabled,
    });
    assert.equal(status.injectedCount, port === ports[0] ? 1 : 0, status.error);
  }
  assert.equal(enabled, false);
  assert.deepEqual([...injectedPorts], ports);

  const result = await removeExpressionFromInjectedPorts({
    port: 0, injectedPorts, expression: 'removeHud()',
  });
  assert.equal(result.injectedCount, 1);
  assert.deepEqual(probes, ports);
  assert.deepEqual(removes, ports);
  assert.deepEqual([...injectedPorts], [ports[0]]);

  cleanupBlocked = false;
  await removeExpressionFromInjectedPorts({ port: 0, injectedPorts, expression: 'removeHud()' });
  assert.equal(removes.at(-1), ports[0]);
  assert.equal(injectedPorts.size, 0);
});

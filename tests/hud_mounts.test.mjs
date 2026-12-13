import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { assembleHudSnapshot } from '../sidecars/agy_hud/backend/telemetry_aggregator.mjs';
import {
  HUD_POPOVER_ID,
  HUD_ROOT_ID,
  buildHudInjectExpression,
  buildHudRemoveExpression,
} from '../sidecars/agy_hud/hud/hud_runtime.mjs';

const barSelector = '.agy-turn-summary-bar';
const compactSelector = '.agy-compact-turn-bar';

function element(tagName, testId) {
  const attributes = new Map([['data-testid', testId]]);
  return {
    tagName,
    children: [],
    parentElement: null,
    style: { removeProperty() {} },
    classList: { contains: () => false, remove() {} },
    addEventListener() {},
    removeEventListener() {},
    setAttribute(name, value) { attributes.set(name, value); },
    getAttribute(name) { return attributes.get(name); },
    removeAttribute(name) { attributes.delete(name); },
    get firstElementChild() { return this.children.at(0); },
    get lastElementChild() { return this.children.at(-1); },
    get parentNode() { return this.parentElement; },
    removeChild(child) { child.remove(); },
    remove() {
      if (!this.parentElement) return;
      const siblings = this.parentElement.children;
      siblings.splice(siblings.indexOf(this), 1);
      this.parentElement = null;
    },
    appendChild(child) {
      child.remove();
      child.parentElement = this;
      this.children.push(child);
    },
    prepend(child) {
      this.appendChild(child);
      this.children.unshift(this.children.pop());
    },
    insertBefore(child, sibling) {
      child.remove();
      child.parentElement = this;
      this.children.splice(this.children.indexOf(sibling), 0, child);
    },
    matches(selector) {
      if (selector.includes(',')) return selector.split(',').some((part) => this.matches(part.trim()));
      return selector.startsWith('.')
        ? this.className?.split(' ').includes(selector.slice(1))
        : selector.startsWith('#')
          ? this.id === selector.slice(1)
          : selector === '[data-testid="' + testId + '"]' || tagName === selector;
    },
    closest(selector) {
      return this.matches(selector) ? this : this.parentElement?.closest(selector) || null;
    },
    querySelectorAll(selector) {
      if (selector.includes(',')) {
        return selector.split(',').flatMap((part) => this.querySelectorAll(part.trim()));
      }
      if (selector.startsWith(':scope > ')) {
        return this.children.filter((child) => child.matches(selector.slice(9)));
      }
      return this.children.flatMap((child) => [
        ...(child.matches(selector) ? [child] : []),
        ...child.querySelectorAll(selector),
      ]);
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
  };
}

function setupHud() {
  const body = element('body');
  const document = {
    body,
    head: element('head'),
    documentElement: element('html'),
    createElement: element,
    querySelector: body.querySelector.bind(body),
    querySelectorAll: body.querySelectorAll.bind(body),
    getElementById(id) {
      return this.head.querySelector('#' + id) || body.querySelector('#' + id);
    },
  };
  const listeners = new Map();
  const window = {
    getComputedStyle: () => ({}),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      const callbacks = listeners.get(type);
      if (!callbacks) return;
      callbacks.delete(fn);
      if (callbacks.size === 0) listeners.delete(type);
    },
  };
  const frames = [];
  const timers = new Map();
  let nextTimer = 0;
  const context = {
    document,
    window,
    setTimeout(fn) {
      timers.set(++nextTimer, fn);
      return nextTimer;
    },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame: (fn) => frames.push(fn),
    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() {}
      disconnect() { this.disconnected = true; }
    },
  };
  return {
    body,
    document,
    window,
    frames,
    timers,
    listeners,
    inject(conversationId, turns, snapshot = {}, config = {}) {
      const expression = buildHudInjectExpression({ ...snapshot, conversationId, turns }, config);
      const result = runInNewContext(expression, context);
      assert.equal(result.ok, true, result.error);
    },
    remove() {
      const result = runInNewContext(buildHudRemoveExpression(), context);
      assert.equal(result.ok, true, result.error);
    },
  };
}

function addToolbar(parent, cascadeId, step) {
  const toolbar = element('section', 'cascade-system-message-toolbar');
  parent.appendChild(toolbar);
  toolbar.appendChild(element('div'));
  if (cascadeId || step != null) {
    toolbar.__reactFiber$test = {
      memoizedProps: { cascadeId, steps: [{ metadata: stepMeta(step) }], showThumbsUpDown: true },
    };
  }
  return toolbar;
}

function stepMeta(stepIndex) {
  return { sourceTrajectoryStepInfo: { stepIndex } };
}

function reply(start, end, modelLabel = 'Reply') {
  return { startStepIdx: start, endStepIdx: end, modelLabel };
}

test('toolbar fallback is limited to an aligned index-free list, and old mount rows are cleared', () => {
  const { body, inject } = setupHud();
  const toolbar = addToolbar(body, 'active', 3);
  const rows = [reply(10, 13)];
  inject('active', rows);
  assert.ok(!toolbar.querySelector(barSelector), 'valid but unmatched indices cannot use position');

  toolbar.__reactFiber$test = { memoizedProps: { cascadeId: 'active' } };
  inject('active', rows);
  assert.match(toolbar.querySelector(barSelector).innerHTML, /Reply/);
  const newRow = element('div');
  toolbar.prepend(newRow);
  inject('active', rows);
  assert.deepEqual(toolbar.querySelectorAll(barSelector), [newRow.querySelector(barSelector)]);

  addToolbar(body, 'foreign', 12);
  inject('active', rows);
  assert.equal(body.querySelectorAll(barSelector).length, 0);
});

test('empty or unindexed toolbar steps defer to direct committed metadata before positional matching', () => {
  const { body, inject } = setupHud();
  const toolbar = addToolbar(body, 'active');
  const props = toolbar.__reactFiber$test.memoizedProps;
  const row = { ...reply(10, 13), minGenIdx: 3, maxGenIdx: 4 };
  props.steps = [];
  props.sourceTrajectoryStepInfo = { stepIndex: 9 };
  inject('active', [row]);
  assert.ok(!toolbar.querySelector(barSelector));

  delete props.sourceTrajectoryStepInfo;
  props.steps = [{ metadata: {} }];
  props.metadata = { sourceTrajectoryStepInfo: { metadataIndex: 5 } };
  inject('active', [row]);
  assert.ok(!toolbar.querySelector(barSelector));

  props.metadata.sourceTrajectoryStepInfo.metadataIndex = 4;
  inject('active', [row]);
  assert.match(toolbar.querySelector(barSelector).innerHTML, /Reply/);

  toolbar.__reactFiber$test.memoizedProps.steps = [];
  toolbar.__reactFiber$test.memoizedProps.metadata = stepMeta(12);
  inject('active', [reply(-1, -1, 'Unindexed'), row]);
  assert.match(toolbar.querySelector(barSelector).innerHTML, /Reply/);
});

test('only the committed matching chat pane gets summaries when another pane lacks an ID', () => {
  const { body, inject } = setupHud();
  const activePane = element('div', 'chat-pane');
  const unknownPane = element('div', 'chat-pane');
  body.appendChild(activePane);
  body.appendChild(unknownPane);
  const stale = { memoizedProps: { cascadeId: 'stale' } };
  const current = { memoizedProps: { cascadeId: 'active' } };
  current.stateNode = stale.stateNode = { current };
  current.alternate = stale;
  stale.alternate = current;
  activePane.__reactFiber$test = stale;

  const active = addToolbar(activePane, '', 12);
  const unknown = addToolbar(unknownPane, '', 12);
  for (const pane of [activePane, unknownPane]) {
    const host = element('div', 'user-input-step');
    pane.appendChild(host);
    const bubble = element('div', 'user-message-bubble');
    bubble.__reactFiber$test = { memoizedProps: { metadata: stepMeta(5) } };
    host.appendChild(bubble);
  }

  const rows = [reply(10, 13), { ...reply(5, 6, 'Compact'), isCompactOnly: true }];
  inject('active', rows);
  assert.match(active.querySelector(barSelector).innerHTML, /Reply/);
  assert.match(activePane.querySelector(compactSelector).innerHTML, /Compact/);
  assert.ok(!unknown.querySelector(barSelector));
  assert.ok(!unknownPane.querySelector(compactSelector));

  activePane.remove();
  inject('active', rows);
  assert.ok(unknown.querySelector(barSelector));
  assert.ok(unknownPane.querySelector(compactSelector));
});

test('a marked pane can get its cascade ID from its committed parent component', () => {
  const { body, inject } = setupHud();
  const activePane = element('div', 'chat-pane');
  const unknownPane = element('div', 'chat-pane');
  const app = { memoizedProps: { cascadeId: 'active' } };
  const stale = { return: app, memoizedProps: { cascadeId: 'stale' } };
  const current = { return: app, memoizedProps: { cascadeId: 'active' } };
  current.stateNode = stale.stateNode = { current };
  current.alternate = stale;
  stale.alternate = current;

  for (const [pane, owner] of [[activePane, stale], [unknownPane, { return: app }]]) {
    body.appendChild(pane);
    const paneFiber = { stateNode: pane, return: owner, memoizedProps: {} };
    pane.__reactFiber$test = paneFiber;
    addToolbar(pane, '', 12).__reactFiber$test.return = paneFiber;
    const host = element('div', 'user-input-step');
    const bubble = element('div', 'user-message-bubble');
    pane.appendChild(host);
    host.appendChild(bubble);
    bubble.__reactFiber$test = { return: paneFiber, memoizedProps: { metadata: stepMeta(5) } };
  }

  inject('active', [reply(10, 13), { ...reply(5, 6, 'Compact'), isCompactOnly: true }]);
  assert.match(activePane.querySelector(barSelector)?.innerHTML ?? '', /Reply/);
  assert.match(activePane.querySelector(compactSelector)?.innerHTML ?? '', /Compact/);
  assert.equal(unknownPane.querySelector(barSelector), null);
  assert.equal(unknownPane.querySelector(compactSelector), null);
});

test('sibling pane hosts cannot borrow the shared App cascade ID', () => {
  const { body, inject } = setupHud();
  const app = { memoizedProps: { cascadeId: 'active' } };
  const mounted = [];
  for (const cascadeId of ['active', undefined]) {
    const pane = element('div', 'chat-pane');
    body.appendChild(pane);
    const paneFiber = { stateNode: pane, return: app, memoizedProps: {} };
    pane.__reactFiber$test = paneFiber;
    const trajectory = { return: paneFiber, memoizedProps: { trajectorySlice: { cascadeId } } };
    const toolbar = addToolbar(pane, '', 12);
    toolbar.__reactFiber$test.return = trajectory;
    const host = element('div', 'user-input-step');
    const bubble = element('div', 'user-message-bubble');
    pane.appendChild(host);
    host.appendChild(bubble);
    bubble.__reactFiber$test = { return: trajectory, memoizedProps: { metadata: stepMeta(5) } };
    mounted.push({ toolbar, host });
  }

  inject('active', [reply(10, 13), { ...reply(5, 6, 'Compact'), isCompactOnly: true }]);
  assert.match(mounted[0].toolbar.querySelector(barSelector)?.innerHTML ?? '', /Reply/);
  assert.match(mounted[0].host.querySelector(compactSelector)?.innerHTML ?? '', /Compact/);
  assert.ok(!mounted[1].toolbar.querySelector(barSelector));
  assert.ok(!mounted[1].host.querySelector(compactSelector));
});

test('reference-only toolbar steps use the marked pane parent’s committed trajectory', () => {
  const { body, inject } = setupHud();
  const pane = element('div', 'chat-pane');
  body.appendChild(pane);
  const step = {};
  const current = { memoizedProps: { cascadeId: 'active', trajectorySteps: [step], trajectoryLength: 13 } };
  const stale = { memoizedProps: { cascadeId: 'stale', trajectorySteps: [step], trajectoryLength: 5 } };
  current.stateNode = stale.stateNode = { current };
  current.alternate = stale;
  stale.alternate = current;
  const paneFiber = { stateNode: pane, return: stale, memoizedProps: { trajectorySlice: {} } };
  pane.__reactFiber$test = paneFiber;
  const toolbar = addToolbar(pane, '', 12);
  toolbar.__reactFiber$test.return = paneFiber;
  toolbar.__reactFiber$test.memoizedProps.steps = [step];
  const rows = [reply(0, 0, 'First step'), reply(4, 4, 'Earlier turn'), reply(12, 12)];

  inject('active', rows);
  assert.match(toolbar.querySelector(barSelector)?.innerHTML ?? '', /Reply/);

  paneFiber.memoizedProps.cascadeId = 'active';
  current.memoizedProps = {
    cascadeId: 'active',
    trajectorySlice: { stepsInSlice: [step], totalStepsLength: 5 },
  };
  inject('active', rows);
  assert.match(toolbar.querySelector(barSelector)?.innerHTML ?? '', /Earlier turn/);

  current.memoizedProps = { cascadeId: 'active', trajectorySteps: [step] };
  inject('active', rows);
  assert.match(toolbar.querySelector(barSelector)?.innerHTML ?? '', /First step/);

  paneFiber.memoizedProps.trajectorySlice = { stepsInSlice: [step], totalStepsLength: 5 };
  inject('active', rows);
  assert.match(toolbar.querySelector(barSelector)?.innerHTML ?? '', /Earlier turn/);
});

test('distinct committed trajectories cannot inherit a shared app-level cascade ID', () => {
  const { body, inject } = setupHud();
  const app = { memoizedProps: { cascadeId: 'active' } };
  const active = addToolbar(body, '', 12);
  const unknown = addToolbar(body, '', 12);
  active.__reactFiber$test.return = {
    return: app,
    memoizedProps: { trajectorySlice: { cascadeId: 'active', stepsInSlice: [] } },
  };
  unknown.__reactFiber$test.return = {
    return: app,
    memoizedProps: { trajectorySlice: { stepsInSlice: [] } },
  };
  inject('active', [reply(10, 13)]);
  assert.ok(active.querySelector(barSelector));
  assert.ok(!unknown.querySelector(barSelector));
});

test('unmarked toolbars use IDs and steps from their nearest committed trajectory', () => {
  const { body, inject } = setupHud();
  const localStep = {};
  const outerStep = {};
  const app = {
    memoizedProps: { cascadeId: 'active', trajectorySteps: [localStep, outerStep], trajectoryLength: 13 },
  };
  const active = addToolbar(body, 'active');
  const outerId = addToolbar(body, '', 12);
  const outerIndex = addToolbar(body, 'active');
  const activeTrajectory = {
    return: app,
    memoizedProps: { trajectorySlice: { cascadeId: 'active', stepsInSlice: [localStep], totalStepsLength: 13 } },
  };
  active.__reactFiber$test.return = activeTrajectory;
  active.__reactFiber$test.memoizedProps.steps = [localStep];
  outerIndex.__reactFiber$test.return = activeTrajectory;
  outerIndex.__reactFiber$test.memoizedProps.steps = [outerStep];
  outerId.__reactFiber$test.return = {
    return: app,
    memoizedProps: { trajectorySlice: {} },
  };

  inject('active', [reply(12, 12), reply(11, 11, 'Wrong turn')]);
  assert.match(active.querySelector(barSelector)?.innerHTML ?? '', /Reply/);
  assert.ok(!outerId.querySelector(barSelector), 'an empty slice still prevents inheriting the app ID');
  assert.ok(!outerIndex.querySelector(barSelector), 'steps from the app trajectory cannot supply an index');
});

test('compact summaries follow committed bubble and pane metadata and ignore HUD-only mutations', () => {
  const { body, window, frames, inject, remove } = setupHud();
  const sharedHost = element('div', 'user-input-step');
  const activeHost = element('div');
  const otherHost = element('div');
  body.appendChild(sharedHost);
  sharedHost.appendChild(activeHost);
  sharedHost.appendChild(otherHost);
  const active = element('div', 'user-message-bubble');
  const other = element('div', 'user-message-bubble');
  activeHost.appendChild(active);
  otherHost.appendChild(other);
  const staleRoot = {};
  const currentRoot = {};
  staleRoot.stateNode = currentRoot.stateNode = { current: currentRoot };
  staleRoot.alternate = currentRoot;
  currentRoot.alternate = staleRoot;
  const stale = { return: staleRoot, memoizedProps: { cascadeId: 'previous', metadata: stepMeta(7) } };
  const current = { return: currentRoot, memoizedProps: { cascadeId: 'active', metadata: stepMeta(12) } };
  staleRoot.child = stale;
  currentRoot.child = current;
  stale.alternate = current;
  current.alternate = stale;
  active.__reactFiber$test = stale;
  other.__reactFiber$test = { memoizedProps: { cascadeId: 'other', metadata: stepMeta(12) } };
  const rows = [{ ...reply(12, 13, 'Compact'), isCompactOnly: true }];
  inject('active', rows);
  const bar = activeHost.querySelector(compactSelector);
  assert.ok(bar);
  assert.equal(otherHost.querySelector(compactSelector), null);
  assert.equal(sharedHost.querySelector(':scope > ' + compactSelector), null);

  window.__agyHudObserver.callback([{ target: activeHost, addedNodes: [bar], removedNodes: [bar] }]);
  assert.equal(frames.length, 0);
  current.memoizedProps = { cascadeId: 'active', metadata: stepMeta(15) };
  window.__agyHudObserver.callback([{ target: activeHost, addedNodes: [active], removedNodes: [] }]);
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(activeHost.querySelector(compactSelector), null);

  current.memoizedProps = { cascadeId: 'active', metadata: stepMeta(12) };
  inject('active', rows);
  assert.ok(activeHost.querySelector(compactSelector));
  inject('other', rows);
  assert.equal(activeHost.querySelector(compactSelector), null);
  assert.ok(otherHost.querySelector(compactSelector));
  remove();
  assert.equal(body.querySelectorAll(barSelector).length, 0);
});

function setupComposer() {
  const hud = setupHud();
  const { body, window } = hud;
  window.innerWidth = 800;
  window.innerHeight = 600;
  const card = element('div');
  const input = element('textarea');
  const mode = element('button');
  const send = element('button');
  const sidebar = element('button', 'toggle-aux-sidebar');
  body.appendChild(card);
  body.appendChild(sidebar);
  card.appendChild(input);
  card.appendChild(mode);
  card.appendChild(send);
  card.getBoundingClientRect = () => ({ top: 480, bottom: 600, width: 600, height: 120 });
  input.getBoundingClientRect = () => ({ top: 495, bottom: 530, width: 600, height: 35 });
  mode.getBoundingClientRect = send.getBoundingClientRect = sidebar.getBoundingClientRect =
    () => ({ left: 600, right: 640, top: 550, bottom: 580, width: 40, height: 30 });
  mode.textContent = 'Turbo';
  send.textContent = 'Send';
  return { ...hud, sidebar };
}

test('the composer keeps 5h and weekly labels distinct when the server omits the 5h bucket', () => {
  const { document, inject } = setupComposer();
  function render(buckets, key = 'gemini', showWeekly = true) {
    const snapshot = assembleHudSnapshot({
      quotaSummary: { available: true, groups: [{ key, buckets }] },
    });
    inject('active', [], snapshot, {
      pillItems: [{ id: 'quota', enabled: true }, { id: 'weeklyQuota', enabled: showWeekly }],
    });
    return document.getElementById(HUD_ROOT_ID).innerHTML.replace(/<[^>]+>/g, '');
  }
  const exhausted = { window: 'weekly', remainingPct: 0 };
  const available = { window: 'weekly', remainingPct: 52 };
  assert.equal(render([exhausted]), '5h 0%·周 0%');
  assert.equal(render([exhausted], 'gpt_claude', false), '5h 0%');
  assert.equal(render([exhausted], 'argon'), '周 0%');
  assert.equal(render([available]), '周 52%');
  assert.equal(render([available], 'argon', false), '周 52%');
  assert.equal(render([{ window: 'other', rawWindow: 'daily', remainingPct: 25 }, available]), '日 25%·周 52%');
  assert.equal(render([{ window: '5h', remainingPct: 45 }, exhausted]), '5h 45%·周 0%');
});

test('the HUD uses one session token total and removal cancels pending sidebar work', () => {
  const { document, window, timers, listeners, inject, remove, sidebar } = setupComposer();
  let sidebarClicks = 0;
  sidebar.click = () => { sidebarClicks += 1; };

  inject('active', [], { spend: { sessionTotalTokens: 222 }, cache: { cumulativeTotalTokens: 111 } }, {
    pillItems: [{ id: 'tokens', enabled: true }],
    popoverSections: [{ id: 'speedAndCache', enabled: true }],
  });
  const popover = document.getElementById(HUD_POPOVER_ID);
  assert.match(document.getElementById(HUD_ROOT_ID).innerHTML, />222</);
  assert.match(popover.innerHTML, /总计花费<\/span><strong>222 ·/);
  assert.deepEqual([...listeners.keys()], ['mouseup', 'keydown', 'mousedown']);
  const click = { target: { closest: () => true }, preventDefault() {}, stopPropagation() {} };
  popover.onclick(click);
  const [oldCallback] = timers.values();
  const oldObserver = window.__agyHudObserver;
  delete oldObserver.__agyHudVersion;
  inject('active', []);
  assert.equal(oldObserver.disconnected, true);
  assert.notEqual(window.__agyHudObserver, oldObserver);
  assert.ok(window.__agyHudObserver.__agyHudVersion > 0);
  assert.equal(timers.size, 0);
  oldCallback();
  assert.equal(sidebarClicks, 0);
  for (const callbacks of listeners.values()) assert.equal(callbacks.size, 1);
  const newObserver = window.__agyHudObserver;
  inject('active', []);
  assert.equal(window.__agyHudObserver, newObserver);
  assert.equal(newObserver.disconnected, undefined);
  document.getElementById(HUD_POPOVER_ID).onclick(click);
  assert.equal(timers.size, 1);
  const [queuedCallback] = timers.values();
  remove();
  assert.equal(timers.size, 0);
  assert.equal(listeners.size, 0);
  queuedCallback();
  assert.equal(sidebarClicks, 0);
});

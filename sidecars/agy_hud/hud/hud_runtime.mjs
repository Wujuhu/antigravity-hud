/**
 * Self-contained HUD DOM/CSS injection builder for Antigravity composer bar.
 *
 * Design principles:
 *   - Restrained Antigravity-native neutral palette (no neon/flashy accents).
 *   - Zero redundant secondary labels or verbose descriptions.
 *   - Single combined context bar showing both window occupancy and 5-part breakdown.
 *   - Unified compact ring gauges for all quota windows (5h, weekly, or any tier-specific
 *     buckets returned for Free / Pro / Ultra accounts) with zero horizontal quota bars.
 */

export const HUD_ROOT_ID = 'agy-hud-composer-root';
export const HUD_POPOVER_ID = 'agy-hud-hover-popover';
export const HUD_STYLE_ID = 'agy-hud-injected-style';
const HUD_RUNTIME_VERSION = 1;

const removeHud = `
    if (window.__agyHudObserver) window.__agyHudObserver.disconnect();
    window.__agyHudObserver = null;
    window.__agyHudRuntimeVersion = null;
    window.__agyHudLatestRender = null;
    window.__agyHudConversationId = null;
    window.__agyHudSidecarOpSeq = (window.__agyHudSidecarOpSeq || 0) + 1;
    clearTimeout(window.__agyHudSidecarTimer);
    window.__agyHudSidecarTimer = null;
    if (typeof window.__agyHudUnbindHover === 'function') window.__agyHudUnbindHover();
    window.__agyHudUnbindHover = null;
    window.__agyHudPopPointerDown = false;
    var ids = [${JSON.stringify(HUD_ROOT_ID)}, ${JSON.stringify(HUD_POPOVER_ID)}, ${JSON.stringify(HUD_STYLE_ID)}];
    for (var i = 0; i < ids.length; i++) {
      var el = document.getElementById(ids[i]);
      if (el && el.parentNode) el.parentNode.removeChild(el);
    }
    var bars = document.querySelectorAll('.agy-turn-summary-bar');
    for (var b = 0; b < bars.length; b++) bars[b].remove();
    if (document.documentElement) {
      document.documentElement.removeAttribute('data-agy-hud-compact');
      document.documentElement.style.removeProperty('--agy-hud-lh');
      document.documentElement.style.removeProperty('--agy-hud-block-gap');
      document.documentElement.style.removeProperty('--agy-hud-list-gap');
    }`;

export function buildHudCss() {
  return `
#${HUD_ROOT_ID} {
  --hud-bg: transparent;
  --hud-bg-hover: rgba(255, 255, 255, 0.08);
  --hud-border: rgba(255, 255, 255, 0.16);
  --hud-text: #e2e4e9;
  --hud-muted: #8b909a;
  --hud-sep: rgba(255, 255, 255, 0.22);
  --hud-track: rgba(255, 255, 255, 0.14);
  --hud-accent: #8ab4f8;
  --hud-warn: #e0a84b;
  --hud-danger: #e06c75;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  margin-right: 4px;
  border-radius: 999px;
  background: transparent;
  border: 1px solid transparent;
  color: var(--hud-text);
  font-family: inherit;
  font-size: var(--hud-font-size, 0.85714rem);
  font-weight: var(--hud-font-weight, inherit);
  line-height: var(--hud-line-height, 1.3333);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: default;
  user-select: none;
  flex-shrink: 0;
  transition: background 140ms ease, border-color 140ms ease;
  box-sizing: border-box;
}
#${HUD_ROOT_ID}:hover {
  background: var(--hud-bg-hover);
  border-color: var(--hud-border);
}
#${HUD_ROOT_ID}[data-agy-theme="light"] {
  --hud-bg: transparent;
  --hud-bg-hover: rgba(0, 0, 0, 0.055);
  --hud-border: rgba(0, 0, 0, 0.16);
  --hud-text: #18191b;
  --hud-muted: #6b707a;
  --hud-sep: rgba(0, 0, 0, 0.2);
  --hud-track: rgba(0, 0, 0, 0.12);
  --hud-accent: #1a73e8;
  --hud-warn: #b06000;
  --hud-danger: #c5221f;
}
#${HUD_ROOT_ID}[data-agy-theme="light"]:hover {
  background: var(--hud-bg-hover);
  border-color: var(--hud-border);
}
#${HUD_ROOT_ID} .agy-hud-seg {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
#${HUD_ROOT_ID} .agy-hud-sep {
  color: var(--hud-sep);
  font-size: 10px;
}
#${HUD_ROOT_ID} .agy-hud-muted {
  color: var(--hud-muted);
}
#${HUD_ROOT_ID} .agy-hud-ring {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  transform: rotate(-90deg);
}
#${HUD_ROOT_ID} .agy-hud-model {
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
}

#${HUD_POPOVER_ID} {
  --pop-bg: #16181d;
  --pop-border: rgba(255, 255, 255, 0.1);
  --pop-divider: rgba(255, 255, 255, 0.07);
  --pop-text: #e8eaed;
  --pop-muted: #8b909a;
  --pop-track: rgba(255, 255, 255, 0.1);
  --pop-accent: #8ab4f8;
  --pop-good: #81c995;
  --pop-warn: #e0a84b;
  --pop-danger: #e06c75;
  position: fixed;
  z-index: 2147483000;
  width: 360px;
  max-width: calc(100vw - 24px);
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--pop-bg);
  border: 1px solid var(--pop-border);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
  color: var(--pop-text);
  font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 12px;
  line-height: 1.4;
  font-variant-numeric: tabular-nums;
  box-sizing: border-box;
  opacity: 0;
  transform: translateY(4px);
  pointer-events: none;
  transition: opacity 120ms ease, transform 120ms ease;
}
#${HUD_POPOVER_ID}.is-visible {
  opacity: 1;
  transform: translateY(0);
  pointer-events: auto;
}
#${HUD_POPOVER_ID}::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  top: 100%;
  height: 22px;
}
#${HUD_POPOVER_ID}[data-agy-theme="light"] {
  --pop-bg: #ffffff;
  --pop-border: rgba(0, 0, 0, 0.1);
  --pop-divider: rgba(0, 0, 0, 0.07);
  --pop-text: #18191b;
  --pop-muted: #6b707a;
  --pop-track: rgba(0, 0, 0, 0.09);
  --pop-accent: #1a73e8;
  --pop-good: #188038;
  --pop-warn: #b06000;
  --pop-danger: #c5221f;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.12);
}
#${HUD_POPOVER_ID} .agy-sec {
  padding: 9px 0;
  border-top: 1px solid var(--pop-divider);
}
#${HUD_POPOVER_ID} .agy-sec:first-child {
  padding-top: 0;
  border-top: none;
}
#${HUD_POPOVER_ID} .agy-sec:last-child {
  padding-bottom: 0;
}
#${HUD_POPOVER_ID} .agy-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
#${HUD_POPOVER_ID} .agy-title {
  font-weight: 500;
  font-size: 11.5px;
  color: var(--pop-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#${HUD_POPOVER_ID} .agy-muted {
  color: var(--pop-muted);
  font-size: 11px;
}
#${HUD_POPOVER_ID} .agy-ctx-stat {
  color: var(--pop-text);
  font-size: 11.5px;
  font-weight: 400;
}
#${HUD_POPOVER_ID} .agy-bar-track {
  width: 100%;
  height: 5px;
  margin-top: 7px;
  border-radius: 999px;
  background: var(--pop-track);
  overflow: hidden;
  display: flex;
}
#${HUD_POPOVER_ID} .agy-bar-seg {
  height: 100%;
  flex-shrink: 0;
}
#${HUD_POPOVER_ID} .agy-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  margin-top: 7px;
}
#${HUD_POPOVER_ID} .agy-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--pop-muted);
}
#${HUD_POPOVER_ID} .agy-legend-item strong {
  color: var(--pop-text);
  font-weight: 500;
}
#${HUD_POPOVER_ID} .agy-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}
#${HUD_POPOVER_ID} .agy-metrics-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px 16px;
}
#${HUD_POPOVER_ID} .agy-kv {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 11px;
}
#${HUD_POPOVER_ID} .agy-kv span {
  color: var(--pop-muted);
  white-space: nowrap;
}
#${HUD_POPOVER_ID} .agy-kv strong {
  font-weight: 500;
  color: var(--pop-text);
  white-space: nowrap;
}
#${HUD_POPOVER_ID} .agy-quota-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
#${HUD_POPOVER_ID} .agy-quota-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 11px;
}
#${HUD_POPOVER_ID} .agy-quota-name {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-weight: 500;
  color: var(--pop-text);
  white-space: nowrap;
}
#${HUD_POPOVER_ID} .agy-quota-buckets {
  display: grid;
  grid-template-columns: 112px 108px;
  align-items: center;
  gap: 4px 10px;
}
#${HUD_POPOVER_ID} .agy-q-bucket {
  display: grid;
  grid-template-columns: 14px 16px 32px 1fr;
  align-items: center;
  column-gap: 4px;
  white-space: nowrap;
}
#${HUD_POPOVER_ID} .agy-q-lbl {
  color: var(--pop-muted);
  font-size: 11px;
  text-align: left;
}
#${HUD_POPOVER_ID} .agy-q-pct {
  text-align: left;
  font-variant-numeric: tabular-nums;
}
#${HUD_POPOVER_ID} .agy-q-dur {
  color: var(--pop-muted);
  font-size: 11px;
  text-align: left;
  font-variant-numeric: tabular-nums;
}
#${HUD_POPOVER_ID} .agy-q-ring {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  transform: rotate(-90deg);
}
#${HUD_POPOVER_ID} .agy-head-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
#${HUD_POPOVER_ID} .agy-sidecar-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin-right: -3px;
  padding: 0;
  border: none;
  background: transparent;
  border-radius: 5px;
  color: var(--pop-muted);
  text-decoration: none;
  cursor: pointer;
  flex-shrink: 0;
  transition: color 120ms ease, background 120ms ease;
}
#${HUD_POPOVER_ID} .agy-sidecar-icon:hover {
  color: var(--pop-text);
  background: var(--pop-track);
}

/* Per-turn summary inline with the host feedback toolbar (aligned left, actions right, responsive wrap) */
[data-testid="cascade-system-message-toolbar"] > div:has(> .agy-turn-summary-bar) {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
}
.agy-turn-summary-bar {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px 6px;
  margin-right: auto;
  padding-left: 4px;
  font-family: inherit;
  font-size: 0.85714rem;
  font-weight: 350;
  line-height: 1.3333;
  font-variant-numeric: tabular-nums;
  color: var(--muted-foreground, rgba(168, 169, 178, 0.92));
  box-sizing: border-box;
  user-select: text;
}
.agy-turn-summary-bar.agy-compact-turn-bar {
  display: flex;
  width: 100%;
  align-self: flex-start;
  margin: 2px 0 0;
  padding-left: 4px;
}
.agy-turn-summary-bar .agy-turn-sep {
  opacity: 0.42;
  user-select: none;
}
.agy-turn-summary-bar[data-agy-theme="light"] {
  color: var(--muted-foreground, rgba(82, 88, 99, 0.88));
}
.agy-turn-summary-bar .agy-turn-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}
.agy-turn-summary-bar .agy-turn-model {
  color: var(--foreground, rgba(232, 234, 237, 0.92));
  font-weight: 500;
}
.agy-turn-summary-bar[data-agy-theme="light"] .agy-turn-model {
  color: var(--foreground, rgba(24, 25, 27, 0.9));
}
.agy-turn-summary-bar .agy-turn-effort {
  padding: 0 6px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.08);
  color: var(--muted-foreground, rgba(200, 203, 210, 0.9));
  font-size: 0.75rem;
  line-height: 1.45;
}
.agy-turn-summary-bar[data-agy-theme="light"] .agy-turn-effort {
  background: rgba(0, 0, 0, 0.06);
  color: var(--muted-foreground, rgba(64, 69, 79, 0.9));
}
.agy-turn-summary-bar .agy-turn-val {
  color: inherit;
}

/* Optional compact layout rules adapted from WhiteBr1ck/agy-powertools (MIT License) */
html[data-agy-hud-compact="1"] [data-testid="agent-response"],
html[data-agy-hud-compact="1"] [data-testid="agent-response"] :is([data-markdown-root], p, li, pre, code, button, .text-base, .text-sm, .text-compact),
html[data-agy-hud-compact="1"] [data-testid="cascade-system-message-toolbar"],
html[data-agy-hud-compact="1"] [data-testid="cascade-system-message-toolbar"] :is([data-markdown-root], p, pre, code, button, .text-base),
html[data-agy-hud-compact="1"] [data-testid="user-input-step"],
html[data-agy-hud-compact="1"] [data-testid="user-input-step"] .text-base {
  line-height: var(--agy-hud-lh, 1.4) !important;
}
html[data-agy-hud-compact="1"] [data-testid="agent-response"] :is([data-testid="worked-for-collapsible"], [data-testid="tool-group-collapsible"], div.group.min-h-8) {
  min-height: 24px;
  padding-block: 2px;
}
html[data-agy-hud-compact="1"] [data-testid="agent-response"] [data-testid="cascade-system-message-toolbar"],
html[data-agy-hud-compact="1"] [data-testid="cascade-system-message-toolbar"] {
  gap: 4px;
}
html[data-agy-hud-compact="1"] [data-testid="agent-response"] [data-markdown-root] {
  gap: 0;
}
html[data-agy-hud-compact="1"] [data-testid="agent-response"] [data-markdown-root] :is(p, ul, ol, blockquote) {
  margin-block: 0;
}
html[data-agy-hud-compact="1"] [data-testid="agent-response"] [data-markdown-root] > :not(style) + :not(style) {
  margin-block-start: var(--agy-hud-block-gap, 8px);
}
html[data-agy-hud-compact="1"] [data-testid="agent-response"] [data-markdown-root] :is(h1, h2, h3, h4, h5, h6) {
  line-height: var(--agy-hud-lh, 1.4);
}
html[data-agy-hud-compact="1"] [data-testid="agent-response"] [data-markdown-root] li {
  margin-block: var(--agy-hud-list-gap, 2px);
}
html[data-agy-hud-compact="1"] [data-testid="agent-response"] [data-markdown-root] :is(li, blockquote) > :not(style) + :not(style) {
  margin-block-start: calc(var(--agy-hud-block-gap, 8px) * 0.75);
}
html[data-agy-hud-compact="1"] [data-testid="user-input-step"] {
  padding-top: 0.75rem;
}
@layer theme {
  html[data-agy-hud-compact="1"] [data-testid="agent-response"] [data-markdown-root] :is(h1, h2, h3, h4, h5, h6) {
    margin-block: calc(var(--agy-hud-block-gap, 8px) + 4px) 0 !important;
  }
  html[data-agy-hud-compact="1"] [data-testid="agent-response"] [data-markdown-root] blockquote > :first-child {
    margin-block-start: 0 !important;
  }
  html[data-agy-hud-compact="1"] [data-testid="agent-response"] [data-markdown-root] hr {
    margin-block: calc(var(--agy-hud-block-gap, 8px) + 4px) !important;
  }
  html[data-agy-hud-compact="1"] [data-testid="agent-response"] [data-markdown-root] hr + :not(style),
  html[data-agy-hud-compact="1"] [data-testid="agent-response"] [data-markdown-root] > :first-child,
  html[data-agy-hud-compact="1"] [data-testid="agent-response"] [data-markdown-root] > style + :not(style) {
    margin-block-start: 0 !important;
  }
  html[data-agy-hud-compact="1"] [data-testid="agent-response"] [data-markdown-root] > :last-child {
    margin-block-end: 0 !important;
  }
}
`;
}

/**
 * Build the self-contained browser JS expression executed via CDP `Runtime.evaluate`.
 */
export function buildHudInjectExpression(snapshot, config) {
  const payloadJson = JSON.stringify({
    runtimeVersion: HUD_RUNTIME_VERSION,
    snapshot: snapshot || {},
    config: config || {},
    css: buildHudCss(),
    ids: {
      root: HUD_ROOT_ID,
      popover: HUD_POPOVER_ID,
      style: HUD_STYLE_ID,
    },
  });

  return `(function(DATA) {
  try {
    var IDS = DATA.ids;
    var snap = DATA.snapshot || {};
    var cfg = DATA.config || {};
    if (window.__agyHudRuntimeVersion !== DATA.runtimeVersion ||
        (window.__agyHudObserver && window.__agyHudObserver.__agyHudVersion !== DATA.runtimeVersion)) {
      (function() { ${removeHud} })();
      window.__agyHudRuntimeVersion = DATA.runtimeVersion;
    }

    function esc(s) {
      return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function fmtTok(n) {
      var v = Number(n || 0);
      if (!Number.isFinite(v) || v <= 0) return '0';
      if (v >= 1000000) return (v / 1000000).toFixed(2).replace(/\\.00$/, '') + 'M';
      if (v >= 10000) return (v / 1000).toFixed(1).replace(/\\.0$/, '') + 'k';
      if (v >= 1000) return (v / 1000).toFixed(1) + 'k';
      return String(Math.round(v));
    }

    function sessionTotalTokens() {
      return Number((snap.spend || {}).sessionTotalTokens ?? (snap.cache || {}).cumulativeTotalTokens ?? 0);
    }

    function fmtDur(ms) {
      var v = Number(ms);
      if (!Number.isFinite(v) || v <= 0) return '';
      var totalMin = Math.ceil(v / 60000);
      if (totalMin < 60) return totalMin + 'm';
      var hours = Math.floor(totalMin / 60);
      var mins = totalMin % 60;
      if (hours >= 24) {
        var days = Math.floor(hours / 24);
        var remH = hours % 24;
        return remH > 0 ? days + 'd' + remH + 'h' : days + 'd';
      }
      return mins > 0 ? hours + 'h' + mins + 'm' : hours + 'h';
    }

    function detectTheme() {
      try {
        var bg = window.getComputedStyle(document.body).backgroundColor || '';
        var m = bg.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/i);
        if (m) {
          var lum = (Number(m[1]) * 299 + Number(m[2]) * 587 + Number(m[3]) * 114) / 1000;
          return lum > 140 ? 'light' : 'dark';
        }
      } catch (e) {}
      return 'dark';
    }

    function ctxColor(pct) {
      if (pct >= 85) return 'var(--hud-danger)';
      if (pct >= 65) return 'var(--hud-warn)';
      return 'var(--hud-accent)';
    }

    function quotaRingColor(pct) {
      if (pct == null) return 'var(--pop-muted)';
      if (pct <= 15) return 'var(--pop-danger)';
      if (pct <= 35) return 'var(--pop-warn)';
      return 'var(--pop-good)';
    }

    function makeRingSvg(cls, pct, strokeColor, trackVar) {
      var r = 5.2;
      var circ = 2 * Math.PI * r;
      var clamped = Math.max(0, Math.min(100, Number(pct || 0)));
      var dash = (clamped / 100) * circ;
      return (
        '<svg class="' + cls + '" viewBox="0 0 14 14" aria-hidden="true">' +
          '<circle cx="7" cy="7" r="' + r + '" fill="none" stroke="' + trackVar + '" stroke-width="1.8"></circle>' +
          '<circle cx="7" cy="7" r="' + r + '" fill="none" stroke="' + strokeColor + '" stroke-width="1.8" stroke-linecap="round" stroke-dasharray="' + dash.toFixed(1) + ' ' + circ.toFixed(1) + '"></circle>' +
        '</svg>'
      );
    }

    var styleEl = document.getElementById(IDS.style);
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = IDS.style;
      (document.head || document.documentElement).appendChild(styleEl);
    }
    if (styleEl.textContent !== DATA.css) {
      styleEl.textContent = DATA.css;
    }

    function findComposerAnchor() {
      var vh = window.innerHeight || 0;
      var vw = window.innerWidth || 0;
      if (vh < 240 || vw < 320) return null;

      var inputs = document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]');
      var bestInput = null;
      var bestBottom = -1;
      for (var i = 0; i < inputs.length; i++) {
        var ir = inputs[i].getBoundingClientRect();
        if (!ir || ir.width < 150 || ir.height < 14) continue;
        if (ir.bottom < vh - 290 || ir.top > vh - 10) continue;
        if (ir.bottom > bestBottom) {
          bestBottom = ir.bottom;
          bestInput = inputs[i];
        }
      }
      if (!bestInput) return null;

      var card = bestInput;
      var chosenBtn = null;
      var cardRect = null;
      var MODE_RE = /turbo|planning|fast|auto|strict|review|proceed|sandbox|permission|ask|\\u6781\\u901f|\\u89c4\\u5212|\\u5feb\\u901f|\\u81ea\\u52a8|\\u4e25\\u683c|\\u5ba1\\u67e5|\\u6743\\u9650/i;
      var MIC_RE = /microphone|voice|dictate|speech|audio|\\u9ea6\\u514b\\u98ce|\\u8bed\\u97f3/i;
      var SEND_RE = /send|stop|submit|cancel|\\u53d1\\u9001|\\u505c\\u6b62/i;

      for (var up = 0; up < 6 && card && card.parentElement && card.parentElement !== document.body; up++) {
        card = card.parentElement;
        var cr = card.getBoundingClientRect();
        if (cr.height < 48 || cr.height > 380 || cr.width < 200) continue;
        var btns = card.querySelectorAll('button');
        if (btns.length < 2) continue;

        var modeBtn = null, micBtn = null, sendBtn = null;
        var rightRowBtns = [];
        for (var bi = 0; bi < btns.length; bi++) {
          var b = btns[bi];
          if (b.closest && b.closest('#' + IDS.root)) continue;
          var br = b.getBoundingClientRect();
          if (!br || br.width < 14 || br.height < 14 || br.top < cr.top + cr.height * 0.35) continue;
          rightRowBtns.push({ el: b, r: br });
          var label = ((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '')).trim();
          if (!modeBtn && MODE_RE.test(label) && br.width <= 180) modeBtn = b;
          else if (!micBtn && MIC_RE.test(label) && br.width <= 56) micBtn = b;
          else if (!sendBtn && SEND_RE.test(label) && br.width <= 56) sendBtn = b;
        }

        if (!modeBtn && micBtn) {
          var mr = micBtn.getBoundingClientRect();
          var mcy = (mr.top + mr.bottom) / 2;
          for (var ri = 0; ri < rightRowBtns.length; ri++) {
            var cand = rightRowBtns[ri];
            if (cand.el === micBtn) continue;
            var ccy = (cand.r.top + cand.r.bottom) / 2;
            if (Math.abs(ccy - mcy) <= 12 && cand.r.right <= mr.left + 2 && mr.left - cand.r.right <= 24 && cand.r.width <= 52) {
              modeBtn = cand.el;
              break;
            }
          }
        }

        chosenBtn = modeBtn || micBtn || sendBtn;
        if (chosenBtn) {
          cardRect = cr;
          break;
        }
      }

      if (!chosenBtn || !chosenBtn.parentElement) return null;
      return { parent: chosenBtn.parentElement, before: chosenBtn, cardWidth: cardRect ? cardRect.width : 600 };
    }

    function renderPillHtml(cardWidth) {
      var ctx = snap.context || {};
      var spd = snap.speed || {};
      var cac = snap.cache || {};
      var qta = snap.quota || {};
      var mdl = snap.model || {};
      var pct = Number(ctx.usedPercent || 0);
      var pctRound = Math.round(pct);
      var fmt = cfg.contextDisplayFormat || 'percent';

      var ordered = Array.isArray(cfg.pillItems) ? cfg.pillItems : [];
      var activeIds = [];
      for (var i = 0; i < ordered.length; i++) {
        if (ordered[i] && ordered[i].enabled) activeIds.push(ordered[i].id);
      }
      if (activeIds.length === 0) activeIds = ['context'];

      var maxCount = cardWidth < 420 ? 2 : cardWidth < 540 ? 3 : activeIds.length;
      var segments = [];

      for (var k = 0; k < activeIds.length && segments.length < maxCount; k++) {
        var id = activeIds[k];
        // Keep weekly-only plans visible without rendering the same quota twice.
        if (id === 'quota' && qta.activeFiveHourPct == null && !activeIds.includes('weeklyQuota')) {
          id = 'weeklyQuota';
        }
        if (id === 'context') {
          var ctxText = fmt === 'tokens'
            ? fmtTok(ctx.usedTokens)
            : fmt === 'both'
              ? pctRound + '% ' + fmtTok(ctx.usedTokens)
              : pctRound + '%';
          segments.push(
            '<span class="agy-hud-seg">' +
              makeRingSvg('agy-hud-ring', pct, ctxColor(pct), 'var(--hud-track)') +
              '<span>' + esc(ctxText) + '</span>' +
            '</span>'
          );
        } else if (id === 'speed') {
          var sVal = (spd.latestTokPerSec != null ? Math.round(spd.latestTokPerSec) : 0) + ' tok/s';
          segments.push('<span class="agy-hud-seg">' + esc(sVal) + '</span>');
        } else if (id === 'quota') {
          if (qta.available && qta.activeFiveHourPct != null) {
            var qColor = qta.activeFiveHourPct <= 15 ? 'var(--hud-danger)' : qta.activeFiveHourPct <= 35 ? 'var(--hud-warn)' : 'var(--hud-text)';
            var qLbl = qta.primaryBucketLabel || '5h';
            segments.push('<span class="agy-hud-seg" style="color:' + qColor + '"><span class="agy-hud-muted">' + esc(qLbl) + '</span> ' + esc(qta.activeFiveHourPct) + '%</span>');
          }
        } else if (id === 'weeklyQuota') {
          if (qta.available && qta.activeWeeklyPct != null) {
            var wColor = qta.activeWeeklyPct <= 15 ? 'var(--hud-danger)' : qta.activeWeeklyPct <= 35 ? 'var(--hud-warn)' : 'var(--hud-text)';
            segments.push('<span class="agy-hud-seg" style="color:' + wColor + '"><span class="agy-hud-muted">周</span> ' + esc(qta.activeWeeklyPct) + '%</span>');
          }
        } else if (id === 'cache') {
          if (cac.lastHitPct != null) {
            segments.push('<span class="agy-hud-seg"><span class="agy-hud-muted">缓存</span> ' + esc(Math.round(cac.lastHitPct)) + '%</span>');
          }
        } else if (id === 'tokens') {
          segments.push('<span class="agy-hud-seg">' + esc(fmtTok(sessionTotalTokens())) + '</span>');
        } else if (id === 'model') {
          var mName = mdl.label || mdl.id;
          if (mName && mName !== '待会话开始') {
            segments.push('<span class="agy-hud-seg agy-hud-muted agy-hud-model">' + esc(mName) + '</span>');
          }
        }
      }

      if (segments.length === 0) {
        segments.push('<span class="agy-hud-seg">AGY HUD</span>');
      }
      return segments.join('<span class="agy-hud-sep">·</span>');
    }

    function renderPopoverHtml() {
      var ctx = snap.context || {};
      var spd = snap.speed || {};
      var cac = snap.cache || {};
      var qta = snap.quota || {};
      var mdl = snap.model || {};
      var sections = Array.isArray(cfg.popoverSections) ? cfg.popoverSections : [];
      var blocks = [];

      for (var i = 0; i < sections.length; i++) {
        var sec = sections[i];
        if (!sec || !sec.enabled) continue;

        if (sec.id === 'context') {
          var pct = Number(ctx.usedPercent || 0);
          var list = Array.isArray(ctx.breakdown) ? ctx.breakdown : [];
          var segs = '';
          var legends = '';
          for (var b = 0; b < list.length; b++) {
            var item = list[b];
            var wp = Number(item.windowPct != null ? item.windowPct : (pct * Number(item.pct || 0) / 100));
            if (wp > 0) {
              segs += '<div class="agy-bar-seg" style="width:' + Math.min(100, wp).toFixed(2) + '%;background:' + esc(item.color) + '" title="' + esc(item.label + ' ' + fmtTok(item.tokens)) + '"></div>';
            }
            if (Number(item.tokens || 0) > 0) {
              legends +=
                '<span class="agy-legend-item">' +
                  '<span class="agy-dot" style="background:' + esc(item.color) + '"></span>' +
                  esc(item.label) + ' <strong>' + esc(fmtTok(item.tokens)) + '</strong>' +
                '</span>';
            }
          }
          var compCount = Number(ctx.compactionCount || 0);
          var compHtml = compCount > 0 ? ' · 压缩 ' + esc(compCount) + '次' : '';
          var hasAuxToggle = Boolean(document.querySelector('[data-testid="toggle-aux-sidebar"]'));
          var sidecarTitle = hasAuxToggle ? '打开/关闭右侧 AGY HUD 侧边栏' : '进入任意对话后可打开右侧 AGY HUD 侧边栏';
          var sidecarBtn =
            '<button type="button" class="agy-sidecar-icon" data-agy-action="open-sidecar" title="' + sidecarTitle + '" aria-label="' + sidecarTitle + '"' + (hasAuxToggle ? '' : ' style="opacity:0.45"') + '>' +
              '<svg viewBox="0 0 16 16" width="12.5" height="12.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
                '<rect x="2" y="2.5" width="12" height="11" rx="2"/>' +
                '<line x1="10" y1="2.5" x2="10" y2="13.5"/>' +
              '</svg>' +
            '</button>';
          blocks.push(
            '<div class="agy-sec">' +
              '<div class="agy-row">' +
                '<span class="agy-title">' + esc(mdl.label || mdl.id || '上下文') + '</span>' +
                '<span class="agy-head-right">' +
                  '<span class="agy-ctx-stat">' + esc(fmtTok(ctx.usedTokens)) + ' / ' + esc(fmtTok(ctx.contextLimit)) + ' · ' + esc(pct.toFixed(1)) + '%' + compHtml + '</span>' +
                  sidecarBtn +
                '</span>' +
              '</div>' +
              '<div class="agy-bar-track">' + segs + '</div>' +
              (legends ? '<div class="agy-legend">' + legends + '</div>' : '') +
            '</div>'
          );
        } else if (sec.id === 'speedAndCache') {
          var sp = snap.spend || {};
          var turnsArr = Array.isArray(snap.turns) ? snap.turns : [];
          var lastTurnFallback = turnsArr.length > 0 ? turnsArr[turnsArr.length - 1] : null;
          function fmtIntTtft(secVal) {
            var v = Number(secVal);
            if (!Number.isFinite(v) || v <= 0) return '';
            if (v < 1) return Math.round(v * 1000) + 'ms';
            return Math.round(v) + 's';
          }
          function fmtSpeedPair(ttftSec, tpsVal) {
            var tPart = fmtIntTtft(ttftSec);
            var sNum = Number(tpsVal);
            var sPart = tpsVal != null && Number.isFinite(sNum) && sNum > 0 ? Math.round(sNum) + ' tok/s' : '';
            if (tPart && sPart) return tPart + ' · ' + sPart;
            if (sPart) return sPart;
            if (tPart) return tPart;
            return '--';
          }
          var curSpeed = fmtSpeedPair(spd.lastTtftSec, spd.latestTokPerSec);
          var avgSpeed = fmtSpeedPair(spd.avgTtftSec, spd.avgTokPerSec);
          var lastHit = cac.lastHitPct != null ? cac.lastHitPct.toFixed(1) + '%' : '--';
          var totalHit = cac.sessionHitPct != null ? cac.sessionHitPct.toFixed(1) + '%' : '--';
          var turnTok = Number(
            sp.lastTurnTokens != null
              ? sp.lastTurnTokens
              : lastTurnFallback
                ? lastTurnFallback.totalTokens
                : 0,
          );
          var turnUsd = Number(
            sp.lastTurnCostUsd != null
              ? sp.lastTurnCostUsd
              : lastTurnFallback
                ? lastTurnFallback.totalCostUsd
                : 0,
          );
          var totalTok = sessionTotalTokens();
          var totalUsd = Number(sp.sessionTotalCostUsd != null ? sp.sessionTotalCostUsd : 0);
          var turnSpendText = turnTok > 0 ? fmtTok(turnTok) + ' · ' + fmtUsd(turnUsd) : '0 · $0.00';
          var totalSpendText = totalTok > 0 ? fmtTok(totalTok) + ' · ' + fmtUsd(totalUsd) : '0 · $0.00';
          blocks.push(
            '<div class="agy-sec">' +
              '<div class="agy-metrics-grid">' +
                '<div class="agy-kv"><span>本轮速率</span><strong>' + esc(curSpeed) + '</strong></div>' +
                '<div class="agy-kv"><span>本轮缓存</span><strong>' + esc(lastHit) + '</strong></div>' +
                '<div class="agy-kv"><span>会话均值</span><strong>' + esc(avgSpeed) + '</strong></div>' +
                '<div class="agy-kv"><span>总缓存</span><strong>' + esc(totalHit) + '</strong></div>' +
                '<div class="agy-kv"><span>本轮花费</span><strong>' + esc(turnSpendText) + '</strong></div>' +
                '<div class="agy-kv"><span>总计花费</span><strong>' + esc(totalSpendText) + '</strong></div>' +
              '</div>' +
            '</div>'
          );
        } else if (sec.id === 'quota') {
          var groups = Array.isArray(qta.groups) ? qta.groups : [];
          var qRows = '';
          if (qta.available && groups.length > 0) {
            for (var g = 0; g < groups.length; g++) {
              var grp = groups[g];
              var buckets = Array.isArray(grp.buckets) && grp.buckets.length > 0
                ? grp.buckets
                : [grp.fiveHour, grp.weekly].filter(Boolean);
              var bucketHtml = '';
              for (var bi = 0; bi < buckets.length; bi++) {
                var bk = buckets[bi];
                var bPct = bk && bk.remainingPct != null ? bk.remainingPct : null;
                var bDur = bk && !bk.isFull && bk.remainingMs ? fmtDur(bk.remainingMs) : '';
                var bLbl = bk.label || (bk.window === 'weekly' ? '周' : bk.window === '5h' ? '5h' : '');
                bucketHtml +=
                  '<span class="agy-q-bucket">' +
                    makeRingSvg('agy-q-ring', bPct != null ? bPct : 0, quotaRingColor(bPct), 'var(--pop-track)') +
                    '<span class="agy-q-lbl">' + esc(bLbl) + '</span>' +
                    '<span class="agy-q-pct">' + (bPct != null ? esc(bPct) + '%' : '--') + '</span>' +
                    '<span class="agy-q-dur">' + (bDur ? esc(bDur) : '') + '</span>' +
                  '</span>';
              }
              var activeDot = '<span class="agy-dot" style="background:var(--pop-accent)"></span>';
              qRows +=
                '<div class="agy-quota-row">' +
                  '<span class="agy-quota-name">' + activeDot + esc(grp.label) + '</span>' +
                  '<span class="agy-quota-buckets">' + bucketHtml + '</span>' +
                '</div>';
            }
          } else {
            qRows = '<div class="agy-muted">额度暂不可用</div>';
          }
          blocks.push(
            '<div class="agy-sec">' +
              '<div class="agy-quota-list">' + qRows + '</div>' +
            '</div>'
          );
        }
      }

      if (blocks.length === 0) {
        blocks.push('<div class="agy-sec agy-muted">无显示区块</div>');
      }
      return blocks.join('');
    }

    function positionPopover(pillEl, popEl) {
      var pr = pillEl.getBoundingClientRect();
      var pw = popEl.offsetWidth || 344;
      var ph = popEl.offsetHeight || 220;
      var left = pr.left + pr.width / 2 - pw / 2;
      left = Math.max(12, Math.min(window.innerWidth - pw - 12, left));
      var composerCard = pillEl.closest ? pillEl.closest('form, [class*="composer"], [class*="input"], .mock-composer') : null;
      var anchorTop = pr.top;
      if (composerCard) {
        var cr = composerCard.getBoundingClientRect();
        if (cr && cr.top < anchorTop && anchorTop - cr.top < 140) {
          anchorTop = cr.top;
        }
      }
      var top = anchorTop - ph - 10;
      if (top < 12) top = Math.max(12, pr.top - ph - 8);
      popEl.style.left = Math.round(left) + 'px';
      popEl.style.top = Math.round(top) + 'px';
    }

    function bindHoverEvents(pillEl, popEl) {
      if (pillEl.__agyHudBoundPopover === popEl) return;
      if (window.__agyHudUnbindHover) window.__agyHudUnbindHover();
      pillEl.__agyHudBoundPopover = popEl;

      // Freeze popover DOM innerHTML updates while pointer is pressed inside popover so click is never dropped
      popEl.onmousedown = function(ev) {
        if (ev.target && ev.target.closest && ev.target.closest('[data-agy-action="open-sidecar"]')) {
          window.__agyHudPopPointerDown = true;
          ev.stopPropagation();
        }
      };
      function releasePointer() {
        window.__agyHudPopPointerDown = false;
      }

      // Run toggle sequence strictly on click (+ setTimeout 0) so the user's own mouseup/click
      // finishes BEFORE opening Radix/Base-UI dropdowns and cannot outside-click-dismiss them.
      popEl.onclick = function(ev) {
        window.__agyHudPopPointerDown = false;
        var link = ev.target && ev.target.closest ? ev.target.closest('[data-agy-action="open-sidecar"]') : null;
        if (!link) return;
        ev.preventDefault();
        ev.stopPropagation();
        popEl.classList.remove('is-visible');

        clearTimeout(window.__agyHudSidecarTimer);
        window.__agyHudSidecarTimer = null;
        var opSeq = (window.__agyHudSidecarOpSeq = (window.__agyHudSidecarOpSeq || 0) + 1);

        function isCurrent() {
          return window.__agyHudSidecarOpSeq === opSeq;
        }

        function scheduleSidecarStep(fn, delay) {
          if (!isCurrent()) return;
          window.__agyHudSidecarTimer = setTimeout(function() {
            window.__agyHudSidecarTimer = null;
            if (isCurrent()) fn();
          }, delay);
        }

        function isVisible(el) {
          if (!el || !el.getBoundingClientRect) return false;
          var r = el.getBoundingClientRect();
          if (!(r.width > 0 && r.height > 0)) return false;
          var vw = window.innerWidth || 9999;
          var vh = window.innerHeight || 9999;
          return r.right > 0 && r.left < vw && r.bottom > 0 && r.top < vh;
        }

        function fireClick(el) {
          if (!el || !isCurrent()) return;
          try {
            el.focus && el.focus({ preventScroll: true });
          } catch (e) {}
          try {
            el.click();
          } catch (e) {}
        }

        function isAgyHudPanelActive() {
          var frames = document.querySelectorAll('iframe');
          for (var i = 0; i < frames.length; i++) {
            var src = String(frames[i].src || '').toLowerCase();
            if (src.indexOf('agy-hud') !== -1 || src.indexOf('agy_hud') !== -1) {
              if (!isVisible(frames[i])) continue;
              var r = frames[i].getBoundingClientRect();
              if (r.width > 40 && r.height > 40) return true;
            }
          }
          return false;
        }

        function waitUntil(probeFn, onReady, timeoutMs, intervalMs) {
          var deadline = Date.now() + (timeoutMs || 1800);
          var step = intervalMs || 70;
          function tick() {
            if (!isCurrent()) return;
            var res = null;
            try {
              res = probeFn();
            } catch (e) {
              res = null;
            }
            if (res) {
              onReady(res);
              return;
            }
            if (Date.now() < deadline) {
              scheduleSidecarStep(tick, step);
            }
          }
          tick();
        }

        // Strict search: existing AGY HUD tab in the right side-panel tab strip ONLY
        function findExistingAgyHudTab() {
          var tabBtns = document.querySelectorAll('.agy-aux-tab button, [data-side-panel-strip] button');
          for (var i = 0; i < tabBtns.length; i++) {
            var btn = tabBtns[i];
            if (!isVisible(btn)) continue;
            var titleEl = btn.querySelector ? btn.querySelector('.agy-aux-tab-title') : null;
            var txt = ((titleEl ? titleEl.textContent : btn.textContent) || '').trim();
            if (txt === 'AGY HUD') return btn;
          }
          return null;
        }

        // Strict search: AGY HUD entry inside the Plugins submenu ONLY
        function findVisiblePluginMenuItem() {
          var items = document.querySelectorAll('[data-testid="plugins-submenu-item"]');
          for (var i = 0; i < items.length; i++) {
            var n = items[i];
            if (!isVisible(n)) continue;
            if ((n.textContent || '').trim() === 'AGY HUD') return n;
          }
          return null;
        }

        function findVisibleExtCard() {
          var extCard = document.querySelector('[data-testid="new-tab-card-extensions"]');
          return extCard && isVisible(extCard) ? extCard : null;
        }

        function findVisiblePlusBtn() {
          var plusBtn = document.querySelector('[data-testid="side-panel-new-tab-button"]');
          return plusBtn && isVisible(plusBtn) ? plusBtn : null;
        }

        function openFromPluginsCard(extCard) {
          fireClick(extCard);
          var retried = false;
          var startedAt = Date.now();
          waitUntil(
            function() {
              var item = findVisiblePluginMenuItem();
              if (item) return item;
              if (!retried && Date.now() - startedAt > 360) {
                var cardAgain = findVisibleExtCard();
                if (cardAgain) {
                  retried = true;
                  fireClick(cardAgain);
                }
              }
              return null;
            },
            function(item) {
              fireClick(item);
            },
            2000,
            70,
          );
        }

        function selectOrAddAgyHudTab() {
          waitUntil(
            function() {
              var tab = findExistingAgyHudTab();
              if (tab) return { kind: 'tab', el: tab };
              var menuItem = findVisiblePluginMenuItem();
              if (menuItem) return { kind: 'menuItem', el: menuItem };
              var extCard = findVisibleExtCard();
              if (extCard) return { kind: 'ext', el: extCard };
              var plusBtn = findVisiblePlusBtn();
              if (plusBtn) return { kind: 'plus', el: plusBtn };
              return null;
            },
            function(found) {
              if (found.kind === 'tab' || found.kind === 'menuItem') {
                fireClick(found.el);
                return;
              }
              if (found.kind === 'ext') {
                openFromPluginsCard(found.el);
                return;
              }
              if (found.kind === 'plus') {
                fireClick(found.el);
                waitUntil(
                  function() {
                    var item = findVisiblePluginMenuItem();
                    if (item) return { kind: 'menuItem', el: item };
                    var card = findVisibleExtCard();
                    if (card) return { kind: 'ext', el: card };
                    return null;
                  },
                  function(next) {
                    if (next.kind === 'menuItem') fireClick(next.el);
                    else openFromPluginsCard(next.el);
                  },
                  1800,
                  70,
                );
              }
            },
            2000,
            70,
          );
        }

        // Defer to next macrotask so current click event lifecycle completes cleanly
        scheduleSidecarStep(function() {
          var toggleBtn = document.querySelector('[data-testid="toggle-aux-sidebar"]');
          if (!toggleBtn || !isVisible(toggleBtn)) return;
          var isExpanded = toggleBtn.getAttribute('aria-expanded') === 'true';

          if (isExpanded) {
            if (isAgyHudPanelActive()) {
              // 1. Sidebar is open and already showing AGY HUD -> close it on second click
              fireClick(toggleBtn);
            } else {
              // 2. Sidebar is open on another tab or new-tab view -> switch to / open AGY HUD
              selectOrAddAgyHudTab();
            }
            return;
          }

          // 3. Sidebar is collapsed -> ALWAYS expand it first (collapsed DOM tabs may still have non-zero width)
          fireClick(toggleBtn);
          waitUntil(
            function() {
              if (toggleBtn.getAttribute('aria-expanded') !== 'true') return null;
              if (isAgyHudPanelActive()) return 'active';
              if (
                findExistingAgyHudTab() ||
                findVisiblePluginMenuItem() ||
                findVisibleExtCard() ||
                findVisiblePlusBtn()
              ) {
                return 'ready';
              }
              return null;
            },
            function(status) {
              if (status === 'active') return;
              selectOrAddAgyHudTab();
            },
            1400,
            45,
          );
        }, 0);
      };

      var showTimer = null;
      var hideTimer = null;

      function openPop() {
        clearTimeout(hideTimer);
        if (popEl.classList.contains('is-visible')) {
          positionPopover(pillEl, popEl);
          return;
        }
        var delay = Number(window.__agyHudHoverDelayMs || 150);
        clearTimeout(showTimer);
        showTimer = setTimeout(function() {
          if (!document.body.contains(pillEl)) return;
          positionPopover(pillEl, popEl);
          popEl.classList.add('is-visible');
        }, delay);
      }

      function scheduleClose() {
        clearTimeout(showTimer);
        clearTimeout(hideTimer);
        hideTimer = setTimeout(function() {
          popEl.classList.remove('is-visible');
        }, 380);
      }

      function cancelClose() {
        clearTimeout(hideTimer);
      }

      function onKeyDown(ev) {
        if (ev.key === 'Escape') popEl.classList.remove('is-visible');
      }

      function onOutsideMouseDown(ev) {
        if (popEl.classList.contains('is-visible') && !popEl.contains(ev.target) && !pillEl.contains(ev.target)) {
          popEl.classList.remove('is-visible');
        }
      }

      pillEl.addEventListener('mouseenter', openPop);
      pillEl.addEventListener('mouseleave', scheduleClose);
      popEl.addEventListener('mouseenter', cancelClose);
      popEl.addEventListener('mouseleave', scheduleClose);
      window.addEventListener('mouseup', releasePointer, true);
      window.addEventListener('keydown', onKeyDown);
      window.addEventListener('mousedown', onOutsideMouseDown, true);

      window.__agyHudUnbindHover = function() {
        clearTimeout(showTimer);
        clearTimeout(hideTimer);
        releasePointer();
        pillEl.removeEventListener('mouseenter', openPop);
        pillEl.removeEventListener('mouseleave', scheduleClose);
        popEl.removeEventListener('mouseenter', cancelClose);
        popEl.removeEventListener('mouseleave', scheduleClose);
        popEl.onmousedown = null;
        popEl.onclick = null;
        pillEl.__agyHudBoundPopover = null;
        window.removeEventListener('mouseup', releasePointer, true);
        window.removeEventListener('keydown', onKeyDown);
        window.removeEventListener('mousedown', onOutsideMouseDown, true);
      };
    }

    function fmtSec(sec) {
      var s = Number(sec || 0);
      if (!Number.isFinite(s) || s <= 0) return '';
      if (s >= 60) {
        var mins = Math.floor(s / 60);
        var rem = Math.round(s % 60);
        return rem > 0 ? mins + 'm' + rem + 's' : mins + 'm';
      }
      return (s >= 10 ? s.toFixed(1) : s.toFixed(1)) + 's';
    }

    function fmtUsd(v) {
      var n = Number(v || 0);
      if (!Number.isFinite(n) || n <= 0) return '$0.00';
      if (n < 0.01) return '$' + n.toFixed(4).replace(/0+$/, '');
      if (n >= 100) return '$' + n.toFixed(1);
      return '$' + n.toFixed(2);
    }

    function applyCompactLayout() {
      var root = document.documentElement;
      if (!root) return;
      var mode = cfg.compactMode || 'off';
      if (mode === 'off') {
        root.removeAttribute('data-agy-hud-compact');
        root.style.removeProperty('--agy-hud-lh');
        root.style.removeProperty('--agy-hud-block-gap');
        root.style.removeProperty('--agy-hud-list-gap');
        return;
      }
      var lh = mode === 'relaxed' ? 1.7 : mode === 'compact' ? 1.4 : Number(cfg.compactLineHeight || 1.4);
      var bg = mode === 'relaxed' ? 22 : mode === 'compact' ? 8 : Number(cfg.compactBlockGap ?? 8);
      var lg = mode === 'relaxed' ? 8 : mode === 'compact' ? 2 : Number(cfg.compactListGap ?? 2);
      root.setAttribute('data-agy-hud-compact', '1');
      root.style.setProperty('--agy-hud-lh', String(lh));
      root.style.setProperty('--agy-hud-block-gap', String(bg) + 'px');
      root.style.setProperty('--agy-hud-list-gap', String(lg) + 'px');
    }

    function findChildFiber(parent, first, second) {
      for (var child = parent.child; child; child = child.sibling) {
        if (child === first || child === second) return child;
      }
      return null;
    }

    function committedFiber(fiber) {
      if (!fiber || !fiber.alternate) return fiber;
      var first = fiber;
      var second = fiber.alternate;
      while (first.return && second.return) {
        var parent = first.return;
        var otherParent = parent.alternate;
        if (!otherParent) break;
        if (parent.child === otherParent.child) {
          // A bailed-out subtree shares children across both parent versions.
          var sharedChild = findChildFiber(parent, first, second);
          if (sharedChild) return sharedChild === first ? fiber : fiber.alternate;
          break;
        }
        if (parent === second.return && (
          findChildFiber(parent, first, second) === second || findChildFiber(otherParent, first, second) === first
        )) {
          first = otherParent;
          second = parent;
        } else {
          first = parent;
          second = otherParent;
        }
      }
      return first.stateNode && first.stateNode.current === second ? fiber.alternate : fiber;
    }

    function sourceStepInfo(metadata) {
      return metadata && metadata.sourceTrajectoryStepInfo;
    }

    var CHAT_PANE_SELECTOR = '[data-testid="chat-pane"], [data-testid="cascade-pane"], [data-testid="conversation-pane"]';

    function readReactNode(element) {
      var result = { fiber: null, props: null };
      var keys = Object.keys(element);
      for (var k = 0; k < keys.length; k++) {
        var key = keys[k];
        if (key.indexOf('__reactFiber$') === 0 || key.indexOf('__reactInternalInstance$') === 0) {
          result.fiber = committedFiber(element[key]);
        } else if (key.indexOf('__reactProps$') === 0) {
          result.props = element[key];
        }
      }
      return result;
    }

    function findSharedPaneOwners() {
      var panes = document.querySelectorAll(CHAT_PANE_SELECTOR + ', [role="log"]');
      var shared = new Set();
      if (panes.length < 2) return shared;
      var seen = new Set();
      for (var i = 0; i < panes.length; i++) {
        var pane = panes[i];
        if (!pane.matches(CHAT_PANE_SELECTOR) && pane.closest(CHAT_PANE_SELECTOR)) continue;
        for (var owner = readReactNode(pane).fiber; owner; owner = committedFiber(owner.return)) {
          if (shared.has(owner)) break;
          if (seen.has(owner)) shared.add(owner);
          else seen.add(owner);
        }
      }
      return shared;
    }

    function propsCascadeId(p) {
      if (!p) return '';
      var direct = p.sourceTrajectoryStepInfo;
      var metadata = sourceStepInfo(p.metadata);
      var step = sourceStepInfo(p.step && p.step.metadata);
      var id = p.cascadeId || (p.trajectorySlice && p.trajectorySlice.cascadeId) ||
        (p.step && p.step.cascadeId) || (direct && direct.cascadeId) ||
        (metadata && metadata.cascadeId) || (step && step.cascadeId);
      return typeof id === 'string' ? id : '';
    }

    function extractStepMeta(element, isToolbar, sharedPaneOwners) {
      var result = { cascadeId: '', pane: null, maxStep: -1, maxMeta: -1 };
      try {
        var pane = element.closest(CHAT_PANE_SELECTOR) || element.closest('[role="log"]');
        var paneFiber = null;
        result.pane = pane;
        if (pane) {
          var paneNode = readReactNode(pane);
          paneFiber = paneNode.fiber;
          result.cascadeId = propsCascadeId(paneFiber && paneFiber.memoizedProps) ||
            propsCascadeId(paneNode.props) || pane.getAttribute('data-cascade-id') || '';
        }
        var react = readReactNode(element);
        var fiber = react.fiber;
        var domProps = react.props;
        var steps = null;
        var trajectory = null;
        var slice = null;
        var directStep = -1;
        var directMeta = -1;
        for (var i = 0; i < 25 && (fiber || domProps); i++) {
          var owner = fiber;
          if (owner && sharedPaneOwners.has(owner)) break;
          var host = owner && owner.stateNode;
          if (pane && host && host !== pane && typeof host.contains === 'function' && host.contains(pane)) break;
          var atPane = pane && owner && (owner === paneFiber || host === pane);
          if (atPane) paneFiber = owner;
          var p = domProps || owner.memoizedProps;
          if (domProps) domProps = null;
          else fiber = committedFiber(owner.return);
          if (!p) {
            if (atPane) break;
            continue;
          }

          var trajectorySlice = p.trajectorySlice;
          var ownsTrajectory = Array.isArray(p.trajectorySteps) ||
            (trajectorySlice && typeof trajectorySlice === 'object');
          if (!result.cascadeId) result.cascadeId = propsCascadeId(p);
          var sources = [p.sourceTrajectoryStepInfo, sourceStepInfo(p.metadata), sourceStepInfo(p.step && p.step.metadata)];
          for (var j = 0; j < sources.length; j++) {
            var src = sources[j];
            if (!src) continue;
            if (directStep < 0 && Number.isInteger(src.stepIndex) && src.stepIndex >= 0) directStep = src.stepIndex;
            if (directMeta < 0 && Number.isInteger(src.metadataIndex) && src.metadataIndex >= 0) directMeta = src.metadataIndex;
          }
          if (Array.isArray(p.trajectorySteps) && Number.isInteger(p.trajectoryLength)) {
            trajectory = p;
          }
          if (trajectorySlice && Array.isArray(trajectorySlice.stepsInSlice)) {
            slice = trajectorySlice;
          }
          if (!result.pane && ownsTrajectory) result.pane = owner || p;
          if (isToolbar) {
            if (!steps && Array.isArray(p.steps) && 'showThumbsUpDown' in p) steps = p.steps;
          } else {
            if (!steps && p.step) steps = [p.step];
          }
          if (atPane || ownsTrajectory) break;
        }
        var paneOwner = paneFiber && committedFiber(paneFiber.return);
        var paneProps = paneOwner && !sharedPaneOwners.has(paneOwner) &&
          typeof paneOwner.stateNode?.contains !== 'function' && paneOwner.memoizedProps;
        if (!trajectory && !slice && paneProps) {
          if (Array.isArray(paneProps.trajectorySteps) && Number.isInteger(paneProps.trajectoryLength)) {
            trajectory = paneProps;
          } else if (Array.isArray(paneProps.trajectorySlice?.stepsInSlice)) {
            slice = paneProps.trajectorySlice;
          } else if (Array.isArray(paneProps.trajectorySteps)) {
            trajectory = paneProps;
          }
        }
        var tSteps = trajectory ? trajectory.trajectorySteps : slice ? slice.stepsInSlice : [];
        var total = trajectory ? trajectory.trajectoryLength : slice && slice.totalStepsLength;
        var base = Number.isInteger(total) ? total - tSteps.length : 0;
        for (var sIdx = 0; steps && sIdx < steps.length; sIdx++) {
          var step = steps[sIdx];
          if (!step) continue;
          var info = sourceStepInfo(step.metadata);
          var stepCascadeId = step.cascadeId || (info && info.cascadeId);
          if (!result.cascadeId && typeof stepCascadeId === 'string') result.cascadeId = stepCascadeId;
          var si = info && Number.isInteger(info.stepIndex) ? info.stepIndex : -1;
          if (si < 0 && tSteps.length > 0) {
            var pos = tSteps.indexOf(step);
            if (pos >= 0) si = base + pos;
          }
          if (isToolbar || result.maxStep < 0) result.maxStep = Math.max(si, result.maxStep);
          if (info && Number.isInteger(info.metadataIndex)) result.maxMeta = Math.max(info.metadataIndex, result.maxMeta);
        }
        if (!result.cascadeId) result.cascadeId = propsCascadeId(paneProps);
        if (!isToolbar && directStep >= 0) result.maxStep = directStep;
        if (result.maxStep < 0 && result.maxMeta < 0) {
          result.maxStep = directStep;
          result.maxMeta = directMeta;
        }
      } catch (e) {}
      return result;
    }

    function matchTurnForToolbar(turns, meta, fallbackIdx) {
      if (!Array.isArray(turns) || turns.length === 0) return null;
      if (meta.maxStep >= 0 || meta.maxMeta >= 0) {
        if (meta.maxStep >= 0) {
          for (var i = 0; i < turns.length; i++) {
            var t = turns[i];
            if (t.startStepIdx >= 0 && meta.maxStep >= t.startStepIdx && (t.endStepIdx < 0 || meta.maxStep <= t.endStepIdx)) {
              return t;
            }
          }
        }
        if (meta.maxMeta >= 0) {
          for (var j = 0; j < turns.length; j++) {
            var t2 = turns[j];
            if (meta.maxMeta >= t2.minGenIdx && meta.maxMeta <= t2.maxGenIdx) {
              return t2;
            }
          }
        }
        return null;
      }
      if (fallbackIdx >= 0 && fallbackIdx < turns.length) {
        return turns[fallbackIdx];
      }
      return null;
    }

    function buildTurnSummaryHtml(t) {
      if (!t) return '';
      var parts = [];
      if (t.modelLabel) {
        var mHtml = '<span class="agy-turn-model">' + esc(t.modelLabel) + '</span>';
        if (t.effort) {
          mHtml += '<span class="agy-turn-effort">' + esc(t.effort) + '</span>';
        }
        parts.push('<span class="agy-turn-item">' + mHtml + '</span>');
      }
      if (t.cacheHitPct != null) {
        parts.push('<span class="agy-turn-item"><span class="agy-turn-val">' + esc(Number(t.cacheHitPct).toFixed(1)) + '%</span></span>');
      }
      if (t.totalDurSec > 0) {
        parts.push('<span class="agy-turn-item"><span class="agy-turn-val">' + esc(fmtSec(t.totalDurSec)) + '</span></span>');
      }
      if (t.tps != null && t.tps > 0) {
        parts.push('<span class="agy-turn-item"><span class="agy-turn-val">' + esc(t.tps) + ' tok/s</span></span>');
      }
      if (t.totalTokens > 0) {
        parts.push('<span class="agy-turn-item"><span class="agy-turn-val">' + esc(fmtTok(t.totalTokens)) + '</span></span>');
      }
      if (t.totalCostUsd != null && t.totalTokens > 0) {
        parts.push('<span class="agy-turn-item"><span class="agy-turn-val">' + esc(fmtUsd(t.totalCostUsd)) + '</span></span>');
      }
      return parts.join('<span class="agy-turn-sep">·</span>');
    }

    var USER_BUBBLE_SELECTOR = '[data-testid="user-message-bubble"]';

    function findUserStepHost(bubble) {
      var el = bubble.parentElement;
      var fallback = null;
      for (var i = 0; i < 6 && el && el !== document.body; i++) {
        if (el.querySelectorAll(USER_BUBBLE_SELECTOR).length !== 1) break;
        if (!fallback) fallback = el;
        if (el.matches('[data-testid="user-input-step"]') || el.querySelector('[data-testid="user-message-actions"]')) return el;
        el = el.parentElement;
      }
      return fallback;
    }

    function clearStaleTurnBars(activeBars) {
      var bars = document.querySelectorAll('.agy-turn-summary-bar');
      for (var i = 0; i < bars.length; i++) {
        if (!activeBars || !activeBars.has(bars[i])) bars[i].remove();
      }
    }

    function renderTurnSummaries(theme) {
      var turns = Array.isArray(snap.turns) ? snap.turns : [];
      var enabled = cfg.showTurnSummary !== false && turns.length > 0;
      if (!enabled) {
        clearStaleTurnBars();
        return;
      }

      var replyTurns = [];
      var compactByStep = Object.create(null);
      var hasCompactTurns = false;
      for (var ti = 0; ti < turns.length; ti++) {
        var tItem = turns[ti];
        if (tItem && tItem.isCompactOnly) {
          if (typeof tItem.startStepIdx === 'number' && tItem.startStepIdx >= 0) {
            compactByStep[tItem.startStepIdx] = tItem;
            hasCompactTurns = true;
          }
        } else if (tItem) {
          replyTurns.push(tItem);
        }
      }

      var activeBars = new Set();
      var toolbars = Array.from(document.querySelectorAll('[data-testid="cascade-system-message-toolbar"]'));
      var sharedPaneOwners = findSharedPaneOwners();
      var toolbarMeta = toolbars.map(function(tb) { return extractStepMeta(tb, true, sharedPaneOwners); });
      var positional = toolbars.length > 0 && toolbars.length === replyTurns.length &&
        toolbarMeta.every(function(meta) { return meta.maxStep < 0 && meta.maxMeta < 0; });
      var inspectBubbles = hasCompactTurns || positional || toolbarMeta.some(function(meta) { return !meta.cascadeId; });
      var bubbles = inspectBubbles ? Array.from(document.querySelectorAll(USER_BUBBLE_SELECTOR)) : [];
      var bubbleMeta = bubbles.map(function(bubble) { return extractStepMeta(bubble, false, sharedPaneOwners); });
      var panes = new Set(document.querySelectorAll(CHAT_PANE_SELECTOR));
      var paneIds = new Map();
      var allMeta = toolbarMeta.concat(bubbleMeta);
      var hasOtherConversation = false;
      var hasUnscopedMessage = false;
      for (var mi = 0; mi < allMeta.length; mi++) {
        var info = allMeta[mi];
        if (info.pane) {
          panes.add(info.pane);
          if (info.cascadeId) {
            if (!paneIds.has(info.pane)) paneIds.set(info.pane, info.cascadeId);
            else if (paneIds.get(info.pane) !== info.cascadeId) paneIds.set(info.pane, null);
          }
        } else hasUnscopedMessage = true;
        if (info.cascadeId && info.cascadeId !== snap.conversationId) hasOtherConversation = true;
      }
      var singlePane = panes.size === 0 || (panes.size === 1 && !hasUnscopedMessage);
      function belongsToSnapshot(meta) {
        if (meta.cascadeId) return meta.cascadeId === snap.conversationId;
        if (paneIds.has(meta.pane)) return paneIds.get(meta.pane) === snap.conversationId;
        return singlePane && !hasOtherConversation;
      }
      positional = positional && toolbarMeta.every(belongsToSnapshot) && bubbleMeta.every(belongsToSnapshot);

      for (var i = 0; i < toolbars.length; i++) {
        if (!belongsToSnapshot(toolbarMeta[i])) continue;
        var tb = toolbars[i];
        var turn = matchTurnForToolbar(replyTurns, toolbarMeta[i], positional ? i : -1);
        var html = buildTurnSummaryHtml(turn);
        if (!html) continue;
        var row = tb.querySelector(':scope > div') || tb;
        var bar = row.querySelector(':scope > .agy-turn-summary-bar');
        if (!bar) {
          bar = document.createElement('span');
          bar.className = 'agy-turn-summary-bar';
          bar.setAttribute('data-agy-turn-bar', '1');
          row.prepend(bar);
        } else if (row.firstElementChild !== bar) {
          row.prepend(bar);
        }
        bar.setAttribute('data-agy-theme', theme);
        if (bar.getAttribute('data-agy-turn-html') !== html) {
          bar.setAttribute('data-agy-turn-html', html);
          bar.innerHTML = html;
        }
        activeBars.add(bar);
      }

      for (var bi = 0; hasCompactTurns && bi < bubbles.length; bi++) {
        var meta = bubbleMeta[bi];
        if (!belongsToSnapshot(meta)) continue;
        var cHtml = buildTurnSummaryHtml(compactByStep[meta.maxStep]);
        if (!cHtml) continue;
        var host = findUserStepHost(bubbles[bi]);
        if (!host) continue;
        var cBar = host.querySelector(':scope > .agy-compact-turn-bar');
        if (!cBar) {
          cBar = document.createElement('div');
          cBar.className = 'agy-turn-summary-bar agy-compact-turn-bar';
          cBar.setAttribute('data-agy-compact-bar', '1');
          host.appendChild(cBar);
        } else if (host.lastElementChild !== cBar) {
          host.appendChild(cBar);
        }
        cBar.setAttribute('data-agy-theme', theme);
        if (cBar.getAttribute('data-agy-turn-html') !== cHtml) {
          cBar.setAttribute('data-agy-turn-html', cHtml);
          cBar.innerHTML = cHtml;
        }
        activeBars.add(cBar);
      }

      clearStaleTurnBars(activeBars);
    }

    function mountAndRender() {
      var theme = detectTheme();
      applyCompactLayout();
      renderTurnSummaries(theme);

      var anchor = findComposerAnchor();
      if (!anchor) return false;

      var pillEl = document.getElementById(IDS.root);
      if (!pillEl) {
        pillEl = document.createElement('div');
        pillEl.id = IDS.root;
        pillEl.setAttribute('role', 'status');
        pillEl.setAttribute('aria-label', 'AGY HUD');
      }
      if (pillEl.parentElement !== anchor.parent || pillEl.nextSibling !== anchor.before) {
        anchor.parent.insertBefore(pillEl, anchor.before);
      }

      // Sync exact font metrics from adjacent host button (e.g. Turbo) for 0px typography mismatch
      if (anchor.before && window.getComputedStyle) {
        try {
          var refEl = anchor.before.tagName === 'BUTTON'
            ? anchor.before
            : (anchor.before.querySelector && anchor.before.querySelector('button')) || anchor.before;
          var refCs = window.getComputedStyle(refEl);
          if (refCs.fontSize) pillEl.style.setProperty('--hud-font-size', refCs.fontSize);
          if (refCs.fontWeight) pillEl.style.setProperty('--hud-font-weight', refCs.fontWeight);
          if (refCs.lineHeight) pillEl.style.setProperty('--hud-line-height', refCs.lineHeight);
        } catch (e) {}
      }

      var popEl = document.getElementById(IDS.popover);
      if (!popEl) {
        popEl = document.createElement('div');
        popEl.id = IDS.popover;
        document.body.appendChild(popEl);
      }

      pillEl.setAttribute('data-agy-theme', theme);
      popEl.setAttribute('data-agy-theme', theme);
      window.__agyHudHoverDelayMs = Number(cfg.hoverDelayMs ?? 150);

      var nextPillHtml = renderPillHtml(anchor.cardWidth);
      if (pillEl.getAttribute('data-agy-pill-html') !== nextPillHtml) {
        pillEl.setAttribute('data-agy-pill-html', nextPillHtml);
        pillEl.innerHTML = nextPillHtml;
      }
      var nextPopHtml = renderPopoverHtml();
      if (!window.__agyHudPopPointerDown && popEl.getAttribute('data-agy-pop-html') !== nextPopHtml) {
        popEl.setAttribute('data-agy-pop-html', nextPopHtml);
        popEl.innerHTML = nextPopHtml;
      }
      bindHoverEvents(pillEl, popEl);
      if (popEl.classList.contains('is-visible')) {
        positionPopover(pillEl, popEl);
      }
      return true;
    }

    var conversationId = snap.conversationId || '';
    if (window.__agyHudConversationId !== conversationId) {
      clearStaleTurnBars();
      window.__agyHudConversationId = conversationId;
    }
    window.__agyHudLatestRender = mountAndRender;
    var mounted = mountAndRender();

    if (!window.__agyHudObserver && typeof MutationObserver === 'function' && document.body) {
      var pending = false;
      function isHudNode(node) {
        var el = node && (node.closest ? node : node.parentElement);
        return el && (el.closest('#' + IDS.root) || el.closest('#' + IDS.popover) ||
          el.closest('#' + IDS.style) || el.closest('.agy-turn-summary-bar'));
      }
      var observer = new MutationObserver(function(mutations) {
        if (pending) return;
        var relevant = mutations.some(function(mutation) {
          if (isHudNode(mutation.target)) return false;
          var changed = Array.from(mutation.addedNodes).concat(Array.from(mutation.removedNodes));
          return changed.some(function(node) { return !isHudNode(node); });
        });
        if (!relevant) return;
        pending = true;
        requestAnimationFrame(function() {
          pending = false;
          if (window.__agyHudObserver === observer && typeof window.__agyHudLatestRender === 'function') {
            window.__agyHudLatestRender();
          }
        });
      });
      observer.__agyHudVersion = DATA.runtimeVersion;
      window.__agyHudObserver = observer;
      observer.observe(document.body, { childList: true, subtree: true });
    }

    return { ok: true, mounted: mounted };
  } catch (err) {
    return { ok: false, mounted: false, error: String(err && err.message ? err.message : err) };
  }
})(${payloadJson});`;
}

export function buildHudRemoveExpression() {
  return `(function() {
  try {
    ${removeHud}
    return { ok: true, removed: true };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
})();`;
}

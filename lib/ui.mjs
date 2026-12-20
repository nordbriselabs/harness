// @ts-check
/**
 * The NORDbrise AI Control Center page (served by `bin/ai.mjs serve` on 127.0.0.1 only).
 * German like every founder-facing text of the harness. No framework, no external assets; all
 * data is rendered with textContent (never innerHTML), so nothing from the state can run as code.
 * The token comes from the URL fragment (never sent to the server in a URL) and goes out only as
 * an Authorization header.
 */

export const INDEX_HTML = `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>NORDbrise AI Control Center</title><link rel="stylesheet" href="/app.css"></head>
<body><header><h1>NORDbrise AI Control Center</h1><span id="meta"></span></header>
<nav id="tabs"></nav><main id="main"><p>Lädt …</p></main><div id="toast" role="status"></div>
<script src="/app.js"></script></body></html>
`;

export const APP_CSS = `
:root{--bg:#f6f8fa;--card:#fff;--ink:#1b2330;--muted:#5b6675;--line:#d8dee6;--accent:#0b5cad;--ok:#1a7f37;--bad:#b42318;--warn:#9a6700}
@media (prefers-color-scheme:dark){:root{--bg:#0f141a;--card:#161c24;--ink:#e6edf3;--muted:#9aa7b4;--line:#2a3441;--accent:#58a6ff;--ok:#3fb950;--bad:#f85149;--warn:#d29922}}
*{box-sizing:border-box}body{margin:0;font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--ink)}
header{display:flex;flex-wrap:wrap;gap:.5rem 1rem;align-items:baseline;padding:1rem 1.25rem .5rem}h1{font-size:1.2rem;margin:0}#meta{color:var(--muted);font-size:.85rem}
nav{display:flex;gap:.25rem;overflow-x:auto;padding:0 1rem;border-bottom:1px solid var(--line)}
nav button{background:none;border:0;border-bottom:2px solid transparent;padding:.6rem .8rem;color:var(--muted);font:inherit;cursor:pointer;white-space:nowrap}
nav button[aria-selected=true]{color:var(--ink);border-color:var(--accent)}
main{padding:1rem 1.25rem;max-width:1200px}section{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:1rem;margin-bottom:1rem}
h2{font-size:1rem;margin:0 0 .75rem}h3{font-size:.95rem;margin:.75rem 0 .4rem}
.grid{display:grid;gap:1rem;grid-template-columns:repeat(auto-fill,minmax(270px,1fr))}
.kpi{font-size:1.6rem;font-weight:600}.muted{color:var(--muted);font-size:.85rem}
table{border-collapse:collapse;width:100%;font-size:.9rem}th,td{text-align:left;padding:.4rem .5rem;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:500}.scroll{overflow-x:auto}
.pill{display:inline-block;padding:0 .45rem;border-radius:999px;font-size:.78rem;border:1px solid var(--line)}
.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}
button.act,select,input{font:inherit;padding:.3rem .6rem;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--ink)}
button.act{cursor:pointer}button.act.primary{background:var(--accent);border-color:var(--accent);color:#fff}button.act:disabled{opacity:.5;cursor:default}
.row{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;margin:.4rem 0}label{font-size:.85rem;color:var(--muted)}
pre{white-space:pre-wrap;word-break:break-word;background:var(--bg);padding:.6rem;border-radius:6px;font-size:.8rem;margin:.4rem 0}
#toast{position:fixed;bottom:1rem;right:1rem;max-width:min(90vw,420px);background:var(--ink);color:var(--bg);padding:.6rem .9rem;border-radius:6px;opacity:0;transition:opacity .2s}
#toast.show{opacity:.95}
`;

export const APP_JS = `'use strict';
const token = new URLSearchParams(location.hash.slice(1)).get('token') || sessionStorage.getItem('nbToken') || '';
if (token) { sessionStorage.setItem('nbToken', token); history.replaceState(null, '', location.pathname); }
let state = null; let tab = 'overview';
const TABS = [['overview','Überblick'],['providers','Provider'],['agents','Agents'],['routing','Routing'],['monitor','Monitoring'],['bench','Benchmark'],['recs','Empfehlungen']];
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else if (k === 'class') el.className = v; else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
function toast(msg) { const t = document.getElementById('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 4000); }
async function api(method, path, body) {
  const res = await fetch(path, { method, headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}
async function load() { try { state = await api('GET', '/api/state'); render(); } catch (e) { document.getElementById('main').replaceChildren(h('section', {}, h('h2', {}, 'Keine Verbindung'), h('p', {}, e.message + '. Öffne die URL, die ai.mjs serve ausgegeben hat.'))); } }
async function change(changes, msg) { try { state = await api('POST', '/api/config', { changes }); toast(msg || 'Gespeichert'); render(); } catch (e) { toast('Nicht gespeichert: ' + e.message); } }
const yes = (b, t, f) => h('span', { class: b ? 'ok' : 'bad' }, b ? (t || 'ja') : (f || 'nein'));
const fmtMs = (ms) => ms == null ? '–' : (ms / 1000).toFixed(1) + ' s';
const cost = (c, basis) => c == null ? h('span', { class: 'muted' }, 'nicht messbar') : h('span', {}, c.toFixed(4) + ' USD ', h('span', { class: 'pill' }, basisLabel(basis)));
const basisLabel = (b) => ({ 'list-price-equivalent': 'Listenpreis (Abo, nicht berechnet)', estimate: 'Schätzung', billed: 'abgerechnet', free: 'lokal, kostenlos', mixed: 'gemischt' })[b] || 'unbekannt';
const billingLabel = (b) => ({ subscription: 'Abo', api: 'API, pro Token bezahlt', free: 'lokal, kostenlos' })[b] || b;

function render() {
  document.getElementById('meta').textContent = state.project + (state.harnessVersion ? ' · Harness ' + state.harnessVersion.slice(0, 7) : '') + ' · ' + state.configFile + (state.configExists ? '' : ' (Standardwerte)');
  document.getElementById('tabs').replaceChildren(...TABS.map(([id, label]) => h('button', { 'aria-selected': id === tab, onclick: () => { tab = id; render(); } }, label)));
  const views = { overview, providers, agents, routing, monitor, bench, recs };
  document.getElementById('main').replaceChildren(...[views[tab]()].flat());
}

function overview() {
  const usable = state.providers.filter((p) => p.usable);
  const m = state.monitor;
  return [
    h('div', { class: 'grid' },
      h('section', {}, h('h2', {}, 'Provider nutzbar'), h('div', { class: 'kpi' }, usable.length + ' / ' + state.providers.length), h('div', { class: 'muted' }, usable.map((p) => p.name).join(', ') || 'keiner')),
      h('section', {}, h('h2', {}, 'Bezahlte APIs'), h('div', { class: 'kpi' }, yes(state.policy.allowBilledApi, 'erlaubt', 'aus')), h('div', { class: 'muted' }, 'Harte Grenze: Kosten immer 0. Nur der Gründer ändert das.')),
      h('section', {}, h('h2', {}, 'Läufe (lokal)'), h('div', { class: 'kpi' }, m.running.length + ' laufen'), h('div', { class: 'muted' }, m.completed.length + ' fertig, ' + m.failed.length + ' fehlgeschlagen')),
      h('section', {}, h('h2', {}, 'Parallele Issues'), h('div', { class: 'kpi' }, state.harness.maxParallelIssues), h('div', { class: 'muted' }, 'höchstens 3'))),
    h('section', {}, h('h2', {}, 'Zuordnung der Agents'), assignTable()),
    h('section', {}, h('h2', {}, 'Laufzeiten (Runtimes)'), h('table', {}, h('tr', {}, h('th', {}, 'Runtime'), h('th', {}, 'Was sie tut')),
      Object.values(state.runtimes).map((r) => h('tr', {}, h('td', {}, r.name), h('td', {}, r.description))))),
  ];
}
function assignTable() {
  const fmt = (x) => x.error ? h('span', { class: 'bad' }, x.error) : h('span', {}, x.runtime + ' · ' + x.provider + '/' + x.model);
  return h('div', { class: 'scroll' }, h('table', {}, h('tr', {}, h('th', {}, 'Agent'), h('th', {}, 'Normal'), h('th', {}, 'Fast Lane')),
    Object.entries(state.assignments).map(([a, v]) => h('tr', {}, h('td', {}, a), v.enabled ? [h('td', {}, fmt(v.standard)), h('td', {}, fmt(v.fastLane))] : h('td', { colspan: 2, class: 'muted' }, 'deaktiviert')))));
}

function providers() {
  return state.providers.map((p) => {
    const out = h('div');
    const allow = state.policy.providerAllowlist.includes(p.name);
    const health = p.health ? h('span', { class: p.health.state === 'up' ? 'ok' : 'bad' }, p.health.state === 'up' ? 'erreichbar' : 'Fehler: ' + (p.health.lastError ? p.health.lastError.kind + ' – ' + p.health.lastError.message : '')) : h('span', { class: 'muted' }, 'nicht geprüft');
    const keyBox = p.apiKeyEnv ? h('div', { class: 'row' }, h('label', {}, 'Schlüssel: ' + (p.credential === 'env' ? 'aus Umgebungsvariable ' + p.apiKeyEnv : p.credential === 'file' ? 'lokal gespeichert' : 'fehlt (' + p.apiKeyEnv + ')')),
      h('input', { type: 'password', autocomplete: 'off', placeholder: 'neuer Schlüssel', 'aria-label': 'API-Schlüssel ' + p.name }),
      h('button', { class: 'act', onclick: async (e) => { const inp = e.target.previousSibling; try { await api('POST', '/api/credentials/' + p.name, { value: inp.value }); inp.value = ''; toast('Schlüssel gespeichert (nur lokal, 0600)'); load(); } catch (err) { toast(err.message); } } }, 'Speichern'),
      p.credential === 'file' ? h('button', { class: 'act', onclick: async () => { await api('DELETE', '/api/credentials/' + p.name); toast('Schlüssel gelöscht'); load(); } }, 'Löschen') : null) : null;
    return h('section', {},
      h('h2', {}, (p.usable ? '● ' : '○ ') + p.label + ' ', h('span', { class: 'pill' }, p.type), ' ', h('span', { class: 'pill' }, billingLabel(p.billing)), ' ', h('span', { class: 'pill' }, p.data === 'local' ? 'Daten bleiben lokal' : 'Daten gehen an den Anbieter')),
      h('div', { class: 'row' },
        h('label', {}, h('input', { type: 'checkbox', checked: p.enabled, onchange: (e) => change({ ['providers.' + p.name + '.enabled']: e.target.checked }) }), ' aktiv'),
        h('label', {}, h('input', { type: 'checkbox', checked: allow, onchange: (e) => change({ 'policy.providerAllowlist': e.target.checked ? [...state.policy.providerAllowlist, p.name] : state.policy.providerAllowlist.filter((x) => x !== p.name) }) }), ' darf Projektdaten bekommen'),
        p.baseUrl ? h('span', { class: 'muted' }, p.baseUrl) : null),
      p.reasons.length ? h('div', { class: 'warn' }, 'Gesperrt: ' + p.reasons.join('; ')) : null,
      h('div', { class: 'row' }, h('span', {}, 'Status: '), health),
      keyBox,
      h('h3', {}, 'Modelle'),
      p.models.length ? h('table', {}, h('tr', {}, h('th', {}, 'ID'), h('th', {}, 'Stufe'), h('th', {}, 'Kontext'), h('th', {}, 'Preis')), p.models.map((m) => h('tr', {}, h('td', {}, m.id), h('td', {}, m.tier), h('td', {}, m.contextWindow || '–'), h('td', {}, m.priced ? 'konfiguriert' : '–'))))
        : h('p', { class: 'muted' }, 'Keine Modelle eingetragen. „Verbindung prüfen“ zeigt, was der Anbieter anbietet.'),
      h('div', { class: 'row' },
        h('button', { class: 'act', onclick: async (e) => { e.target.disabled = true; try { const r = await api('POST', '/api/providers/' + p.name + '/check'); out.replaceChildren(h('pre', {}, JSON.stringify(r, null, 2))); load(); } catch (err) { toast(err.message); } e.target.disabled = false; } }, 'Verbindung prüfen'),
        h('button', { class: 'act', disabled: !p.usable || !p.models.length, title: 'Sendet kleine Testanfragen (Text, JSON, Tool-Aufruf, Streaming)', onclick: async (e) => { e.target.disabled = true; toast('Test läuft …'); try { const r = await api('POST', '/api/providers/' + p.name + '/test', {}); out.replaceChildren(testView(r)); load(); } catch (err) { toast(err.message); } e.target.disabled = false; } }, 'Fähigkeiten testen')),
      out);
  });
}
function testView(r) {
  return h('table', {}, h('tr', {}, h('th', {}, 'Fähigkeit (' + r.model + ', ' + r.mode + ')'), h('th', {}, 'Ergebnis'), h('th', {}, 'Dauer')),
    Object.entries(r.results).map(([k, v]) => h('tr', {}, h('td', {}, k), h('td', { class: v.status === 'pass' ? 'ok' : v.status === 'fail' ? 'bad' : 'muted' }, v.status + (v.kind ? ' (' + v.kind + ')' : '')), h('td', {}, fmtMs(v.ms)))));
}

function agents() {
  const prov = state.providers.map((p) => p.name);
  return state.agents.map((a) => {
    const c = a.config;
    return h('section', {}, h('h2', {}, a.name, c && !c.enabled ? ' (deaktiviert)' : ''), h('p', { class: 'muted' }, a.description || a.error || ''),
      c ? h('div', {},
        h('div', { class: 'row' },
          h('label', {}, h('input', { type: 'checkbox', checked: c.enabled, onchange: (e) => change({ ['agents.' + a.name + '.enabled']: e.target.checked }) }), ' aktiv'),
          h('label', {}, 'Runtime ', h('select', { onchange: (e) => change({ ['agents.' + a.name + '.runtime']: e.target.value }) }, state.enums.runtimes.map((r) => h('option', { value: r, selected: r === c.runtime }, r)))),
          h('label', {}, 'Provider ', h('select', { onchange: (e) => change({ ['agents.' + a.name + '.provider']: e.target.value, ['agents.' + a.name + '.model']: 'auto' }) }, ['auto', ...prov].map((r) => h('option', { value: r, selected: r === c.provider }, r)))),
          h('label', {}, 'Modell ', h('select', { onchange: (e) => change({ ['agents.' + a.name + '.model']: e.target.value }) }, ['auto', ...(c.provider !== 'auto' ? (state.providers.find((p) => p.name === c.provider)?.models || []).map((m) => m.id) : [])].map((m) => h('option', { value: m, selected: m === c.model }, m)))),
          h('label', {}, 'Max. Züge ', h('input', { type: 'number', min: 1, max: 200, value: c.maxTurns || state.limits.maxTurns, style: 'width:5rem', onchange: (e) => change({ ['agents.' + a.name + '.maxTurns']: Number(e.target.value) }) }))),
        c.minTier ? h('p', { class: 'muted' }, 'Mindeststufe: ' + c.minTier + (a.name === 'security-reviewer' ? ' (Sicherheit wird nie herabgestuft)' : '')) : null) : h('p', { class: 'muted' }, 'Nicht in der Konfiguration (läuft nur generisch mit Standardwerten).'),
      h('p', { class: 'muted' }, 'Werkzeuge: ' + (a.tools.join(', ') || 'keine') + (a.capabilities ? ' (capabilities aus ' + a.file + ')' : a.claudeTools ? ' (Claude-Code-Liste aus ' + a.file + ', Kompatibilität)' : a.file ? ' (keine Liste: alle, Kompatibilität)' : '')));
  });
}

function routing() {
  const r = state.routing;
  const out = h('div');
  const agentSel = h('select', {}, state.agents.map((a) => h('option', { value: a.name }, a.name)));
  const title = h('input', { placeholder: 'Titel, z. B. docs: README ergänzen', style: 'min-width:min(100%,22rem)' });
  const files = h('input', { placeholder: 'Dateien, durch Komma getrennt', style: 'min-width:min(100%,18rem)' });
  return [
    h('section', {}, h('h2', {}, 'Automatische Modellwahl'),
      h('div', { class: 'row' },
        h('label', {}, 'Modus ', h('select', { onchange: (e) => change({ 'routing.mode': e.target.value }) }, ['auto', 'manual'].map((m) => h('option', { value: m, selected: m === r.mode }, m === 'auto' ? 'automatisch' : 'nur feste Zuordnungen')))),
        h('label', {}, 'Priorität ', h('select', { onchange: (e) => change({ 'routing.priority': e.target.value }) }, state.enums.priorities.map((m) => h('option', { value: m, selected: m === r.priority }, ({ balanced: 'ausgewogen', quality: 'Qualität', speed: 'Tempo', cost: 'Kosten' })[m])))),
        h('label', {}, 'Fast-Lane-Stufe ', h('select', { onchange: (e) => change({ 'routing.fastLaneTier': e.target.value }) }, state.enums.tiers.map((m) => h('option', { value: m, selected: m === r.fastLaneTier }, m))))),
      h('div', { class: 'row' },
        h('label', {}, h('input', { type: 'checkbox', checked: r.fallback.enabled, onchange: (e) => change({ 'routing.fallback': { ...r.fallback, enabled: e.target.checked } }) }), ' Fallback auf andere erlaubte Provider'),
        h('label', {}, 'Wiederholungen ', h('input', { type: 'number', min: 0, max: 5, value: r.fallback.maxRetries, style: 'width:4rem', onchange: (e) => change({ 'routing.fallback': { ...r.fallback, maxRetries: Number(e.target.value) } }) })),
        h('label', {}, 'Kostenlimit je Aufgabe (USD) ', h('input', { type: 'number', min: 0, step: '0.01', value: r.maxCostPerTaskUsd ?? '', style: 'width:6rem', onchange: (e) => change({ 'routing.maxCostPerTaskUsd': e.target.value === '' ? null : Number(e.target.value) }) })),
        h('label', {}, 'Messwerte ab ', h('input', { type: 'number', min: 1, value: r.minSamples, style: 'width:4rem', onchange: (e) => change({ 'routing.minSamples': Number(e.target.value) }) }), ' Läufen')),
      h('p', { class: 'muted' }, 'Fallback wechselt nur zwischen Kandidaten, die dieselbe Daten- und Kostenregel erfüllen. Lokale Kategorien: ' + (state.policy.localOnlyCategories.join(', ') || 'keine'))),
    h('section', {}, h('h2', {}, 'Entscheidung erklären'),
      h('div', { class: 'row' }, h('label', {}, 'Agent '), agentSel, title, files,
        h('button', { class: 'act primary', onclick: async () => { try { const d = await api('POST', '/api/route', { agent: agentSel.value, title: title.value || undefined, files: files.value ? files.value.split(',').map((s) => s.trim()) : undefined }); out.replaceChildren(routeView(d)); } catch (e) { out.replaceChildren(h('p', { class: 'bad' }, e.message)); } } }, 'Erklären')),
      out),
  ];
}
function routeView(d) {
  return h('div', {}, h('p', {}, h('strong', {}, d.runtime + ' · ' + d.provider + '/' + d.model), ' (Stufe ' + d.tier + ')'), h('ul', {}, d.reasons.map((x) => h('li', {}, x))),
    h('div', { class: 'scroll' }, h('table', {}, h('tr', {}, h('th', {}, 'Kandidat'), h('th', {}, 'Stufe'), h('th', {}, 'Punkte'), h('th', {}, 'Ausgeschlossen weil')),
      d.candidates.map((c) => h('tr', {}, h('td', {}, c.provider + '/' + c.model), h('td', {}, c.tier), h('td', {}, c.excluded ? '–' : c.score), h('td', { class: 'muted' }, (c.excluded || []).join('; ')))))));
}

function monitor() {
  const m = state.monitor;
  const runRow = (r) => h('tr', {}, h('td', {}, r.ts ? r.ts.slice(0, 16).replace('T', ' ') : r.since), h('td', {}, r.agent), h('td', {}, r.provider + '/' + r.model), h('td', {}, fmtMs(r.durationMs)), h('td', {}, r.failureKind || ''));
  const head = h('tr', {}, h('th', {}, 'Zeit'), h('th', {}, 'Agent'), h('th', {}, 'Modell'), h('th', {}, 'Dauer'), h('th', {}, 'Fehler'));
  return [
    h('section', {}, h('h2', {}, 'Provider-Zustand'), h('table', {}, h('tr', {}, h('th', {}, 'Provider'), h('th', {}, 'Zustand'), h('th', {}, 'Letzter Fehler')),
      state.providers.map((p) => h('tr', {}, h('td', {}, p.name), h('td', {}, p.health ? h('span', { class: p.health.state === 'up' ? 'ok' : 'bad' }, p.health.state) : h('span', { class: 'muted' }, '–')), h('td', { class: 'muted' }, p.health && p.health.lastError ? p.health.lastError.kind + ': ' + p.health.lastError.message : ''))))),
    h('section', {}, h('h2', {}, 'Nutzung je Modell (generische Runtime, lokal gemessen)'), Object.keys(m.usage).length ? h('div', { class: 'scroll' }, h('table', {}, h('tr', {}, h('th', {}, 'Modell'), h('th', {}, 'Läufe'), h('th', {}, 'Erfolg'), h('th', {}, 'Tokens ein/aus'), h('th', {}, 'Ø Dauer'), h('th', {}, 'Kosten'), h('th', {}, 'Fehler')),
      Object.entries(m.usage).map(([k, u]) => h('tr', {}, h('td', {}, k), h('td', {}, u.runs), h('td', {}, u.ok + '/' + u.runs), h('td', {}, u.tokenRuns ? u.inputTokens + ' / ' + u.outputTokens + (u.tokenRuns < u.runs ? ' (' + u.tokenRuns + ' von ' + u.runs + ' Läufen)' : '') : '–'), h('td', {}, fmtMs(u.totalMs / u.runs)), h('td', {}, u.costRuns ? cost(u.costUsd, u.costBasis) : '–', u.costRuns && u.costRuns < u.runs ? ' (' + u.costRuns + ' von ' + u.runs + ' Läufen)' : ''), h('td', { class: 'muted' }, Object.entries(u.errors).map(([e, n]) => e + ' ×' + n).join(', ')))))) : h('p', { class: 'muted' }, 'Noch keine Läufe mit agent-run.mjs. Läufe in Claude Code zählt bin/metrics.mjs aus GitHub.')),
    h('section', {}, h('h2', {}, 'Laufend (' + m.running.length + ')'), h('table', {}, head.cloneNode(true), m.running.map(runRow))),
    h('section', {}, h('h2', {}, 'Fehlgeschlagen (' + m.failed.length + ')'), h('table', {}, head.cloneNode(true), m.failed.map(runRow))),
    h('section', {}, h('h2', {}, 'Abgeschlossen (' + m.completed.length + ')'), h('table', {}, head.cloneNode(true), m.completed.map(runRow))),
  ];
}

function bench() {
  const out = h('div');
  const rows = Object.entries(state.bench.latest);
  return h('section', {}, h('h2', {}, 'Provider-Vergleich mit identischen Aufgaben'),
    h('p', { class: 'muted' }, 'Aufgaben: strukturierte Ausgabe, Tool-Aufruf, Bugfix mit echtem Testlauf. Alle Zahlen sind gemessen; Kosten nur mit Herkunft, sonst „nicht messbar“. Letzter Lauf: ' + (state.bench.lastAt || 'noch keiner')),
    rows.length ? h('div', { class: 'scroll' }, h('table', {}, h('tr', {}, ['Modell', 'Läufe', 'Erfolg', 'Ø Zeit', 'Tests grün', 'Wiederholungen', 'Tool-Zuverlässigkeit', 'Kosten je Erfolg', 'Fehler'].map((t) => h('th', {}, t))),
      rows.map(([k, s]) => h('tr', {}, h('td', {}, k), h('td', {}, s.runs), h('td', {}, Math.round(s.successRate * 100) + ' %'), h('td', {}, s.avgSeconds + ' s'), h('td', {}, s.testPassRate == null ? '–' : Math.round(s.testPassRate * 100) + ' %'), h('td', {}, s.retries), h('td', {}, s.toolCallReliability == null ? '–' : Math.round(s.toolCallReliability * 100) + ' %'), h('td', {}, cost(s.costPerSuccessUsd, s.costBasis)), h('td', { class: 'muted' }, s.failures.join('; ')))))) : null,
    h('div', { class: 'row' }, h('button', { class: 'act primary', onclick: async (e) => {
      e.target.disabled = true;
      try { const job = await api('POST', '/api/bench', {}); out.textContent = 'Läuft: 0/' + job.total;
        const poll = async () => { const j = await api('GET', '/api/jobs/' + job.id); out.textContent = j.state === 'running' ? 'Läuft: ' + j.done + '/' + j.total : j.state === 'done' ? 'Fertig.' : 'Fehler: ' + j.error; if (j.state === 'running') setTimeout(poll, 3000); else { e.target.disabled = false; load(); } }; poll();
      } catch (err) { toast(err.message); e.target.disabled = false; } } }, 'Benchmark für alle nutzbaren Modelle starten')), out);
}

function recs() {
  if (!state.recommendations.length) return h('section', {}, h('h2', {}, 'Empfehlungen'), h('p', { class: 'muted' }, 'Keine. Empfehlungen entstehen erst aus genug gemessenen Läufen (ab ' + state.routing.minSamples + ' je Modell). Sie ändern nichts von selbst.'));
  return h('section', {}, h('h2', {}, 'Empfehlungen aus gemessenen Läufen'), h('p', { class: 'muted' }, 'Nichts wird automatisch übernommen. Jede Änderung ist eine Konfigurationsänderung und lässt sich zurücknehmen. Sicherheitsregeln werden nie gelockert.'),
    state.recommendations.map((r) => h('div', { class: 'row' }, h('span', { class: 'pill' }, r.kind), h('span', {}, r.message), h('span', { class: 'muted' }, r.evidence),
      r.suggestion && r.suggestion.path.startsWith('agents.') ? h('button', { class: 'act', onclick: () => change({ [r.suggestion.path + '.provider']: r.suggestion.value.provider, [r.suggestion.path + '.model']: r.suggestion.value.model }, 'Zuordnung geändert') }, 'Übernehmen') : null)));
}
load();
`;

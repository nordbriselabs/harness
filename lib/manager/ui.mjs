// @ts-check
/**
 * The Control Center page of the Central AI Manager (served by `bin/manager.mjs serve`, on
 * 127.0.0.1 only). German like every founder-facing text. No framework, no external assets;
 * every value is rendered with textContent (never innerHTML), so nothing from tasks, reports,
 * memory or project files can run as code. The session token lives in sessionStorage (one tab)
 * and goes out only as an Authorization header.
 */
import { APP_CSS as BASE_CSS } from '../ui.mjs';

export const INDEX_HTML = `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>NORDbrise Zentrale</title><link rel="stylesheet" href="/app.css"></head>
<body><header><h1>NORDbrise Zentrale</h1><span id="meta"></span><span id="who"></span></header>
<nav id="tabs"></nav><main id="main"><p>Lädt …</p></main><div id="toast" role="status" aria-live="polite"></div>
<script src="/app.js"></script></body></html>
`;

export const APP_CSS = `${BASE_CSS}
#who{margin-left:auto}.chat{display:flex;flex-direction:column;gap:.5rem;max-height:60vh;overflow-y:auto;padding:.25rem}
.msg{padding:.6rem .8rem;border-radius:8px;border:1px solid var(--line);white-space:pre-wrap;word-break:break-word}
.msg.user{align-self:flex-end;background:var(--bg);max-width:80%}.msg.manager,.msg.report{align-self:flex-start;max-width:95%}
.msg.report{border-color:var(--accent)}.msg .muted{display:block;margin-bottom:.2rem}
textarea{font:inherit;width:100%;min-height:4.5rem;padding:.5rem;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--ink)}
.tree{list-style:none;padding-left:1rem;margin:.2rem 0}.tree>li{margin:.25rem 0}
.badge{display:inline-block;min-width:1.2rem;padding:0 .35rem;border-radius:999px;background:var(--bad);color:#fff;font-size:.75rem;text-align:center;margin-left:.3rem}
.s-completed{color:var(--ok)}.s-failed,.s-cancelled{color:var(--bad)}.s-blocked,.s-waiting_for_approval{color:var(--warn)}.s-running{color:var(--accent)}
.login{max-width:380px;margin:3rem auto}dl{display:grid;grid-template-columns:max-content 1fr;gap:.2rem .8rem;margin:.4rem 0}dt{color:var(--muted)}dd{margin:0}
`;

export const APP_JS = `'use strict';
let token = sessionStorage.getItem('nbManager') || '';
let state = null; let tab = 'chat'; let conversationId = sessionStorage.getItem('nbConv') || null; let detail = null;
const TABS = [['chat','Zentrale'],['projects','Projekte'],['tasks','Aufgaben'],['approvals','Freigaben'],['executions','Ausführungen'],['providers','Provider'],['runners','Runner'],['memory','Gedächtnis'],['logs','Protokoll'],['notifications','Benachrichtigungen']];
const STATUS = { pending:'offen', planned:'geplant', waiting_for_approval:'wartet auf Freigabe', queued:'eingereiht', running:'läuft', blocked:'blockiert', failed:'fehlgeschlagen', completed:'erledigt', cancelled:'abgebrochen', approved:'freigegeben', rejected:'abgelehnt', changes_requested:'Änderung verlangt', paused:'pausiert', expired:'abgelaufen', invalidated:'ungültig', consumed:'verbraucht', active:'aktiv', removed:'entfernt' };
const MODE = { allow:'erlaubt', deny:'verboten', approve:'mit Freigabe' };
const VERIF = { verified:'geprüft', failed:'nicht bestätigt', pending:'offen', none:'–' };
function vf(v) { return VERIF[v] || v || '–'; }
const CLASS = { read:'Lesen', execute:'Befehle ausführen', modify:'Dateien ändern', git:'Git', network:'Netzwerk', destructive:'Destruktiv', billable:'Kostenpflichtig' };
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else if (k === 'class') el.className = v; else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
function toast(msg) { const t = document.getElementById('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 5000); }
function when(iso) { return iso ? new Date(iso).toLocaleString('de-DE') : '–'; }
function st(s) { return h('span', { class: 'pill s-' + s }, STATUS[s] || s); }
async function api(method, path, body) {
  const res = await fetch(path, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login') { token = ''; sessionStorage.removeItem('nbManager'); renderLogin('Bitte erneut anmelden (Sitzung abgelaufen).'); throw new Error('nicht angemeldet'); }
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}
async function act(fn, ok) { try { const r = await fn(); if (ok) toast(ok); await refresh(); return r; } catch (e) { toast('Fehler: ' + e.message); } }
function renderLogin(msg) {
  document.getElementById('tabs').replaceChildren(); document.getElementById('who').replaceChildren();
  const pass = h('input', { type: 'password', autocomplete: 'current-password', 'aria-label': 'Passphrase' });
  const form = h('form', { class: 'login', onsubmit: async (e) => { e.preventDefault(); try { const r = await api('POST', '/api/login', { passphrase: pass.value }); token = r.token; sessionStorage.setItem('nbManager', token); pass.value = ''; await refresh(); } catch (err) { toast(err.message === 'wrong passphrase' ? 'Falsche Passphrase.' : 'Anmeldung fehlgeschlagen: ' + err.message); } } },
    h('section', {}, h('h2', {}, 'Anmelden'), msg ? h('p', { class: 'muted' }, msg) : null,
      h('p', { class: 'muted' }, 'Die Zentrale läuft nur auf diesem Rechner. Die Passphrase setzt du mit „node bin/manager.mjs passwd“.'),
      h('div', { class: 'row' }, pass, h('button', { class: 'act primary', type: 'submit' }, 'Anmelden'))));
  document.getElementById('main').replaceChildren(form); pass.focus();
}
async function refresh() {
  if (!token) return renderLogin();
  state = await api('GET', '/api/state');
  if (detail && tab === 'projects') detail = await api('GET', '/api/projects/' + encodeURIComponent(detail.project.id)).catch(() => null);
  render();
}
function nav() {
  const pending = state.approvals.filter((a) => a.status === 'pending').length; const unread = state.notifications.filter((n) => !n.read).length;
  document.getElementById('tabs').replaceChildren(...TABS.map(([k, l]) => h('button', { role: 'tab', 'aria-selected': String(tab === k), onclick: () => { tab = k; detail = null; render(); } }, l,
    k === 'approvals' && pending ? h('span', { class: 'badge' }, pending) : null, k === 'notifications' && unread ? h('span', { class: 'badge' }, unread) : null)));
  document.getElementById('meta').textContent = state.projects.length + ' Projekte · ' + state.live.length + ' laufende Agents';
  document.getElementById('who').replaceChildren(h('button', { class: 'act', onclick: () => act(async () => { await api('POST', '/api/logout', {}); token = ''; sessionStorage.removeItem('nbManager'); renderLogin('Abgemeldet.'); }) }, 'Abmelden'),
    ' ', h('button', { class: 'act', onclick: () => { if (confirm('Alles stoppen? Laufende Agents werden abgebrochen, offene Freigaben zurückgezogen.')) act(() => api('POST', '/api/stop-all', {}), 'Alles gestoppt.'); } }, 'Alles stoppen'));
}
function render() { nav(); const m = document.getElementById('main'); m.replaceChildren(...(VIEWS[tab] || VIEWS.chat)()); }
const VIEWS = {
  chat() {
    const box = h('div', { class: 'chat', id: 'chatbox' }, h('p', { class: 'muted' }, 'Lädt den Verlauf …'));
    const input = h('textarea', { placeholder: 'z. B. „Prüfe alle meine Projekte und finde die größten technischen Risiken.“', 'aria-label': 'Nachricht an die Zentrale' });
    const send = async () => { const text = input.value.trim(); if (!text) return; input.value = ''; try { const r = await api('POST', '/api/chat', { text, conversationId }); conversationId = r.conversationId; sessionStorage.setItem('nbConv', conversationId); await loadConv(box); await refresh(); } catch (e) { toast('Fehler: ' + e.message); input.value = text; } };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send(); });
    if (conversationId) loadConv(box); else box.replaceChildren(h('p', { class: 'muted' }, 'Neues Gespräch. Frag nach Analysen, Verbesserungen, Vergleichen, Status oder „Was darfst du?“.'));
    const objs = state.tasks.objectives.slice(0, 8);
    return [h('section', {}, h('h2', {}, 'Gespräch mit der Zentrale'), box, input, h('div', { class: 'row' }, h('button', { class: 'act primary', onclick: send }, 'Senden (Strg+Enter)'), h('button', { class: 'act', onclick: () => { conversationId = null; sessionStorage.removeItem('nbConv'); render(); } }, 'Neues Gespräch'),
        h('select', { 'aria-label': 'Früheres Gespräch', onchange: (e) => { if (e.target.value) { conversationId = e.target.value; sessionStorage.setItem('nbConv', conversationId); render(); } } }, h('option', { value: '' }, 'Früheres Gespräch …'), state.conversations.map((c) => h('option', { value: c.id }, (c.title || c.id) + ' (' + c.messages + ')'))))),
      h('section', {}, h('h2', {}, 'Ziele'), objs.length ? h('ul', { class: 'tree' }, objs.map(taskNode)) : h('p', { class: 'muted' }, 'Noch keine Ziele.'))];
  },
  projects() {
    if (detail) return projectView();
    const f = { name: h('input', { placeholder: 'Name' }), path: h('input', { placeholder: 'Absoluter Pfad, z. B. /home/du/code/app', size: 40 }), description: h('input', { placeholder: 'Kurzbeschreibung', size: 40 }) };
    return [h('section', {}, h('h2', {}, 'Projekte'), table(['Projekt', 'Ort', 'Status', 'Rechte', 'Zuletzt aktiv', ''], state.projects.filter((p) => p.status !== 'removed').map((p) => [
        h('a', { href: '#', onclick: async (e) => { e.preventDefault(); detail = await api('GET', '/api/projects/' + encodeURIComponent(p.id)); render(); } }, p.name), p.location.type === 'local' ? p.location.path : p.location.target, st(p.status),
        Object.entries(p.permissions).filter(([, v]) => v !== 'deny').map(([k, v]) => CLASS[k] + ': ' + MODE[v]).join(', '), when(p.lastActivity),
        p.status === 'active' ? h('button', { class: 'act', onclick: () => act(() => api('POST', '/api/projects/' + p.id + '/pause', {}), 'Pausiert.') }, 'Pausieren') : h('button', { class: 'act', onclick: () => act(() => api('POST', '/api/projects/' + p.id + '/resume', {}), 'Fortgesetzt.') }, 'Fortsetzen')]))),
      h('section', {}, h('h2', {}, 'Projekt registrieren'), h('p', { class: 'muted' }, 'Neu registrierte Projekte dürfen nur lesen. Weitere Rechte vergibst du ausdrücklich in der Projektansicht.'),
        h('div', { class: 'row' }, f.name, f.path, f.description, h('button', { class: 'act primary', onclick: () => act(() => api('POST', '/api/projects', { name: f.name.value, path: f.path.value, description: f.description.value }), 'Registriert (nur Lesen).') }, 'Registrieren'))),
      h('section', {}, h('h2', {}, 'Was darf die Zentrale?'), h('pre', {}, state.accessText))];
  },
  tasks() {
    const roots = state.tasks.objectives; const c = state.tasks.counts;
    return [h('section', {}, h('h2', {}, 'Aufgaben'), h('p', { class: 'muted' }, 'Ziel → Projektaufgabe → Teilaufgabe → Spezialist. „Erledigt“ heißt immer: geprüft.'),
      h('p', {}, Object.entries(c).filter(([, n]) => n).map(([k, n]) => (STATUS[k] || k) + ': ' + n).join(' · ') || 'Keine Aufgaben.'), roots.length ? h('ul', { class: 'tree' }, roots.map(taskNode)) : h('p', { class: 'muted' }, 'Keine Aufgaben.'))];
  },
  approvals() {
    const list = state.approvals;
    return [h('section', {}, h('h2', {}, 'Freigaben'), list.length ? list.map((a) => {
      const c = h('input', { placeholder: 'Kommentar (bei „Änderung verlangen“ nötig)', size: 40 });
      const d = (decision, ok) => act(() => api('POST', '/api/approvals/' + a.id, { decision, comment: c.value || undefined }), ok);
      const e = a.explanation || {};
      return h('section', {}, h('h3', {}, e.what || a.id, ' ', st(a.status)),
        h('dl', {}, h('dt', {}, 'Projekt'), h('dd', {}, e.project || '–'), h('dt', {}, 'Systeme'), h('dd', {}, (e.systems || []).join(', ') || '–'), h('dt', {}, 'Dateien'), h('dd', {}, (e.files || []).join(', ') || '–'),
          h('dt', {}, 'Kosten'), h('dd', {}, e.cost === 'none' ? 'keine' : 'möglich – prüfe die Abrechnung'), h('dt', {}, 'Umkehrbar'), h('dd', {}, e.reversible ? 'ja' : 'nein'), h('dt', {}, 'Aktion'), h('dd', {}, e.actionClass || '–'),
          h('dt', {}, 'Gilt bis'), h('dd', {}, when(a.expiresAt)), h('dt', {}, 'Gebunden an'), h('dd', {}, 'Parameter-Hash ' + String(a.paramsHash || '').slice(0, 12) + ' (jede Änderung macht die Freigabe ungültig)')),
        a.status === 'pending' ? h('div', { class: 'row' }, c, h('button', { class: 'act primary', onclick: () => d('approve', 'Freigegeben.') }, 'Freigeben'), h('button', { class: 'act', onclick: () => d('reject', 'Abgelehnt.') }, 'Ablehnen'),
          h('button', { class: 'act', onclick: () => d('request_changes', 'Änderung verlangt.') }, 'Änderung verlangen'), h('button', { class: 'act', onclick: () => d('pause', 'Pausiert.') }, 'Pausieren'), h('button', { class: 'act', onclick: () => d('cancel', 'Abgebrochen.') }, 'Abbrechen'))
          : h('p', { class: 'muted' }, a.decidedBy ? 'Entschieden von ' + a.decidedBy + ' am ' + when(a.decidedAt) + (a.comment ? ': ' + a.comment : '') : (a.reason || '')));
    }) : h('p', { class: 'muted' }, 'Keine Freigaben.'))];
  },
  executions() {
    return [h('section', {}, h('h2', {}, 'Ausführungen'), table(['Start', 'Projekt', 'Spezialist', 'Modell', 'Runner', 'Werkzeuge', 'Ergebnis', 'Geprüft'], state.executions.map((e) => [when(e.startedAt), e.projectId, e.specialist, (e.provider || '–') + '/' + (e.model || '–'), e.runner, e.toolCalls, e.ok ? 'ok' : (e.failure || 'fehlgeschlagen'), st(e.verification === 'verified' ? 'completed' : 'failed')])))];
  },
  providers() {
    return [h('section', {}, h('h2', {}, 'Provider und Konten'), h('p', { class: 'muted' }, 'Abgerechnete APIs: ' + (state.settings.policy.allowBilledApi ? 'erlaubt' : 'aus (Standard)') + '. Die Zentrale wechselt nie still auf kostenpflichtige Nutzung.'),
      table(['Provider', 'Aktiv', 'Anmeldung', 'Status', 'Abrechnung', 'Rate-Limit bis', ''], state.providers.map((p) => [p.name, p.enabled ? 'ja' : 'nein', p.authMethod, p.auth, p.billingNote, p.rateLimitedUntil ? when(p.rateLimitedUntil) : '–',
        p.enabled ? h('button', { class: 'act', onclick: () => act(() => api('POST', '/api/providers/' + encodeURIComponent(p.name) + '/check', {}), 'Geprüft.') }, 'Prüfen') : '']))),
      h('section', {}, h('h2', {}, 'Spezialisten'), table(['Name', 'Kategorie', 'Zugriff', 'Fähigkeiten'], state.specialists.map((s) => [s.name, s.category, s.access.join(', '), s.capabilities.join(', ')])),
        state.specialistErrors.length ? h('pre', {}, state.specialistErrors.join('\\n')) : null)];
  },
  runners() {
    return [h('section', {}, h('h2', {}, 'Runner'), table(['Runner', 'Art', 'Zustand', 'Belegt', 'Projekte', 'Provider', 'Anmeldung', 'Letzter Puls'], state.runners.map((r) => [r.id, r.type === 'local' ? 'lokal' : r.type, r.health, r.capacity.inUse + ' / ' + r.capacity.max, (r.projects || []).join(', ') || '–', (r.providers || []).map((x) => x.name || x).join(', ') || '–', typeof r.auth === 'string' ? r.auth : JSON.stringify(r.auth), when(r.lastHeartbeat)])),
      h('p', { class: 'muted' }, 'Entfernte Runner sind in Phase 2 nur als Schnittstelle vorbereitet und nehmen keine Arbeit an.'))];
  },
  memory() {
    const q = h('input', { placeholder: 'Suchen …', size: 30 }); const out = h('div', {});
    const scope = h('select', {}, h('option', { value: 'global' }, 'global'), h('option', { value: 'project' }, 'Projekt'));
    const pid = h('select', {}, state.projects.filter((p) => p.status !== 'removed').map((p) => h('option', { value: p.id }, p.name)));
    const text = h('input', { placeholder: 'Was soll die Zentrale sich merken? (keine Geheimnisse)', size: 50 });
    const load = async () => { try { const list = await api('GET', '/api/memory?q=' + encodeURIComponent(q.value) + '&execution=1'); out.replaceChildren(table(['Bereich', 'Art', 'Text', 'Quelle', 'Stand', ''], list.map((m) => [m.scope + (m.projectId ? ' · ' + m.projectId : ''), m.kind, m.text, m.source + (m.confidence === 'unconfirmed' ? ' (unbestätigt)' : ''), when(m.updatedAt),
      h('span', {}, h('button', { class: 'act', onclick: () => { const t = prompt('Korrektur', m.text); if (t) act(() => api('POST', '/api/memory/' + m.id + '/correct', { text: t }), 'Korrigiert.').then(load); } }, 'Korrigieren'), ' ', h('button', { class: 'act', onclick: () => { if (confirm('Eintrag löschen?')) act(() => api('POST', '/api/memory/' + m.id + '/forget', {}), 'Gelöscht.').then(load); } }, 'Löschen'))]))); } catch (e) { toast('Fehler: ' + e.message); } };
    load();
    return [h('section', {}, h('h2', {}, 'Gedächtnis'), h('div', { class: 'row' }, q, h('button', { class: 'act', onclick: load }, 'Suchen')), out),
      h('section', {}, h('h2', {}, 'Merken'), h('div', { class: 'row' }, scope, pid, text, h('button', { class: 'act primary', onclick: () => act(() => api('POST', '/api/memory', { scope: scope.value, projectId: scope.value === 'project' ? pid.value : null, kind: scope.value === 'project' ? 'note' : 'preference', text: text.value }), 'Gemerkt.').then(load) }, 'Merken')))];
  },
  logs() {
    const out = h('div', {}, h('p', { class: 'muted' }, 'Lädt …')); const type = h('input', { placeholder: 'Typ-Präfix, z. B. tool, policy, task', size: 30 });
    const load = async () => { try { const list = await api('GET', '/api/logs?limit=300' + (type.value ? '&type=' + encodeURIComponent(type.value) : '')); out.replaceChildren(table(['Zeit', 'Typ', 'Projekt', 'Details'], list.map((r) => { const { ts, type: t, projectId, id, ...rest } = r; return [when(ts), t, projectId || '–', JSON.stringify(rest).slice(0, 400)]; }))); } catch (e) { toast('Fehler: ' + e.message); } };
    load();
    return [h('section', {}, h('h2', {}, 'Protokoll (geschwärzt)'), h('div', { class: 'row' }, type, h('button', { class: 'act', onclick: load }, 'Filtern')), out)];
  },
  notifications() {
    return [h('section', {}, h('h2', {}, 'Benachrichtigungen'), h('div', { class: 'row' }, h('button', { class: 'act', onclick: () => act(() => api('POST', '/api/notifications/read-all', {}), 'Alle gelesen.') }, 'Alle als gelesen markieren')),
      state.notifications.length ? state.notifications.map((n) => h('div', { class: 'msg' + (n.read ? '' : ' report') }, h('span', { class: 'muted' }, when(n.createdAt) + ' · ' + n.kind + (n.projectId ? ' · ' + n.projectId : '')), n.title, n.body ? '\\n' + n.body : '',
        n.read ? null : h('div', { class: 'row' }, h('button', { class: 'act', onclick: () => act(() => api('POST', '/api/notifications/' + n.id + '/read', {})) }, 'Gelesen')))) : h('p', { class: 'muted' }, 'Keine Benachrichtigungen.'),
      h('p', { class: 'muted' }, 'Benachrichtigungen bleiben auf diesem Rechner; nichts wird verschickt.'))];
  },
};
async function loadConv(box) {
  try { const c = await api('GET', '/api/conversations/' + encodeURIComponent(conversationId));
    box.replaceChildren(...c.messages.map((m) => h('div', { class: 'msg ' + m.role + (m.kind === 'report' ? ' report' : '') }, h('span', { class: 'muted' }, (m.role === 'user' ? 'Du' : m.role === 'report' || m.kind === 'report' ? 'Bericht' : 'Zentrale') + ' · ' + when(m.at)), m.text)));
    box.scrollTop = box.scrollHeight;
  } catch { conversationId = null; sessionStorage.removeItem('nbConv'); box.replaceChildren(h('p', { class: 'muted' }, 'Neues Gespräch.')); }
}
function taskNode(t) {
  const kids = t.children || [];
  const btns = [];
  if (!['completed', 'cancelled'].includes(t.status)) btns.push(h('button', { class: 'act', onclick: () => act(() => api('POST', '/api/tasks/' + t.id + '/cancel', {}), 'Abgebrochen.') }, 'Abbrechen'));
  if (['queued', 'running', 'planned', 'waiting_for_approval'].includes(t.status)) btns.push(h('button', { class: 'act', onclick: () => act(() => api('POST', '/api/tasks/' + t.id + '/pause', {}), 'Pausiert.') }, 'Pausieren'));
  if (t.status === 'blocked') btns.push(h('button', { class: 'act', onclick: () => act(() => api('POST', '/api/tasks/' + t.id + '/resume', {}), 'Fortgesetzt.') }, 'Fortsetzen'));
  if (t.status === 'failed' && t.level === 'subtask') btns.push(h('button', { class: 'act', onclick: () => act(() => api('POST', '/api/tasks/' + t.id + '/retry', {}), 'Neu eingereiht.') }, 'Wiederholen'));
  return h('li', {}, h('strong', {}, t.title), ' ', st(t.status), t.assignedSpecialist ? h('span', { class: 'muted' }, ' · ' + t.assignedSpecialist) : null,
    t.verification && t.verification !== 'none' ? h('span', { class: 'muted' }, ' · Prüfung: ' + vf(t.verification)) : null, t.blockedReason ? h('span', { class: 'muted' }, ' · ' + t.blockedReason) : null,
    ' ', ...btns, kids.length ? h('ul', { class: 'tree' }, kids.map(taskNode)) : null);
}
function projectView() {
  const d = detail; const p = d.project;
  const perm = {}; const rows = Object.entries(p.permissions).map(([k, v]) => { const sel = h('select', { 'aria-label': CLASS[k] }, (k === 'read' ? ['allow', 'deny'] : k === 'network' ? ['deny'] : ['git', 'destructive', 'billable'].includes(k) ? ['deny', 'approve'] : ['deny', 'approve', 'allow']).map((m) => h('option', { value: m, selected: m === v }, MODE[m]))); perm[k] = sel; return [CLASS[k], sel]; });
  return [h('section', {}, h('div', { class: 'row' }, h('button', { class: 'act', onclick: () => { detail = null; render(); } }, '← Alle Projekte')), h('h2', {}, p.name, ' ', st(p.status)),
      h('dl', {}, h('dt', {}, 'Ort'), h('dd', {}, p.location.type === 'local' ? p.location.path : p.location.target), h('dt', {}, 'Git'), h('dd', {}, p.location.git ? 'ja' : 'nein'), h('dt', {}, 'Beschreibung'), h('dd', {}, p.description || '–'),
        h('dt', {}, 'Prüfungen'), h('dd', {}, (p.managerConfig.checks || []).map((c) => c.name + ': ' + c.command).join(', ') || 'keine'), h('dt', {}, 'Gleichzeitig'), h('dd', {}, p.managerConfig.maxConcurrent), h('dt', {}, 'Registriert von'), h('dd', {}, p.registeredBy))),
    h('section', {}, h('h2', {}, 'Rechte'), h('p', { class: 'muted' }, 'Netzwerk ist in Phase 2 immer verboten. Jede Änderung macht offene Freigaben dieses Projekts ungültig.'), table(['Aktion', 'Modus'], rows),
      h('div', { class: 'row' }, h('button', { class: 'act primary', onclick: () => act(() => api('POST', '/api/projects/' + p.id + '/edit', { patch: { permissions: Object.fromEntries(Object.entries(perm).map(([k, s]) => [k, s.value])) } }), 'Rechte gespeichert.') }, 'Rechte speichern'),
        h('button', { class: 'act', onclick: () => { const c = prompt('Zum Entfernen die Projekt-ID eingeben: ' + p.id + '\\n(Dateien im Projekt bleiben unberührt.)'); if (c) act(() => api('POST', '/api/projects/' + p.id + '/remove', { confirm: c }), 'Entfernt.').then(() => { detail = null; render(); }); } }, 'Aus der Registry entfernen'))),
    h('section', {}, h('h2', {}, 'Aufgaben'), d.tasks.length ? table(['Aufgabe', 'Status', 'Spezialist', 'Prüfung'], d.tasks.map((t) => [t.title, st(t.status), t.assignedSpecialist || '–', vf(t.verification && t.verification.status)])) : h('p', { class: 'muted' }, 'Keine.')),
    h('section', {}, h('h2', {}, 'Projektgedächtnis'), d.memory.length ? table(['Art', 'Text', 'Quelle'], d.memory.map((m) => [m.kind, m.text, m.source])) : h('p', { class: 'muted' }, 'Leer.')),
    h('section', {}, h('h2', {}, 'KI-Konfiguration des Projekts (Phase 1)'), d.ai && !d.ai.error ? table(['Provider', 'Aktiv', 'Nutzbar', 'Abrechnung'], (d.ai.providers || []).map((x) => [x.name, x.enabled ? 'ja' : 'nein', x.usable ? 'ja' : 'nein', x.billing])) : h('p', { class: 'muted' }, d.ai ? d.ai.error : 'Entferntes Projekt: keine lokale Konfiguration.'))];
}
function table(head, rows) { return h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, head.map((x) => h('th', {}, x)))), h('tbody', {}, rows.map((r) => h('tr', {}, r.map((c) => h('td', {}, c))))))); }
refresh().catch((e) => { if (token) toast('Fehler: ' + e.message); });
// Background refresh: data always; the page is re-drawn only when the user is not typing or
// choosing (a redraw would drop the input), and never on the search-driven tabs.
let lastSeen = '';
setInterval(async () => {
  if (!token || document.visibilityState !== 'visible') return;
  try {
    state = await api('GET', '/api/state');
    const sig = JSON.stringify([state.tasks.counts, state.approvals.length, state.notifications.length, state.executions.length, state.conversations.map((c) => c.messages)]);
    const busy = document.activeElement && document.activeElement.matches('input,textarea,select') && document.activeElement.value;
    if (tab === 'memory' || tab === 'logs' || busy) { nav(); if (tab === 'chat' && sig !== lastSeen) { const box = document.getElementById('chatbox'); if (box && conversationId) loadConv(box); } }
    else if (sig !== lastSeen) { if (detail && tab === 'projects') detail = await api('GET', '/api/projects/' + encodeURIComponent(detail.project.id)).catch(() => null); render(); }
    lastSeen = sig;
  } catch {}
}, 3000);
`;

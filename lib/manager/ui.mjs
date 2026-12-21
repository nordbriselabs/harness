// @ts-check
/**
 * The Control Center page of the Central AI Manager (served by `bin/manager.mjs serve`, on
 * localhost, or behind the TLS proxy in server mode). German like every founder-facing text. No
 * framework, no external assets; every value is rendered with textContent (never innerHTML), so
 * nothing from tasks, reports, memory or project files can run as code. Sign-in only with a FIDO2
 * security key (WebAuthn); the session lives in an HttpOnly cookie the script cannot read, and
 * the CSRF token is kept in memory only.
 */
/*
 * Look: an original sci-fi HUD (dark glass panels, cyan glow, an animated core that speeds up
 * while agents work). Everything is local CSS and DOM/SVG built in script: no fonts, images or
 * other assets from outside, no inline styles (the CSP forbids them).
 */

export const INDEX_HTML = `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark"><title>NORDbrise Zentrale</title><link rel="stylesheet" href="/app.css"></head>
<body><div class="grid-bg" aria-hidden="true"></div><div class="sweep" aria-hidden="true"></div>
<header><div id="core-mini" class="core-slot" aria-hidden="true"></div><div class="brand"><h1>NORDBRISE<span> // ZENTRALE</span></h1><div id="meta" class="readout"></div></div>
<div id="clock" class="readout" aria-hidden="true"></div><div id="who"></div></header>
<nav id="tabs" role="tablist"></nav><main id="main"><p class="muted">Initialisiere …</p></main><div id="toast" role="status" aria-live="polite"></div>
<script src="/app.js"></script></body></html>
`;

export const APP_CSS = `
:root{--bg:#02060c;--panel:rgba(6,22,38,.62);--panel2:rgba(10,34,56,.55);--line:rgba(62,232,255,.22);--line2:rgba(62,232,255,.5);
--cyan:#3ee8ff;--cyan2:#9ff4ff;--ink:#d8f7ff;--muted:#7ea7ba;--ok:#3dffa8;--warn:#ffc04d;--bad:#ff4d6a;
--mono:ui-monospace,"SF Mono","JetBrains Mono","Cascadia Code",Menlo,Consolas,monospace;--glow:0 0 12px rgba(62,232,255,.35)}
*{box-sizing:border-box}html{background:var(--bg)}
body{margin:0;min-height:100vh;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--ink);
background:radial-gradient(ellipse 90% 60% at 50% -10%,rgba(62,232,255,.16),transparent 60%),radial-gradient(ellipse 60% 50% at 100% 100%,rgba(0,120,255,.10),transparent 70%),var(--bg)}
body::after{content:"";position:fixed;inset:0;pointer-events:none;z-index:50;background:repeating-linear-gradient(to bottom,transparent 0 2px,rgba(0,0,0,.22) 3px 3px);mix-blend-mode:multiply}
.grid-bg{position:fixed;inset:0;pointer-events:none;z-index:-1;opacity:.55;
background-image:linear-gradient(rgba(62,232,255,.06) 1px,transparent 1px),linear-gradient(90deg,rgba(62,232,255,.06) 1px,transparent 1px);background-size:44px 44px;
mask-image:radial-gradient(ellipse at 50% 30%,#000 30%,transparent 80%)}
.sweep{position:fixed;left:0;right:0;top:-20vh;height:20vh;pointer-events:none;z-index:-1;background:linear-gradient(to bottom,transparent,rgba(62,232,255,.06),transparent);animation:sweep 9s linear infinite}
@keyframes sweep{to{transform:translateY(140vh)}}
::selection{background:rgba(62,232,255,.35)}
a{color:var(--cyan)}a:hover{text-shadow:var(--glow)}
header{display:flex;flex-wrap:wrap;align-items:center;gap:.6rem 1.2rem;padding:.9rem 1.4rem .6rem}
.brand{display:flex;flex-direction:column;gap:.1rem}
h1{margin:0;font:600 1.15rem/1 var(--mono);letter-spacing:.32em;color:var(--cyan2);text-shadow:0 0 14px rgba(62,232,255,.55)}
h1 span{color:var(--muted);letter-spacing:.22em;font-weight:400}
.readout{font:.72rem/1.3 var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--muted)}
.readout b{color:var(--cyan);font-weight:600}
#clock{margin-left:auto;text-align:right}#who{display:flex;gap:.4rem;flex-wrap:wrap}
nav{display:flex;gap:.15rem;overflow-x:auto;padding:0 1.2rem;border-bottom:1px solid var(--line);position:relative}
nav::after{content:"";position:absolute;left:0;right:0;bottom:-1px;height:1px;background:linear-gradient(90deg,transparent,var(--cyan),transparent);opacity:.5}
nav button{background:none;border:0;border-bottom:2px solid transparent;padding:.65rem .85rem;color:var(--muted);font:.74rem var(--mono);letter-spacing:.16em;text-transform:uppercase;cursor:pointer;white-space:nowrap;transition:color .2s,background .2s}
nav button:hover{color:var(--cyan2);background:linear-gradient(to top,rgba(62,232,255,.08),transparent)}
nav button[aria-selected=true]{color:var(--cyan);border-color:var(--cyan);text-shadow:var(--glow);background:linear-gradient(to top,rgba(62,232,255,.14),transparent)}
main{padding:1.2rem 1.4rem 3rem;max-width:1400px;margin:0 auto}
section{position:relative;background:linear-gradient(160deg,var(--panel2),var(--panel));border:1px solid var(--line);padding:1.1rem 1.2rem;margin-bottom:1.1rem;
backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);box-shadow:inset 0 0 40px rgba(62,232,255,.04),0 10px 30px rgba(0,0,0,.35);animation:rise .35s ease-out both}
section::before,section::after{content:"";position:absolute;width:14px;height:14px;border:2px solid var(--cyan);filter:drop-shadow(0 0 4px var(--cyan));pointer-events:none}
section::before{top:-2px;left:-2px;border-right:0;border-bottom:0}section::after{bottom:-2px;right:-2px;border-left:0;border-top:0}
section section{background:rgba(2,12,22,.45);animation:none}
@keyframes rise{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
h2{display:flex;align-items:center;gap:.6rem;margin:0 0 .9rem;font:600 .8rem var(--mono);letter-spacing:.22em;text-transform:uppercase;color:var(--cyan)}
h2::before{content:"";width:7px;height:7px;background:var(--cyan);box-shadow:var(--glow);transform:rotate(45deg)}
h2::after{content:"";flex:1;height:1px;background:linear-gradient(90deg,var(--line2),transparent)}
h3{font:600 .95rem/1.35 system-ui,sans-serif;margin:.2rem 0 .5rem;color:var(--ink)}
.muted{color:var(--muted);font-size:.85rem}
table{border-collapse:collapse;width:100%;font-size:.88rem}
th{font:500 .68rem var(--mono);letter-spacing:.16em;text-transform:uppercase;color:var(--muted);text-align:left;padding:.45rem .55rem;border-bottom:1px solid var(--line2)}
td{padding:.45rem .55rem;border-bottom:1px solid rgba(62,232,255,.09);vertical-align:top}
tbody tr{transition:background .15s}tbody tr:hover{background:rgba(62,232,255,.06)}
.scroll{overflow-x:auto}
.pill{display:inline-block;padding:.05rem .5rem;font:.68rem var(--mono);letter-spacing:.1em;text-transform:uppercase;border:1px solid currentColor;color:var(--muted);background:rgba(0,0,0,.25)}
.s-completed,.s-approved,.s-active{color:var(--ok);box-shadow:0 0 8px rgba(61,255,168,.25)}
.s-failed,.s-cancelled,.s-rejected,.s-removed{color:var(--bad);box-shadow:0 0 8px rgba(255,77,106,.25)}
.s-blocked,.s-waiting_for_approval,.s-pending,.s-paused,.s-changes_requested,.s-expired{color:var(--warn)}
.s-running,.s-queued,.s-planned{color:var(--cyan)}.s-running{animation:pulse 1.4s ease-in-out infinite}
@keyframes pulse{50%{box-shadow:0 0 14px rgba(62,232,255,.6);opacity:.75}}
.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}
button.act,select,input,textarea{font:inherit;color:var(--ink);background:rgba(2,14,26,.7);border:1px solid var(--line2);padding:.38rem .7rem;border-radius:0;outline:none;transition:border-color .2s,box-shadow .2s,background .2s}
input:focus,select:focus,textarea:focus{border-color:var(--cyan);box-shadow:0 0 0 1px var(--cyan),var(--glow)}
input::placeholder,textarea::placeholder{color:rgba(126,167,186,.7)}
button.act{cursor:pointer;font:.72rem var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--cyan2)}
button.act:hover{background:rgba(62,232,255,.12);box-shadow:var(--glow);color:#fff}
button.act.primary{background:linear-gradient(180deg,rgba(62,232,255,.9),rgba(20,170,210,.9));color:#02131d;border-color:var(--cyan);font-weight:700;box-shadow:0 0 16px rgba(62,232,255,.45)}
button.act.primary:hover{filter:brightness(1.15)}
button.act.danger{color:var(--bad);border-color:rgba(255,77,106,.6)}button.act.danger:hover{background:rgba(255,77,106,.15);box-shadow:0 0 12px rgba(255,77,106,.45);color:#fff}
button.act.on{color:var(--ok);border-color:var(--ok);box-shadow:0 0 10px rgba(61,255,168,.35)}
button.act:disabled{opacity:.45;cursor:default}
.row{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;margin:.5rem 0}
label{font-size:.85rem;color:var(--muted)}
pre{white-space:pre-wrap;word-break:break-word;background:rgba(0,0,0,.35);border-left:2px solid var(--line2);padding:.7rem .8rem;font:.8rem/1.5 var(--mono);margin:.4rem 0;color:var(--cyan2)}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.25rem 1rem;margin:.5rem 0}dt{font:.7rem/1.9 var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--muted)}dd{margin:0}
.badge{display:inline-block;min-width:1.2rem;margin-left:.35rem;padding:0 .3rem;background:var(--bad);color:#fff;font:700 .68rem/1.25rem var(--mono);text-align:center;box-shadow:0 0 10px rgba(255,77,106,.7);animation:pulse 1.6s infinite}
#toast{position:fixed;bottom:1.2rem;right:1.2rem;z-index:60;max-width:min(90vw,440px);background:rgba(4,20,34,.92);border:1px solid var(--cyan);color:var(--cyan2);font:.8rem var(--mono);letter-spacing:.06em;padding:.7rem 1rem;box-shadow:var(--glow);opacity:0;transform:translateY(8px);transition:opacity .2s,transform .2s;pointer-events:none}
#toast.show{opacity:1;transform:none}
/* core */
.core{display:block}.core-slot .core{width:46px;height:46px}.deck .core{width:min(250px,70%);height:auto;margin:.2rem auto .6rem}
.core circle,.core polygon,.core path{fill:none;stroke:var(--cyan);vector-effect:non-scaling-stroke}
.core .r{transform-box:fill-box;transform-origin:center;animation:spin 26s linear infinite}
.core .r1{stroke-width:1.2;stroke-dasharray:2 7;opacity:.8}.core .r2{stroke-width:2.4;stroke-dasharray:46 10 6 10;animation-duration:18s;animation-direction:reverse;opacity:.9}
.core .r3{stroke-width:1;opacity:.45}.core .r4{stroke-width:5;stroke-dasharray:1.5 5;animation-duration:12s;opacity:.55}
.core .hex{stroke-width:1.5;transform-box:fill-box;transform-origin:center;animation:spin 40s linear infinite reverse}
.core .eye{fill:var(--cyan);stroke:none;opacity:.85;transform-box:fill-box;transform-origin:center;animation:breathe 3.2s ease-in-out infinite}
.core{filter:drop-shadow(0 0 6px rgba(62,232,255,.55))}
body.working .core .r{animation-duration:4s}body.working .core .r2{animation-duration:2.6s}body.working .core .eye{animation-duration:.9s}
body.working .core{filter:drop-shadow(0 0 12px rgba(62,232,255,.9))}
body.alert .core circle,body.alert .core polygon{stroke:var(--warn)}body.alert .core .eye{fill:var(--warn)}
@keyframes spin{to{transform:rotate(360deg)}}@keyframes breathe{50%{transform:scale(.72);opacity:.55}}
/* layout of the command view */
.cmd{display:grid;gap:1.1rem;grid-template-columns:minmax(0,1fr) 330px;align-items:start}
.cmd>*{min-width:0}
@media (max-width:980px){.cmd{grid-template-columns:minmax(0,1fr)}}
.deck{text-align:center}.deck .status{font:600 .78rem var(--mono);letter-spacing:.28em;text-transform:uppercase;color:var(--cyan);text-shadow:var(--glow);margin-bottom:.8rem}
body.working .deck .status{animation:pulse 1.2s infinite}
.gauges{display:grid;grid-template-columns:1fr 1fr;gap:.6rem}
.gauge svg{width:100%;max-width:120px;height:auto}.gauge circle{fill:none;stroke-width:5}.gauge .bgc{stroke:rgba(62,232,255,.12)}
.gauge .val{stroke:var(--cyan);stroke-linecap:butt;filter:drop-shadow(0 0 4px var(--cyan));transition:stroke-dasharray .8s ease}
.gauge.warn .val{stroke:var(--warn);filter:drop-shadow(0 0 4px var(--warn))}.gauge.ok .val{stroke:var(--ok);filter:drop-shadow(0 0 4px var(--ok))}
.gauge text{fill:var(--ink);font:600 15px var(--mono);text-anchor:middle;dominant-baseline:middle}
.gauge .lbl{display:block;font:.64rem var(--mono);letter-spacing:.16em;text-transform:uppercase;color:var(--muted);margin-top:-.2rem}
.sys{list-style:none;margin:.9rem 0 0;padding:0;text-align:left;font:.74rem/1.9 var(--mono);letter-spacing:.06em}
.sys li{display:flex;justify-content:space-between;border-bottom:1px dashed rgba(62,232,255,.12)}
.dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:.45rem;background:var(--muted)}.dot.ok{background:var(--ok);box-shadow:0 0 8px var(--ok)}.dot.bad{background:var(--bad);box-shadow:0 0 8px var(--bad)}.dot.warn{background:var(--warn);box-shadow:0 0 8px var(--warn)}
/* chat */
.chat{display:flex;flex-direction:column;gap:.7rem;max-height:62vh;min-height:220px;overflow-y:auto;padding:.3rem .2rem .3rem 0;scrollbar-color:var(--line2) transparent}
.msg{position:relative;padding:.7rem .9rem;white-space:pre-wrap;word-break:break-word;background:rgba(2,14,26,.6);border:1px solid rgba(62,232,255,.14);animation:rise .3s ease-out both}
.msg .who{display:block;margin-bottom:.3rem;font:.66rem var(--mono);letter-spacing:.2em;text-transform:uppercase;color:var(--muted)}
.msg.user{align-self:flex-end;max-width:78%;border-right:2px solid var(--cyan2);background:rgba(62,232,255,.07)}
.msg.manager{align-self:flex-start;max-width:94%;border-left:2px solid var(--cyan)}.msg.manager .who{color:var(--cyan)}
.msg.report{border:1px solid var(--cyan);box-shadow:var(--glow),inset 0 0 30px rgba(62,232,255,.06)}.msg.report .who{color:var(--ok)}
.msg.thinking .who{margin:0;color:var(--cyan)}.bars{display:inline-flex;gap:3px;margin-left:.6rem;vertical-align:middle}
.bars i{width:3px;height:12px;background:var(--cyan);animation:eq .9s ease-in-out infinite}.bars i:nth-child(2){animation-delay:.15s}.bars i:nth-child(3){animation-delay:.3s}.bars i:nth-child(4){animation-delay:.45s}
@keyframes eq{0%,100%{transform:scaleY(.3)}50%{transform:scaleY(1)}}
textarea{width:100%;min-height:4.8rem;resize:vertical;font:.95rem/1.5 system-ui,sans-serif;margin-top:.7rem}
.prompt{position:relative}.prompt::before{content:"›";position:absolute;left:.55rem;top:1.15rem;color:var(--cyan);font:700 1rem var(--mono)}.prompt textarea{padding-left:1.5rem}
.tree{list-style:none;padding-left:1.1rem;margin:.25rem 0;border-left:1px dashed rgba(62,232,255,.18)}.tree>li{margin:.4rem 0}
main>.tree{border-left:0;padding-left:0}
/* login and boot */
.login{max-width:440px;margin:4vh auto;text-align:center}.login .core{width:200px;height:200px;margin:0 auto 1rem}
.login h2{justify-content:center}.login h2::after{display:none}.login .row{justify-content:center}
.login input{min-width:250px;text-align:center;letter-spacing:.08em}
.login table{margin:.6rem 0}.codes pre{font-size:1.05rem;letter-spacing:.08em}.warnline{color:var(--warn)}
.boot{max-width:640px;margin:8vh auto;font:.85rem/1.9 var(--mono);letter-spacing:.08em;color:var(--cyan2)}
.boot div{animation:rise .2s ease-out both}.boot .okk{color:var(--ok)}
.md{white-space:normal}.md p{margin:.25rem 0}.md ul{margin:.25rem 0 .55rem;padding-left:1.15rem}.md li{margin:.18rem 0}.md li::marker{color:var(--cyan)}
.md li.sub{list-style:circle;margin-left:1rem;color:var(--muted);font-size:.9em}
.md-h1{font:600 .92rem/1.4 var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--cyan2);border-bottom:1px solid var(--line2);padding-bottom:.35rem;margin:.1rem 0 .6rem;text-shadow:var(--glow)}
.md-h2{font:600 .76rem var(--mono);letter-spacing:.2em;text-transform:uppercase;color:var(--cyan);margin:1rem 0 .35rem}
.md code{font:.85em var(--mono);color:var(--cyan2);background:rgba(62,232,255,.08);padding:0 .25rem}.md em{color:var(--muted);font-style:normal;font-size:.85em}
.md-table{margin:.4rem 0}
.sev{display:inline-block;min-width:4.6rem;text-align:center;padding:0 .35rem;margin-right:.25rem;font:600 .64rem/1.5 var(--mono);letter-spacing:.12em;text-transform:uppercase;border:1px solid currentColor;color:var(--muted)}
.sev-critical{color:#fff;background:rgba(255,77,106,.85);border-color:var(--bad);box-shadow:0 0 10px rgba(255,77,106,.6)}.sev-high{color:#ff8a5c}.sev-medium{color:var(--warn)}.sev-low{color:var(--cyan)}
.msg{overflow-wrap:anywhere}select{max-width:100%}.row>select{flex:1 1 200px;min-width:0}
.sys li{gap:1rem;align-items:baseline}.sys li>span:first-child{white-space:nowrap}.sys li>.muted{text-align:right;font-size:.68rem;line-height:1.4}
@media (max-width:640px){header{padding:.7rem .9rem}h1{letter-spacing:.16em;font-size:.98rem}#clock{display:none}main{padding:.8rem .6rem 2rem}section{padding:.9rem .75rem}.msg.user{max-width:92%}button.act{padding:.35rem .55rem}nav{padding:0 .4rem}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
`;

export const APP_JS = `'use strict';
let csrf = null; let critical = {};
let state = null; let tab = 'chat'; let conversationId = sessionStorage.getItem('nbConv') || null; let detail = null;
const TABS = [['chat','Zentrale'],['projects','Projekte'],['tasks','Aufgaben'],['approvals','Freigaben'],['executions','Ausführungen'],['cloud','Cloud-Agenten'],['providers','Provider'],['runners','Runner'],['memory','Gedächtnis'],['logs','Protokoll'],['notifications','Benachrichtigungen'],['security','Sicherheit']];
const ROLE = { owner: 'Owner / Administrator', project_manager: 'Projektmanager', operator: 'Operator', read_only: 'Nur lesen' };
function isOwner() { return state && state.me && state.me.role === 'owner'; }
function mayDo(p) { return state && state.me && state.me.permissions.includes(p); }
const STATUS = { pending:'offen', planned:'geplant', waiting_for_approval:'wartet auf Freigabe', queued:'eingereiht', running:'läuft', blocked:'blockiert', failed:'fehlgeschlagen', completed:'erledigt', cancelled:'abgebrochen', approved:'freigegeben', rejected:'abgelehnt', changes_requested:'Änderung verlangt', paused:'pausiert', expired:'abgelaufen', invalidated:'ungültig', consumed:'verbraucht', active:'aktiv', removed:'entfernt' };
const MODE = { allow:'erlaubt', deny:'verboten', approve:'mit Freigabe' };
const VERIF = { verified:'geprüft', failed:'nicht bestätigt', pending:'offen', none:'–' };
function vf(v) { return VERIF[v] || v || '–'; }
const CT = { awaiting_approval:'wartet auf Freigabe', starting:'startet', created:'angelegt', queued:'eingereiht', running:'läuft', needs_input:'braucht Eingabe', completed:'fertig', review:'PR zur Prüfung', merge_requested:'Zusammenführung angefragt', merged:'zusammengeführt', closed:'PR geschlossen', failed:'fehlgeschlagen', cancelled:'abgebrochen' };
const OPS = { createTask:'anlegen', startTask:'starten', getTaskStatus:'Status', getTaskResult:'Ergebnis', cancelTask:'abbrechen', getTaskLogs:'Logs', getArtifacts:'Artefakte', getRepositoryChanges:'Änderungen' };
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
const SVG = 'http://www.w3.org/2000/svg';
function sv(tag, attrs, ...kids) { const el = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, String(v)); for (const c of kids) el.append(c instanceof Node ? c : document.createTextNode(String(c))); return el; }
const REDUCED = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
function core() {
  const hex = [0, 1, 2, 3, 4, 5].map((i) => { const a = Math.PI / 3 * i - Math.PI / 2; return (60 + 22 * Math.cos(a)).toFixed(1) + ',' + (60 + 22 * Math.sin(a)).toFixed(1); }).join(' ');
  return sv('svg', { class: 'core', viewBox: '0 0 120 120', role: 'img', 'aria-label': 'Zustand der Zentrale' },
    sv('circle', { class: 'r r1', cx: 60, cy: 60, r: 56 }), sv('circle', { class: 'r r2', cx: 60, cy: 60, r: 47 }),
    sv('circle', { class: 'r3', cx: 60, cy: 60, r: 39 }), sv('circle', { class: 'r r4', cx: 60, cy: 60, r: 32 }),
    sv('polygon', { class: 'hex', points: hex }), sv('circle', { class: 'eye', cx: 60, cy: 60, r: 11 }));
}
function gauge(label, value, max, tone) {
  const C = 2 * Math.PI * 34; const frac = max > 0 ? Math.max(0, Math.min(1, value / max)) : (value > 0 ? 1 : 0);
  return h('div', { class: 'gauge ' + (tone || '') }, sv('svg', { viewBox: '0 0 90 90' }, sv('circle', { class: 'bgc', cx: 45, cy: 45, r: 34 }),
    sv('circle', { class: 'val', cx: 45, cy: 45, r: 34, transform: 'rotate(-90 45 45)', 'stroke-dasharray': (frac * C).toFixed(1) + ' ' + C.toFixed(1) }),
    sv('text', { x: 45, y: 46 }, max > 0 ? value + '/' + max : String(value))), h('span', { class: 'lbl' }, label));
}
// Minimal Markdown for manager messages and reports, built as DOM with text nodes only.
const BT = String.fromCharCode(96);
const SEV = /^(critical|high|medium|low|info)$/i;
const INLINE = new RegExp('([*][*][^*]+[*][*]|' + BT + '[^' + BT + ']+' + BT + '|_[(][^_]+[)]_)', 'g');
function inline(t) {
  const out = []; let last = 0; let m; INLINE.lastIndex = 0;
  while ((m = INLINE.exec(t))) {
    if (m.index > last) out.push(t.slice(last, m.index));
    const x = m[0];
    if (x.startsWith('**')) { const v = x.slice(2, -2); out.push(h('strong', { class: SEV.test(v) ? 'sev sev-' + v.toLowerCase() : null }, v)); }
    else if (x.startsWith(BT)) out.push(h('code', {}, x.slice(1, -1)));
    else out.push(h('em', {}, x.slice(1, -1)));
    last = m.index + x.length;
  }
  if (last < t.length) out.push(t.slice(last));
  return out;
}
function md(text) {
  const root = h('div', { class: 'md' }); let list = null; let tbl = null;
  for (const raw of String(text).split('\\n')) {
    const line = raw.trimEnd();
    if (line.startsWith('|')) {
      const cells = line.split('|').slice(1, -1).map((c) => c.trim()); list = null;
      if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
      if (!tbl) { tbl = h('table', { class: 'md-table' }); root.append(h('div', { class: 'scroll' }, tbl)); tbl.append(h('tr', {}, cells.map((c) => h('th', {}, inline(c))))); }
      else tbl.append(h('tr', {}, cells.map((c) => h('td', {}, inline(c)))));
      continue;
    }
    tbl = null;
    const li = /^(\\s*)[-*] (.*)$/.exec(line);
    if (li) {
      if (!list) { list = h('ul'); root.append(list); }
      const sm = /^(critical|high|medium|low|info):\\s*(.*)$/i.exec(li[2]);
      list.append(h('li', { class: li[1] ? 'sub' : null }, sm ? [h('span', { class: 'sev sev-' + sm[1].toLowerCase() }, sm[1]), ' ', ...inline(sm[2])] : inline(li[2])));
      continue;
    }
    list = null;
    if (!line.trim()) continue;
    if (line.startsWith('# ')) root.append(h('div', { class: 'md-h1' }, inline(line.slice(2))));
    else if (line.startsWith('## ')) root.append(h('div', { class: 'md-h2' }, inline(line.slice(3))));
    else root.append(h('p', {}, inline(line)));
  }
  return root;
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function boot(lines) {
  if (REDUCED) return;
  const box = h('div', { class: 'boot', role: 'log' }); document.getElementById('main').replaceChildren(box);
  for (const [t, ok] of lines) { box.append(h('div', {}, '› ' + t + ' ', ok ? h('span', { class: 'okk' }, ok) : null)); await sleep(170); }
  await sleep(350);
}
// Voice output: off by default and ONLY with voices the browser synthesizes locally
// (localService). Network voices would send the text to a third party (hard limit 2).
let voiceOn = sessionStorage.getItem('nbVoice') === '1';
function localVoice() { if (!window.speechSynthesis) return null; return speechSynthesis.getVoices().find((v) => v.localService && /^de/i.test(v.lang)) || null; }
function speak(text) {
  if (!voiceOn) return; const v = localVoice(); if (!v) return;
  const u = new SpeechSynthesisUtterance(String(text).replace(/[#*_>|]/g, ' ').replace(/\\(\\S+:\\d+\\)/g, '').split('\\n').filter(Boolean).slice(0, 3).join('. ').slice(0, 500));
  u.voice = v; u.lang = v.lang; u.rate = 1.03; u.pitch = 0.95; speechSynthesis.cancel(); speechSynthesis.speak(u);
}
function toggleVoice() {
  if (!voiceOn && !localVoice()) { toast('Keine lokale deutsche Stimme im Browser gefunden. Sprachausgabe bleibt aus (Netzwerk-Stimmen nutzt die Zentrale nie).'); return; }
  voiceOn = !voiceOn; sessionStorage.setItem('nbVoice', voiceOn ? '1' : '0'); nav(); toast(voiceOn ? 'Sprachausgabe an (lokale Stimme).' : 'Sprachausgabe aus.'); if (voiceOn) speak('Sprachausgabe aktiv.');
}
if (window.speechSynthesis) speechSynthesis.getVoices();
document.getElementById('core-mini').append(core());
function tick() { const d = new Date(); document.getElementById('clock').replaceChildren(d.toLocaleDateString('de-DE'), h('br'), h('b', {}, d.toLocaleTimeString('de-DE'))); }
tick(); setInterval(tick, 1000);
function toast(msg) { const t = document.getElementById('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 5000); }
function when(iso) { return iso ? new Date(iso).toLocaleString('de-DE') : '–'; }
function st(s) { return h('span', { class: 'pill s-' + s }, STATUS[s] || s); }
async function act(fn, ok) { try { const r = await fn(); if (ok) toast(ok); await refresh(); return r; } catch (e) { toast('Fehler: ' + e.message); } }
function b64uToBuf(s) { s = String(s).replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; const b = atob(s); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u.buffer; }
function bufToB64u(buf) { const u = new Uint8Array(buf); let s = ''; for (const x of u) s += String.fromCharCode(x); return btoa(s).replace(/[+]/g, '-').replace(/[/]/g, '_').replace(/=+$/, ''); }
function noWebAuthn() { return !window.PublicKeyCredential || !navigator.credentials; }
// WebAuthn in the browser: the key signs; nothing secret ever reaches this page.
async function createKey(o) {
  const pk = { ...o, challenge: b64uToBuf(o.challenge), user: { ...o.user, id: b64uToBuf(o.user.id) }, excludeCredentials: (o.excludeCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) })) };
  const c = await navigator.credentials.create({ publicKey: pk }); const r = c.response;
  return { id: c.id, rawId: bufToB64u(c.rawId), type: c.type, authenticatorAttachment: c.authenticatorAttachment || undefined, clientExtensionResults: c.getClientExtensionResults(),
    response: { clientDataJSON: bufToB64u(r.clientDataJSON), attestationObject: bufToB64u(r.attestationObject), transports: r.getTransports ? r.getTransports() : [] } };
}
async function getKey(o) {
  const pk = { ...o, challenge: b64uToBuf(o.challenge), allowCredentials: (o.allowCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) })) };
  const c = await navigator.credentials.get({ publicKey: pk }); const r = c.response;
  return { id: c.id, rawId: bufToB64u(c.rawId), type: c.type, authenticatorAttachment: c.authenticatorAttachment || undefined, clientExtensionResults: c.getClientExtensionResults(),
    response: { clientDataJSON: bufToB64u(r.clientDataJSON), authenticatorData: bufToB64u(r.authenticatorData), signature: bufToB64u(r.signature), userHandle: r.userHandle ? bufToB64u(r.userHandle) : undefined } };
}
function keyError(e) { return e && e.name === 'NotAllowedError' ? 'abgebrochen oder Zeit abgelaufen' : e && e.name === 'InvalidStateError' ? 'dieser Schlüssel ist schon registriert' : (e && e.message) || String(e); }
async function api(method, path, body, retried) {
  const res = await fetch(path, { method, credentials: 'same-origin', headers: method === 'POST' ? { 'content-type': 'application/json', 'x-csrf-token': csrf || '' } : {}, body: method === 'POST' ? JSON.stringify(body || {}) : undefined });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith('/api/auth/')) { csrf = null; renderLogin('Bitte erneut anmelden (Sitzung abgelaufen).'); throw new Error('nicht angemeldet'); }
  if (res.status === 403 && data.stepUp && !retried) { await stepUp(data.stepUp, data.stepUpTarget); return api(method, path, body, true); }
  if (!res.ok) { const err = new Error(data.error || ('HTTP ' + res.status)); err.data = data; throw err; }
  return data;
}
// Critical action: a fresh touch + PIN on the security key, bound to exactly this action.
async function stepUp(action, target) {
  toast('Kritische Aktion: ' + (critical[action] || action) + (target ? ' (' + target + ')' : '') + '. Bestätige mit deinem Sicherheitsschlüssel (PIN + Berührung).');
  const o = await api('POST', '/api/auth/step-up/options', { action, target });
  let response; try { response = await getKey(o.options); } catch (e) { throw new Error('Bestätigung ' + keyError(e)); }
  await api('POST', '/api/auth/step-up/verify', { ceremonyId: o.ceremonyId, response });
}
function lockScreen(title, msg, ...body) {
  document.getElementById('tabs').replaceChildren(); document.getElementById('who').replaceChildren(); document.getElementById('meta').textContent = 'Gesperrt';
  document.getElementById('main').replaceChildren(h('div', { class: 'login' }, h('section', {}, core(), h('h2', {}, title), msg ? h('p', { class: 'muted' }, msg) : null, ...body)));
}
function renderLogin(msg, name) {
  const user = h('input', { autocomplete: 'username webauthn', 'aria-label': 'Name', placeholder: 'Name', value: name || localStorage.getItem('nbName') || '' });
  const go = async (e) => {
    e.preventDefault();
    if (noWebAuthn()) return toast('Dieser Browser unterstützt WebAuthn nicht.');
    try {
      const o = await api('POST', '/api/auth/login/options', { name: user.value });
      let response; try { response = await getKey(o.options); } catch (err) { throw new Error(keyError(err)); }
      const r = await api('POST', '/api/auth/login/verify', { ceremonyId: o.ceremonyId, response });
      csrf = r.csrf; localStorage.setItem('nbName', user.value); await startup();
    } catch (err) { toast('Zugriff verweigert: ' + err.message); }
  };
  lockScreen('Identifikation erforderlich', msg, h('form', { onsubmit: go }, h('div', { class: 'row' }, user, h('button', { class: 'act primary', type: 'submit' }, 'Mit Sicherheitsschlüssel anmelden'))),
    h('p', { class: 'muted' }, 'Anmeldung nur mit FIDO2-Hardware-Schlüssel (z. B. YubiKey): PIN und Berührung. Es gibt kein Passwort und keinen Passwort-Reset.'));
  user.focus();
}
function renderTokenStart(purpose, token) {
  const code = h('input', { 'aria-label': 'Recovery-Code', placeholder: 'xxxxx-xxxxx-xxxxx-xxxxx', size: 28, autocomplete: 'off' });
  const start = async () => {
    try { const r = await api('POST', '/api/auth/enroll/start', { purpose, token, recoveryCode: purpose === 'recovery' ? code.value : undefined }); csrf = r.csrf; await renderEnroll(r.user, purpose); }
    catch (e) { toast('Fehler: ' + e.message); }
  };
  if (purpose === 'register') return lockScreen('Schlüssel einrichten', 'Einmaliger Einrichtungslink. Danach registrierst du deinen Hauptschlüssel und deinen Backup-Schlüssel.', h('div', { class: 'row' }, h('button', { class: 'act primary', onclick: start }, 'Einrichtung starten')));
  lockScreen('Notfall-Wiederherstellung', 'Die Wiederherstellung widerruft ALLE deine Schlüssel und Sitzungen. Danach registrierst du sofort neue Schlüssel. Alles wird protokolliert.',
    h('div', { class: 'row' }, code, h('button', { class: 'act danger', onclick: start }, 'Wiederherstellen')), h('p', { class: 'muted' }, 'Ein Break-Glass-Link (nur über die Server-Konsole erzeugbar) braucht keinen Code; lass das Feld dann leer.'));
}
async function renderEnroll(user, purpose) {
  let keys = await api('GET', '/api/auth/keys');
  const name = h('input', { 'aria-label': 'Name des Schlüssels', size: 26, value: keys.length ? 'Backup-Schlüssel' : 'Hauptschlüssel' });
  const codesBox = h('div', {});
  const add = async () => {
    if (noWebAuthn()) return toast('Dieser Browser unterstützt WebAuthn nicht.');
    try {
      const o = await api('POST', '/api/auth/register/options', { name: name.value });
      let response; try { response = await createKey(o.options); } catch (e) { throw new Error(keyError(e)); }
      const r = await api('POST', '/api/auth/register/verify', { ceremonyId: o.ceremonyId, response });
      toast('Schlüssel „' + r.key.name + '“ registriert.');
      if (r.recoveryCodes) showCodes(codesBox, r.recoveryCodes);
      keys = await api('GET', '/api/auth/keys'); draw();
    } catch (e) { toast('Fehler: ' + e.message); }
  };
  const done = async () => { await api('POST', '/api/auth/logout', {}).catch(() => {}); csrf = null; renderLogin('Einrichtung abgeschlossen. Melde dich jetzt mit einem deiner Schlüssel an.', user.name); };
  function draw() {
    name.value = keys.length ? 'Backup-Schlüssel' : 'Hauptschlüssel';
    lockScreen(purpose === 'recovery' ? 'Neue Schlüssel nach Wiederherstellung' : 'Schlüssel einrichten für ' + user.name, 'Registriere mindestens zwei Schlüssel: Hauptschlüssel und Backup-Schlüssel. Jeder funktioniert allein. Der private Schlüssel verlässt den Hardware-Schlüssel nie.',
      table(['Schlüssel', 'PIN geprüft', 'Gerätegebunden', 'YubiKey geprüft', 'Format'], keys.map((k) => [k.name, k.capabilities.userVerified ? 'ja' : 'nein', k.capabilities.deviceType === 'singleDevice' && !k.capabilities.backedUp ? 'ja' : 'nein', k.capabilities.attestation === 'yubico-verified' ? 'ja' : 'NEIN – ersetzen', k.capabilities.fmt]))),
    document.querySelector('.login section').append(h('div', { class: 'row' }, name, h('button', { class: 'act primary', onclick: add }, keys.length ? 'Backup-Schlüssel registrieren' : 'Hauptschlüssel registrieren')), codesBox,
      h('div', { class: 'row' }, h('button', { class: 'act', disabled: keys.length < 2, onclick: done }, keys.length < 2 ? 'Noch ' + (2 - keys.length) + ' Schlüssel nötig' : 'Fertig – jetzt anmelden')));
  }
  draw();
}
function showCodes(box, codes) {
  box.replaceChildren(h('section', { class: 'codes' }, h('h3', {}, 'Recovery-Codes (nur jetzt sichtbar)'), h('p', { class: 'muted' }, 'Ausdrucken oder offline aufbewahren, getrennt von den Schlüsseln. Jeder Code gilt einmal und nur zusammen mit einem Wiederherstellungslink von der Server-Konsole.'), h('pre', {}, codes.join('\\n'))));
}
async function startup() {
  state = await api('GET', '/api/state');
  const ok = state.providers.filter((p) => p.usable).map((p) => p.name);
  await boot([['Verbindung zur Zentrale', 'OK'], ['Identität bestätigt: ' + state.me.name + ' (' + state.me.roleLabel + '), FIDO2-Schlüssel', 'OK'], ['Projekte geladen: ' + state.projects.filter((p) => p.status !== 'removed').length, 'OK'],
    ['Spezialisten bereit: ' + state.specialists.length, 'OK'], ['Provider: ' + (ok.join(', ') || 'keiner nutzbar'), ok.length ? 'OK' : 'PRÜFEN'],
    ['Abgerechnete APIs: ' + (state.settings.policy.allowBilledApi ? 'erlaubt' : 'aus'), 'OK'], ['Offene Freigaben: ' + state.approvals.filter((a) => a.status === 'pending').length, ''], ['Alle Systeme bereit.', '']]);
  await refresh();
  speak('Willkommen zurück. Alle Systeme bereit.');
}
async function refresh() {
  if (!csrf) return renderLogin();
  state = await api('GET', '/api/state');
  if (detail && tab === 'projects') detail = await api('GET', '/api/projects/' + encodeURIComponent(detail.project.id)).catch(() => null);
  render();
}
function nav() {
  const pending = state.approvals.filter((a) => a.status === 'pending').length; const unread = state.notifications.filter((n) => !n.read).length;
  document.getElementById('tabs').replaceChildren(...TABS.map(([k, l]) => h('button', { role: 'tab', 'aria-selected': String(tab === k), onclick: () => { tab = k; detail = null; render(); } }, l,
    k === 'approvals' && pending ? h('span', { class: 'badge' }, pending) : null, k === 'notifications' && unread ? h('span', { class: 'badge' }, unread) : null)));
  const projects = state.projects.filter((p) => p.status !== 'removed').length;
  document.getElementById('meta').replaceChildren('Projekte ', h('b', {}, projects), ' · Agents aktiv ', h('b', {}, state.live.length), ' · Freigaben ', h('b', {}, pending));
  document.body.classList.toggle('working', state.live.length > 0);
  document.body.classList.toggle('alert', pending > 0 && state.live.length === 0);
  document.getElementById('who').replaceChildren(
    h('button', { class: 'act' + (voiceOn ? ' on' : ''), 'aria-pressed': String(voiceOn), title: 'Sprachausgabe nur mit lokaler Stimme', onclick: toggleVoice }, voiceOn ? 'Stimme an' : 'Stimme aus'),
    h('span', { class: 'readout' }, state.me.name, h('br'), h('b', {}, state.me.roleLabel)),
    h('button', { class: 'act', onclick: async () => { await api('POST', '/api/auth/logout', {}).catch(() => {}); csrf = null; renderLogin('Abgemeldet.'); } }, 'Abmelden'),
    !mayDo('task.control') ? null : h('button', { class: 'act danger', onclick: () => { if (confirm('Alles stoppen? Laufende Agents werden abgebrochen, offene Freigaben zurückgezogen.')) act(() => api('POST', '/api/stop-all', {}), 'Alles gestoppt.'); } }, 'Alles stoppen'));
}
function render() { nav(); const m = document.getElementById('main'); m.replaceChildren(...(VIEWS[tab] || VIEWS.chat)()); }
const VIEWS = {
  security() {
    const keysBox = h('div', {}, h('p', { class: 'muted' }, 'Lädt …')); const sessBox = h('div', {}); const codesBox = h('div', {}); const adminBox = h('div', {}); const auditBox = h('div', {});
    const keyName = h('input', { 'aria-label': 'Name des neuen Schlüssels', placeholder: 'z. B. YubiKey Reserve', size: 24 });
    const caps = (c) => [c.userVerified ? 'PIN' : 'ohne PIN', c.deviceType === 'singleDevice' && !c.backedUp ? 'gerätegebunden' : 'synchronisiert', c.attestation === 'yubico-verified' ? 'YubiKey (Yubico-Zertifikat geprüft)' : 'Hardware NICHT geprüft – ersetzen', c.fmt, c.counterSupported ? 'Zähler' : 'ohne Zähler'].join(' · ');
    const load = async () => {
      try {
        const keys = await api('GET', '/api/auth/keys');
        const active = keys.filter((k) => !k.revokedAt);
        keysBox.replaceChildren(active.length < 2 ? h('p', { class: 'warnline' }, 'Nur ' + active.length + ' aktiver Schlüssel. Registriere einen Backup-Schlüssel – ohne ihn sind kritische Aktionen gesperrt.') : null,
          table(['Schlüssel', 'Registriert', 'Zuletzt benutzt', 'Zuletzt getestet', 'Eigenschaften', 'Status', ''], keys.map((k) => [k.name, when(k.createdAt), when(k.lastUsedAt), when(k.lastTestedAt), caps(k.capabilities), k.revokedAt ? 'widerrufen ' + when(k.revokedAt) : 'aktiv',
            k.revokedAt ? '' : h('span', {}, h('button', { class: 'act', onclick: () => testKey(k) }, 'Testen'), ' ', h('button', { class: 'act', onclick: () => { const n = prompt('Neuer Name', k.name); if (n) act(() => api('POST', '/api/auth/keys/' + k.id + '/rename', { name: n }), 'Umbenannt.').then(load); } }, 'Umbenennen'), ' ',
              h('button', { class: 'act danger', onclick: () => { if (confirm('Schlüssel „' + k.name + '“ widerrufen? Alle damit geöffneten Sitzungen enden.')) act(() => api('POST', '/api/auth/keys/' + k.id + '/revoke', { reason: 'Widerruf im Control Center' }), 'Widerrufen.').then(load); } }, 'Widerrufen'))])));
        const sess = await api('GET', '/api/auth/sessions');
        sessBox.replaceChildren(table(['Person', 'Art', 'Seit', 'Zuletzt aktiv', 'Endet', 'Adresse', ''], sess.map((x) => [x.name + (x.current ? ' (diese Sitzung)' : ''), x.kind === 'full' ? 'angemeldet' : 'Einrichtung', when(x.createdAt), when(x.lastSeen), when(x.expiresAt), x.ip,
          h('button', { class: 'act', onclick: () => act(() => api('POST', '/api/auth/sessions/' + x.id + '/revoke', {}), 'Beendet.').then(() => x.current ? renderLogin('Abgemeldet.') : load()) }, 'Beenden')])),
          h('div', { class: 'row' }, h('button', { class: 'act', onclick: () => act(() => api('POST', '/api/auth/sessions/others/revoke', {}), 'Andere Sitzungen beendet.').then(load) }, 'Alle anderen eigenen Sitzungen beenden')));
        codesBox.replaceChildren(h('p', {}, 'Unbenutzte Recovery-Codes: ', h('b', {}, String(state.me.recoveryCodesLeft))), h('div', { class: 'row' }, h('button', { class: 'act', onclick: async () => { try { const r = await api('POST', '/api/auth/recovery-codes', {}); showCodes(codesBox, r.recoveryCodes); } catch (e) { toast('Fehler: ' + e.message); } } }, 'Neue Recovery-Codes erzeugen (alte werden ungültig)')));
        if (isOwner()) await loadAdmin();
      } catch (e) { toast('Fehler: ' + e.message); }
    };
    const testKey = async (k) => {
      try { const o = await api('POST', '/api/auth/keys/test/options', { keyId: k.id }); let response; try { response = await getKey(o.options); } catch (e) { throw new Error(keyError(e)); }
        await api('POST', '/api/auth/keys/test/verify', { ceremonyId: o.ceremonyId, response }); toast('Schlüssel „' + k.name + '“ funktioniert.'); load(); } catch (e) { toast('Test fehlgeschlagen: ' + e.message); }
    };
    const addKey = async () => {
      try { const o = await api('POST', '/api/auth/register/options', { name: keyName.value }); let response; try { response = await createKey(o.options); } catch (e) { throw new Error(keyError(e)); }
        const r = await api('POST', '/api/auth/register/verify', { ceremonyId: o.ceremonyId, response }); toast('Schlüssel „' + r.key.name + '“ registriert.'); keyName.value = ''; if (r.recoveryCodes) showCodes(codesBox, r.recoveryCodes); load(); } catch (e) { toast('Fehler: ' + e.message); }
    };
    const loadAdmin = async () => {
      const list = await api('GET', '/api/admin/users');
      const nm = h('input', { placeholder: 'Name', size: 18 }); const role = h('select', { 'aria-label': 'Rolle' }, Object.entries(ROLE).map(([k, l]) => h('option', { value: k, selected: k === 'read_only' }, l)));
      const out = h('div', {});
      const link = (r) => out.replaceChildren(h('p', {}, 'Einmaliger Einrichtungslink (gültig bis ' + when(r.expiresAt) + ', nur jetzt sichtbar). Gib ihn nur persönlich weiter:'), h('pre', {}, r.link));
      adminBox.replaceChildren(table(['Person', 'Rolle', 'Status', 'Schlüssel aktiv', 'Codes', ''], list.map((u) => {
        const sel = h('select', { 'aria-label': 'Rolle von ' + u.name }, Object.entries(ROLE).map(([k, l]) => h('option', { value: k, selected: k === u.role }, l)));
        return [u.name, sel, u.status === 'active' ? 'aktiv' : 'gesperrt', String(u.keys.filter((k) => !k.revokedAt).length), String(u.recoveryCodesLeft), h('span', {},
          h('button', { class: 'act', onclick: () => act(() => api('POST', '/api/admin/users/' + u.id + '/change', { role: sel.value }), 'Rolle geändert.').then(load) }, 'Rolle setzen'), ' ',
          h('button', { class: 'act', onclick: () => act(() => api('POST', '/api/admin/users/' + u.id + '/change', { status: u.status === 'active' ? 'disabled' : 'active' }), 'Geändert.').then(load) }, u.status === 'active' ? 'Sperren' : 'Entsperren'), ' ',
          h('button', { class: 'act', onclick: async () => { try { link(await api('POST', '/api/admin/users/' + u.id + '/invite', {})); } catch (e) { toast('Fehler: ' + e.message); } } }, 'Einrichtungslink'))];
      })), h('div', { class: 'row' }, nm, role, h('button', { class: 'act primary', onclick: async () => { try { link(await api('POST', '/api/admin/users', { name: nm.value, role: role.value })); nm.value = ''; } catch (e) { toast('Fehler: ' + e.message); } } }, 'Person anlegen')), out);
      const audit = await api('GET', '/api/admin/audit?limit=150');
      auditBox.replaceChildren(table(['Zeit', 'Ereignis', 'Details'], audit.map((r) => { const { ts, type, id, ...rest } = r; return [when(ts), type, JSON.stringify(rest).slice(0, 300)]; })));
    };
    load();
    return [h('section', {}, h('h2', {}, 'Meine Sicherheitsschlüssel'), keysBox, h('div', { class: 'row' }, keyName, h('button', { class: 'act primary', onclick: addKey }, 'Weiteren Schlüssel registrieren (Bestätigung nötig)'))),
      h('section', {}, h('h2', {}, 'Sitzungen'), sessBox), h('section', {}, h('h2', {}, 'Recovery-Codes'), codesBox),
      isOwner() ? h('section', {}, h('h2', {}, 'Personen und Rollen'), h('p', { class: 'muted' }, 'Rollen werden auf dem Server geprüft. Neue Personen, Rollenwechsel und Sperren brauchen eine Bestätigung mit deinem Schlüssel.'), adminBox) : null,
      isOwner() ? h('section', {}, h('h2', {}, 'Sicherheitsprotokoll'), auditBox) : null];
  },
  chat() {
    const box = h('div', { class: 'chat', id: 'chatbox' }, h('p', { class: 'muted' }, 'Lädt den Verlauf …'));
    const input = h('textarea', { placeholder: 'z. B. „Prüfe alle meine Projekte und finde die größten technischen Risiken.“', 'aria-label': 'Nachricht an die Zentrale' });
    const send = async () => {
      const text = input.value.trim(); if (!text) return; input.value = '';
      if (box.querySelector('p.muted')) box.replaceChildren();
      box.append(h('div', { class: 'msg user' }, h('span', { class: 'who' }, 'Du'), text), h('div', { class: 'msg manager thinking' }, h('span', { class: 'who' }, 'Zentrale verarbeitet', h('span', { class: 'bars' }, h('i'), h('i'), h('i'), h('i')))));
      box.scrollTop = box.scrollHeight;
      try { const r = await api('POST', '/api/chat', { text, conversationId }); conversationId = r.conversationId; sessionStorage.setItem('nbConv', conversationId); await loadConv(box); await refresh(); } catch (e) { toast('Fehler: ' + e.message); input.value = text; box.querySelector('.thinking')?.remove(); }
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send(); });
    if (conversationId) loadConv(box); else box.replaceChildren(h('p', { class: 'muted' }, 'Neues Gespräch. Frag nach Analysen, Verbesserungen, Vergleichen, Status oder „Was darfst du?“.'));
    const objs = state.tasks.objectives.slice(0, 8);
    return [h('div', { class: 'cmd' }, h('div', {}, h('section', {}, h('h2', {}, 'Kanal zur Zentrale'), box, h('div', { class: 'prompt' }, input), h('div', { class: 'row' }, h('button', { class: 'act primary', onclick: send }, 'Senden (Strg+Enter)'), h('button', { class: 'act', onclick: () => { conversationId = null; sessionStorage.removeItem('nbConv'); render(); } }, 'Neues Gespräch'),
        h('select', { 'aria-label': 'Früheres Gespräch', onchange: (e) => { if (e.target.value) { conversationId = e.target.value; sessionStorage.setItem('nbConv', conversationId); render(); } } }, h('option', { value: '' }, 'Früheres Gespräch …'), state.conversations.map((c) => h('option', { value: c.id }, (c.title || c.id) + ' (' + c.messages + ')'))))),
      h('section', {}, h('h2', {}, 'Ziele'), objs.length ? h('ul', { class: 'tree' }, objs.map(taskNode)) : h('p', { class: 'muted' }, 'Noch keine Ziele.'))), deck())];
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
      h('section', {}, h('h2', {}, 'Was darf die Zentrale?'), md(state.accessText))];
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
        e.command ? h('div', {}, h('p', { class: 'muted' }, 'Genau dieser Befehl wird ausgeführt (vollständig):'), h('pre', {}, e.command)) : null,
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
  cloud() {
    const top = h('div', {}, h('p', { class: 'muted' }, 'Lädt …')); const out = h('pre', { class: 'scroll', hidden: true });
    const show = async (t, what) => { try { const r = await api('GET', '/api/cloud/tasks/' + encodeURIComponent(t.id) + '/' + what); out.hidden = false;
      out.textContent = what === 'logs' ? r.lines.map((l) => (l.at ? when(l.at) + '  ' : '') + '[' + l.kind + '] ' + l.text).join(String.fromCharCode(10)) || 'Keine Logs.'
        : what === 'changes' ? (r.aheadBy + ' Commit(s); Dateien:' + String.fromCharCode(10) + r.files.map((f) => '  ' + f.status + '  ' + f.path + '  +' + f.additions + ' -' + f.deletions).join(String.fromCharCode(10)))
          : (r.map((a) => a.name + '  ' + (a.sizeBytes ?? '?') + ' B  ' + when(a.createdAt)).join(String.fromCharCode(10)) || 'Keine Artefakte.'); } catch (e) { toast('Fehler: ' + e.message); } };
    const load = async () => {
      try {
        const c = await api('GET', '/api/cloud');
        const cfg = c.settings; const ready = c.providers.filter((p) => p.implemented && p.ready);
        const banner = h('p', { class: cfg.enabled ? '' : 'warnline' }, cfg.enabled ? 'Cloud-Agenten sind eingeschaltet. Obergrenze je Aufgabe: ' + cfg.maxBudgetUsdPerTask + ' USD, Laufzeit höchstens ' + cfg.maxMinutes + ' min. Jede Aufgabe braucht deine Freigabe mit Schlüssel.' : 'Cloud-Agenten sind ausgeschaltet. Es verlässt nichts den Server, bis der Owner sie einschaltet.');
        const provTable = table(['Anbieter', 'Art', 'Ohne PC', 'Kostenart', 'Abrechnung', 'Bereit', 'Live geprüft'], c.providers.map((p) => [p.label, p.implemented ? (p.id.startsWith('local-runner-') ? 'C' : 'A') : 'nicht anbindbar', p.runsWithoutPc ? 'ja' : 'nein', h('span', { class: p.billable ? 'warn' : '' }, p.costLabel || '–', p.billable ? ' – separat abgerechnet' : ''), p.billing,
          p.implemented ? (p.ready ? 'ja' : 'fehlt: ' + p.missing.join(', ')) : '–', p.testedLive ? 'ja' : 'nein (nur gegen Mocks)']));
        const ops = Object.keys(OPS);
        const matrix = table(['Anbieter', ...ops.map((o) => OPS[o]), 'Grenzen'], c.matrix.map((m) => [m.label, ...ops.map((o) => { const x = m.operations[o]; return h('span', { title: x.supported ? x.how : x.reason, class: x.supported ? 'ok' : 'muted' }, x.supported ? '✓' : '✗'); }), (m.limits || []).join(' · ')]));
        const tasks = table(['Aufgabe', 'Anbieter', 'Projekt', 'Status', 'Branch / PR', 'Budget', ''], c.tasks.map((t) => [t.title, t.provider, t.projectId, h('span', { class: 'pill' }, CT[t.status] || t.status, t.error ? ' – ' + t.error : ''),
          h('span', {}, t.branch, t.pr ? h('span', {}, ' · ', h('a', { href: t.pr.url, target: '_blank', rel: 'noopener noreferrer' }, 'PR #' + t.pr.number)) : ''), t.budgetUsd ? t.budgetUsd + ' USD' : '–',
          h('span', {}, t.handle ? h('button', { class: 'act', onclick: () => show(t, 'logs') }, 'Logs') : '', ' ', t.handle ? h('button', { class: 'act', onclick: () => show(t, 'changes') }, 'Änderungen') : '', ' ', t.handle ? h('button', { class: 'act', onclick: () => show(t, 'artifacts') }, 'Artefakte') : '', ' ',
            mayDo('cloud.run') && t.status === 'review' ? h('button', { class: 'act primary', onclick: () => act(() => api('POST', '/api/cloud/tasks/' + t.id + '/merge', {}), 'Zusammenführung angefragt; sie braucht deine Freigabe.').then(load) }, 'Zusammenführung anfragen') : '', ' ',
            mayDo('cloud.run') && ['awaiting_approval', 'starting', 'created', 'queued', 'running', 'needs_input'].includes(t.status) ? h('button', { class: 'act danger', onclick: () => { if (confirm('Aufgabe abbrechen?')) act(() => api('POST', '/api/cloud/tasks/' + t.id + '/cancel', {}), 'Abbruch angefordert.').then(load); } }, 'Abbrechen') : '')]));
        const parts = [h('section', {}, h('h2', {}, 'Cloud-Agenten'), banner, h('p', { class: 'muted' }, 'A = läuft beim Anbieter (auch wenn dein PC aus ist). C = läuft auf deinem eigenen Rechner über den lokalen Runner. Jede Aufgabe arbeitet auf einem eigenen Branch; zusammengeführt wird nur nach einer eigenen Freigabe für genau diesen Stand.'),
          h('div', { class: 'row' }, h('button', { class: 'act', onclick: load }, 'Aktualisieren'))), h('section', {}, h('h2', {}, 'Aufgaben'), c.tasks.length ? tasks : h('p', { class: 'muted' }, 'Noch keine Cloud-Aufgaben.'), out)];
        if (mayDo('cloud.run') && cfg.enabled) {
          const prov = h('select', { 'aria-label': 'Anbieter' }, ready.map((p) => h('option', { value: p.id }, p.label + ' – ' + (p.costLabel || '') + (p.billable ? ' (separat abgerechnet)' : ' (keine Zusatzkosten)'))));
          const proj = h('select', { 'aria-label': 'Projekt' }, state.projects.filter((p) => p.status === 'active' && p.repoUrl).map((p) => h('option', { value: p.id }, p.name)));
          const title = h('input', { placeholder: 'Titel', size: 30 }); const budget = h('input', { type: 'number', min: '0', step: '0.5', placeholder: 'Budget USD', size: 8 });
          const prompt = h('textarea', { placeholder: 'Was soll der Agent im Repository tun? (keine Geheimnisse; Regeln setzt die Zentrale davor)', 'aria-label': 'Aufgabe' });
          parts.push(h('section', {}, h('h2', {}, 'Neue Cloud-Aufgabe'), !proj.options.length ? h('p', { class: 'muted' }, 'Kein aktives Projekt hat ein GitHub-Repository (repoUrl). Trage es im Projekt ein.') : ready.length ? h('div', {}, h('div', { class: 'row' }, prov, proj, title, budget), h('div', { class: 'prompt' }, prompt),
            h('div', { class: 'row' }, h('button', { class: 'act primary', onclick: () => act(() => api('POST', '/api/cloud/tasks', { provider: prov.value, projectId: proj.value, title: title.value || undefined, prompt: prompt.value, budgetUsd: budget.value === '' ? undefined : Number(budget.value) }), 'Angefragt. Sie startet erst nach deiner Freigabe.').then(load) }, 'Anfragen (Freigabe folgt)')))
            : h('p', { class: 'muted' }, 'Kein Anbieter ist bereit. Was fehlt, steht in der Tabelle unten.')));
        }
        parts.push(h('section', {}, h('h2', {}, 'Anbieter'), provTable), h('section', {}, h('h2', {}, 'Was jeder Anbieter kann'), h('p', { class: 'muted' }, '✗ heißt: offiziell nicht angeboten. Nichts davon wird nachgebildet. Fahre über ein Zeichen für die Begründung.'), matrix));
        if (isOwner()) parts.push(await ownerCloud(c, load));
        top.replaceChildren(...parts);
      } catch (e) { top.replaceChildren(h('p', { class: 'warnline' }, 'Fehler: ' + e.message)); }
    };
    load();
    return [top];
  },
  runners() {
    return [h('section', {}, h('h2', {}, 'Runner'), table(['Runner', 'Art', 'Zustand', 'Belegt', 'Projekte', 'Provider', 'Anmeldung', 'Letzter Puls'], state.runners.map((r) => [r.id, r.type === 'local' ? 'lokal' : r.type, r.health, r.capacity.inUse + ' / ' + r.capacity.max, (r.projects || []).join(', ') || '–', (r.providers || []).map((x) => x.name || x).join(', ') || '–', typeof r.auth === 'string' ? r.auth : JSON.stringify(r.auth), when(r.lastHeartbeat)])),
      h('p', { class: 'muted' }, 'Runner verbinden sich ausgehend mit der Zentrale und holen Aufträge ab. Sie bekommen nie Admin-Rechte, Anbieter-Zugänge oder den Hauptschlüssel.')),
      isOwner() ? registeredRunners() : null];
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
      state.notifications.length ? state.notifications.map((n) => h('div', { class: 'msg manager' + (n.read ? '' : ' report') }, h('span', { class: 'who' }, when(n.createdAt) + ' · ' + n.kind + (n.projectId ? ' · ' + n.projectId : '')), n.title, n.body ? '\\n' + n.body : '',
        n.read ? null : h('div', { class: 'row' }, h('button', { class: 'act', onclick: () => act(() => api('POST', '/api/notifications/' + n.id + '/read', {})) }, 'Gelesen')))) : h('p', { class: 'muted' }, 'Keine Benachrichtigungen.'),
      h('p', { class: 'muted' }, 'Benachrichtigungen bleiben auf diesem Rechner; nichts wird verschickt.'))];
  },
};
function deck() {
  const c = state.tasks.counts; const total = state.tasks.total; const pending = state.approvals.filter((a) => a.status === 'pending').length;
  const ex = state.executions; const verified = ex.filter((e) => e.verification === 'verified').length;
  const live = state.live.length; const max = state.settings.manager.maxConcurrentTasks;
  const status = live ? 'Agents aktiv: ' + live : pending ? 'Wartet auf Freigabe' : (c.failed ? 'Bereit · ' + c.failed + ' fehlgeschlagen' : 'System bereit');
  const unreadN = state.notifications.filter((n) => !n.read).length;
  return h('section', { class: 'deck' }, h('h2', {}, 'Status'), core(), h('div', { class: 'status' }, status),
    h('div', { class: 'gauges' }, gauge('Aufgaben erledigt', c.completed || 0, total, 'ok'), gauge('Ausführungen geprüft', verified, ex.length, 'ok'),
      gauge('Agents', live, max, live ? '' : ''), gauge('Freigaben offen', pending, 0, pending ? 'warn' : '')),
    h('ul', { class: 'sys' }, state.providers.filter((p) => p.enabled).map((p) => h('li', {}, h('span', {}, h('span', { class: 'dot ' + (p.usable && p.auth !== 'expired-or-invalid' ? (p.rateLimitedUntil ? 'warn' : 'ok') : 'bad') }), p.name), h('span', { class: 'muted' }, p.billingNote))),
      h('li', {}, h('span', {}, h('span', { class: 'dot ' + (state.settings.policy.allowBilledApi ? 'warn' : 'ok') }), 'Abgerechnete APIs'), h('span', { class: 'muted' }, state.settings.policy.allowBilledApi ? 'erlaubt' : 'aus')),
      h('li', {}, h('span', {}, h('span', { class: 'dot ' + (unreadN ? 'warn' : 'ok') }), 'Meldungen'), h('span', { class: 'muted' }, unreadN + ' ungelesen'))));
}
const heard = {};
async function loadConv(box) {
  try { const c = await api('GET', '/api/conversations/' + encodeURIComponent(conversationId));
    box.replaceChildren(...c.messages.map((m) => h('div', { class: 'msg ' + (m.role === 'user' ? 'user' : 'manager') + (m.kind === 'report' ? ' report' : '') }, h('span', { class: 'who' }, (m.role === 'user' ? 'Du' : m.kind === 'report' ? 'Bericht der Zentrale' : 'Zentrale') + ' · ' + when(m.at)), m.role === 'user' ? m.text : md(m.text))));
    box.scrollTop = box.scrollHeight;
    const seen = heard[c.id]; heard[c.id] = c.messages.length;
    if (seen !== undefined) for (const m of c.messages.slice(seen)) if (m.role !== 'user') speak(m.kind === 'report' ? 'Der Bericht ist fertig. ' + m.text.split('\\n').slice(2, 3).join(' ') : m.text);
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
  const perm = {}; const rows = Object.entries(p.permissions).map(([k, v]) => { const sel = h('select', { 'aria-label': CLASS[k] }, (k === 'read' ? ['allow', 'deny'] : k === 'network' ? ['deny'] : ['git', 'execute', 'destructive', 'billable'].includes(k) ? ['deny', 'approve'] : ['deny', 'approve', 'allow']).map((m) => h('option', { value: m, selected: m === v }, MODE[m]))); perm[k] = sel; return [CLASS[k], sel]; });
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
function registeredRunners() {
  const box = h('div', {}, h('p', { class: 'muted' }, 'Lädt …')); const out = h('div', {});
  const name = h('input', { placeholder: 'Name, z. B. vps-sandbox', size: 18 });
  const kind = h('select', { 'aria-label': 'Art' }, h('option', { value: 'sandbox' }, 'Sandbox (auf dem Server)'), h('option', { value: 'local' }, 'Lokal (eigener Rechner)'));
  const projs = h('select', { multiple: true, 'aria-label': 'Projekte (lokal)' }, state.projects.filter((p) => p.status === 'active').map((p) => h('option', { value: p.id }, p.name)));
  const load = async () => { try { const list = await api('GET', '/api/admin/runners');
    box.replaceChildren(table(['Runner', 'Art', 'Status', 'Projekte', 'Registriert', 'Zuletzt gesehen', 'Sandbox', ''], list.map((r) => [r.name, r.kind === 'sandbox' ? 'Sandbox' : 'lokal', r.status === 'active' ? 'aktiv' : r.status === 'pending' ? 'wartet auf Registrierung' : 'widerrufen', (r.projects || ['alle']).join(', '), when(r.registeredAt), when(r.lastSeen), r.info ? r.info.sandbox : '–',
      r.status === 'revoked' ? '' : h('button', { class: 'act danger', onclick: () => { if (confirm('Runner ' + r.name + ' widerrufen? Seine Token enden sofort, offene Aufträge schlagen fehl.')) act(() => api('POST', '/api/admin/runners/' + r.id + '/revoke', {}), 'Widerrufen.').then(load); } }, 'Widerrufen')]))); } catch (e) { box.replaceChildren(h('p', { class: 'warnline' }, 'Fehler: ' + e.message)); } };
  const issue = async () => { try { const r = await api('POST', '/api/admin/runners', { name: name.value, kind: kind.value, projects: kind.value === 'local' ? [...projs.selectedOptions].map((o) => o.value) : null });
    out.replaceChildren(h('p', {}, 'Einmaliger Registrierungsbefehl (gültig bis ' + when(r.expiresAt) + ', nur jetzt sichtbar). Auf dem Runner-Rechner ausführen:'), h('pre', {}, r.command)); load(); } catch (e) { toast('Fehler: ' + e.message); } };
  load();
  return h('section', {}, h('h2', {}, 'Registrierte Runner (Owner)'), box, h('div', { class: 'row' }, name, kind, projs, h('button', { class: 'act primary', onclick: issue }, 'Runner anlegen (Bestätigung mit Schlüssel)')), out);
}
async function ownerCloud(c, reload) {
  const cfg = c.settings; const secrets = await api('GET', '/api/admin/secrets');
  const on = h('input', { type: 'checkbox', checked: cfg.enabled, 'aria-label': 'Cloud-Agenten eingeschaltet' });
  const maxB = h('input', { type: 'number', min: '0.5', max: '1000', step: '0.5', value: String(cfg.maxBudgetUsdPerTask), size: 6, 'aria-label': 'Budget-Obergrenze USD' });
  const maxM = h('input', { type: 'number', min: '5', max: '360', step: '5', value: String(cfg.maxMinutes), size: 5, 'aria-label': 'Höchstlaufzeit Minuten' });
  const pv = (id, k) => (cfg.providers[id] || {})[k] || '';
  const fields = { agentId: h('input', { placeholder: 'agent_…', value: pv('anthropic-managed-agents', 'agentId'), size: 18 }), environmentId: h('input', { placeholder: 'env_…', value: pv('anthropic-managed-agents', 'environmentId'), size: 18 }) };
  const save = () => act(() => api('POST', '/api/admin/cloud', { enabled: on.checked, maxBudgetUsdPerTask: Number(maxB.value), maxMinutes: Number(maxM.value),
    providers: fields.agentId.value || fields.environmentId.value ? { 'anthropic-managed-agents': Object.fromEntries(Object.entries({ agentId: fields.agentId.value.trim(), environmentId: fields.environmentId.value.trim() }).filter(([, v]) => v)) } : undefined }), 'Gespeichert.').then(reload);
  const name = h('select', { 'aria-label': 'Zugang' }, Object.entries(c.knownSecrets).map(([k, l]) => h('option', { value: k }, k + ' – ' + l)));
  const value = h('input', { type: 'password', autocomplete: 'off', placeholder: 'Wert (wird nie wieder angezeigt)', size: 30, 'aria-label': 'Wert' });
  return h('section', {}, h('h2', {}, 'Einstellungen (Owner)'),
    h('div', { class: 'row' }, h('label', {}, on, ' eingeschaltet'), h('label', {}, 'Obergrenze je Aufgabe (USD) ', maxB), h('label', {}, 'Höchstlaufzeit (min) ', maxM)),
    h('div', { class: 'row' }, h('span', {}, 'Claude Managed Agents: '), fields.agentId, fields.environmentId),
    h('div', { class: 'row' }, h('button', { class: 'act primary', onclick: save }, 'Speichern (Bestätigung mit Schlüssel)')),
    h('h2', {}, 'Zugänge (nur schreiben)'), h('p', { class: 'muted' }, 'Werte liegen verschlüsselt auf dem Server, werden nie angezeigt, nie in Prompts oder Logs geschrieben. Nur die Adapter lesen sie.'),
    table(['Zugang', 'Zweck', 'Gesetzt von', 'Stand', ''], secrets.map((x) => [x.name, x.label || '–', x.setBy, when(x.updatedAt), h('button', { class: 'act danger', onclick: () => { if (confirm('Zugang ' + x.name + ' löschen?')) act(() => api('POST', '/api/admin/secrets/' + x.name + '/remove', {}), 'Gelöscht.').then(reload); } }, 'Löschen')])),
    h('div', { class: 'row' }, name, value, h('button', { class: 'act primary', onclick: async () => { const v = value.value; value.value = ''; await act(() => api('POST', '/api/admin/secrets', { name: name.value, value: v }), 'Gespeichert.'); reload(); } }, 'Setzen (Bestätigung mit Schlüssel)')));
}
function table(head, rows) { return h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, head.map((x) => h('th', {}, x)))), h('tbody', {}, rows.map((r) => h('tr', {}, r.map((c) => h('td', {}, c))))))); }
async function init() {
  const hash = new URLSearchParams(location.hash.slice(1)); const setup = hash.get('setup'); const recover = hash.get('recover');
  if (setup || recover) history.replaceState(null, '', '/');
  const s = await api('GET', '/api/auth/status'); critical = s.criticalActions || {};
  if (setup) return renderTokenStart('register', setup);
  if (recover) return renderTokenStart('recovery', recover);
  if (s.signedIn && s.kind === 'enroll') { csrf = s.csrf; return renderEnroll(s.user, 'register'); }
  if (s.signedIn) { csrf = s.csrf; return startup(); }
  renderLogin(s.setupPending ? 'Noch kein Owner eingerichtet: auf dem Server „node bin/manager.mjs admin init --name <Name>“ ausführen und den Link öffnen.' : '');
}
init().catch((e) => toast('Fehler: ' + e.message));
// Background refresh: data always; the page is re-drawn only when the user is not typing or
// choosing (a redraw would drop the input), and never on the search-driven tabs.
let lastSeen = '';
setInterval(async () => {
  if (!csrf || tab === 'security' || document.visibilityState !== 'visible') return;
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

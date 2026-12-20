import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APP_CSS, APP_JS, INDEX_HTML } from './ui.mjs';

test('the UI renders data only as text and keeps the token out of URLs and storage that outlives the tab', () => {
  for (const sink of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) {
    assert.ok(!APP_JS.includes(sink), `APP_JS must not use ${sink}`);
  }
  assert.ok(APP_JS.includes('textContent'));
  assert.ok(APP_JS.includes('sessionStorage') && !APP_JS.includes('localStorage'));
  assert.match(APP_JS, /authorization: 'Bearer ' \+ token/);
});

test('the page loads only its own script and style, no inline code and no outside hosts', () => {
  assert.doesNotMatch(INDEX_HTML, /<script>|\son[a-z]+=|\sstyle=/);
  assert.doesNotMatch(INDEX_HTML + APP_JS + APP_CSS, /https?:\/\/(?!127\.0\.0\.1)/);
  assert.match(INDEX_HTML, /<script src="\/app\.js"/);
});

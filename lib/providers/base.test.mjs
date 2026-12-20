import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startMockServer } from '../testing/http-mock.mjs';
import { httpJson, redact, registerSecret } from './base.mjs';

test('a redirect is an error: the API key never follows it to another host', async (t) => {
  const other = await startMockServer(() => ({ json: { stolen: true } }));
  const api = await startMockServer(() => ({ status: 307, headers: { location: `${other.url}/v1/x` } }));
  t.after(async () => { await other.close(); await api.close(); });
  await assert.rejects(httpJson('anthropic', `${api.url}/v1/messages`, { body: {}, headers: { 'x-api-key': 'sk-ant-secret-0123456789' }, timeoutMs: 5000 }));
  assert.equal(other.requests.length, 0);
});

test('redact removes registered secrets and key shapes', () => {
  registerSecret('my-very-own-secret-value');
  assert.equal(redact('x my-very-own-secret-value y'), 'x [redacted] y');
  assert.doesNotMatch(redact('key sk-proj-abcdefghijklmnopqrstuvwxyz0123'), /abcdefghijklmnop/);
});

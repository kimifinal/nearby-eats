'use strict';
/* #54 Overpass 故障韌性單元測試：0 元素交叉驗證＋端點結構＋白話錯誤訊息。
 * 以 `node --test tests/*.test.js` 執行。
 * app.js 是瀏覽器 classic script：在 Function 沙盒中注入 stub document、
 * 假 fetch 與假 setTimeout，整體執行後取出受測函式（與 overpass.test.js
 * 相同的載入模式）。假 setTimeout 記錄所有延遲請求並立刻觸發回呼，重試
 * 退避測試不必真實等待；斷言前以 OVERPASS_TIMEOUT_MS 過濾掉逾時計時器。
 * 隱私不變式：本檔所有資料項均為無座標的測試用元素，不寫入任何真實位置。 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('path');

function loadApp(fetchImpl) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  const delays = [];
  const fakeSetTimeout = (fn, ms) => {
    delays.push(ms);
    if (typeof fn === 'function') fn();
    return 0;
  };
  const factory = new Function(
    'document', 'fetch', 'setTimeout',
    src + '\n;return { CONFIG, fetchOverpassOnce, fetchOverpassWithRetry, describeFetchError, OVERPASS_UNAVAILABLE_MESSAGE };'
  );
  const app = factory({ addEventListener() {} }, fetchImpl, fakeSetTimeout);
  app.__delays = delays;
  return app;
}

/* 重試延遲序列：過濾掉逾時計時器（OVERPASS_TIMEOUT_MS）後剩下的等待請求 */
function retryDelays(app) {
  return app.__delays.filter((d) => d !== app.CONFIG.OVERPASS_TIMEOUT_MS);
}

function makeResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    headers: { get: () => null },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

const EMPTY_BODY = { version: 0.7, elements: [] };
const DATA_BODY = { version: 0.7, elements: [{ type: 'node', id: 1, tags: { name: '測試店' } }] };

/* 端點依呼叫次序腳本化：呼叫端以 fetch 傳入的 endpoint URL 分派 */
function scriptedApp(responsesByUrl) {
  let call = 0;
  const calls = [];
  const app = loadApp(async (url) => {
    calls.push(url);
    const r = responsesByUrl[call];
    call += 1;
    return r;
  });
  app.__calls = calls;
  return app;
}

const KUMI_URL = 'https://overpass.kumi.systems/api/interpreter';
const OSMDE_URL = 'https://overpass-api.de/api/interpreter';

/* --------------------------------------------------------------------------
 * 0 元素交叉驗證（#54）
 * ------------------------------------------------------------------------ */

test('首個回應 0 元素＋備援端點有資料 → 回傳資料（0 元素端點視為 Degraded）', async () => {
  const app = scriptedApp([makeResponse(200, EMPTY_BODY), makeResponse(200, DATA_BODY)]);
  const res = await app.fetchOverpassWithRetry('q');
  assert.strictEqual(res.elements.length, 1);
  assert.strictEqual(app.__calls.length, 2);
  assert.strictEqual(app.__calls[0], KUMI_URL);
  assert.strictEqual(app.__calls[1], OSMDE_URL);
  // 驗證輪不退避等待——換端點交叉驗證不是錯誤重試
  assert.deepStrictEqual(retryDelays(app), []);
});

test('首個回應 0 元素＋備援端點也 0 元素 → 回傳空結果（多端點一致，legitimately 0 家）', async () => {
  const app = scriptedApp([makeResponse(200, EMPTY_BODY), makeResponse(200, EMPTY_BODY)]);
  const res = await app.fetchOverpassWithRetry('q');
  assert.deepStrictEqual(res.elements, []);
  assert.strictEqual(app.__calls.length, 2);
  assert.deepStrictEqual(retryDelays(app), []);
});

test('首個回應 0 元素＋備援端點錯誤＋主要端點再 0 元素 → 丟錯（未經證實的空不採信）', async () => {
  const app = scriptedApp([
    makeResponse(200, EMPTY_BODY),
    makeResponse(503, 'Service Unavailable'),
    makeResponse(200, EMPTY_BODY),
  ]);
  await assert.rejects(() => app.fetchOverpassWithRetry('q'), (err) => err.status === 503);
  assert.strictEqual(app.__calls.length, 3);
  // 主要端點錯誤 → 指數退避（attempt 1 失敗 → 4000 * 2^1）
  assert.deepStrictEqual(retryDelays(app), [8000]);
});

test('首個回應 0 元素＋備援端點錯誤＋主要端點有資料 → 回傳資料', async () => {
  const app = scriptedApp([
    makeResponse(200, EMPTY_BODY),
    makeResponse(503, 'Service Unavailable'),
    makeResponse(200, DATA_BODY),
  ]);
  const res = await app.fetchOverpassWithRetry('q');
  assert.strictEqual(res.elements.length, 1);
  assert.strictEqual(app.__calls.length, 3);
});

test('首個回應有資料 → 直接回傳（1 次呼叫，不觸發交叉驗證）', async () => {
  const app = scriptedApp([makeResponse(200, DATA_BODY)]);
  const res = await app.fetchOverpassWithRetry('q');
  assert.strictEqual(res.elements.length, 1);
  assert.strictEqual(app.__calls.length, 1);
});

test('failover 後的 0 元素回應直接回傳（#14 既有語意：驗證僅針對首個回應）', async () => {
  // 主要端點 429 → 備援端點 0 元素：首個回應是錯誤而非 0 元素，
  // 故不交叉驗證，空結果即為本回合答案（與 overpass.test.js 的 429 測試一致）
  const app = scriptedApp([makeResponse(429, ''), makeResponse(200, EMPTY_BODY)]);
  const res = await app.fetchOverpassWithRetry('q');
  assert.deepStrictEqual(res.elements, []);
  assert.strictEqual(app.__calls.length, 2);
});

test('單一級端點設定：0 元素直接回傳（無從交叉驗證，維持舊行為）', async () => {
  let calls = 0;
  const app = loadApp(async () => {
    calls += 1;
    return makeResponse(200, EMPTY_BODY);
  });
  // 沙盒 CONFIG 為獨立物件，截斷端點陣列不影響其他測試
  app.CONFIG.OVERPASS_ENDPOINTS = [app.CONFIG.OVERPASS_ENDPOINTS[0]];
  const res = await app.fetchOverpassWithRetry('q');
  assert.deepStrictEqual(res.elements, []);
  assert.strictEqual(calls, 1);
});

/* --------------------------------------------------------------------------
 * 端點結構（#54：結構化為 { id, url }，便於新增 instance）
 * ------------------------------------------------------------------------ */

test('OVERPASS_ENDPOINTS 為 { id, url } 結構，id 與 url 皆為非空字串且可識別', () => {
  const app = loadApp(async () => makeResponse(200, DATA_BODY));
  const eps = app.CONFIG.OVERPASS_ENDPOINTS;
  assert.ok(Array.isArray(eps) && eps.length >= 2);
  const ids = new Set();
  for (const ep of eps) {
    assert.ok(ep && typeof ep === 'object');
    assert.strictEqual(typeof ep.id, 'string');
    assert.ok(ep.id.length > 0);
    assert.strictEqual(typeof ep.url, 'string');
    assert.ok(ep.url.startsWith('https://'));
    ids.add(ep.id);
  }
  assert.strictEqual(ids.size, eps.length, 'id 不得重複');
});

/* --------------------------------------------------------------------------
 * 白話錯誤訊息（#54：不再外洩裸狀態碼）
 * ------------------------------------------------------------------------ */

test('describeFetchError：HTTP 504 映射為白話訊息，不含裸狀態碼', () => {
  const app = loadApp(async () => makeResponse(200, DATA_BODY));
  const msg = app.describeFetchError(Object.assign(new Error('HTTP 504'), { status: 504 }));
  assert.strictEqual(msg, app.OVERPASS_UNAVAILABLE_MESSAGE);
  assert.ok(msg.includes('Overpass'));
  assert.ok(!/\b\d{3}\b/.test(msg), '訊息不得含裸數字狀態碼');
});

test('describeFetchError：網路錯誤（無 status）也回傳同一則白話訊息', () => {
  const app = loadApp(async () => makeResponse(200, DATA_BODY));
  const msg = app.describeFetchError(new Error('Failed to fetch'));
  assert.strictEqual(msg, app.OVERPASS_UNAVAILABLE_MESSAGE);
  assert.ok(msg.includes('請稍後再試'));
});
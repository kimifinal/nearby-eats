'use strict';
/* Overpass 資料層單元測試（#14）：以 `node --test tests/*.test.js` 執行。
 * app.js 是瀏覽器 classic script：在 Function 沙盒中注入 stub document、
 * 假 fetch 與假 setTimeout，整體執行後取出受測函式。
 * 假 setTimeout 記錄所有延遲請求並立刻觸發回呼，讓重試退避測試不必真實等待；
 * fetchOverpassOnce 的逾時計時器（OVERPASS_TIMEOUT_MS）也會經過這裡，
 * 斷言前以該數值過濾掉。
 * 隱私不變式：本檔所有座標均以變數運算產生（假基準值），不寫入任何真實位置。 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

/* 假基準值：僅供測試運算，非任何真實位置 */
const BASE_A = 25;
const BASE_K = 121;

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
    src + '\n;return { CONFIG, buildOverpassQuery, fetchOverpassOnce, fetchOverpassWithRetry, parsePlaces };'
  );
  const app = factory({ addEventListener() {} }, fetchImpl, fakeSetTimeout);
  app.__delays = delays;
  return app;
}

/* 重試延遲序列：過濾掉逾時計時器（OVERPASS_TIMEOUT_MS）後剩下的等待請求 */
function retryDelays(app) {
  return app.__delays.filter((d) => d !== app.CONFIG.OVERPASS_TIMEOUT_MS);
}

function makeResponse(status, body, retryAfterHeader) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    headers: {
      get: (name) => (retryAfterHeader !== undefined && name.toLowerCase() === 'retry-after'
        ? String(retryAfterHeader)
        : null),
    },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

const OK_BODY = { version: 0.7, elements: [] };

/* --------------------------------------------------------------------------
 * remark 攔截（#14 AC-1）
 * ------------------------------------------------------------------------ */

test('remark 存在 → throw 且訊息含 remark 原文', async () => {
  const app = loadApp(async () => makeResponse(200, { remark: 'query timed out', elements: [] }));
  await assert.rejects(
    () => app.fetchOverpassOnce('https://example.invalid/api', 'q'),
    (err) => err.message.includes('query timed out')
  );
});

test('remark 存在但 elements 非空 → 仍 throw（取捨：殘缺結果不得覆寫正確快取）', async () => {
  const app = loadApp(async () => makeResponse(200, {
    remark: 'runtime error: QueryRunner timed out',
    elements: [{ type: 'node', id: 1, lat: BASE_A, lon: BASE_K, tags: { name: '測試店' } }],
  }));
  await assert.rejects(
    () => app.fetchOverpassOnce('https://example.invalid/api', 'q'),
    (err) => err.message.includes('QueryRunner timed out')
  );
});

test('remark 錯誤交給重試機制：指數退避、共 3 次嘗試後失敗', async () => {
  let calls = 0;
  const app = loadApp(async () => {
    calls += 1;
    return makeResponse(200, { remark: 'timeout', elements: [] });
  });
  await assert.rejects(() => app.fetchOverpassWithRetry('q'));
  assert.strictEqual(calls, 3);
  assert.deepStrictEqual(retryDelays(app), [4000, 8000]);
});

/* --------------------------------------------------------------------------
 * HTTP 錯誤狀態附件與重試分類（#14 AC-5）
 * ------------------------------------------------------------------------ */

test('HTTP 400 → err.status=400，且不重試（嘗試次數=1）', async () => {
  let calls = 0;
  const app = loadApp(async () => {
    calls += 1;
    return makeResponse(400, 'Bad Request');
  });
  await assert.rejects(() => app.fetchOverpassWithRetry('q'), (err) => err.status === 400);
  assert.strictEqual(calls, 1);
  assert.deepStrictEqual(retryDelays(app), []);
});

test('HTTP 429 → err.status=429 且 err.retryAfter 為標頭秒數', async () => {
  const app = loadApp(async () => makeResponse(429, '', 2));
  await assert.rejects(
    () => app.fetchOverpassOnce('https://example.invalid/api', 'q'),
    (err) => err.status === 429 && err.retryAfter === 2
  );
});

test('HTTP 429 + Retry-After: 2 → 等待 2000 毫秒後重試並成功', async () => {
  let calls = 0;
  const app = loadApp(async () => {
    calls += 1;
    if (calls === 1) return makeResponse(429, '', 2);
    return makeResponse(200, OK_BODY);
  });
  const res = await app.fetchOverpassWithRetry('q');
  assert.deepStrictEqual(res.elements, []);
  assert.strictEqual(calls, 2);
  assert.deepStrictEqual(retryDelays(app), [2000]);
});

test('HTTP 429 + Retry-After 超過上限帽 → 等待取帽值 30000 毫秒', async () => {
  let calls = 0;
  const app = loadApp(async () => {
    calls += 1;
    if (calls === 1) return makeResponse(429, '', 999999);
    return makeResponse(200, OK_BODY);
  });
  await app.fetchOverpassWithRetry('q');
  assert.strictEqual(calls, 2);
  assert.deepStrictEqual(retryDelays(app), [app.CONFIG.OVERPASS_RETRY_AFTER_CAP_MS]);
  assert.strictEqual(app.CONFIG.OVERPASS_RETRY_AFTER_CAP_MS, 30000);
});

test('HTTP 429 無 Retry-After 標頭 → 等待退回基值 4000 毫秒', async () => {
  let calls = 0;
  const app = loadApp(async () => {
    calls += 1;
    if (calls === 1) return makeResponse(429, '');
    return makeResponse(200, OK_BODY);
  });
  await app.fetchOverpassWithRetry('q');
  assert.deepStrictEqual(retryDelays(app), [app.CONFIG.OVERPASS_RETRY_DELAY_MS]);
});

test('HTTP 503 → 指數退避序列 [4000, 8000]，3 次嘗試後失敗', async () => {
  let calls = 0;
  const app = loadApp(async () => {
    calls += 1;
    return makeResponse(503, 'Service Unavailable');
  });
  await assert.rejects(() => app.fetchOverpassWithRetry('q'), (err) => err.status === 503);
  assert.strictEqual(calls, 3);
  assert.deepStrictEqual(retryDelays(app), [4000, 8000]);
});

test('網路錯誤（fetch 拋錯）→ 指數退避 [4000, 8000]', async () => {
  let calls = 0;
  const app = loadApp(async () => {
    calls += 1;
    throw new Error('Network failure');
  });
  await assert.rejects(() => app.fetchOverpassWithRetry('q'));
  assert.strictEqual(calls, 3);
  assert.deepStrictEqual(retryDelays(app), [4000, 8000]);
});

/* --------------------------------------------------------------------------
 * 查詢模板（#14 AC-2、AC-4）
 * ------------------------------------------------------------------------ */

test('查詢模板含 relation 行與 out meta center 500（且無 out center 200）', () => {
  const app = loadApp(async () => makeResponse(200, OK_BODY));
  const q = app.buildOverpassQuery(800, BASE_A, BASE_K);
  assert.ok(q.includes('relation["amenity"~"^(restaurant|fast_food|cafe|food_court|ice_cream)$"](around:800,'));
  // #43：查詢尾端由 out center 500 改為 out meta center 500（meta 帶回每個元素的 timestamp，供舊資料徽章使用）
  assert.ok(q.endsWith('out meta center 500;'));
  assert.ok(!q.includes('out center 200'));
  // 殘留佔位符斷言：字串 replace 只換第一處的回歸由此攔下（main 的查詢損壞正是此類）
  assert.ok(!q.includes('{RADIUS}') && !q.includes('{LAT}') && !q.includes('{LON}'), '查詢不得殘留佔位符');
});

/* --------------------------------------------------------------------------
 * node/way 去重（#14 AC-3）
 * ------------------------------------------------------------------------ */

function placeEl(type, id, name, lat, lon, useCenter) {
  const el = { type: type, id: id, tags: { name: name, amenity: 'restaurant' } };
  if (useCenter) {
    el.center = { lat: lat, lon: lon };
  } else {
    el.lat = lat;
    el.lon = lon;
  }
  return el;
}

test('去重：同名且相距約 5 公尺的 node 與 way → 結果 1 筆', () => {
  const app = loadApp(async () => makeResponse(200, OK_BODY));
  const json = {
    elements: [
      placeEl('node', 1, '測試店A', BASE_A, BASE_K, false),
      placeEl('way', 2, '測試店A', BASE_A + 0.000045, BASE_K, true), // 緯度差約 5 公尺，同一分桶
    ],
  };
  const places = app.parsePlaces(json, { lat: BASE_A, lon: BASE_K });
  assert.strictEqual(places.length, 1);
  assert.strictEqual(places[0].id, 'node/1'); // 保留第一筆
});

test('去重：同名但相距約 500 公尺 → 結果 2 筆', () => {
  const app = loadApp(async () => makeResponse(200, OK_BODY));
  const json = {
    elements: [
      placeEl('node', 1, '測試店B', BASE_A, BASE_K, false),
      placeEl('node', 2, '測試店B', BASE_A + 0.0045, BASE_K, false), // 緯度差約 500 公尺，不同分桶
    ],
  };
  const places = app.parsePlaces(json, { lat: BASE_A, lon: BASE_K });
  assert.strictEqual(places.length, 2);
});

test('去重：異名同座標 → 結果 2 筆（不去重）', () => {
  const app = loadApp(async () => makeResponse(200, OK_BODY));
  const json = {
    elements: [
      placeEl('node', 1, '測試店C', BASE_A, BASE_K, false),
      placeEl('way', 2, '測試店D', BASE_A, BASE_K, true),
    ],
  };
  const places = app.parsePlaces(json, { lat: BASE_A, lon: BASE_K });
  assert.strictEqual(places.length, 2);
});

test('僅有 center 的 relation → 正常解析，且與同名同座標 node 去重', () => {
  const app = loadApp(async () => makeResponse(200, OK_BODY));
  const json = {
    elements: [
      placeEl('relation', 9001, '測試美食街', BASE_A, BASE_K, true),
      placeEl('node', 9002, '測試美食街', BASE_A, BASE_K, false),
    ],
  };
  const places = app.parsePlaces(json, { lat: BASE_A, lon: BASE_K });
  assert.strictEqual(places.length, 1);
  assert.strictEqual(places[0].id, 'relation/9001');
});

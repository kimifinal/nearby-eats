'use strict';
/* #43 OSM 資料新鮮度單元測試：以 `node --test tests/*.test.js` 執行。
 * app.js 是瀏覽器 classic script：在 Function 沙盒中注入 stub document 與假
 * fetch 整體執行後取出受測函式（與 overpass.test.js 相同的載入模式）。
 * 隱私不變式：本檔所有座標均以變數運算產生（假基準值），不寫入任何真實位置。 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

/* 假基準值：僅供測試運算，非任何真實位置 */
const BASE_A = 25;
const BASE_K = 121;

function loadApp() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  const factory = new Function(
    'document', 'fetch', 'setTimeout',
    src + '\n;return { CONFIG, buildOverpassQuery, parsePlaces, isDataStale, osmEditUrl, parseOsmTimestamp };'
  );
  return factory({ addEventListener() {} }, async () => { throw new Error('測試中不允許網路請求'); }, () => 0);
}

const app = loadApp();

/* 時間工具：editedAt 為 epoch 秒（由 Overpass out meta 的 timestamp——ISO 8601
 * 字串——經 parseOsmTimestamp 解析而來）；此處以毫秒運算構造錨點再換算，
 * 與 app 內部慣例（editedAt*1000）一致 */
const NOW_S = Math.floor(Date.now() / 1000);
const DAY_S = 24 * 60 * 60;
const YEAR_S = Math.round(365.25 * DAY_S);

/* --------------------------------------------------------------------------
 * CONFIG 門檻常數
 * ------------------------------------------------------------------------ */

test('CONFIG：STALE_DATA_YEARS 為 3 年、OSM 連結基底正確', () => {
  assert.strictEqual(app.CONFIG.STALE_DATA_YEARS, 3);
  assert.strictEqual(app.CONFIG.OSM_EDIT_URL_BASE, 'https://www.openstreetmap.org/');
});

/* --------------------------------------------------------------------------
 * isDataStale：舊資料徽章門檻（≥3 年）
 * ------------------------------------------------------------------------ */

test('isDataStale：5 年未編輯 → true', () => {
  assert.strictEqual(app.isDataStale({ editedAt: NOW_S - 5 * YEAR_S }), true);
});

test('isDataStale：恰好 3 年（含邊界）→ true（>= 門檻）', () => {
  assert.strictEqual(app.isDataStale({ editedAt: NOW_S - 3 * YEAR_S }), true);
});

test('isDataStale：未滿 3 年（差 1 小時）→ false', () => {
  assert.strictEqual(app.isDataStale({ editedAt: NOW_S - 3 * YEAR_S + 3600 }), false);
});

test('isDataStale：6 個月、10 天前編輯 → false', () => {
  assert.strictEqual(app.isDataStale({ editedAt: NOW_S - 180 * DAY_S }), false);
  assert.strictEqual(app.isDataStale({ editedAt: NOW_S - 10 * DAY_S }), false);
});

test('isDataStale：editedAt 缺漏／null／非數字／未來時間 → false（保守不標示）', () => {
  assert.strictEqual(app.isDataStale({}), false);
  assert.strictEqual(app.isDataStale({ editedAt: null }), false);
  assert.strictEqual(app.isDataStale({ editedAt: undefined }), false);
  assert.strictEqual(app.isDataStale({ editedAt: '1700000000' }), false); // 字串不接受
  assert.strictEqual(app.isDataStale({ editedAt: NaN }), false);
  assert.strictEqual(app.isDataStale({ editedAt: NOW_S + 10 * YEAR_S }), false); // 未來時間不誤報
  assert.strictEqual(app.isDataStale(null), false);
});

/* --------------------------------------------------------------------------
 * parsePlaces：timestamp（ISO 8601 字串）→ editedAt
 * 真實 Overpass out meta 的 timestamp 是 ISO 8601 字串（非 epoch 數字），
 * fixture 一律用字串格式——數字 stub 會與真實回應不符、造成假綠。
 * ------------------------------------------------------------------------ */

test('parsePlaces：ISO 字串 timestamp → editedAt（epoch 秒）；缺少時為 null', () => {
  // "2023-11-14T22:13:20Z" 對應 epoch 秒 1700000000（實測 Date.parse 錨點）
  const ts = '2023-11-14T22:13:20Z';
  const json = { elements: [
    { type: 'node', id: 1, lat: BASE_A, lon: BASE_K, timestamp: ts,
      tags: { name: '測試店A', amenity: 'cafe' } },
    { type: 'node', id: 2, lat: BASE_A + 0.01, lon: BASE_K,
      tags: { name: '測試店B', amenity: 'restaurant' } },
  ] };
  const places = app.parsePlaces(json, { lat: BASE_A, lon: BASE_K });
  assert.strictEqual(places.length, 2);
  // 依距離排序：id 1 在基準點（距離 0）第一筆
  assert.strictEqual(places[0].editedAt, 1700000000); // ISO → epoch 秒
  assert.strictEqual(places[1].editedAt, null);
});

test('parsePlaces：ISO 字串 timestamp 串接 isDataStale——舊日期標徽章、近期不標', () => {
  // 完整鏈路驗證（非假綠）：ISO 字串 → editedAt → 徽章門檻
  const oldIso = new Date(Date.now() - 5 * YEAR_S * 1000).toISOString(); // 5 年前
  const recentIso = new Date(Date.now() - 10 * DAY_S * 1000).toISOString(); // 10 天前
  const json = { elements: [
    { type: 'node', id: 1, lat: BASE_A, lon: BASE_K, timestamp: oldIso,
      tags: { name: '測試店A', amenity: 'cafe' } },
    { type: 'node', id: 2, lat: BASE_A + 0.01, lon: BASE_K, timestamp: recentIso,
      tags: { name: '測試店B', amenity: 'restaurant' } },
  ] };
  const places = app.parsePlaces(json, { lat: BASE_A, lon: BASE_K });
  assert.strictEqual(app.isDataStale(places[0]), true);  // 5 年未編輯 → 徽章
  assert.strictEqual(app.isDataStale(places[1]), false); // 10 天前 → 不標
});

test('parsePlaces：真正畸形的 timestamp（非 ISO 字串）→ editedAt 為 null', () => {
  // 前提反轉說明：字串才是真實格式、必須產生有效 editedAt（見上二條測試）；
  // 此條測的是「字串但非 ISO 可解析」的畸形資料——Date.parse 回 NaN → null
  const json = { elements: [
    { type: 'node', id: 3, lat: BASE_A, lon: BASE_K, timestamp: 'not-a-date',
      tags: { name: '測試店C', amenity: 'cafe' } },
    { type: 'node', id: 4, lat: BASE_A + 0.01, lon: BASE_K, timestamp: '1700000000',
      tags: { name: '測試店D', amenity: 'cafe' } }, // epoch 數字以字串呈現亦非 ISO → null
  ] };
  const places = app.parsePlaces(json, { lat: BASE_A, lon: BASE_K });
  assert.strictEqual(places.length, 2);
  assert.strictEqual(places[0].editedAt, null);
  assert.strictEqual(places[1].editedAt, null);
});

test('parseOsmTimestamp：非字串型別（數字／null／物件）→ null；ISO 字串 → epoch 秒', () => {
  // 舊版守衛假設 timestamp 為數字（typeof === 'number'）——真實 Overpass 回傳
  // ISO 字串，該守衛對真實資料永遠 false。此條鎖定型別守衛方向：只認字串。
  assert.strictEqual(app.parseOsmTimestamp(1700000000), null);      // 數字 → null
  assert.strictEqual(app.parseOsmTimestamp(null), null);
  assert.strictEqual(app.parseOsmTimestamp(undefined), null);
  assert.strictEqual(app.parseOsmTimestamp({}), null);
  assert.strictEqual(app.parseOsmTimestamp('2020-06-01T00:00:00Z'), 1590969600);
});

/* --------------------------------------------------------------------------
 * osmEditUrl：「在 OSM 修正」連結（純 client 端組合）
 * ------------------------------------------------------------------------ */

test('osmEditUrl：基底 URL ＋ place.id（用 id 不用座標）', () => {
  assert.strictEqual(app.osmEditUrl({ id: 'node/12345' }), 'https://www.openstreetmap.org/node/12345');
  assert.strictEqual(app.osmEditUrl({ id: 'way/678' }), 'https://www.openstreetmap.org/way/678');
  assert.strictEqual(app.osmEditUrl({ id: 'relation/9' }), 'https://www.openstreetmap.org/relation/9');
});

/* --------------------------------------------------------------------------
 * 查詢模板：out meta center 500（#43）
 * 注意：本斷言為 #43 的意圖行為（timestamp 屬後設資料、需 out meta 才帶得回）。
 * tests/overpass.test.js 中 #14 時期 pins 'out center 500;' 的斷言已於本次 commit
 * 同步收編為 'out meta center 500;'（該檔 +3/−2），兩檔斷言一致、無衝突殘留。
 * ------------------------------------------------------------------------ */

test('buildOverpassQuery：尾端為 out meta center 500（帶回 timestamp 供徽章判斷）', () => {
  const q = app.buildOverpassQuery(800, BASE_A, BASE_K);
  assert.ok(q.endsWith('out meta center 500;'), '查詢尾端應為 out meta center 500;');
  // #14 既有意圖仍須成立：relation 行、500 上限、無佔位符殘留
  assert.ok(q.includes('relation["amenity"~"^(restaurant|fast_food|cafe|food_court|ice_cream)$"](around:800,'));
  assert.ok(!q.includes('out center 200'));
  assert.ok(!q.includes('{RADIUS}') && !q.includes('{LAT}') && !q.includes('{LON}'), '查詢不得殘留佔位符');
});
'use strict';
/* opening_hours 解析器單元測試（#3）：以 `node --test tests/` 執行。
 * app.js 是瀏覽器 classic script：傳入 stub 的 document，
 * 在 Function 沙盒中整體執行後取出受測函式。 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

function loadEvaluate() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  const factory = new Function('document', src + '\n;return evaluateOpeningHours;');
  return factory({ addEventListener() {} });
}

const ev = loadEvaluate();
// 2026 年 1 月：1/1 是週四 → 1/7 週三、1/10 週六、1/11 週日
const at = (day, h, m) => new Date(2026, 0, day, h, m);

test('24/7 任何時刻都營業', () => {
  assert.equal(ev('24/7', at(7, 3, 0)), 'open');
  assert.equal(ev(' 24/7 ', at(11, 23, 59)), 'open');
});

test('空值／缺資料 → unknown', () => {
  assert.equal(ev('', at(7, 10, 0)), 'unknown');
  assert.equal(ev(undefined, at(7, 10, 0)), 'unknown');
  assert.equal(ev(null, at(7, 10, 0)), 'unknown');
});

test('Mo-Fr 09:00-17:00：起含、迄不含、未列出的星期視為公休', () => {
  assert.equal(ev('Mo-Fr 09:00-17:00', at(7, 9, 0)), 'open');
  assert.equal(ev('Mo-Fr 09:00-17:00', at(7, 10, 0)), 'open');
  assert.equal(ev('Mo-Fr 09:00-17:00', at(7, 8, 59)), 'closed');
  assert.equal(ev('Mo-Fr 09:00-17:00', at(7, 17, 0)), 'closed');
  assert.equal(ev('Mo-Fr 09:00-17:00', at(10, 10, 0)), 'closed'); // 週六未列出
});

test('Sa,Su off 組：週日公休是已知狀態', () => {
  assert.equal(ev('Mo-Fr 09:00-17:00; Sa,Su off', at(11, 10, 0)), 'closed');
});

test('跨午夜 Sa 22:00-02:00', () => {
  assert.equal(ev('Sa 22:00-02:00', at(10, 23, 0)), 'open');   // 週六晚
  assert.equal(ev('Sa 22:00-02:00', at(11, 1, 0)), 'open');    // 延至週日凌晨
  assert.equal(ev('Sa 22:00-02:00', at(11, 2, 30)), 'closed'); // 已過閉店
  assert.equal(ev('Sa 22:00-02:00', at(10, 21, 0)), 'closed'); // 還沒開
});

test('多時段 09:00-14:00,15:00-18:00', () => {
  const spec = 'Mo-Su 09:00-14:00,15:00-18:00';
  assert.equal(ev(spec, at(7, 10, 0)), 'open');
  assert.equal(ev(spec, at(7, 14, 30)), 'closed'); // 時段間公休
  assert.equal(ev(spec, at(7, 15, 30)), 'open');
  assert.equal(ev(spec, at(7, 18, 0)), 'closed');
});

test('不支援的語法 → unknown（保守、保留顯示）', () => {
  assert.equal(ev('sunrise-sunset', at(7, 10, 0)), 'unknown');
  assert.equal(ev('PH off', at(7, 10, 0)), 'unknown');
  assert.equal(ev('Mo-Fr SH', at(7, 10, 0)), 'unknown');
  assert.equal(ev('Mo-Fr 09:00-17:00/00:30', at(7, 10, 0)), 'unknown'); // 時段除法
});

test('畸形資料 → unknown', () => {
  assert.equal(ev('Mo-Fr 25:00-26:00', at(7, 10, 0)), 'unknown');
  assert.equal(ev('Mo-Fr 09:00', at(7, 10, 0)), 'unknown'); // 時段不完整
});

test('# 註解與 + 續行', () => {
  assert.equal(ev('Mo-Fr 09:00-17:00 # 夏季時間', at(7, 10, 0)), 'open');
  assert.equal(ev('Mo-Fr +\n09:00-17:00', at(7, 10, 0)), 'open');
});

test('全天 00:00-24:00', () => {
  assert.equal(ev('Mo-Su 00:00-24:00', at(7, 0, 0)), 'open');
  assert.equal(ev('Mo-Su 00:00-24:00', at(11, 23, 59)), 'open');
});

test('單日 Su 10:00-12:00', () => {
  assert.equal(ev('Su 10:00-12:00', at(11, 10, 30)), 'open');
  assert.equal(ev('Su 10:00-12:00', at(11, 13, 0)), 'closed');
  assert.equal(ev('Su 10:00-12:00', at(7, 10, 30)), 'closed'); // 週三
});

test('11:00-21:30 邊界', () => {
  assert.equal(ev('Mo-Su 11:00-21:30', at(11, 21, 0)), 'open');
  assert.equal(ev('Mo-Su 11:00-21:30', at(11, 21, 30)), 'closed');
});
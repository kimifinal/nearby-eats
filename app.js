/* ==========================================================================
   附近吃什麼 — app.js
   純靜態、無相依：直接以 <script src="app.js"> 載入（file:// 亦可執行）。
   資料來源：OpenStreetMap Overpass API（餐廳）＋ Nominatim（地址 geocoding）。
   ========================================================================== */
'use strict';

/* --------------------------------------------------------------------------
 * 設定（單一來源：所有常數集中於此）
 * ------------------------------------------------------------------------ */

/* #20：STORAGE_KEY 單一來源——鍵名只定義在 index.html 的
 * <meta name="storage-key">，本檔於載入時讀取。
 * 策略：明確失敗（loud failure）——瀏覽器執行期若 meta 缺失或內容為空，
 * 立即丟錯、不退回任何備援鍵。理由：(1) 備援字面值會違反「鍵名全 repo
 * 僅一處」的約束；(2) 靜默備援鍵會造成讀寫鍵不一致，讓既有使用者的
 * 快取無故「遺失」；(3) 此鍵的所有使用點都包在 try/catch 內，延遲讀取
 * 的錯誤將被吞掉——故必須在載入時（頂層、未捕捉）讀取，失敗才足夠明確。
 * 單元測試沙盒以函式作用域載入本檔，注入的 document 沒有 querySelector：
 * 該環境跳過讀取、回傳 null（測試不曾存取此鍵）。 */
function readStorageKeyFromMeta() {
  if (typeof document.querySelector !== 'function') return null;
  const meta = document.querySelector('meta[name="storage-key"]');
  const key = meta && meta.getAttribute('content');
  if (!key) {
    throw new Error('STORAGE_KEY 缺少：index.html 必須提供 <meta name="storage-key" content="...">');
  }
  return key;
}

const CONFIG = {
  // 隱私說明：本程式不含任何硬編碼座標；位置只在執行期由瀏覽器定位或 Nominatim 取得。
  // Overpass 端點：第一個為主要，其後為備援（重試時輪流使用）。
  // #54：結構化為 { id, url }——id 是端點識別碼（除錯與未來逐端點策略的
  // 掛載點）；新增 instance 只需在陣列附加一項，重試輪替與 0 元素交叉驗證
  // 都以陣列索引運算，無需改動其他邏輯。
  OVERPASS_ENDPOINTS: [
    { id: 'kumi', url: 'https://overpass.kumi.systems/api/interpreter' },
    { id: 'osm-de', url: 'https://overpass-api.de/api/interpreter' },
  ],
  OVERPASS_TIMEOUT_MS: 55000,    // 單次請求 AbortController 逾時
  OVERPASS_MAX_ATTEMPTS: 3,      // 總共最多嘗試 3 次（含主要端點）
  OVERPASS_RETRY_DELAY_MS: 4000, // 指數退避基值：第 n 次失敗後等 4000 * 2^n 毫秒（#14）
  OVERPASS_RETRY_AFTER_CAP_MS: 30000, // 429 時等待 Retry-After 的上限帽，避免異常標頭值造成長時間停頓（#14）

  NOMINATIM_URL: 'https://nominatim.openstreetmap.org/search',

  // Google Maps 導航連結模板：{LAT}/{LON} 替換。外部服務——僅在使用者
  // 主動點擊時開啟，app 本身不對 Google 發送任何請求（#4）。
  GMAPS_NAV_URL: 'https://www.google.com/maps/dir/?api=1&destination={LAT},{LON}',

  STORAGE_KEY: readStorageKeyFromMeta(), // #20：鍵名單一來源，見上方 readStorageKeyFromMeta
  STORAGE_VERSION: 1,

  // #43：OSM 資料新鮮度——舊資料徽章門檻與「在 OSM 修正」連結。
  // 徽章僅提示「資料可能過時、建議確認」，不暗示店家歇業；門檻以年為單位，
  // 換算成毫秒後與「現在」比較（見 isDataStale）。
  STALE_DATA_YEARS: 3, // 最後編輯距今 ≥3 年 → 顯示「資料較舊，建議確認」徽章
  // 「在 OSM 修正」連結基底：純 client 端組合 place.id（形如 node/12345），
  // 不經任何 Overpass 請求；用 id 而非座標，避免連結外洩使用者位置（隱私）。
  OSM_EDIT_URL_BASE: 'https://www.openstreetmap.org/',

  DEFAULT_RADIUS: 800,
  RADII: [500, 800, 1200, 1500],

  // amenity → 中文標籤
  AMENITY_LABELS: {
    restaurant: '餐廳',
    fast_food: '速食',
    cafe: '咖啡／茶',
    food_court: '美食街',
    ice_cream: '冰淇淋',
  },

  // 分類定義（純前端過濾，不再打 API）
  CATEGORIES: {
    all:     { label: '全部',     amenities: null },
    meal:    { label: '正餐',     amenities: ['restaurant', 'fast_food', 'food_court'] },
    dessert: { label: '咖啡甜點', amenities: ['cafe', 'ice_cream'] },
  },

  // 轉盤動畫
  SPIN_DURATION_MS: 4200,
  SPIN_FULL_TURNS: 5,
};

/* Overpass 查詢模板（替換 {RADIUS}、{LAT}、{LON}）
 * #14：
 * - 輸出上限由 200 提高為 500——密集商圈 200 筆易於截斷，500 提高截斷門檻，
 *   延遲成本經密集區實測屬可接受範圍（量測數字見 commit 說明；repo 不存放任何真實座標）。
 * - 補查 relation——美食街、百貨美食層等大型設施可能只以 relation 標記；
 *   out center 會為 relation 提供幾何中心座標供 parsePlaces 使用。
 * #43（OSM 資料新鮮度）：
 * - 尾端由 out center 500 改為 out meta center 500：meta 讓回應帶回每個元素的
 *   timestamp（最後編輯時間，ISO 8601 字串，如 "2020-01-01T00:00:00Z"），供
 *   「舊資料徽章」判斷資料是否 ≥3 年未更新。
 *   依 OSM Wiki「Overpass QL」out statement 節，out 的參數（meta／center／數量上限）
 *   可任意順序組合，故 out meta center 500 同時取得後設資料、幾何中心與 500 筆上限。
 *   （語法已依 Overpass parser 源碼與 Wiki 確認合法：output_json.cc 以 iso_string
 *   輸出 timestamp——故它是字串而非 epoch 數字，見 parseOsmTimestamp。）
 * - disused 過濾結論（查證＋文件化）：本查詢以 plain amenity 鍵比對
 *   （node["amenity"~"..."]），只匹配「帶有 plain amenity 鍵」的元素。OSM 歇業慣例
 *   是把鍵加前綴（disused:amenity、abandoned:amenity、was:amenity）並移除 plain
 *   amenity——此類元素沒有 plain amenity 鍵，現行查詢本來就排除它們，無需改查詢。
 *   防禦性排除 [!"disused:amenity"] 等（處理「同時帶 plain amenity＋歇業前綴鍵」的
 *   罕見邊角）屬可選加固；因 Overpass 限流中無法實測驗證排除條件相對於
 *   (around:) 的語法位置（probe Q4/Q5），且錯誤語法會導致整支查詢失敗（影響所有使用者），
 *   本次採保守做法：只文件化推導、不加入未驗證的排除條件。 */
const OVERPASS_QUERY_TEMPLATE =
  '[out:json][timeout:50];' +
  '(node["amenity"~"^(restaurant|fast_food|cafe|food_court|ice_cream)$"](around:{RADIUS},{LAT},{LON});' +
  'way["amenity"~"^(restaurant|fast_food|cafe|food_court|ice_cream)$"](around:{RADIUS},{LAT},{LON});' +
  'relation["amenity"~"^(restaurant|fast_food|cafe|food_court|ice_cream)$"](around:{RADIUS},{LAT},{LON}););' +
  'out meta center 500;';

/* 轉盤調色盤（暖色系，深淺相間提高相鄰扇形對比） */
const WHEEL_PALETTE = [
  '#e8590c', '#f59f00', '#d9480f', '#f08c00',
  '#c2255c', '#e67700', '#fa5252', '#f76707',
  '#b34700', '#fcc419', '#e03131', '#f08c00',
];

/* Canvas 用字型（含中文堆疊） */
const CANVAS_FONT = '-apple-system, "PingFang TC", "Noto Sans TC", "Microsoft JhengHei", sans-serif';

/* 導航圖示：紙飛機（內嵌 SVG，currentColor 跟隨主題色；#4）
 * #20：此常數為導航圖示的唯一來源——result-nav（init 時注入）、地圖彈窗
 * 與清單列皆由此注入；index.html 不再內嵌 SVG 複本。 */
const NAV_ICON_SVG =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
  '<polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>';

/* #43：「在 OSM 修正」圖示：鉛筆（內嵌 SVG，stroke 用 currentColor 跟隨主題色）。
 * 與 NAV_ICON_SVG 同一個原則——圖示唯一來源於此常數，清單列與結果卡由此注入。 */
const OSM_EDIT_ICON_SVG =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M4 20l1-4L16 5l3 3L8 19l-4 1z"/>' +
  '<path d="M13.5 7.5l3 3"/></svg>';

/* --------------------------------------------------------------------------
 * 狀態
 * ------------------------------------------------------------------------ */
const state = {
  location: null,         // 目前位置；尚未設定時為 null（座標僅來自執行期的定位或 Nominatim）
  radius: CONFIG.DEFAULT_RADIUS,
  category: 'all',
  categoryTouched: false, // 使用者是否手動選過分類（手動選擇優先於智慧預設）
  places: [],             // 全部據點（已濾除無名、已算距離、依距離排序）
  fetchedAt: 0,           // 最近一次成功抓取時間（ms）
  fromCache: false,       // 目前清單是否來自 localStorage 快取
  // #54：stale-while-revalidate——過期快取仍還原顯示，背景重抓；重抓失敗且
  // 有清單可顯示時，改以非阻斷「資料可能非最新」提示取代硬錯誤（見 renderStatus）
  staleNotice: false,     // 是否顯示「資料可能非最新」提示（重抓失敗且仍有清單）
  loading: false,
  error: null,            // 最近一次抓取錯誤（字串）
  spinning: false,
  winnerId: '',           // #9：轉盤結果店家的 id（'' = 無）；高亮依 id 比對，不用索引
  wheelRotation: 0,       // 轉盤目前角度（度）
  theme: null,            // 'light' | 'dark' | null（跟隨系統）
};

/* --------------------------------------------------------------------------
 * 小工具
 * ------------------------------------------------------------------------ */
const $ = (sel) => document.querySelector(sel);

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000; // 地球半徑（公尺）
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function formatDistance(meters) {
  if (meters < 1000) return '約 ' + Math.round(meters / 10) * 10 + ' 公尺';
  return '約 ' + (meters / 1000).toFixed(1) + ' 公里';
}

function formatTime(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return pad(d.getHours()) + ':' + pad(d.getMinutes());
}

/** Google Maps 導航連結（#4）：純 URL、免 API key；僅使用者點擊時開啟 */
function googleMapsNavUrl(place) {
  return CONFIG.GMAPS_NAV_URL
    .replace('{LAT}', place.lat.toFixed(6))
    .replace('{LON}', place.lon.toFixed(6));
}

/** #43：「在 OSM 修正」連結——純 client 端組合，零 Overpass 依賴。
 * place.id 已是 type/id 字串（如 node/12345），直接接上基底 URL 即為該元素
 * 在 openstreetmap.org 的頁面；僅使用者主動點擊時開啟。用 id 而非座標，
 * 避免連結外洩使用者位置（隱私）。 */
function osmEditUrl(place) {
  return CONFIG.OSM_EDIT_URL_BASE + place.id;
}

/** #43：解析 Overpass out meta 帶回的 timestamp 欄位。真實格式是 ISO 8601 字串
 * （如 "2020-01-01T00:00:00Z"）而非 epoch 數字——OSM 官方文件（id／lat／lon／uid
 * 為數字、其餘皆字串）與 Overpass 源碼 output_json.cc（以 iso_string 輸出）均已確認。
 * 回傳 epoch 秒（與 isDataStale 的 editedAt*1000 慣例一致）；非字串、無法解析
 * （Date.parse 回 NaN）或非有限值 → null（不確定即不標示，保守方向）。 */
function parseOsmTimestamp(value) {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

/** #43：資料是否「較舊」——place.editedAt（epoch 秒，由 Overpass out meta 的
 * timestamp 欄位——ISO 8601 字串——經 parseOsmTimestamp 解析而來）距今
 * ≥ CONFIG.STALE_DATA_YEARS 年。editedAt 缺漏或非數字（例如舊版快取沒有此欄位）
 * 時回傳 false：不確定即不標示（保守，避免誤報）。負 ageMs（未來時間戳）同樣
 * 回傳 false。回傳 true 時 UI 顯示固定文案「資料較舊，建議確認」——只提示資料
 * 可能過時，不暗示店家歇業。 */
function isDataStale(place) {
  if (!place || typeof place.editedAt !== 'number' || !Number.isFinite(place.editedAt)) {
    return false;
  }
  const ageMs = Date.now() - place.editedAt * 1000; // epoch 秒 → 毫秒
  const thresholdMs = CONFIG.STALE_DATA_YEARS * 365.25 * 24 * 60 * 60 * 1000;
  return ageMs >= thresholdMs;
}

/* --------------------------------------------------------------------------
 * opening_hours 解析（#3）：評估店家此刻是否營業。
 * 支援常見 OSM 語法：24/7、星期列舉／範圍（Mo-Fr、Sa,Su、含跨週 Sa-Mo）、
 * 多規則分號分隔（;）、多時段逗號分隔、跨午夜（Sa 22:00-02:00）、off、
 * # 註解、+ 續行；未列出的星期視為公休。不支援的語法（sunrise/sunset、
 * PH、SH、時段除法等）或資料畸形時一律回傳 'unknown'（保守：保留店家、不猜測）。
 * 回傳 'open' | 'closed' | 'unknown'。
 * ------------------------------------------------------------------------ */
function evaluateOpeningHours(spec, now) {
  if (!spec || typeof spec !== 'string') return 'unknown';
  const s = spec.trim();
  if (!s) return 'unknown';
  if (s.replace(/\s+/g, '') === '24/7') return 'open';

  const DAY = { Mo: 1, Tu: 2, We: 3, Th: 4, Fr: 5, Sa: 6, Su: 0 };
  const parseTime = (t) => {
    const m = /^(\d{1,2})(?::([0-5]\d))?$/.exec(t);
    if (!m) return null;
    const h = Number(m[1]);
    const mi = m[2] ? Number(m[2]) : 0;
    if (h > 24 || (h === 24 && mi > 0)) return null;
    return h * 60 + mi;
  };

  // 切成規則：去除 # 註解、接續 + 續行，再依 OSM 標準的 ; 分隔多條規則
  // （OSM opening_hours 以 ; 分隔規則，如 "Mo-Fr 09:00-17:00; Sa,Su off"；
  //   若未拆分，; 後的規則會被吞掉→誤判 closed，或污染時間解析→unknown）
  const groups = [];
  const pushRules = (text) => {
    for (const part of text.split(';')) {
      const t = part.trim();
      if (t) groups.push(t);
    }
  };
  let buf = '';
  for (const rawLine of s.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '');
    const continued = /\+$/.test(line.trim());
    buf += line.replace(/\+\s*$/, '');
    if (!continued) {
      pushRules(buf);
      buf = '';
    }
  }
  pushRules(buf);

  /* 第一階段：解析所有規則成結構化資料。任何畸形／不支援語法 → 整份 unknown。 */
  const rules = [];
  for (const g of groups) {
    const tokens = g.split(/\s+/);
    const dayTok = tokens[0];
    const state = tokens.slice(1).join(' ');

    // 不支援的語法 → 整體視為 unknown（保守）
    if (/sunrise|sunset|dawn|dusk|\bSH\b|\bPH\b|@|\/\d/.test(state)) {
      return 'unknown';
    }

    // 解析星期列舉：逗號分隔、- 範圍（支援跨週，如 Sa-Mo）
    const days = [];
    let ok = true;
    for (const chunk of dayTok.split(',')) {
      const seg = chunk.split('-');
      if (seg.length === 1) {
        if (DAY[seg[0]] === undefined) { ok = false; break; }
        days.push(DAY[seg[0]]);
      } else if (seg.length === 2) {
        const a = DAY[seg[0]];
        const b = DAY[seg[1]];
        if (a === undefined || b === undefined) { ok = false; break; }
        let d = a;
        for (let i = 0; i < 7; i++) {
          days.push(d);
          if (d === b) break;
          d = (d + 1) % 7;
        }
      } else {
        ok = false;
        break;
      }
    }
    if (!ok || days.length === 0) return 'unknown'; // 星期畸形 → 整份 spec 不可信

    // off／closed → 該星期公休；完全沒給時間或修飾詞（如 "Mo-Fr"）屬退化資料，
    // 語義不明（規範預設為 open，但也可能是標籤截斷）→ 保守回 unknown，不猜測
    if (state === '') return 'unknown';
    const off = /^off$/i.test(state) || /^closed$/i.test(state);
    const ranges = [];
    if (!off) {
      // 時段：HH:MM-HH:MM（或 HH），逗號分隔多時段
      for (const r of state.split(',')) {
        const seg = r.trim().split('-');
        if (seg.length !== 2) return 'unknown';
        const a = parseTime(seg[0]);
        const b = parseTime(seg[1]);
        if (a === null || b === null) return 'unknown';
        ranges.push([a, b]);
      }
    }
    rules.push({ days: new Set(days), ranges, off });
  }

  /* 第二階段：規則重疊檢查（保守防呆）。
   * OSM 規範中 ; 為「覆蓋」分隔符——後面的正常規則會覆蓋前面規則在相同星期的時段，
   * off／closed 修飾詞則會「切除」相符的時段（見 OSM Key:opening_hours/specification）。
   * 本解析器採「聯集」語義：若兩條規則的涵蓋星期有交集（含跨午夜延伸到隔日），
   * 聯集結果可能與規範的覆蓋／切除語義不符（例如 "Mo-Su 09:00-17:00; Tu off"
   * 規範上週二公休，聯集卻誤判營業）→ 整份保守回 unknown（保留店家、不猜測）。
   * 常見的不重疊寫法（Mo-Fr X; Sa-Su Y、Mo-Fr X; Sa,Su off）不受影響。 */
  const coveredDays = rules.map((r) => {
    const set = new Set(r.days);
    if (!r.off) {
      for (const [a, b] of r.ranges) {
        if (b < a) { // 跨午夜：時段延伸到隔日，隔日也受該規則影響
          for (const d of r.days) set.add((d + 1) % 7);
        }
      }
    }
    return set;
  });
  for (let i = 0; i < rules.length; i++) {
    for (let j = i + 1; j < rules.length; j++) {
      for (const d of coveredDays[i]) {
        if (coveredDays[j].has(d)) return 'unknown';
      }
    }
  }

  /* 第三階段：評估此刻是否營業（聯集語義；重疊已排除）。 */
  const nowDay = now.getDay();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const yday = (nowDay + 6) % 7;
  const known = rules.length > 0; // 至少成功解析一條規則（未列出的星期視為公休）
  let open = false;

  for (const r of rules) {
    const today = r.days.has(nowDay);
    const yesterday = r.days.has(yday);
    if (!today && !yesterday) continue;
    if (r.off) continue; // 公休

    for (const [a, b] of r.ranges) {
      if (b > a) {
        // 同日時段（起含、迄 excl）
        if (today && a <= nowMin && nowMin < b) open = true;
      } else if (b < a) {
        // 跨午夜：前半段屬今天晚間、後半段屬明天凌晨（由昨日延續）
        if (today && nowMin >= a) open = true;
        if (yesterday && nowMin < b) open = true;
      }
      // b === a：畸形資料，忽略
    }
  }

  if (open) return 'open';
  if (known) return 'closed';
  return 'unknown';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* #29：可中斷的等待——僅供重試退避使用：外部 signal 在等待期間 abort 時
 * 立即醒來，交給 fetchOverpassWithRetry 的回合頂端檢查與主迴圈取消檢查
 * 接手結束，避免取消後 loading 狀態還卡滿整個退避時長（最長 8 秒）。
 * 沒有 signal 時（單元測試沙盒、任何不帶 signal 的呼叫）行為與 sleep 相同。 */
function sleepUnlessAborted(ms, signal) {
  if (!signal) return sleep(ms);
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    let timer = null;
    const onAbort = () => { if (timer !== null) clearTimeout(timer); resolve(); };
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort);
  });
}

function prefersReducedMotion() {
  return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

let toastTimer = null;
function showToast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}

/* --------------------------------------------------------------------------
 * localStorage 持久化
 * ------------------------------------------------------------------------ */

/* #24：儲存寫入抑制旗標——「清除位置與快取」按鈕移除鍵並重新載入後，
 * location.reload() 只排隊導航；在途的非同步回呼（如 refreshPlaces 完成
 * → saveState）仍可能在 unload 前執行並把儲存寫回，造成資料在重載後
 * 「復活」。競態視窗雖是毫秒級、難以重現，但加固成本近零：旗標設定後
 * saveState 跳過所有寫入。 */
let storageWriteSuppressed = false;

function saveState() {
  if (storageWriteSuppressed) return; // #24：清除重載視窗內抑制寫入
  try {
    localStorage.setItem(CONFIG.STORAGE_KEY, JSON.stringify({
      version: CONFIG.STORAGE_VERSION,
      location: state.location,
      radius: state.radius,
      category: state.category,
      categoryTouched: state.categoryTouched,
      places: state.places,
      fetchedAt: state.fetchedAt,
      placesMeta: placesMeta, // #12：抓取時的位置／半徑快照（還原時驗證用）
      theme: state.theme,
    }));
  } catch (e) { /* 儲存空間不可用時忽略 */ }
}

function loadState() {
  try {
    const raw = localStorage.getItem(CONFIG.STORAGE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || data.version !== CONFIG.STORAGE_VERSION) return null;
    // #15：回傳前消毒——localStorage 是同源共用瀏覽器才能寫入的不可信儲存，
    // 欄位型別異常（lat/lon 非數字、cuisine 非字串、distance 缺失等）會使
    // showResult 的字串操作拋錯或清單顯示 NaN；統一交給 normalizeSavedState
    // 修補或丟棄，渲染層永遠只拿到合規資料。
    return normalizeSavedState(data);
  } catch (e) {
    return null;
  }
}

/**
 * #15：不可信 JSON 的一次性 schema 驗證（純函式，無副作用）。
 * 吃 JSON.parse 的結果，回傳消毒後的狀態物件；data 非物件／不可用時回傳 null
 * （呼叫端視為無快取，走既有的重新抓取路徑）。
 * 規則：
 * - 數字欄位一律用 Number.isFinite 把關——可同時抓掉 NaN、Infinity 與字串；
 *   JSON.parse('1e999') 會產生 Infinity，必須防。
 * - 不合規的欄位以安全預設值修補；不合規的 places 項直接丟棄。
 * - 消毒後的不變量：cuisine 必為字串（showResult 的 replace 安全）、
 *   distance 必為有限數字（清單與結果卡永不顯示 NaN）、
 *   placesMeta 要嘛是 {lat,lon,radius} 三欄位要嘛是 null（#12 判定快取有效與否）。
 */
function normalizeSavedState(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;

  const out = { version: CONFIG.STORAGE_VERSION };

  // location：必須是「物件且 lat/lon 為有限數字」，否則視為尚未設定位置（null）
  // ——init 不還原位置、結尾的抓取門檻（state.location 存在才抓）保證不自動抓取
  const loc = data.location;
  if (loc && typeof loc === 'object'
    && Number.isFinite(loc.lat) && Number.isFinite(loc.lon)) {
    out.location = { lat: loc.lat, lon: loc.lon, label: typeof loc.label === 'string' ? loc.label : '' };
  } else {
    out.location = null;
  }

  // radius：有限數字且 > 0 才保留，否則用初始預設值
  out.radius = Number.isFinite(data.radius) && data.radius > 0
    ? data.radius
    : CONFIG.DEFAULT_RADIUS;

  // category：字串且為 CATEGORIES 的有效鍵才保留，否則 'all'；
  // categoryTouched 只保留 boolean，否則 false（智慧預設照常適用）
  out.category = typeof data.category === 'string'
    && Object.prototype.hasOwnProperty.call(CONFIG.CATEGORIES, data.category)
    ? data.category
    : 'all';
  out.categoryTouched = typeof data.categoryTouched === 'boolean' ? data.categoryTouched : false;

  // theme：只接受 'light'／'dark'，否則 null（跟隨系統，與初始態相同）
  out.theme = data.theme === 'light' || data.theme === 'dark' ? data.theme : null;

  // fetchedAt：有限數字且 >= 0 才保留，否則 0——0 為 falsy，狀態列的
  // 「更新於」時間自動省略（安全方向：寧可不顯示，不顯示錯誤時間）。
  // #24：並 clamp 至不超過當前時刻——Date.now()+1e12 這類異常未來時間戳
  // 會通過 finite && >= 0 檢查，導致「更新於」顯示未來時間；clamp 後至多
  // 顯示當前時刻（安全方向）。#54 注：fetchedAt 不再參與還原與否的判定
  // （過期快取也還原），此欄位現在只服務於「更新於」顯示與 saveState 往返。
  out.fetchedAt = Number.isFinite(data.fetchedAt) && data.fetchedAt >= 0
    ? Math.min(data.fetchedAt, Date.now())
    : 0;

  // placesMeta（#12）：物件且 lat/lon/radius 皆為有限數字 → 只保留這三個欄位；
  // 否則 null → metaMatches 不成立 → 不還原快取清單，由 init 結尾重抓
  const meta = data.placesMeta;
  if (meta && typeof meta === 'object' && !Array.isArray(meta)
    && Number.isFinite(meta.lat) && Number.isFinite(meta.lon) && Number.isFinite(meta.radius)) {
    out.placesMeta = { lat: meta.lat, lon: meta.lon, radius: meta.radius };
  } else {
    out.placesMeta = null;
  }

  // places：必須陣列；逐項過濾，只保留「物件且 lat/lon 為有限數字、
  // name 為非空字串、cuisine 為字串、distance 為有限數字」的資料。
  // 其他欄位（id/address/openingHours 等）原樣保留；openingHours 的
  // coercion 與 openStatus 重算留在 init 還原區塊的既有邏輯，這裡不動。
  out.places = [];
  if (Array.isArray(data.places)) {
    for (const p of data.places) {
      if (p && typeof p === 'object'
        && Number.isFinite(p.lat) && Number.isFinite(p.lon)
        && typeof p.name === 'string' && p.name.trim() !== ''
        && typeof p.cuisine === 'string'
        && Number.isFinite(p.distance)) {
        out.places.push(p);
      }
    }
  }

  return out;
}

/* --------------------------------------------------------------------------
 * 智慧預設分類（可獨立移除：只依賴 CONFIG.CATEGORIES 的按鍵）
 * 11:00–14:00 與 17:00–20:00 → 正餐；14:00–17:00 → 咖啡甜點；其餘 → 全部。
 * 使用者若手動選過分類（categoryTouched），永遠以手動選擇為準。
 * ------------------------------------------------------------------------ */
function smartDefaultCategory() {
  const h = new Date().getHours();
  if ((h >= 11 && h < 14) || (h >= 17 && h < 20)) return 'meal';
  if (h >= 14 && h < 17) return 'dessert';
  return 'all';
}

/* --------------------------------------------------------------------------
 * Overpass 資料層
 * ------------------------------------------------------------------------ */
function buildOverpassQuery(radius, lat, lon) {
  // #14：模板含 node／way／relation 三行，佔位符各出現三次——
  // 必須用全域正則替換（字串模式的 replace 只換第一處）
  return OVERPASS_QUERY_TEMPLATE
    .replace(/\{RADIUS\}/g, String(radius))
    .replace(/\{LAT\}/g, lat.toFixed(6))
    .replace(/\{LON\}/g, lon.toFixed(6));
}

/* #29：第三個選擇參數 externalSignal——外部取消訊號（refreshPlaces 每回合
 * 建立、取消按鈕 abort 它）。本函式將其中繼給內部 controller：外部 signal
 * abort 時同步 abort 內部 controller，使在飛的 fetch 立即拒絕。內部逾時邏輯
 * 原封不動（OVERPASS_TIMEOUT_MS），兩個 abort 來源共用同一個 fetch signal。
 * 不帶此參數時（既有單元測試）行為與舊版完全相同。 */
async function fetchOverpassOnce(endpoint, query, externalSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG.OVERPASS_TIMEOUT_MS);
  // #29：外部取消中繼——進入時若已 abort 則直接中止（連請求都不發）
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener('abort', onExternalAbort);
  }
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'data=' + encodeURIComponent(query),
      signal: controller.signal,
    });
    if (!resp.ok) {
      // #14：錯誤附帶 status 供 fetchOverpassWithRetry 分類（4xx 不重試、429 讀 Retry-After）
      const err = new Error('HTTP ' + resp.status);
      err.status = resp.status;
      if (resp.status === 429 && resp.headers && typeof resp.headers.get === 'function') {
        const ra = parseFloat(resp.headers.get('Retry-After'));
        if (Number.isFinite(ra) && ra >= 0) err.retryAfter = ra; // 秒
      }
      throw err;
    }
    const text = await resp.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch (e) {
      throw new Error('回應不是有效的 JSON');
    }
    // #14 remark 攔截：Overpass 以 remark 提示部分失敗、查詢截斷或執行期錯誤。
    // 取捨：只要 remark 存在就整份視為失敗（throw），即使 elements 非空——
    // remark 在時結果可能不完整，若照常回傳，殘缺清單會覆寫掉原本正確的資料快取，
    // 比直接失敗更糟；丟錯後交給既有重試／備援端點機制接手。
    if (json && json.remark) {
      throw new Error('Overpass 伺服器提示：' + String(json.remark));
    }
    if (!json || !Array.isArray(json.elements)) throw new Error('回應格式不符');
    return json;
  } finally {
    clearTimeout(timer);
    // #29：移除外部取消的中繼回呼，避免長生命週期的 signal 上掛著死回呼
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * 抓取附近據點：最多 CONFIG.OVERPASS_MAX_ATTEMPTS 次嘗試，
 * 端點依序輪替（主要 → 備援 → 主要）。
 * #14 重試策略分類：
 * - 4xx（除 429）：查詢或參數錯誤，換備援端點也救不了 → 立即失敗不重試；
 * - 429：依伺服器 Retry-After（秒）等待後進入下一輪，等待上限帽為
 *   OVERPASS_RETRY_AFTER_CAP_MS（異常大的標頭值取帽值）；無標頭時退回基值；
 * - 其他錯誤（5xx／網路／逾時／remark）：指數退避——第 n 次失敗後等
 *   OVERPASS_RETRY_DELAY_MS * 2^n 毫秒——MAX_ATTEMPTS=3 下實際等待 4s → 8s，最後一輪不再等待。
 * #29：第二個選擇參數 externalSignal——外部取消訊號（透傳給 fetchOverpassOnce
 * 中繼、並讓退避等待可中斷）。使用者取消造成的 abort 立即重新丟出：不重試、
 * 不換端點、不睡眠——與逾時／5xx 區分的方式是 externalSignal.aborted：逾時只
 * abort 內部 controller，外部 signal 不受影響，仍走原重試分類。不帶 signal 時
 * （既有單元測試）行為與舊版完全相同。
 * #54（0 元素交叉驗證）：限流／過載的端點可能回 200＋空 elements 而非錯誤
 * （「端點 Degraded」），單憑一次 0 元素就結論「附近沒有資料」會誤判、
 * 誤斷後備鏈，甚至以「沒有資料」覆寫使用者的舊清單。因此：回合首個回應
 * （主要端點）為 0 元素、且尚可交叉驗證（多端點設定、還有後續嘗試）時，
 * 先不結論、不退避等待，繼續下一輪請其他端點表態——其他端點回傳資料 →
 * 以資料為準（首個端點視為 Degraded）；其他端點也回 0 元素 → 不同端點
 * 一致的空白，才結論「附近真的沒有資料」（legitimately 0 家）；其他端點
 * 失敗、而首個端點再次 0 元素 → 空白始終未經證實，不採信，迴圈尾端丟錯
 * 交給優雅降級處理（有舊清單→非阻斷提示、無→白話錯誤）。attempt ≥1 的
 * 0 元素回應依 #14 既有語意直接回傳（既有測試釘住：failover 後的空回應
 * 即為本回合答案）；單一級端點或無後續嘗試時無從交叉驗證，直接回傳
 * （維持舊行為）。
 */
async function fetchOverpassWithRetry(query, externalSignal) {
  let lastError = null;
  // #54：「未經證實的 0 元素」來源端點索引（-1＝無此記錄）——見函式上方註解
  let unverifiedEmptyFrom = -1;
  const endpointCount = CONFIG.OVERPASS_ENDPOINTS.length;
  for (let attempt = 0; attempt < CONFIG.OVERPASS_MAX_ATTEMPTS; attempt++) {
    // #29：使用者已取消（例如退避睡眠期間被取消）→ 不展開新的嘗試，直接失敗
    if (externalSignal && externalSignal.aborted) {
      throw lastError || new Error('Overpass 抓取已取消');
    }
    const endpoint = CONFIG.OVERPASS_ENDPOINTS[attempt % endpointCount];
    try {
      const json = await fetchOverpassOnce(endpoint.url, query, externalSignal);
      // #54：0 元素交叉驗證（詳見函式上方註解）——fetchOverpassOnce 已確保
      // elements 為陣列，此處只判斷長度
      if (Array.isArray(json.elements) && json.elements.length === 0) {
        if (unverifiedEmptyFrom === -1) {
          // 尚無記錄：首個回應且可交叉驗證 → 先不結論，記下來源端點，
          // 換端點續審（驗證輪不退避等待——換端點驗證不是錯誤重試）
          if (attempt === 0 && endpointCount > 1 && CONFIG.OVERPASS_MAX_ATTEMPTS > 1) {
            unverifiedEmptyFrom = attempt % endpointCount;
            continue;
          }
          return json;
        }
        if ((attempt % endpointCount) !== unverifiedEmptyFrom) {
          return json; // 不同端點也回 0 元素 → 一致的空白，結論「真的沒有資料」
        }
        continue; // 同一端點再次 0 元素 → 仍未經證實，不結論（尾端丟錯）
      }
      return json;
    } catch (err) {
      lastError = err;
      // #29：使用者取消造成的 abort → 立即重新丟出：不重試、不換端點、不睡眠
      if (externalSignal && externalSignal.aborted) throw err;
      const status = (err && typeof err.status === 'number') ? err.status : null;
      // 4xx（除 429）→ 立即失敗：此類錯誤來自請求本身，重試或換端點都無效
      if (status !== null && status >= 400 && status < 500 && status !== 429) {
        throw err;
      }
      if (attempt < CONFIG.OVERPASS_MAX_ATTEMPTS - 1) {
        let delayMs;
        if (status === 429) {
          const ra = (err && typeof err.retryAfter === 'number') ? err.retryAfter : null;
          delayMs = (ra !== null)
            ? Math.min(ra * 1000, CONFIG.OVERPASS_RETRY_AFTER_CAP_MS)
            : CONFIG.OVERPASS_RETRY_DELAY_MS;
        } else {
          delayMs = CONFIG.OVERPASS_RETRY_DELAY_MS * Math.pow(2, attempt);
        }
        // #29：退避等待改走可中斷版本——取消時立即醒來結束重試迴圈，
        // 不讓 loading 狀態卡滿退避時長；無 signal 時與 sleep 相同
        await sleepUnlessAborted(delayMs, externalSignal);
      }
    }
  }
  // #54：迴圈結束仍未回傳——剩餘嘗試全部失敗，或首個 0 元素始終未經其他
  // 端點證實（不採信）→ 丟出最後錯誤；呼叫端據此走優雅降級（有舊清單→
  // 非阻斷提示、無→白話錯誤），絕不以「沒有資料」覆寫舊清單
  throw lastError || new Error('Overpass 連線失敗');
}

/** 解析 Overpass elements → 據點陣列（無名略過、去重、補距離、依距離排序） */
function parsePlaces(json, origin) {
  const places = [];
  // #14 node/way 去重：同一間店可能同時以 node 與 way 標記（OSM 資料重複）。
  // key＝名稱＋座標分桶（toFixed(4)，約 11 公尺一格）。issue 原文「取整到約 20 公尺」，
  // toFixed(4) 的格子略細；同名兩點恰好落在相鄰格子邊界時會漏網——這是近似去重，
  // 可接受。不同名稱即使同座標也不去重（可能是同棟樓的不同店家）；名稱未做 trim——
  // 「 店A」與「店A」視為不同名稱，方向保守（寧可漏併、不可誤併）；同 key 保留第一筆。
  const seen = new Set();
  for (const el of json.elements || []) {
    const tags = el.tags;
    if (!tags || !tags.name) continue; // 略過沒有名字的設施

    let lat, lon;
    if (typeof el.lat === 'number' && typeof el.lon === 'number') {
      lat = el.lat;
      lon = el.lon;
    } else if (el.center && typeof el.center.lat === 'number') {
      lat = el.center.lat;
      lon = el.center.lon;
    } else {
      continue; // 無座標可用，略過
    }

    const key = String(tags.name) + '|' + lat.toFixed(4) + ',' + lon.toFixed(4);
    if (seen.has(key)) continue; // 同名稱同座標桶 → 重複標記，保留第一筆
    seen.add(key);

    const openingHours = tags['opening_hours'] || '';
    places.push({
      id: el.type + '/' + el.id,
      name: String(tags.name),
      amenity: tags.amenity || '',
      cuisine: tags.cuisine || '',
      openingHours,
      openStatus: evaluateOpeningHours(openingHours, new Date()),
      // #43：out meta 帶回的 timestamp（最後編輯時間，ISO 8601 字串）經
      // parseOsmTimestamp 解析為 epoch 秒；缺漏或畸形時存 null——isDataStale
      // 對 null 回傳 false（不確定即不標徽章）。其餘後設欄位（version、
      // changeset、user、uid）一律不讀取、不儲存（最小化、隱私）。
      editedAt: parseOsmTimestamp(el.timestamp),
      lat,
      lon,
      distance: haversineMeters(origin.lat, origin.lon, lat, lon),
    });
  }
  places.sort((a, b) => a.distance - b.distance);
  return places;
}

/* --------------------------------------------------------------------------
 * Nominatim 地址 geocoding
 * ------------------------------------------------------------------------ */
async function geocodeAddress(address) {
  // #20：加 accept-language=zh-TW，讓 Nominatim 優先以繁體中文回傳結果，
  // 且此參數優先於瀏覽器的 Accept-Language 請求標頭。（Nominatim 並未
  // 定義 lang 參數——實測會被靜默忽略；countrycodes 屬產品決策，本次不加，見 #20。）
  const url = CONFIG.NOMINATIM_URL + '?format=json&limit=1&accept-language=zh-TW&q=' + encodeURIComponent(address);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const results = await resp.json();
    if (!Array.isArray(results) || results.length === 0) return null;
    return { lat: parseFloat(results[0].lat), lon: parseFloat(results[0].lon) };
  } finally {
    clearTimeout(timer);
  }
}

/* --------------------------------------------------------------------------
 * 資料刷新（位置／半徑改變時呼叫）
 *
 * #11 併發控制：快速連續切換位置／半徑時不發送併發請求——抓取進行中只標記
 * 「排隊」，目前回合結束後以最新 params 再抓一輪。套用結果前比對 params
 * 快照：state 已變就跳過本輪套用，確保最終狀態必為最新 params 的抓取結果。
 * ------------------------------------------------------------------------ */
let refreshPending = false;   // #11：已排隊等待的刷新（目前回合結束後再抓）
let placesMeta = null;        // #12：抓取時的位置／半徑快照（快取驗證用）
let spinDeferredApply = null; // #9：spin 期間延後套用的抓取結果（{ json, req }）
/* #29：抓取取消——activeRefreshController 是當前抓取回合的外部 AbortController，
 * 取消按鈕 abort 它即可中斷在飛請求；fetchCancelledByUser 是「使用者主動取消」
 * 旗標（區別於逾時／伺服器錯誤——那兩類仍走重試與 error 顯示）。每回合開始時
 * 重置為 false，回合結束（無論完成／失敗／取消）後由回呼尾端清理。 */
let activeRefreshController = null;
let fetchCancelledByUser = false;

function paramsMatch(req) {
  return Boolean(state.location)
    && state.location.lat === req.lat
    && state.location.lon === req.lon
    && state.radius === req.radius;
}

function applyFetched(req, json) {
  // 距離計算用請求時的快照座標：paramsMatch 通過時與 state.location 相同，但不依賴呼叫端前置條件
  state.places = parsePlaces(json, { lat: req.lat, lon: req.lon });
  state.fetchedAt = Date.now();
  state.fromCache = false;
  // #54：成功抓到新資料——清除「資料可能非最新」提示（stale-while-revalidate 完成）
  state.staleNotice = false;
  placesMeta = { lat: req.lat, lon: req.lon, radius: req.radius };
}

/* #54：抓取失敗時的使用者訊息——把底層錯誤（裸狀態碼如 "HTTP 504"、
 * "Failed to fetch"、remark 文字等）映射為白話提示。所有 Overpass 抓取
 * 失敗（限流、過載、逾時、離線）對使用者而言都是同一件事：資料來源
 * 暫時不能用、稍後再試——狀態列保留「重試」按鈕供使用者自行重試。
 * err 參數保留給未來依 err.status 細分（如 429 另報「尖峰限流」）。 */
const OVERPASS_UNAVAILABLE_MESSAGE = '地圖資料來源（Overpass）暫時無法使用，請稍後再試';
function describeFetchError(err) {
  return OVERPASS_UNAVAILABLE_MESSAGE;
}

async function refreshPlaces() {
  if (state.loading) {
    // #11：抓取進行中——排隊而非丟棄；目前回合結束後以最新 params 再抓
    refreshPending = true;
    return;
  }
  if (!state.location) {
    // 尚未設定位置：不抓取任何資料，顯示設定提示
    state.places = [];
    state.error = null;
    state.staleNotice = false; // #54：無位置即無清單，提示一併清除
    renderAll();
    return;
  }
  state.loading = true;
  state.error = null;
  // #54：此處不清除 staleNotice——取消（#29）時提示應隨舊清單保留；
  // 清除點只有兩處：applyFetched（重抓成功）與無位置分支（清單已清空）
  state.winnerId = '';
  // #29：新回合開始——重置取消旗標、建立本回合的外部 AbortController
  // （取消按鈕 abort 它即可中斷在飛請求；signal 透傳給 fetchOverpassWithRetry）
  fetchCancelledByUser = false;
  activeRefreshController = new AbortController();
  hideResult();
  renderAll();

  do {
    refreshPending = false;
    // #29：每輪頂端檢查取消——覆蓋所有 continue 路徑（params 不符／spin 延後）
    // 與「回合期間被排隊新刷新」的情況；取消後不展開新回合、不自動補抓
    if (fetchCancelledByUser) break;
    // #11：本輪 params 快照；套用前比對——state 已變就跳過本輪
    const req = { lat: state.location.lat, lon: state.location.lon, radius: state.radius };
    try {
      const json = await fetchOverpassWithRetry(buildOverpassQuery(req.radius, req.lat, req.lon), activeRefreshController.signal);
      // #29：抓取結果返回前被取消（abort 已觸發、本輪 promise 恰好先 resolve）
      // ——不套用結果，保留舊清單；防禦性檢查，正常時序下取消會使 fetch 拒絕
      if (fetchCancelledByUser) break;
      if (!paramsMatch(req)) continue; // state 已變：不套用，迴圈以最新 params 再抓
      if (state.spinning) {
        // #9：spin 期間完成的抓取——延後套用，維持轉盤幾何穩定到 spin 結束
        spinDeferredApply = { json: json, req: req };
        continue;
      }
      applyFetched(req, json);
    } catch (err) {
      // #29：使用者取消不是錯誤——跳過 state.error 寫入（舊清單保留、不顯示錯誤）
      // #11：state 已變則不寫 error（下一輪會重抓）
      if (!fetchCancelledByUser && paramsMatch(req)) {
        // #54：優雅降級（stale-while-revalidate）——仍有清單可顯示時
        // （init 還原的過期快取、或本工作階段先前成功抓取的資料），
        // 不寫硬錯誤，改設 staleNotice 由 renderStatus 顯示非阻斷提示
        // （清單、轉盤、搜尋全部維持可用）；完全沒有清單時
        // （無快取且首次抓取失敗）才寫入白話錯誤訊息（describeFetchError）
        if (state.places.length > 0) {
          state.staleNotice = true;
        } else {
          state.error = describeFetchError(err);
        }
      }
    }
  } while (refreshPending);

  // #29：回合結束——清理取消狀態（按鈕可見性由下方 renderAll→renderStatus 切換）
  fetchCancelledByUser = false;
  activeRefreshController = null;
  state.loading = false;
  renderAll();
  saveState();
}

/* #29：取消在飛抓取——按鈕僅在 state.loading 時可見（renderStatus 切換 hidden），
 * 此處的守衛是雙重保險。順序：設旗標→abort 在飛請求→清 #11 排隊→清 #9 延後結果。
 * abort 後 fetchOverpassWithRetry 立即重新丟出（不重試、不換端點、不睡眠），
 * refreshPlaces 的 catch 因旗標跳過 state.error 寫入、do/while 由頂端檢查結束，
 * 尾端回到 idle：state.places 未動（舊清單與快取保留）、saveState 寫回同資料。 */
function cancelFetch() {
  if (!state.loading) return;
  fetchCancelledByUser = true;
  if (activeRefreshController) activeRefreshController.abort();
  refreshPending = false;    // #11：取消後不再自動補抓排隊回合
  spinDeferredApply = null;  // #9：防禦性清理——丟棄 spin 期間延後套用的結果
}

/* --------------------------------------------------------------------------
 * 過濾與渲染
 * ------------------------------------------------------------------------ */
function findWinnerIdx(list) {
  // #9：依 id 在當前清單中找 winner 的索引；找不到回傳 -1（不高亮）
  if (!state.winnerId) return -1;
  return list.findIndex((p) => p.id === state.winnerId);
}

function filteredPlaces() {
  // #3：隱藏確定公休的店家；營業時間未知的保留（清單會標記）
  let list = state.places.filter((p) => p.openStatus !== 'closed');
  const cat = CONFIG.CATEGORIES[state.category] || CONFIG.CATEGORIES.all;
  if (cat.amenities) list = list.filter((p) => cat.amenities.indexOf(p.amenity) !== -1);
  return list;
}

/**
 * #13：重算開店狀態。openStatus 是抓取時間點的快照——頁面跨過打烊邊界
 * （例如 21:00 開啟、23:00 仍在用）時，已打烊的店仍會通過過濾、被轉盤選中。
 * 本函式以「現在」重新評估所有店家的 opening_hours（evaluateOpeningHours 為
 * 純函式，零網路請求），有任何改變才 renderAll()；狀態無變時不做任何事，
 * 避免多餘重繪。spin 期間（state.spinning）完全 no-op：若在轉盤動畫中翻轉
 * 狀態，中選店家可能被濾出清單而失去高亮、結果卡與清單不一致——等 spin
 * 結束後，下個 60 秒 tick 自然補上。
 */
function recomputeOpenStatus() {
  if (state.spinning) return; // spin 期間禁止任何異動與渲染
  const now = new Date(); // 一輪只取一次時間，確保所有店家基準一致
  let changed = false;
  for (const p of state.places) {
    const s = evaluateOpeningHours(p.openingHours, now);
    if (s !== p.openStatus) {
      p.openStatus = s;
      changed = true;
    }
  }
  if (!changed) return; // 無變化：不渲染，避免多餘重繪
  renderAll();
}

/* --------------------------------------------------------------------------
 * 地圖示意區塊（#5）
 *
 * 隱私立場：Leaflet 本機 vendored（lib/leaflet/，BSD-2）；OSM tiles 只在使用者
 * 手動展開地圖時才載入——收合態預設、每次載入不記憶展開狀態，不主動打任何
 * 地圖網路請求。marker／範圍圈／使用者位置點全部用 CSS class＋var(--*) token
 * 上色（不讀計算後樣式），深色模式自動跟隨；tiles 維持淺色。
 * ------------------------------------------------------------------------ */

// L.Map 實例存模組級變數——不得進 state（saveState 會序列化、L.Map 有循環引用）
let map = null;
let mapRangeCircle = null;   // 搜尋範圍圈
let mapUserDot = null;       // 使用者位置點
let mapMarkers = [];         // 店家 marker（與 filteredPlaces() 同索引）
let mapPendingFit = false;   // 下次展開時 fitBounds 到範圍圈
let mapLastCenter = null;    // 視圖目前追蹤的位置（"lat,lon"）；位置變更時重新 fitBounds

/** 半徑的中文標籤（與半徑 chip 文字一致） */
function formatRadiusLabel(meters) {
  return meters < 1000 ? meters + ' 公尺' : (meters / 1000) + ' 公里';
}

/** popup 內容：用 DOM 節點建立（店名來自 OSM，防注入），不用 HTML 字串拼接 */
function buildMapPopup(place) {
  const wrap = document.createElement('div');
  wrap.className = 'map-popup';

  const name = document.createElement('p');
  name.className = 'map-popup-name';
  name.textContent = place.name;
  wrap.appendChild(name);

  const status = document.createElement('p');
  status.className = 'map-popup-status';
  status.textContent = place.openStatus === 'open' ? '🟢 營業中' : '❓ 營業時間未知';
  wrap.appendChild(status);

  const dist = document.createElement('p');
  dist.className = 'map-popup-dist';
  dist.textContent = '📍 ' + formatDistance(place.distance);
  wrap.appendChild(dist);

  const nav = document.createElement('a');
  nav.className = 'map-popup-nav';
  nav.href = googleMapsNavUrl(place);
  nav.target = '_blank';
  nav.rel = 'noopener noreferrer';
  nav.innerHTML = NAV_ICON_SVG + '<span>導航前往</span>';
  wrap.appendChild(nav);

  return wrap;
}

/** 建立地圖實例＋tile 層（只在使用者首次展開時呼叫一次） */
function initMap() {
  if (map || typeof L === 'undefined') return;
  map = L.map($('#map-area'), { zoomControl: true, scrollWheelZoom: false });
  // 先給初始視圖讓地圖進入 loaded 狀態——否則範圍圈的 getBounds() 無法投影，
  // 後續 fitBounds 會拋錯（層已加入但地圖未完成初始化）
  if (state.location) map.setView([state.location.lat, state.location.lon], 13);
  const tileLayer = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '© OpenStreetMap contributors',
  });
  // #16：tile 載入失敗提示——任一 tile 失敗即顯示，任一成功載入自動隱藏（恢復）；
  // 提示元素在 #map-area 內部，收合時隨容器一併隱藏
  const tileErrEl = $('#map-tile-error');
  tileLayer.on('tileerror', () => { if (tileErrEl) tileErrEl.hidden = false; });
  tileLayer.on('tileload', () => { if (tileErrEl) tileErrEl.hidden = true; });
  tileLayer.addTo(map);
  updateMapLayers();
}

/** 更新地圖圖層：範圍圈、使用者位置點、店家 marker（來源＝filteredPlaces()） */
function updateMapLayers() {
  if (!map || !state.location) return;
  const loc = state.location;

  // 位置變更（例如使用者重新查詢地址）：視圖沒跟著新位置會看到舊區域——
  // 偵測到中心改變就標記 fitBounds，讓範圍圈與 marker 回到視圖內
  const centerKey = loc.lat + ',' + loc.lon;
  if (mapLastCenter !== null && mapLastCenter !== centerKey) mapPendingFit = true;
  mapLastCenter = centerKey;

  if (!mapRangeCircle) {
    mapRangeCircle = L.circle([loc.lat, loc.lon], {
      radius: state.radius,
      className: 'map-range-circle',
      dashArray: '7 5',
    }).addTo(map);
    mapUserDot = L.circleMarker([loc.lat, loc.lon], {
      radius: 7,
      className: 'map-user-dot',
    }).addTo(map);
  } else {
    mapRangeCircle.setLatLng([loc.lat, loc.lon]).setRadius(state.radius);
    mapUserDot.setLatLng([loc.lat, loc.lon]);
  }

  // 重建前先關掉舊 popup——否則被濾掉的店家會留下幽靈 popup
  map.closePopup();
  // marker 層先 clear 再重建；編號＝索引+1；winner 加金色光環
  mapMarkers.forEach((m) => map.removeLayer(m));
  mapMarkers = [];
  const mapList = filteredPlaces();
  const mapWinIdx = findWinnerIdx(mapList);
  mapList.forEach((p, i) => {
    const isWinner = i === mapWinIdx;
    const size = isWinner ? 30 : 24;
    const icon = L.divIcon({
      className: '',
      html: '<span class="map-marker' + (isWinner ? ' winner' : '') + '">' + (i + 1) + '</span>',
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2],
      popupAnchor: [0, -size / 2 - 2],
    });
    const marker = L.marker([p.lat, p.lon], { icon, title: p.name, alt: p.name })
      .addTo(map)
      .bindPopup(buildMapPopup(p));
    mapMarkers.push(marker);
  });

  if (mapPendingFit) {
    mapPendingFit = false;
    map.fitBounds(mapRangeCircle.getBounds(), { padding: [24, 24] });
  }
}

/** 收合／展開地圖：首次展開才 initMap()（lazy-load tiles）；其後展開只 invalidateSize */
function toggleMap() {
  const btn = $('#map-toggle');
  const willExpand = btn.getAttribute('aria-expanded') !== 'true';
  btn.setAttribute('aria-expanded', String(willExpand));
  btn.textContent = willExpand ? '▲ 收合地圖' : '🗺️ 顯示地圖';
  $('#map-area').hidden = !willExpand;
  $('#map-foot').hidden = !willExpand;
  if (willExpand) {
    if (!map) {
      mapPendingFit = true;
      initMap();
    } else {
      map.invalidateSize();
    }
  }
  renderMap();
}

/** 清單列點擊 → 定位到地圖：未展開先展開，再 panTo＋開 popup */
function focusPlaceOnMap(place) {
  if (!state.location || !place) return;
  const btn = $('#map-toggle');
  if (btn.getAttribute('aria-expanded') !== 'true') toggleMap();
  if (!map) return;
  const idx = filteredPlaces().indexOf(place);
  const marker = mapMarkers[idx];
  if (marker) {
    map.panTo(marker.getLatLng());
    marker.openPopup();
  }
}

/** renderAll() 末尾呼叫：控制 map-block 可見性、hint 文字、地圖圖層更新 */
function renderMap() {
  const block = $('#map-block');
  if (!block) return;
  if (!state.location) {
    // 未設定位置：整塊隱藏（privacy：不顯示地圖入口、不載任何 tiles）
    block.hidden = true;
    return;
  }
  block.hidden = false;
  const visible = !$('#map-area').hidden;
  const n = filteredPlaces().length;
  const label = formatRadiusLabel(state.radius);
  $('#map-hint').textContent = visible
    ? n + ' 家・範圍 ' + label
    : '看 ' + label + ' 內 ' + n + ' 家店的分佈';
  if (!map || !visible) return;
  updateMapLayers();
}

function renderAll() {
  renderList();
  renderWheel();
  renderStatus();
  updateSpinButtons();
  renderMap();
}

/* #25：amenity → 徽章文字（清單列 meta 與結果卡種類徽章共用）。
 * AMENITY_LABELS 是純物件，直接以 '__proto__'／'constructor' 等鍵
 * 索引會取到 Object.prototype 的成員（truthy），徽章因此顯示
 * [object Object] 或函式原始碼。改用 Object.prototype.hasOwnProperty.call
 * 只認物件自身的鍵——與 normalizeSavedState 對 CATEGORIES 的驗證寫法一致
 * （Object.hasOwn 亦可，但本檔既有風格如此）。
 * fallback 行為：非自身鍵時沿用原鏈——非空字串顯示原值（與未對映的
 * 合法 amenity 相同），空字串／缺少／非字串（含異常物件）顯示『店家』；
 * '__proto__' 等原型鍵因此只顯示自身文字、不再拖出原型物件。 */
function amenityLabel(amenity) {
  if (typeof amenity === 'string' && amenity !== ''
    && Object.prototype.hasOwnProperty.call(CONFIG.AMENITY_LABELS, amenity)) {
    return CONFIG.AMENITY_LABELS[amenity];
  }
  return (typeof amenity === 'string' && amenity !== '') ? amenity : '店家';
}

function renderList() {
  const ul = $('#place-list');
  const places = filteredPlaces();
  $('#place-count').textContent = String(places.length);
  ul.textContent = '';

  if (state.loading && places.length === 0) {
    const li = document.createElement('li');
    li.className = 'list-empty';
    li.textContent = '正在載入附近的美食…';
    ul.appendChild(li);
    return;
  }

  if (places.length === 0) {
    const li = document.createElement('li');
    li.className = 'list-empty';
    if (!state.location) {
      li.textContent = '尚未設定位置 — 請使用目前位置或輸入地址';
    } else if (state.error) {
      li.textContent = '尚未取得資料，請重試。';
    } else if (state.places.length > 0 && places.length === 0) {
      // 僅當「全部」店家都打烊時才說都打烊；若還有開放店家但被分類濾掉，給另一種訊息
      const closedHidden = state.places.filter((p) => p.openStatus === 'closed').length;
      li.textContent = closedHidden === state.places.length
        ? '附近的店家現在都打烊了（已隱藏 ' + closedHidden + ' 家）——稍後再試，或加大搜尋範圍／切換種類。'
        : '目前沒有符合條件的店家 — 試試加大搜尋範圍或切換種類。';
    } else {
      li.textContent = '這個條件附近沒有找到店家，試試加大搜尋範圍或切換種類。';
    }
    ul.appendChild(li);
    return;
  }

  const listWinIdx = findWinnerIdx(places);
  places.forEach((p, i) => {
    const li = document.createElement('li');
    li.className = 'place-item' + (i === listWinIdx ? ' winner' : '');
    // #18：清單列是可點擊的按鈕（點擊→定位到地圖，#5）——補上 role 與 tabindex
    // 讓鍵盤可聚焦；Enter／Space 由 bindEvents 的事件委派處理（清單重繪後仍有效）。
    // 列內另有導航連結（.place-nav）與 #43「在 OSM 修正」連結（.place-osm），
    // 保持原本可聚焦元素不變；點擊／按鍵委派會排除這兩者。
    li.setAttribute('role', 'button');
    li.tabIndex = 0;
    li.dataset.placeId = p.id;

    // 營業狀態指示（#3）：🟢＝營業中；❓＝營業時間未知（無資料、保留顯示）
    const status = document.createElement('span');
    const isOpen = p.openStatus === 'open';
    status.className = 'place-status';
    status.setAttribute('role', 'img');
    if (isOpen) {
      status.setAttribute('aria-label', '營業中');
      status.title = '營業中';
      status.textContent = '🟢';
    } else {
      status.setAttribute('aria-label', '營業時間未知');
      status.title = '營業時間未知（這家店沒有營業時間資料，先保留顯示）';
      status.textContent = '❓';
    }

    const name = document.createElement('span');
    name.className = 'place-name';
    name.textContent = p.name;

    const meta = document.createElement('span');
    meta.className = 'place-meta';
    const label = amenityLabel(p.amenity);
    meta.textContent = label + '・' + formatDistance(p.distance);

    const nav = document.createElement('a');
    nav.className = 'place-nav';
    nav.href = googleMapsNavUrl(p);
    nav.target = '_blank';
    nav.rel = 'noopener noreferrer';
    nav.title = '在 Google 地圖導航';
    nav.setAttribute('aria-label', '導航至 ' + p.name);
    nav.innerHTML = NAV_ICON_SVG;

    // #43：「在 OSM 修正」圖示連結——href 由 place.id 組合（純 client 端、零
    // Overpass 依賴；用 id 不用座標，隱私）。熱區 ≥44×44 沿用 .place-nav 的
    // ::after 模式（#7 教訓）；與 .place-nav 之間加 margin 避免兩塊熱區重疊。
    const osm = document.createElement('a');
    osm.className = 'place-osm';
    osm.href = osmEditUrl(p);
    osm.target = '_blank';
    osm.rel = 'noopener noreferrer';
    osm.title = '在 OSM 修正「' + p.name + '」的資料';
    osm.setAttribute('aria-label', '在 OSM 修正 ' + p.name);
    osm.innerHTML = OSM_EDIT_ICON_SVG;

    // #43：動作按鈕群組——鉛筆（OSM 修正）與紙飛機（導航）包進 .place-actions：
    // 狹窄視窗（760–959px 兩欄排版）與徽章列換行時，兩顆按鈕整組一起掉到第二列，
    // 避免被拆散成兩行各一顆。
    const actions = document.createElement('div');
    actions.className = 'place-actions';
    actions.appendChild(osm);
    actions.appendChild(nav);

    li.appendChild(status);
    li.appendChild(name);
    li.appendChild(meta);
    // #43：舊資料徽章——OSM 元素最後編輯距今 ≥3 年（CONFIG.STALE_DATA_YEARS）時
    // 顯示固定文案「資料較舊，建議確認」；只提示資料可能過時，不暗示歇業。
    if (isDataStale(p)) {
      const stale = document.createElement('span');
      stale.className = 'place-stale';
      stale.textContent = '資料較舊，建議確認';
      stale.title = '這家店的 OSM 資料已超過 ' + CONFIG.STALE_DATA_YEARS + ' 年未編輯，實際狀況可能有變，建議確認';
      li.appendChild(stale);
    }
    li.appendChild(actions);
    // 點擊清單列 → 定位到地圖（#5）；點列內導航／OSM 修正連結不觸發
    li.addEventListener('click', (e) => {
      if (e.target.closest('.place-nav, .place-osm')) return;
      focusPlaceOnMap(p);
    });
    ul.appendChild(li);
  });
}

function renderStatus() {
  const el = $('#status');
  el.textContent = '';
  el.classList.toggle('error', Boolean(state.error) && !state.loading);
  // #54：降級提示樣式（琥珀色）——抓取失敗但仍有清單可顯示時，
  // 狀態列從「硬錯誤」轉為「非阻斷提示」，清單與轉盤維持可用；
  // 條件與下方 staleNotice 分支一致（staleNotice 僅在 places 非空時寫入，
  // 此處再守一次，防禦不變量被破壞的情況）
  el.classList.toggle('stale', Boolean(state.staleNotice) && !state.loading && state.places.length > 0);

  // #29：取消按鈕可見性＝state.loading 的純函數——在函式開頭統一切換，
  // 覆蓋下方所有分支（尚未設定位置／載入中／錯誤／一般狀態列），
  // 取消回到 idle 或載入完成時自動隱藏；hidden 屬性由 CSS UA 樣式生效
  const cancelBtn = $('#cancel-fetch-btn');
  if (cancelBtn) cancelBtn.hidden = !state.loading;

  if (!state.location) {
    const text = document.createElement('span');
    text.textContent = '尚未設定位置 — 請使用目前位置或輸入地址';
    el.appendChild(text);
    return;
  }

  if (state.loading) {
    const spinner = document.createElement('span');
    spinner.className = 'spinner';
    const text = document.createElement('span');
    text.textContent = '正在附近搜尋美食…';
    el.appendChild(spinner);
    el.appendChild(text);
    return;
  }

  if (state.error) {
    // #54：state.error 已是白話訊息（describeFetchError），不再包「無法取得
    // 資料（…）」外殼——避免「無法取得資料（地圖資料來源（Overpass）暫時
    // 無法使用，請稍後再試）」的巢狀括號贅語；重試按鈕保留
    const text = document.createElement('span');
    text.textContent = '😢 ' + state.error;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'btn-retry';
    retry.textContent = '重試';
    retry.addEventListener('click', refreshPlaces);
    el.appendChild(text);
    el.appendChild(retry);
    return;
  }

  // #54：優雅降級提示（stale-while-revalidate）——抓取失敗但仍有清單
  // （過期快取或本工作階段先前成功抓取的資料）：顯示非阻斷提示＋重試按鈕，
  // 清單、轉盤、搜尋全部維持可用，不再以硬錯誤＋空清單收場
  if (state.staleNotice && !state.loading && state.places.length > 0) {
    const text = document.createElement('span');
    text.textContent = '⚠️ 資料可能非最新（Overpass 暫時無法使用）';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'btn-retry';
    retry.textContent = '重試';
    retry.addEventListener('click', refreshPlaces);
    el.appendChild(text);
    el.appendChild(retry);
    return;
  }

  const places = filteredPlaces();
  const closedHidden = state.places.filter((p) => p.openStatus === 'closed').length;
  const text = document.createElement('span');
  const prefix = state.fromCache ? '（快取資料，更新中…）找到 ' : '找到 ';
  text.textContent = prefix + places.length + ' 家' +
    (state.category === 'all' ? '' : '（' + CONFIG.CATEGORIES[state.category].label + '）') +
    (closedHidden > 0 ? '・已隱藏 ' + closedHidden + ' 家打烊中' : '') +
    (state.fetchedAt ? '・更新於 ' + formatTime(state.fetchedAt) : '');
  el.appendChild(text);
}

function updateSpinButtons() {
  const enough = filteredPlaces().length >= 2;
  $('#spin-btn').disabled = state.loading || state.spinning || !enough;
  $('#respin-btn').hidden = state.spinning || state.winnerId === '' || !enough;
  $('#few-hint').hidden = enough || state.loading || !state.location;
}

/* #9：spin 期間鎖定／解鎖會影響清單的控制項（分類 chips、半徑按鈕、定位、地址表單）
 * #24：一併鎖定「清除位置與快取」按鈕——spin 期間點清除會 removeItem＋reload，
 * 捨棄進行中的轉盤狀態 */
function updateSpinLock() {
  const lock = state.spinning;
  document.querySelectorAll('#radius-row button').forEach((btn) => { btn.disabled = lock; });
  document.querySelectorAll('#category-row button').forEach((btn) => { btn.disabled = lock; });
  const geoBtn = $('#geo-btn');
  if (geoBtn) geoBtn.disabled = lock;
  const addrInput = $('#addr-input');
  if (addrInput) addrInput.disabled = lock;
  const addrBtn = document.querySelector('#addr-form button[type="submit"]');
  if (addrBtn) addrBtn.disabled = lock;
  const clearBtn = $('#clear-data-btn'); // #24：納入 spin 鎖，spin 結束後還原
  if (clearBtn) clearBtn.disabled = lock;
}

/* --------------------------------------------------------------------------
 * 轉盤（Canvas）
 * ------------------------------------------------------------------------ */
function cssVar(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

/* #19：轉盤繪製快取——尺寸/DPR/主題色與店名量測。
 * 動機：spin 動畫 4.2 秒×60fps≈250 幀，原本 drawWheel() 每幀重讀
 * canvas.clientWidth 與 devicePixelRatio、呼叫 4 次 getComputedStyle（經 cssVar
 * 取主題色）、店名截斷又逐字 measureText——低階手機易掉幀。
 * 失效點＝renderWheel() 進入時（init 首渲染、主題切換、resize debounce、
 * renderAll 的資料／分類／開店狀態更新皆會經過）；drawWheel() 內部 lazy
 * 重算（快取為 null／缺項才算）。spin 的 frame()/finish() 直接呼叫
 * drawWheel()、不經 renderWheel，動畫期間快取全程有效：零
 * getComputedStyle、零尺寸重讀、零重複店名量測；主題切換/resize 後
 * 下一幀必然使用新值。 */
let wheelEnvCache = null;         // { cssSize, dpr, surface, textCol, borderCol, primary }｜null＝尚未計算或已失效
let wheelLabelCache = new Map();  // 店名截斷快取：key＝font＋\u0000＋maxLen＋\u0000＋原店名 → 截斷後標籤

/** #19：失效轉盤快取——唯一呼叫點是 renderWheel() 進入時 */
function invalidateWheelCache() {
  wheelEnvCache = null;
  wheelLabelCache.clear();
}

function drawWheel() {
  const canvas = $('#wheel');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const places = filteredPlaces();
  const winIdx = findWinnerIdx(places); // #9：中獎高亮依 id 比對

  // #19：lazy 重算——僅快取為 null（首幀或失效後）才讀尺寸/DPR 與主題色；
  // spin 期間每幀直接命中快取（零 getComputedStyle、零尺寸重讀）。
  if (!wheelEnvCache) {
    const cssSize = canvas.clientWidth || 320;
    const dpr = window.devicePixelRatio || 1;
    wheelEnvCache = {
      cssSize: cssSize,
      dpr: dpr,
      surface: cssVar('--surface', '#ffffff'),
      textCol: cssVar('--text', '#3a2a1a'),
      borderCol: cssVar('--border', '#ead9c2'),
      primary: cssVar('--primary', '#b8430c')
    };
  }
  const cssSize = wheelEnvCache.cssSize;
  const dpr = wheelEnvCache.dpr;

  // #19：僅目標尺寸改變時才重寫點陣圖——賦值 width/height 會清空 canvas
  // 點陣圖並重置繪製狀態（重新分配，低階裝置昂貴）；spin 期間尺寸
  // 不變，跳過多餘重設。下方 clearRect 照常清空，且繪製用到的狀態
  // （fillStyle/font/lineWidth/shadow 等）每幀都在使用前明確設定或包在
  // save/restore 內，像素輸出不變。
  const targetSize = Math.round(cssSize * dpr);
  if (canvas.width !== targetSize || canvas.height !== targetSize) {
    canvas.width = targetSize;
    canvas.height = targetSize;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const w = cssSize;
  const h = cssSize;
  const cx = w / 2;
  const cy = h / 2;
  const radius = Math.min(cx, cy) - 6;
  const hubRadius = Math.max(26, radius * 0.16);

  ctx.clearRect(0, 0, w, h);

  const surface = wheelEnvCache.surface;
  const textCol = wheelEnvCache.textCol;
  const borderCol = wheelEnvCache.borderCol;
  const primary = wheelEnvCache.primary;

  // 外圈
  ctx.beginPath();
  ctx.arc(cx, cy, radius + 3, 0, Math.PI * 2);
  ctx.fillStyle = borderCol;
  ctx.fill();

  if (places.length === 0) {
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fillStyle = surface;
    ctx.fill();
    ctx.fillStyle = textCol;
    ctx.font = '600 15px ' + CANVAS_FONT;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    // 僅當「全部」店家都打烊時才顯示「沒有開店的店家」；若開放店家被分類濾掉，顯示中性訊息
    const allClosed = state.places.length > 0
      && state.places.every((p) => p.openStatus === 'closed');
    const emptyText = !state.location
      ? '尚未設定位置'
      : (state.loading ? '載入中…'
        : (allClosed ? '目前沒有開店的店家'
          : (state.places.length > 0 ? '目前沒有符合條件的店家' : '目前沒有資料')));
    ctx.fillText(emptyText, cx, cy);
    return;
  }

  const seg = (Math.PI * 2) / places.length;
  const start = -Math.PI / 2; // 第一格由正上方開始

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate((state.wheelRotation * Math.PI) / 180);

  for (let i = 0; i < places.length; i++) {
    const a0 = start + i * seg;
    const a1 = a0 + seg;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.arc(0, 0, radius, a0, a1);
    ctx.closePath();
    ctx.fillStyle = WHEEL_PALETTE[i % WHEEL_PALETTE.length];
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.65)';
    ctx.lineWidth = places.length > 60 ? 0.5 : 1;
    ctx.stroke();

    // 中獎高亮
    if (i === winIdx && !state.spinning) {
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.arc(0, 0, radius, a0, a1);
      ctx.closePath();
      ctx.fillStyle = 'rgba(255,255,255,0.35)';
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2.5;
      ctx.stroke();
    }

    // 標籤：扇形夠大時沿半徑繪製店名
    if (places.length <= 60 && seg > 0.09) {
      const mid = a0 + seg / 2;
      ctx.save();
      ctx.rotate(mid);
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      const fontSize = Math.max(9, Math.min(14, radius * 0.055));
      const labelFont = '600 ' + fontSize + 'px ' + CANVAS_FONT;
      ctx.font = labelFont;
      ctx.fillStyle = '#ffffff';
      ctx.shadowColor = 'rgba(0,0,0,0.45)';
      ctx.shadowBlur = 3;
      const maxLen = radius - hubRadius - 14;
      // #19：店名截斷 memoize——key 涵蓋所有影響結果的因素：font 與 maxLen
      // （二者隨 canvas 尺寸變，尺寸改變必經 renderWheel 失效，雙重保險）
      // 與原始店名。命中時零 measureText；快取隨失效整批清空，也避免資料
      // 更新換店名後無限累積（單次 spin 至多 500 家，無需 LRU）。
      const labelKey = labelFont + '\u0000' + maxLen + '\u0000' + places[i].name;
      let label = wheelLabelCache.get(labelKey);
      if (label === undefined) {
        let t = places[i].name;
        while (t.length > 1 && ctx.measureText(t).width > maxLen) {
          t = t.slice(0, -1);
        }
        if (t !== places[i].name) t = t.slice(0, -1) + '…';
        wheelLabelCache.set(labelKey, t);
        label = t;
      }
      ctx.fillText(label, radius - 10, 0);
      ctx.restore();
    }
  }
  ctx.restore();

  // 中心圓 hub
  ctx.beginPath();
  ctx.arc(cx, cy, hubRadius, 0, Math.PI * 2);
  ctx.fillStyle = surface;
  ctx.fill();
  ctx.strokeStyle = primary;
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.font = Math.round(hubRadius * 0.95) + 'px serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('🍜', cx, cy + 1);
}

function renderWheel() {
  // #19：快取失效點——init 首渲染、主題切換、resize debounce、renderAll
  // （資料／分類／開店狀態更新）皆經此函式；失效後 drawWheel 會 lazy 重算
  // 尺寸/DPR/主題色與店名量測，確保下一幀使用新值。spin 的 frame()/finish()
  // 直接呼叫 drawWheel、不經此函式——動畫期間快取全程有效（每幀零讀取）。
  invalidateWheelCache();
  drawWheel();
}

/* --------------------------------------------------------------------------
 * 轉盤動畫與結果
 * ------------------------------------------------------------------------ */
function spinWheel() {
  const places = filteredPlaces();
  if (state.spinning || places.length < 2) return;

  state.spinning = true;
  state.winnerId = '';
  hideResult();
  updateSpinLock(); // #9：spin 期間鎖定分類／半徑／定位控制項
  updateSpinButtons();

  const n = places.length;
  const segDeg = 360 / n;
  const target = Math.floor(Math.random() * n);
  // 指針在正上方：讓第 target 格的中心轉到正上方
  const jitter = (Math.random() - 0.5) * segDeg * 0.7; // 落在格內隨機位置
  const deltaNeeded = -(target + 0.5) * segDeg + jitter;
  const current = ((state.wheelRotation % 360) + 360) % 360;
  // 目標角度需與目前角度同餘，並加上數圈完整旋轉
  let targetAngle = deltaNeeded;
  while (targetAngle < current) targetAngle += 360;
  const totalDelta = CONFIG.SPIN_FULL_TURNS * 360 + (targetAngle - current);

  const duration = prefersReducedMotion() ? 400 : CONFIG.SPIN_DURATION_MS;
  const startRot = state.wheelRotation;
  const finalRot = startRot + totalDelta;
  const t0 = performance.now();
  let done = false;

  function finish() {
    if (done) return;
    done = true;
    state.wheelRotation = finalRot;
    state.spinning = false;
    // #9：結果以 id 標記；結果卡使用 spin 開始時清單的快照（永遠顯示轉出來的結果）
    const winner = places[target];
    state.winnerId = winner.id;
    // 先顯示快照結果卡：若 deferred params 不符需補抓，refreshPlaces() 會把它收起
    showResult(winner);
    // #9：spin 期間延後套用的抓取結果——params 仍相符就套用，否則補抓一次
    if (spinDeferredApply) {
      const deferred = spinDeferredApply;
      spinDeferredApply = null;
      if (paramsMatch(deferred.req)) {
        applyFetched(deferred.req, deferred.json);
      } else {
        refreshPlaces();
      }
    }
    updateSpinLock(); // #9：spin 結束還原控制項
    drawWheel();
    renderList();
    renderMap();
    updateSpinButtons();
  }

  function easeOutCubic(t) { return 1 - Math.pow(1 - t, 3); }

  function frame(now) {
    if (done) return;
    const t = Math.min(1, (now - t0) / duration);
    state.wheelRotation = startRot + totalDelta * easeOutCubic(t);
    drawWheel();
    if (t < 1) {
      requestAnimationFrame(frame);
    } else {
      finish();
    }
  }
  requestAnimationFrame(frame);

  // 保底機制：若分頁在背景導致 requestAnimationFrame 停擺，仍確保轉盤會結束
  setTimeout(finish, duration + 2000);
}

function showResult(place) {
  const card = $('#result-card');
  $('#result-name').textContent = place.name;

  const badges = $('#result-badges');
  badges.textContent = '';

  // 營業狀態徽章（#3）
  const statusBadge = document.createElement('span');
  const isOpen = place.openStatus === 'open';
  statusBadge.className = 'badge' + (isOpen ? ' status-open' : '');
  statusBadge.textContent = isOpen ? '🟢 營業中' : '⚪ 營業時間未知';
  badges.appendChild(statusBadge);

  const typeLabel = amenityLabel(place.amenity);
  const typeBadge = document.createElement('span');
  typeBadge.className = 'badge type';
  typeBadge.textContent = '🍽️ ' + typeLabel;
  badges.appendChild(typeBadge);

  if (place.cuisine) {
    const cuisineBadge = document.createElement('span');
    cuisineBadge.className = 'badge';
    cuisineBadge.textContent = '料理：' + place.cuisine.replace(/;/g, '、');
    badges.appendChild(cuisineBadge);
  }

  const distBadge = document.createElement('span');
  distBadge.className = 'badge';
  distBadge.textContent = '📍 ' + formatDistance(place.distance);
  badges.appendChild(distBadge);

  // #43：舊資料徽章——OSM 元素最後編輯距今 ≥3 年（CONFIG.STALE_DATA_YEARS）時
  // 顯示固定文案「資料較舊，建議確認」；只提示資料可能過時，不暗示歇業。
  // 與清單列共用 isDataStale 判斷，文案一致。
  if (isDataStale(place)) {
    const staleBadge = document.createElement('span');
    staleBadge.className = 'badge stale';
    staleBadge.textContent = '資料較舊，建議確認';
    staleBadge.title = '這家店的 OSM 資料已超過 ' + CONFIG.STALE_DATA_YEARS + ' 年未編輯，實際狀況可能有變，建議確認';
    badges.appendChild(staleBadge);
  }

  // 導航連結（#4）：錨點為 HTML 靜態元素；圖示與文字已於 init 由
  // NAV_ICON_SVG 注入（#20 單一來源），此處只更新目標與無障礙標籤
  const navLink = $('#result-nav');
  navLink.href = googleMapsNavUrl(place);
  navLink.setAttribute('aria-label', '在 Google 地圖導航至 ' + place.name);

  // #43：「在 OSM 修正」連結（純 client 端、零 Overpass 依賴；用 id 不用座標）。
  // 錨點為 index.html 的靜態元素 #result-osm（圖示＋文字已於 init 注入），
  // 此處只更新目標與無障礙標籤。
  const osmLink = $('#result-osm');
  osmLink.href = osmEditUrl(place);
  osmLink.setAttribute('aria-label', '在 OSM 修正 ' + place.name + ' 的資料');

  card.hidden = false;
}

function hideResult() {
  $('#result-card').hidden = true;
}

/* --------------------------------------------------------------------------
 * 位置變更
 * ------------------------------------------------------------------------ */
function setLocation(loc) {
  state.location = { lat: loc.lat, lon: loc.lon, label: loc.label || '' };
  state.winnerId = '';
  hideResult();
  saveState();
  renderLocationLabel();
  refreshPlaces();
}

function renderLocationLabel() {
  const loc = state.location;
  if (!loc) {
    $('#loc-label').textContent = '尚未設定位置 — 請使用目前位置或輸入地址';
    return;
  }
  const coord = loc.lat.toFixed(4) + ', ' + loc.lon.toFixed(4);
  $('#loc-label').textContent = '📍 ' + (loc.label || '自訂位置') + '（' + coord + '）';
}

/* --------------------------------------------------------------------------
 * 事件綁定
 * ------------------------------------------------------------------------ */
function bindEvents() {
  // 半徑切換：重新抓取，保留目前分類
  $('#radius-row').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-radius]');
    if (!btn) return;
    const radius = parseInt(btn.dataset.radius, 10);
    if (isNaN(radius) || radius === state.radius) return;
    state.radius = radius;
    state.winnerId = '';
    hideResult();
    saveState();
    renderChips();
    refreshPlaces();
  });

  // 分類切換：純前端過濾，不重新抓取
  $('#category-row').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-category]');
    if (!btn) return;
    const cat = btn.dataset.category;
    if (!CONFIG.CATEGORIES[cat] || cat === state.category) return;
    state.category = cat;
    state.categoryTouched = true;
    state.winnerId = '';
    hideResult();
    saveState();
    renderChips();
    renderAll();
  });

  // 使用目前位置
  $('#geo-btn').addEventListener('click', () => {
    if (!('geolocation' in navigator)) {
      showToast('此瀏覽器不支援定位功能');
      return;
    }
    const btn = $('#geo-btn');
    btn.disabled = true;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        btn.disabled = state.spinning; // spin 期間維持鎖定，updateSpinLock 會在 spin 結束時還原
        if (state.spinning) {
          showToast('轉盤計算中，請稍後再切換位置');
          return;
        }
        setLocation({
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          label: '目前位置',
        });
        showToast('已改用目前位置');
      },
      (err) => {
        btn.disabled = state.spinning; // spin 期間維持鎖定，updateSpinLock 會在 spin 結束時還原
        const messages = {
          1: '未取得定位權限，請在瀏覽器設定中允許',
          2: '無法取得位置，請確認定位服務已開啟',
          3: '定位請求逾時，請再試一次',
        };
        showToast(messages[err.code] || '定位失敗，請再試一次');
      },
      { enableHighAccuracy: false, timeout: 15000, maximumAge: 60000 }
    );
  });

  // 地址查詢（Nominatim）
  $('#addr-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type="submit"]');
    // #20：顯式重入守衛——查詢進行中（按鈕已停用）時忽略本次提交，
    // 防止 Enter 隱含提交或 form.requestSubmit() 等路徑繞過停用狀態、
    // 重複發送 Nominatim 請求（實測 requestSubmit() 確實會繞過）。
    if (btn.disabled) return;
    const input = $('#addr-input');
    const address = input.value.trim();
    if (!address) {
      showToast('請輸入地址');
      return;
    }
    btn.disabled = true;
    btn.textContent = '查詢中…';
    try {
      const result = await geocodeAddress(address);
      if (state.spinning) {
        showToast('轉盤計算中，請稍後再查詢地址');
        return;
      }
      if (!result || isNaN(result.lat) || isNaN(result.lon)) {
        showToast('找不到這個地址，換個寫法試試');
        return;
      }
      setLocation({ lat: result.lat, lon: result.lon, label: address });
      showToast('已移至：' + address);
      input.value = '';
    } catch (err) {
      showToast('地址查詢失敗，請再試一次');
    } finally {
      btn.disabled = state.spinning; // spin 期間維持鎖定，updateSpinLock 會在 spin 結束時還原
      btn.textContent = '🔍 查詢';
    }
  });

  // 轉盤
  $('#spin-btn').addEventListener('click', spinWheel);
  $('#respin-btn').addEventListener('click', spinWheel);

  // #29：取消在飛抓取——僅 state.loading 時作用（函式內守衛＋按鈕平時 hidden）
  $('#cancel-fetch-btn').addEventListener('click', cancelFetch);

  // 地圖收合／展開（#5）：lazy-load——首次展開才建立地圖實例與載入 tiles
  $('#map-toggle').addEventListener('click', toggleMap);

  // #18：清單列鍵盤操作（事件委派）——清單隨抓取重繪，容器層監聽器永久有效，
  // 重繪後鍵盤操作仍然成立。Enter／Space 觸發與點擊相同動作（定位到地圖，#5）；
  // Space 須 preventDefault 阻擋頁面滾動（標準按鈕行為）。按鍵來源若是列內
  // 導航連結（.place-nav）或 #43「在 OSM 修正」連結（.place-osm）則不攔截，
  // 交給連結原生行為處理。
  $('#place-list').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const li = e.target.closest('.place-item');
    if (!li) return;
    if (e.target.closest('.place-nav, .place-osm')) return;
    e.preventDefault();
    const place = state.places.find((p) => p.id === li.dataset.placeId);
    if (place) focusPlaceOnMap(place);
  });

  // 深色模式切換
  $('#theme-btn').addEventListener('click', () => {
    state.theme = isDarkTheme() ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', state.theme);
    updateThemeButton();
    saveState();
    renderWheel();
  });

  // #17：清除位置與快取——共用／轉贈裝置時的隱私出口。
  // 確認後移除整個儲存鍵並重新載入頁面：reload 後回到「尚未設定位置」的
  // 初始態，init 結尾的抓取門檻（state.location 存在才抓）保證不會自動
  // 發出任何網路請求；取消則立即返回、零副作用。點擊本身零網路請求。
  $('#clear-data-btn').addEventListener('click', () => {
    if (!window.confirm('清除儲存的位置與快取資料？頁面將重新載入。')) return;
    // #24：移除鍵並重載前先設抑制旗標——reload 只排隊導航，在途非同步
    // 回呼可能在 unload 前把儲存寫回、造成資料復活（詳見旗標宣告處）
    storageWriteSuppressed = true;
    try {
      localStorage.removeItem(CONFIG.STORAGE_KEY);
    } catch (e) { /* 儲存不可用時本來就沒存任何東西，直接重載即可 */ }
    location.reload();
  });

  // 視窗大小變更時重繪轉盤
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(renderWheel, 150);
  });
}

function renderChips() {
  document.querySelectorAll('#radius-row button').forEach((btn) => {
    const active = parseInt(btn.dataset.radius, 10) === state.radius;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  document.querySelectorAll('#category-row button').forEach((btn) => {
    const active = btn.dataset.category === state.category;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
}

function isDarkTheme() {
  const attr = document.documentElement.getAttribute('data-theme');
  if (attr) return attr === 'dark';
  return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
}

function updateThemeButton() {
  const dark = isDarkTheme();
  const btn = $('#theme-btn');
  btn.textContent = dark ? '☀️ 淺色' : '🌙 深色';
  btn.setAttribute('aria-pressed', String(dark));
}

/* --------------------------------------------------------------------------
 * 初始化
 * ------------------------------------------------------------------------ */
function init() {
  const saved = loadState();

  if (saved) {
    if (saved.location && typeof saved.location.lat === 'number' && typeof saved.location.lon === 'number') {
      state.location = {
        lat: saved.location.lat,
        lon: saved.location.lon,
        label: saved.location.label || '',
      };
    }
    if (CONFIG.RADII.indexOf(saved.radius) !== -1) state.radius = saved.radius;
    if (CONFIG.CATEGORIES[saved.category]) state.category = saved.category;
    state.categoryTouched = Boolean(saved.categoryTouched);
    if (saved.theme === 'light' || saved.theme === 'dark') {
      state.theme = saved.theme;
      document.documentElement.setAttribute('data-theme', saved.theme);
    }
    // #12/#54：stale-while-revalidate——已設定位置、且快取的 placesMeta 與
    // 目前位置／半徑相符就還原顯示快取清單；#54 拿掉 CACHE_TTL_MS 的新鮮度
    // 門檻（過期快取也先還原），init 結尾的 refreshPlaces() 一律於背景重抓：
    // 成功即換上新資料，失敗則保留舊清單、由 renderStatus 顯示「資料可能
    // 非最新」非阻斷提示（不再以硬錯誤＋空清單收場）。placesMeta 不符
    // （位置／半徑已變）時仍不還原——把別處的清單當「附近」顯示會誤導；
    // location／radius／category／theme 照常還原。
    const cacheMeta = saved.placesMeta;
    const metaMatches = Boolean(cacheMeta)
      && Boolean(state.location)
      && cacheMeta.lat === state.location.lat
      && cacheMeta.lon === state.location.lon
      && cacheMeta.radius === state.radius;
    if (state.location && metaMatches && Array.isArray(saved.places) && saved.places.length > 0) {
      // #7-3：驗證快取座標為有限數字；並依「現在」重算營業狀態
      // （快取可能過期——例如儲存時是公休、現在已開店）
      const now = new Date();
      const valid = saved.places
        .filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon))
        .map((p) => {
          p.openingHours = typeof p.openingHours === 'string' ? p.openingHours : '';
          p.openStatus = evaluateOpeningHours(p.openingHours, now);
          return p;
        });
      if (valid.length > 0) {
        // 先顯示快取結果，再於背景靜默更新（init 結尾的 refreshPlaces()）
        state.places = valid;
        state.fetchedAt = saved.fetchedAt;
        state.fromCache = true;
        placesMeta = { lat: cacheMeta.lat, lon: cacheMeta.lon, radius: cacheMeta.radius };
      }
    }
  }

  // 未手動選過分類時，依當地時間套用智慧預設（手動選擇永遠優先）
  if (!state.categoryTouched) {
    state.category = smartDefaultCategory();
  }

  // #20：導航圖示單一來源——將 NAV_ICON_SVG＋文字注入 #result-nav
  // （index.html 不再內嵌，消除兩份複本不同步的風險）。result-card
  // 預設 hidden，注入無 FOUC 問題；noscript 路徑卡片永不顯示，
  // 空錨點無視覺影響。
  $('#result-nav').innerHTML = NAV_ICON_SVG + '<span>導航前往</span>';
  // #43：「在 OSM 修正」圖示單一來源——同一個原則注入 #result-osm。
  $('#result-osm').innerHTML = OSM_EDIT_ICON_SVG + '<span>在 OSM 修正</span>';

  renderLocationLabel();
  renderChips();
  updateThemeButton();
  bindEvents();
  // #13：快取清單還原後、首次渲染前先重算一次開店狀態，確保首屏即為
  // 現況（快取的 openStatus 快照可能已過期）；無變化時為 no-op。
  recomputeOpenStatus();
  renderAll();

  // #13：每 60 秒重算開店狀態——openStatus 是抓取時間點的快照，頁面跨過
  // 打烊時間邊界後過濾會過期（已打烊的店仍可被轉盤選中）。分頁返回前景
  // 時（visibilitychange）也重算一次，覆蓋背景分頁節流計時器的情況。
  setInterval(recomputeOpenStatus, 60000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) recomputeOpenStatus();
  });

  // 隱私：尚未設定位置時完全不抓取資料，只顯示「設定位置」提示；
  // 已設定位置（localStorage 有儲存）時才抓取最新資料。
  if (state.location) {
    refreshPlaces();
  }
}

document.addEventListener('DOMContentLoaded', init);
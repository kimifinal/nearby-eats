# 附近吃什麼 🍜

一個純靜態的「附近美食轉盤」網頁應用：從 OpenStreetMap 的 Overpass API 即時抓取使用者所在位置的餐廳、速食、咖啡廳與冰淇淋店，用轉盤隨機決定今天要吃什麼。

## 功能

- 🎡 **美食轉盤**：Canvas 繪製的圓形轉盤，最多可承載 200 家店家；轉動後減速停在隨機一家，並顯示店名、類型、料理與距離。
- 🗂️ **分類過濾**：全部／正餐／咖啡甜點（純前端過濾，切換時不重新打 API）。
- 📏 **搜尋半徑**：500／800／1200／1500 公尺，切換會重新抓取資料。
- 📍 **位置**：完全由使用者提供 — 可用「使用目前位置」（瀏覽器定位）或輸入地址（Nominatim geocoding）設定；位置存於 localStorage，下次開啟沿用。程式碼中不含任何硬編碼座標。
- 🔗 **導航**：清單每列與結果卡附紙飛機按鈕，一鍵開啟 Google 地圖導航（外部連結——僅在使用者點擊時開啟）。
- 🕐 **營業時間**：依 OSM `opening_hours` 過濾——確定打烊的店家隱藏；沒有營業時間資料的保留並標「❓ 營業時間未知」（🟢＝營業中），轉盤與清單永遠只選得到現在開著的店。
- 💾 **離線快取**：結果存於 localStorage；開啟時只要快取的位置／半徑與目前設定相符，就先行顯示上次結果（stale-while-revalidate：過期快取也顯示），並於背景靜默更新；更新成功即換上新資料，失敗則保留舊清單、在狀態列顯示「資料可能非最新（Overpass 暫時無法使用）」提示與「重試」按鈕，不影響清單、轉盤與搜尋的使用。完全沒有快取且抓取失敗時，才顯示錯誤訊息與「重試」按鈕。
- 🌙 **深色模式**：跟隨系統偏好，也可手動切換。
- 🗺️ **地圖示意**：清單面板頂部的可收合地圖（Leaflet，本地 vendored）——範圍圈、編號 marker 與清單雙向聯動（點清單列定位、點 marker 看詳情）。預設收合，僅在使用者手動展開時才載入 OpenStreetMap tiles。
- 🈶 **全繁體中文介面**、行動優先的響應式版面、暖色（橘/琥珀）配色。

## 如何本機執行

不需要任何建置步驟或相依套件：

1. **直接開啟**：用瀏覽器打開 `index.html` 即可（file:// 可正常運作）。
2. **本地伺服**（建議，定位與某些瀏覽器行為在 http 環境下較完整）：

   ```bash
   cd nearby-eats
   python3 -m http.server 8000
   ```

   然後瀏覽 <http://localhost:8000/>。

## 如何部署

純靜態檔案（`index.html`、`styles.css`、`app.js`，以及 **`lib/` 目錄整包**——Leaflet 函式庫三檔：leaflet.js、leaflet.css、LICENSE），任何靜態主機都可直接部署：

- **GitHub Pages**：把整個 repo（至少上述檔案與 `lib/`）推到 repository，在 Settings → Pages 選擇分支與根目錄即可。
- 或其他任何靜態託管（Netlify、Cloudflare Pages、nginx…），無需建置指令。

## 資料來源與 Attribution

- 餐廳/地點資料：[OpenStreetMap Overpass API](https://overpass-api.de/)（主要端點為 overpass.kumi.systems，備援為 overpass-api.de）。
- 地址 geocoding：[Nominatim](https://nominatim.openstreetmap.org/)。
- 地圖資料 © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors，依 [ODbL](https://www.openstreetmap.org/copyright)（Open Database License）授權利用。

## 備註

- 隱私設計：座標只在執行期由瀏覽器定位或 Nominatim 取得，不存在任何預設／硬編碼位置。尚未設定位置時，app 不會抓取任何資料，並顯示「尚未設定位置」提示；一經設定（定位或地址查詢）會存入 localStorage，下次開啟沿用並自動抓取。
- Overpass API 尖峰時刻容易逾時或限流，程式已內建：55 秒 AbortController 逾時、最多 3 次嘗試（主要/備援端點輪替）、每次間隔約 4 秒（指數退避）。某端點回 200 但 0 筆資料時，會先以另一端點交叉驗證——兩端點都空白才結論「附近沒有資料」，避免限流中的端點以空結果誤導（端點結構化為 `{ id, url }`，新增 instance 只需在 `CONFIG.OVERPASS_ENDPOINTS` 附加一項）。全部失敗時：有快取清單就保留顯示＋「資料可能非最新」提示（見上），完全沒有快取時顯示「地圖資料來源（Overpass）暫時無法使用，請稍後再試」與「重試」按鈕。
- 智慧預設分類（依時段選正餐/咖啡甜點）為獨立函式 `smartDefaultCategory()`，可安全移除；使用者手動選過分類後永遠以手動選擇為準。
- 導航按鈕連至 Google Maps（外部服務）：僅在使用者主動點擊時開啟，app 本身不對 Google 發送任何請求；連結為純座標 URL，不需 API key。
- 營業時間過濾依賴 OSM `opening_hours` 標籤，許多店家沒有這份資料——這類店家會保留並標「營業時間未知」，不會被隱藏。評估採裝置本地時區；查詢異地地址時可能有時區差（已知限制）。解析器單元測試見 `tests/opening-hours.test.js`（`node --test tests/*.test.js`）。
- 地圖使用 [Leaflet 1.9.4](https://leafletjs.com/)（BSD-2 授權），本地 vendored 於 `lib/leaflet/`（leaflet.js／leaflet.css／LICENSE 三檔，不下載 images/——divIcon 與文字縮放控制項不需要圖示資產）。Lazy-load 隱私立場：地圖區塊預設收合、每次載入不記憶展開狀態；Leaflet 函式庫檔案（leaflet.js／leaflet.css）隨頁面本機載入（無任何外部請求），OSM tiles 僅在使用者手動展開地圖（點「顯示地圖」或點清單列）後才請求。tile 載入失敗（離線／網路問題）時地圖區會顯示提示，恢復後自動隱藏。Tile 使用政策依 [OSM Tile Usage Policy](https://operations.osmfoundation.org/policies/tiles/)： Attribution 顯示 '© OpenStreetMap contributors'。深色模式下 tiles 維持淺色（地圖影像不套深色濾鏡），marker／範圍圈／位置點則以 CSS token 跟隨主題。
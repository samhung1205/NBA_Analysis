/**
 * 頁尾「顯示模式」：自動、淺色、夜間（phase-8 SPEC §8.3）。每一頁都載入，包含 404、500 和同步助手說明頁，不依賴 common.js。
 * 讀取與套用用 <head> 裡的 window.NBATheme（src/lib/theme.ts），這裡只處理切換、儲存與通知。
 * 深淺真的改變時在 document 發出 nba:themechange，圖表用它換色；不發任何 API 請求。
 */
(function () {
  const theme = window.NBATheme;
  const box = document.getElementById('theme-switch');
  if (!theme || !box) return;
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  let mode = theme.read(); // '' = 自動
  const notify = () => document.dispatchEvent(new CustomEvent('nba:themechange'));
  const show = () => box.querySelectorAll('input').forEach((el) => { el.checked = el.value === mode; });
  const set = (next) => { mode = next; theme.apply(mode); show(); notify(); };

  show();
  box.addEventListener('change', (ev) => {
    const next = ev.target.value;
    try {
      if (next) localStorage.setItem(theme.key, next); else localStorage.removeItem(theme.key);
    } catch { /* 封鎖儲存：只在這一頁生效，換頁後回到自動 */ }
    set(next);
  });
  // 其他分頁改了設定
  window.addEventListener('storage', (ev) => { if (ev.key === theme.key || ev.key === null) set(theme.read()); });
  media.addEventListener('change', () => { if (!mode) notify(); });
  // 列印一律淺色：CSS 的夜間 token 只套用在螢幕，圖表是畫好的點陣圖，要先用淺色重畫
  window.addEventListener('beforeprint', () => { theme.apply('light'); notify(); });
  window.addEventListener('afterprint', () => { theme.apply(mode); notify(); });
})();

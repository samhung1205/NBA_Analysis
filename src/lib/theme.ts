/**
 * 顯示模式（docs/redesign/phase-8/SPEC.md §8.3）：自動、淺色、夜間。
 *
 * THEME_HEAD 要直接寫在每一頁的 <head>、樣式表之前（共用外框、404／500、同步助手說明頁），
 * 第一次繪製前就決定深淺，換頁不會閃白。說明頁是靜態檔，內容用複製的；npm run test:ui 會比對是否一致。
 * 頁尾控制項的行為在 /static/js/theme.js。這個設定只存在瀏覽器，不進資料庫、不發 API。
 *
 * 兩個 theme-color 是 style.css 以外唯一允許的色碼，值等於淺色與夜間的 --paper（測試會比對）。
 */
export const THEME_HEAD = `<meta name="theme-color" data-mode="light" media="(prefers-color-scheme: light)" content="#F1F3F2">
<meta name="theme-color" data-mode="dark" media="(prefers-color-scheme: dark)" content="#14181A">
<script>(function(w,d){var K='nba.theme.v1',r=d.documentElement;
function read(){try{var v=w.localStorage.getItem(K);return v==='light'||v==='dark'?v:''}catch(e){return ''}}
function apply(v){if(v)r.setAttribute('data-theme',v);else r.removeAttribute('data-theme');
['light','dark'].forEach(function(m){var e=d.querySelector('meta[name="theme-color"][data-mode="'+m+'"]');
if(e)e.setAttribute('media',v?(v===m?'all':'not all'):'(prefers-color-scheme: '+m+')')})}
w.NBATheme={key:K,read:read,apply:apply};apply(read())})(window,document)</script>`

export const THEME_SWITCH = `<div id="theme-switch" class="theme-switch" role="radiogroup" aria-labelledby="theme-switch-label">
<span id="theme-switch-label" class="theme-switch-label">顯示模式</span>
<label><input type="radio" name="theme" value="" autocomplete="off" checked>自動</label>
<label><input type="radio" name="theme" value="light" autocomplete="off">淺色</label>
<label><input type="radio" name="theme" value="dark" autocomplete="off">夜間</label>
</div>`

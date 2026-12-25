/**
 * 共用前端工具
 * ------------------------------------------------------------
 * 重要原則（規格書 §0）：前端一律透過 API 讀資料庫，
 * 絕不在前端寫死假資料。所有畫面資料皆來自 /api/*。
 */

const NBA = {
  /* ------------------------------ API ------------------------------ */
  async get(path) {
    const res = await fetch(path, { headers: { Accept: 'application/json' } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status, data });
    return data;
  },

  async send(method, path, body) {
    const res = await fetch(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status, data });
    return data;
  },
  post(path, body) { return this.send('POST', path, body); },
  patch(path, body) { return this.send('PATCH', path, body); },
  del(path) { return this.send('DELETE', path); },

  /* ---------------------------- 格式化 ---------------------------- */
  pct(v, digits = 1) {
    if (v === null || v === undefined || Number.isNaN(v)) return '—';
    return (v * 100).toFixed(digits) + '%';
  },
  signed(v, digits = 1) {
    if (v === null || v === undefined || Number.isNaN(v)) return '—';
    const n = Number(v);
    return (n > 0 ? '+' : '') + n.toFixed(digits);
  },
  fixed(v, digits = 1) {
    if (v === null || v === undefined || Number.isNaN(v)) return '—';
    return Number(v).toFixed(digits);
  },
  odds(v) {
    if (v === null || v === undefined) return '—';
    return Number(v).toFixed(2);
  },
  /** UTC ISO → 台灣時間顯示 */
  tpe(iso, withDate = true) {
    if (!iso) return '—';
    const d = new Date(iso);
    const t = new Date(d.getTime() + 8 * 3600 * 1000);
    const p = (n) => String(n).padStart(2, '0');
    const wk = ['日', '一', '二', '三', '四', '五', '六'][t.getUTCDay()];
    const time = `${p(t.getUTCHours())}:${p(t.getUTCMinutes())}`;
    return withDate ? `${p(t.getUTCMonth() + 1)}/${p(t.getUTCDate())}(${wk}) ${time}` : time;
  },
  tpeDateStr(offsetDays = 0) {
    const now = new Date(Date.now() + 8 * 3600 * 1000);
    now.setUTCDate(now.getUTCDate() + offsetDays);
    return now.toISOString().slice(0, 10);
  },
  /* ---------------- 跨頁日期（今日賽事、決策中心、傷病共用一套規則） ---------------- */
  DAY_RE: /^\d{4}-\d{2}-\d{2}$/,
  DAY_KEY: 'nba.day.v1', // 這個分頁正在看的日期 { today, day }
  DEFAULT_DAY_KEY: 'nba.defaultDay.v1', // 今天的賽事是否已打完的判斷結果 { today, day }
  viewDay: null,
  /** 網址的 ?date=；沒有或格式不對回傳 null */
  urlDay() {
    const d = new URLSearchParams(location.search).get('date');
    return this.DAY_RE.test(d || '') ? d : null;
  },
  /** 隔天之後就失效的小記錄；讀不到儲存空間時當作沒有 */
  readDay(storage, key) {
    try {
      const v = JSON.parse(window[storage].getItem(key) || 'null');
      return v && v.today === this.tpeDateStr(0) && this.DAY_RE.test(v.day || '') ? v.day : null;
    } catch { return null; }
  },
  writeDay(storage, key, day) {
    try { window[storage].setItem(key, JSON.stringify({ today: this.tpeDateStr(0), day })); } catch { /* 無痕或封鎖儲存：只影響跨頁記憶 */ }
  },
  /** 這一天還有未開賽或進行中的比賽（首頁用 status，決策中心用 game_status） */
  hasActiveGames(games) {
    return (games || []).some((g) => ['scheduled', 'live'].includes(g.game_status ?? g.status));
  },
  /** 沒有指定日期時看哪一天：今天還有比賽就看今天，都打完或沒有比賽就看明天 */
  defaultDay(todayGames) {
    const day = this.tpeDateStr(this.hasActiveGames(todayGames) ? 0 : 1);
    this.writeDay('localStorage', this.DEFAULT_DAY_KEY, day);
    return day;
  },
  /** 傷病頁讀不到賽程，沿用今天在首頁或決策中心判斷過的結果；還沒判斷過就看今天 */
  knownDefaultDay() {
    return this.readDay('localStorage', this.DEFAULT_DAY_KEY) || this.tpeDateStr(0);
  },
  /** 記住正在看的日期，並讓導覽的今日賽事、決策中心、傷病帶著它；過去的日期不帶，回到預設規則 */
  setDay(day) {
    this.viewDay = day >= this.tpeDateStr(0) ? day : null;
    this.writeDay('sessionStorage', this.DAY_KEY, this.viewDay);
    this.syncNavDay();
  },
  syncNavDay() {
    const day = this.viewDay || this.readDay('sessionStorage', this.DAY_KEY);
    document.querySelectorAll('#main-nav a, #bottom-nav a').forEach((a) => {
      const path = (a.getAttribute('href') || '').split('?')[0];
      if (['/', '/decision', '/injuries'].includes(path)) a.setAttribute('href', day ? `${path}?date=${day}` : path);
    });
  },
  /** UTC ISO → 台北日期 YYYY-MM-DD；無法解析回傳 null */
  tpeDateOf(iso) {
    if (!iso) return null;
    const t = new Date(iso).getTime();
    if (!Number.isFinite(t)) return null;
    return new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10);
  },
  /**
   * 注單的投注日：betting_day 優先，沒有就用開賽時間 date_utc 換算台北日期；兩者都沒有回傳 null。
   * 不用今天代替，否則舊注單的日期每天都會變。
   */
  betDay(b) {
    if (b?.betting_day) return String(b.betting_day).slice(0, 10);
    return this.tpeDateOf(b?.date_utc);
  },
  /** YYYY-MM-DD → 12/17；沒有日期顯示「—」 */
  monthDay(d) {
    if (!d || !/^\d{4}-\d{2}-\d{2}/.test(String(d))) return '—';
    return `${Number(String(d).slice(5, 7))}/${Number(String(d).slice(8, 10))}`;
  },
  ago(minutes) {
    if (minutes === null || minutes === undefined) return '從未更新';
    if (minutes < 1) return '剛剛';
    if (minutes < 60) return `${minutes} 分鐘前`;
    if (minutes < 1440) return `${Math.floor(minutes / 60)} 小時前`;
    return `${Math.floor(minutes / 1440)} 天前`;
  },
  esc(s) {
    if (s === null || s === undefined) return '';
    return String(s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  },
  /**
   * 球隊顯示名稱：全站統一為中文隊名（台灣運彩譯名，與 pipeline/core/odds/team_aliases.py 一致）。
   * 以縮寫為鍵，不依賴 teams.name_zh（DB 只有部分球隊有中文名）。t 可為 {abbr, name_zh, name} 或縮寫字串。
   */
  TEAM_ZH: {
    ATL: '亞特蘭大老鷹', BOS: '波士頓塞爾提克', BKN: '布魯克林籃網', CHA: '夏洛特黃蜂', CHI: '芝加哥公牛',
    CLE: '克里夫蘭騎士', DAL: '達拉斯獨行俠', DEN: '丹佛金塊', DET: '底特律活塞', GSW: '金州勇士',
    HOU: '休士頓火箭', IND: '印第安納溜馬', LAC: '洛杉磯快艇', LAL: '洛杉磯湖人', MEM: '曼斐斯灰熊',
    MIA: '邁阿密熱火', MIL: '密爾瓦基公鹿', MIN: '明尼蘇達灰狼', NOP: '紐奧良鵜鶘', NYK: '紐約尼克',
    OKC: '奧克拉荷馬雷霆', ORL: '奧蘭多魔術', PHI: '費城76人', PHX: '鳳凰城太陽', POR: '波特蘭拓荒者',
    SAC: '沙加緬度國王', SAS: '聖安東尼奧馬刺', TOR: '多倫多暴龍', UTA: '猶他爵士', WAS: '華盛頓巫師',
  },
  teamName(t) {
    if (!t) return '—';
    if (typeof t === 'string') return NBA.TEAM_ZH[t] || t;
    return NBA.TEAM_ZH[t.abbr] || t.name_zh || t.name || t.abbr || '—';
  },
  /* ---------------------- 狀態 / 原因字典（zh-TW） ---------------------- */
  /** 金額：固定 zh-TW 千分位（不隨裝置語系變動） */
  money(v, cur) {
    if (v === null || v === undefined || v === '' || Number.isNaN(Number(v))) return '—';
    return `${Number(v).toLocaleString('zh-TW', { maximumFractionDigits: 2 })}${cur ? ' ' + this.esc(cur) : ''}`;
  },
  COMPLIANCE_TEXT: {
    compliant: '符合策略', user_override: '超出額度（已確認）', missing_context: '額度無法驗證',
    outside_model: '不是可下的選項', manual_unlinked: '手動記錄（未連結機會）', legacy: '舊版紀錄',
  },
  ORIGIN_TEXT: {
    platform_opportunity: '決策中心機會', paper_decision: '前瞻驗證機會', manual_unlinked: '手動記錄', legacy_unlinked: '舊版紀錄',
  },
  DECISION_STATUS_TEXT: {
    qualified: '可下', already_recorded: '已記錄過', no_positive_ev: '期望值不為正', stale_odds: '盤口過舊',
    no_prediction: '尚無可用預測', no_odds: '沒有台彩盤口', unsupported: '不支援的玩法', risk_cap_reached: '額度已用完',
    actual_exposure_over_limit: '實際下注已超過上限', bankroll_unavailable: '尚未設定策略資金', data_incomplete: '資料不完整',
    anchor_not_supported: '國際盤不支持', anchor_unavailable: '國際盤無法檢核',
  },
  DATA_QUALITY_TEXT: {
    injury_player_no_history: '{隊}有傷兵缺少歷史資料，傷病影響可能估不準',
    injury_unmatched_players: '{隊}有傷兵姓名對不上，傷病影響可能估不準',
    injury_unknown: '{隊}的傷病資料未知',
    injury_feed_stale: '傷病資料過舊',
    roster_departed: '{隊}的名單有異動',
    continuity_unknown: '{隊}的先發延續性未知',
    no_prev_season: '{隊}缺少上季資料',
    pending_prior_game: '{隊}的上一場還沒有結果',
    stale_results: '{隊}的賽果資料過舊',
    missing_box_recent: '{隊}缺少近期比賽數據',
    season_opener: '球季初期或樣本太少',
    early_season: '球季初期或樣本太少',
    low_sample: '球季初期或樣本太少',
    stage_out_of_training: '這個賽事階段不在訓練範圍內',
    quote_not_confirmed_by_latest_poll: '最近一次更新沒有再確認到這個賠率',
  },
  /** blockers / reasons 代碼 → 中文（未知代碼原樣顯示，避免吞掉資訊） */
  reasonText(code, ctx = {}) {
    const c = String(code ?? '');
    if (c.startsWith('data_quality:')) return this.reasonText(c.slice('data_quality:'.length), ctx);
    const [head, tail] = c.split(':');
    // 資料品質旗標（SPEC §6）：:home / :away 換成隊名；ctx = { home, away } 為顯示用隊名
    const team = tail === 'home' ? (ctx.home || '主隊') : tail === 'away' ? (ctx.away || '客隊') : null;
    const dq = this.DATA_QUALITY_TEXT[head];
    if (dq && (tail === undefined || team)) return dq.replace('{隊}', team || '有一隊');
    const fixed = {
      decision_board_not_materialized: '決策資料還沒產生（每分鐘更新一次）', migration_0008_not_applied: '決策中心資料表尚未建立',
      no_prediction: '尚無可用預測', no_taiwan_odds: '沒有台彩盤口', no_positive_ev: '期望值不為正', stale_odds: '盤口過舊',
      no_remaining_game_capacity: '同場額度已用完', no_remaining_daily_capacity: '當日額度已用完', risk_cap_reached: '額度已用完',
      game_started: '比賽已開始', market_closed: '盤口已關閉', bankroll_not_configured: '尚未設定策略資金',
      game_capacity_scaled_with_actual_exposure: '同場額度已依實際下注縮小', daily_capacity_scaled_with_actual_exposure: '當日額度已依實際下注縮小',
      market_overround: '盤口抽水異常', seed_fixture: '測試資料',
      ev_not_positive: '期望值不為正', game_exposure_scaled: '同場合計超過上限，已等比例縮小', daily_exposure_scaled: '單日合計超過上限，已等比例縮小',
      single_bet_cap_applied: '已套用單筆上限', stake_limited_by_anchor: '國際盤算出的注碼比模型小，採用較小的', portfolio_incomplete: '同場或同日的選項不完整',
      linked_actual_bet: '已連結你記錄的實際下注', over_theoretical_target: '實際下注已超過理論目標',
    };
    if (head === 'no_top_up') return '這個選項已記錄過下注，不再補單';
    if (head === 'taiwan_odds') return `台彩盤口：${({ stale: '過舊', market_closed: '已關閉', not_yet_published: '尚未開盤', ingestion_unavailable: '自動擷取不可用', not_configured: '尚未設定', outside_window: '超出定價視窗', game_started: '比賽已開始' })[tail] || tail}`;
    return fixed[c] || this.DECISION_STATUS_TEXT[c] || c;
  },
  /** 伺服器風險檢查代碼 → 可核對的中文（含 Python 物化上限數字；不在前端計算） */
  checkText(code, ctx = {}) {
    const L = ctx.limits || {};
    const cur = ctx.currency || '';
    const you = ctx.stake != null && ctx.stake !== '' ? `你輸入 ${this.money(ctx.stake, cur)}；` : '';
    const [head, tail] = String(code).split(':');
    const map = {
      bankroll_not_configured: '尚未設定策略資金，無法驗證額度',
      decision_board_not_materialized: '這個投注日的決策資料還沒產生，無法驗證額度',
      risk_recalculation_pending: '風險額度正在重新計算，暫時無法驗證',
      day_start_unavailable: '當日起始資金還沒定下來，無法驗證額度',
      exceeds_risk_v1_single_bet_limit: `${you}超過單筆上限 ${this.money(L.max_bet_amount, cur)}`,
      exceeds_risk_v1_daily_remaining: `${you}超過當日剩餘額度 ${this.money(L.remaining_day_amount, cur)}`,
      exceeds_risk_v1_game_remaining: `${you}超過同場剩餘額度 ${this.money(L.remaining_game_amount, cur)}`,
      game_not_in_decision_board: '這場比賽不在目前的決策資料裡',
      game_capacity_unavailable: '這場比賽的同場額度無法取得',
      opportunity_not_in_current_board: '這個選項已不在目前的清單，可能是盤口變動或資料剛更新',
      already_recorded_no_top_up: '這個機會已記錄過下注，不再補單',
      above_decision_v1_proposed_capacity: `${you}高於建議新增額度 ${this.money(L.max_additional_stake_amount, cur)}`,
      placed_after_tipoff: '下注時間在開賽之後',
      correction_not_revalidated: '目前的額度包含舊的那筆，所以還不能判斷更正後有沒有超過單筆、同場或單日上限',
      replacement_capacity_not_materialized: '送出後約一分鐘會重新計算，到時在決策中心看剩餘額度',
      bets_or_bankroll_changed: '下注或資金剛有變動，額度需要重新計算',
      ledger_changed: '資金異動尚未納入計算',
      bankroll_account_changed: '資金帳戶剛有變動',
      bet_records_changed: '下注紀錄剛有變動',
      materialization_stale: '決策檢視超過 10 分鐘未更新',
    };
    if (head === 'opportunity_not_qualified') return `這個選項目前不可下（${this.DECISION_STATUS_TEXT[tail] || tail}）`;
    return map[code] || code;
  },

  /** 409 confirmation_required → 標題 + 條列（取代英文 message 與 snake_case 代碼） */
  confirmationHtml(data, ctx = {}) {
    const comp = data.compliance_if_confirmed;
    const title = comp === 'user_override' ? '超出建議額度：需要你確認並填寫原因'
      : comp === 'missing_context' ? '目前無法驗證風險額度'
        : comp === 'outside_model' ? '這個選項目前不可下' : '需要你確認';
    const items = [...(data.checks || []), ...(data.warnings || [])].map((c) => `<li>${this.esc(this.checkText(c, { ...ctx, limits: data.limits }))}</li>`).join('');
    return `<p class="rec-confirm-title">${title}</p>
      ${items ? `<ul class="rec-confirm-list">${items}</ul>` : ''}
      <p class="rec-confirm-text">確認後記錄為「${this.esc(this.COMPLIANCE_TEXT[comp] || comp)}」；平台不會修改你的金額，也不視為策略合規下注。</p>`;
  },

  /* ---------------------------- 警示標籤 ---------------------------- */
  /** 警示標籤（phase-8 SPEC §8.1）：過期、錯誤、受阻；後面接時間或說明 */
  alertTag(text) {
    return `<span class="p-alert">${this.esc(text)}</span>`;
  },
  /** 表單與對話框的訊息：錯誤時加「錯誤」標籤，文字用粗體（.is-error） */
  showMessage(el, base, kind, text) {
    el.className = `${base}${kind ? ` is-${kind}` : ''}`;
    if (kind === 'error' && text) el.innerHTML = `${this.alertTag('錯誤')} ${this.esc(text)}`;
    else el.textContent = text;
  },

  /* ---------------------------- 對話框 ---------------------------- */
  /** 對話框要不要因這次按鍵關閉：展開下拉選單時按 Esc（焦點在選項上）只收起選單，不關對話框、不丟掉已填的內容 */
  isEscape(ev) {
    return ev.key === 'Escape' && !ev.target?.closest?.('option');
  },

  /**
   * 共用對話框：焦點移入、Esc 關閉、背景 inert、關閉後焦點回原處。
   * onConfirm(form) 丟出 Error 時顯示訊息並保留輸入；回傳 false 表示不關閉。
   */
  dialog({ title, body = '', confirmText = '確認', cancelText = '取消', onConfirm, onCancel } = {}) {
    const prev = document.activeElement;
    const root = document.createElement('div');
    root.className = 'modal-backdrop';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    const tid = 'dlg-' + Math.random().toString(36).slice(2, 8);
    root.setAttribute('aria-labelledby', tid);
    root.innerHTML = `<form class="modal-card" novalidate>
        <h2 id="${tid}" class="dlg-title">${title}</h2>
        <div class="dlg-body">${body}</div>
        <div class="modal-actions">
          <span class="dlg-msg" role="status"></span>
          <button type="button" class="rec-secondary" data-cancel>${cancelText}</button>
          <button type="submit" class="rec-primary">${confirmText}</button>
        </div></form>`;
    const siblings = [...document.body.children];
    document.body.appendChild(root);
    siblings.forEach((el) => el.tagName !== 'SCRIPT' && el.toggleAttribute('inert', true));
    document.body.classList.add('modal-open');
    const form = root.querySelector('form');
    const msg = root.querySelector('.dlg-msg');
    const close = () => {
      root.remove();
      siblings.forEach((el) => el.removeAttribute('inert'));
      document.body.classList.remove('modal-open');
      if (prev && prev.isConnected) prev.focus();
    };
    const cancel = () => { close(); onCancel && onCancel(); };
    root.querySelector('[data-cancel]').onclick = cancel;
    root.addEventListener('keydown', (ev) => { if (NBA.isEscape(ev)) { ev.preventDefault(); cancel(); } });
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = form.querySelector('[type=submit]');
      btn.disabled = true;
      msg.className = 'dlg-msg';
      msg.textContent = '處理中…';
      try {
        const keep = onConfirm ? await onConfirm(form, { msg, root }) : true;
        if (keep === false) { btn.disabled = false; return; }
        close();
      } catch (e) {
        btn.disabled = false;
        this.showMessage(msg, 'dlg-msg', 'error', e.message || String(e));
      }
    });
    (form.querySelector('input, select, textarea') || form.querySelector('[type=submit]')).focus();
    return { root, form, close };
  },

  /**
   * 登入後導向目標：只接受站內相對路徑（/path?query#hash）。
   * 擋掉外部網址、協定相對（//host）、反斜線（瀏覽器會當成 /）、javascript: 等協定與控制字元；不合格一律回首頁。
   */
  safeNext(raw, origin = location.origin) {
    if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//')) return '/';
    if (/[\\\u0000-\u001f\u007f]/.test(raw)) return '/';
    try {
      const u = new URL(raw, origin);
      return u.origin === origin ? u.pathname + u.search + u.hash : '/';
    } catch { return '/'; }
  },

  /**
   * 頁尾「部分資料異常」。只給本來就讀到 system_health 的頁面呼叫，外框不額外發請求。
   * @param {boolean} on 任一 operational 資料來源異常時為 true
   */
  setDataIssue(on) {
    const el = document.getElementById('footer-health-alert');
    if (el) el.hidden = !on;
  },

  /* ------------- 數據報風格：共用判斷（SPEC §5、§7）——只讀 Python 已物化的值 ------------- */
  /** 把握分類門檻（看好那一邊的勝率）；之後要調整只改這裡 */
  PROB_SURE: 0.65,
  PROB_LEAN: 0.55,

  /** 正負號數字；負號用 U+2212，−0.0 顯示為 0.0 */
  signedNum(v, digits = 1) {
    if (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) return '—';
    const n = Number(v);
    const s = Math.abs(n).toFixed(digits);
    if (Number(s) === 0) return s;
    return (n > 0 ? '+' : '−') + s;
  },
  /** 整數金額加正負號與千分位：+1,268、−1,268；負號用 U+2212 */
  signedInt(v) {
    if (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) return '—';
    const n = Math.round(Number(v));
    if (n === 0) return '0';
    return (n > 0 ? '+' : '−') + Math.abs(n).toLocaleString('en-US');
  },
  signedPct(v, digits = 1) {
    if (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) return '—';
    return this.signedNum(Number(v) * 100, digits) + '%';
  },
  /** 盤口線：整數不帶小數；signed 為真時加正負號 */
  lineText(v, signed = false) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '';
    const n = Number(v);
    const d = Number.isInteger(n) ? 0 : 1;
    return signed ? this.signedNum(n, d) : n.toFixed(d);
  },

  /** 短隊名（版面窄處與結論句用） */
  TEAM_SHORT: {
    ATL: '老鷹', BOS: '塞爾提克', BKN: '籃網', CHA: '黃蜂', CHI: '公牛', CLE: '騎士', DAL: '獨行俠', DEN: '金塊',
    DET: '活塞', GSW: '勇士', HOU: '火箭', IND: '溜馬', LAC: '快艇', LAL: '湖人', MEM: '灰熊', MIA: '熱火',
    MIL: '公鹿', MIN: '灰狼', NOP: '鵜鶘', NYK: '尼克', OKC: '雷霆', ORL: '魔術', PHI: '76人', PHX: '太陽',
    POR: '拓荒者', SAC: '國王', SAS: '馬刺', TOR: '暴龍', UTA: '爵士', WAS: '巫師',
  },
  teamShort(t) {
    if (!t) return '—';
    const abbr = typeof t === 'string' ? t : t.abbr;
    return this.TEAM_SHORT[abbr] || this.teamName(t);
  },
  MARKET_SHORT: { ml: '不讓分', spread: '讓分', total: '大小分', h1_ml: '上半場獨贏', h1_spread: '上半場讓分', h1_total: '上半場大小' },

  /** 台彩、已定價的市場 */
  twMarkets(game) {
    return (game?.odds?.pricing?.markets || []).filter((m) => m.source === 'twsport' && m.status === 'priced');
  },
  /** 台彩已定價的全部 outcome（附上所屬市場） */
  twOutcomes(game) {
    return this.twMarkets(game).flatMap((m) => (m.outcomes || []).map((o) => ({ market: m, outcome: o })));
  },
  /**
   * 主隊勝率（同一場只用一個來源，SPEC §5.3）：
   * 台彩 ml 已定價 → 該市場 home outcome 的 model_prob；否則 prediction.home_win_prob。
   */
  homeWinProb(game) {
    const ml = this.twMarkets(game).find((m) => m.market === 'ml');
    const o = ml && (ml.outcomes || []).find((x) => x.side === 'home');
    if (o && o.model_prob !== null && o.model_prob !== undefined && Number.isFinite(Number(o.model_prob))) {
      return { prob: Number(o.model_prob), source: 'twsport_ml' };
    }
    const p = game?.prediction?.home_win_prob;
    if (p !== null && p !== undefined && Number.isFinite(Number(p))) return { prob: Number(p), source: 'prediction' };
    return { prob: null, source: null };
  },
  /** 看好的一邊：{ side, prob, homeProb, team }；沒有勝率回傳 null */
  favorite(game) {
    const { prob } = this.homeWinProb(game);
    if (prob === null) return null;
    const side = prob >= 0.5 ? 'home' : 'away';
    return { side, prob: side === 'home' ? prob : 1 - prob, homeProb: prob, team: game?.[side] };
  },
  /** 看好那一邊的勝率 → sure（≥ 0.65）/ lean（0.55–0.65）/ even（< 0.55） */
  confidenceCategory(p) {
    if (p === null || p === undefined || !Number.isFinite(Number(p))) return null;
    if (Number(p) >= this.PROB_SURE) return 'sure';
    if (Number(p) >= this.PROB_LEAN) return 'lean';
    return 'even';
  },
  /** 模型過線只看 ev_per_unit > 0（不看 edge_vs_fair，也不在前端重算） */
  isCrossing(o) {
    const ev = o?.ev_per_unit;
    return ev !== null && ev !== undefined && Number.isFinite(Number(ev)) && Number(ev) > 0;
  },
  /** 這場可以談台彩比較：未開賽且有已定價的台彩 outcome */
  hasTwPricing(game) {
    return game?.status === 'scheduled' && this.twOutcomes(game).length > 0;
  },
  /** 有模型過線：未開賽且任一台彩 outcome ev_per_unit > 0 */
  gameHasCrossing(game) {
    return this.hasTwPricing(game) && this.twOutcomes(game).some(({ outcome }) => this.isCrossing(outcome));
  },
  /** 選項名稱裡隊名／大小與盤口之間的空格：不換行空格，避免「小」和「115.5」被拆成兩行 */
  NBSP: ' ',
  /** 選項文字：馬刺 −2.5、小 115.5、馬刺（中間是不換行空格） */
  sideLabel(market, o, game) {
    const short = (s) => this.teamShort(game?.[s]);
    if (o.side === 'over' || o.side === 'under') return `${o.side === 'over' ? '大' : '小'}${this.NBSP}${this.lineText(o.display_line ?? market.line)}`;
    if (o.side === 'draw') return '和局';
    const name = o.side === 'home' || o.side === 'away' ? short(o.side) : String(o.side ?? '');
    const isSpread = /spread$/.test(market.market);
    const line = isSpread ? this.lineText(o.display_line, true) : '';
    return line ? `${name}${this.NBSP}${line}` : name;
  },
  optionLabel(market, o, game) {
    return `${this.MARKET_SHORT[market.market] || market.market_label || market.market} ${this.sideLabel(market, o, game)}`;
  },
  /**
   * 台彩比較表的列（SPEC §5.6）：每種玩法只列 ev_per_unit 較高的一邊，依 ev_per_unit 由高到低；沒有 EV 的排最後。
   * 首頁 5 種玩法（不含上半場獨贏），單場頁 includeH1Ml = true。
   */
  marketRows(game, { includeH1Ml = false } = {}) {
    const ev = (o) => (o && o.ev_per_unit !== null && o.ev_per_unit !== undefined && Number.isFinite(Number(o.ev_per_unit)) ? Number(o.ev_per_unit) : null);
    const rows = [];
    for (const m of this.twMarkets(game)) {
      if (m.market === 'h1_ml' && !includeH1Ml) continue;
      const outs = m.outcomes || [];
      if (!outs.length) continue;
      const best = outs.reduce((a, b) => (ev(b) !== null && (ev(a) === null || ev(b) > ev(a)) ? b : a));
      rows.push({ market: m, outcome: best, label: this.sideLabel(m, best, game), option: this.optionLabel(m, best, game) });
    }
    return rows.sort((a, b) => {
      const x = ev(a.outcome); const y = ev(b.outcome);
      if (x === null && y === null) return 0;
      if (x === null) return 1;
      if (y === null) return -1;
      return y - x;
    });
  },
  /** 模型過線標籤狀態：cross / stale（加「賠率過舊」警示標籤）/ none。紅色只留給決策中心可下的選項（actionable） */
  crossState(o, stale = false) {
    if (!this.isCrossing(o)) return 'none';
    return stale ? 'stale' : 'cross';
  },
  /** 首頁與單場頁的盤口過舊判斷：sizing.qualification_status === 'stale_quote' */
  isStaleQuote(o) {
    return o?.sizing?.qualification_status === 'stale_quote';
  },
  /** 期望值標籤（SPEC §5.6 標籤狀態） */
  crossTag(o, { stale = false, actionable = false } = {}) {
    const ev = this.signedPct(o?.ev_per_unit);
    if (actionable) return `<span class="x-tag is-go">${ev}</span>`;
    const st = this.crossState(o, stale);
    if (st === 'cross') return `<span class="x-tag">${ev}</span>`;
    if (st === 'stale') return `<span class="x-tag x-tag-stale">${ev}${this.alertTag('賠率過舊')}</span>`;
    return `<span class="x-ev">${ev}</span>`;
  },
  /**
   * 國際盤檢核（Python 物化）。只有模型過線的選項才下「支持／不支持」的結論；
   * decision_status 已有結論時以它為準（這裡的 ev 是四捨五入後的值）。回傳 null = 舊資料沒有檢核。
   */
  anchorCheck(o) {
    const a = o?.market_anchor;
    if (!a) return null;
    if (a.status !== 'ok' || a.ev === null || a.ev === undefined) {
      const why = a.reason === 'h1_not_supported' ? '沒有國際上半場盤可對照' : a.reason === 'not_enough_international_books' ? '國際盤家數不足或過舊' : '缺少檢核資料';
      return { state: 'unavailable', label: '無法檢核', ev: null, why };
    }
    if (!this.isCrossing(o)) return { state: 'none', label: '', ev: a.ev, books: a.n_books };
    const st = o.decision_status;
    const ok = st === 'anchor_not_supported' ? false : a.ev > 0 || (st === 'qualified' && a.stake != null);
    return ok
      ? { state: 'supported', label: '國際盤也支持', ev: a.ev, stake: a.stake ?? null, books: a.n_books }
      : { state: 'unsupported', label: '國際盤不支持', ev: a.ev, books: a.n_books };
  },
  /**
   * 過線圖（SPEC §5.6）：軸固定 45%–75%，超出貼齊邊緣；黑直線 = 損益兩平，圓點 = 模型。
   * push_prob > 0 時損益兩平不等於 raw_implied_prob，不畫圖。
   */
  CROSS_AXIS: [0.45, 0.75],
  crossChart(o, { actionable = false } = {}) {
    if (!o) return '';
    if (Number(o.push_prob) > 0) return `<span class="x-push">整數盤，退款機率 ${this.pct(Number(o.push_prob))}</span>`;
    const be = Number(o.raw_implied_prob);
    const mp = Number(o.model_prob);
    if (o.raw_implied_prob == null || o.model_prob == null || !Number.isFinite(be) || !Number.isFinite(mp)) return '<span class="x-push">—</span>';
    const [lo, hi] = this.CROSS_AXIS;
    const pos = (v) => Math.min(100, Math.max(0, ((v - lo) / (hi - lo)) * 100));
    const b = pos(be); const m = pos(mp);
    const cross = this.isCrossing(o);
    const label = `損益兩平 ${this.pct(be)}，模型 ${this.pct(mp)}，${cross ? '模型過線' : '模型沒有過線'}`;
    return `<span class="x-chart${cross ? ' is-cross' : ''}${actionable ? ' is-go' : ''}" role="img" aria-label="${label}">`
      + '<span class="x-axis"></span>'
      + `<span class="x-seg" style="left:${Math.min(b, m).toFixed(1)}%;width:${Math.abs(m - b).toFixed(1)}%"></span>`
      + `<span class="x-tick" style="left:${b.toFixed(1)}%"></span>`
      + `<span class="x-dot" style="left:${m.toFixed(1)}%"></span></span>`;
  },
  /** 預測比分：上半場 + 下半場（與單場頁相同）；缺任一半回傳 null */
  predictedScore(game) {
    const p = game?.prediction;
    const sum = (a, b) => (a === null || a === undefined || b === null || b === undefined ? null : Number(a) + Number(b));
    const away = sum(p?.half1?.away, p?.half2?.away);
    const home = sum(p?.half1?.home, p?.half2?.home);
    return away === null || home === null ? null : { away, home };
  },
  /**
   * 大比分用的整數（phase-8 SPEC §8.2）：先四捨五入到一位小數（和表格顯示的值相同），再四捨五入到整數，0.5 進位。
   * 先取一位小數是為了避開 49.2 + 49.3 這類浮點誤差。
   */
  wholeScore(v) {
    return v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Math.round(Number(Number(v).toFixed(1)));
  },
  /**
   * 大比分和隊名哪一邊用 --ink：'home' / 'away' / 'both'（兩隊顯示的分數相同）/ null。
   * 實際比分看分數；預測比分的整數不同時看勝率較高的一邊，沒有勝率才看分數。
   */
  scoreLead(score, fav, actual = false) {
    if (!score) return fav?.side ?? null;
    const home = actual ? Number(score.home) : this.wholeScore(score.home);
    const away = actual ? Number(score.away) : this.wholeScore(score.away);
    if (home === away) return 'both';
    if (!actual && fav) return fav.side;
    return home > away ? 'home' : 'away';
  },
  /** 預測分差（一位小數），只給單場頁「完整資料」；大標不寫分差，避免和整數比分相減對不上 */
  marginText(game) {
    const sc = this.predictedScore(game);
    if (!sc) return '';
    const d = Number((sc.home - sc.away).toFixed(1));
    return d === 0 ? '預測分差：兩隊相同。' : `預測分差：${this.teamShort(game[d > 0 ? 'home' : 'away'])}多 ${Math.abs(d).toFixed(1)} 分。`;
  },
  /**
   * 歷史回測中各把握程度實際猜對幾場，以及比分通常差多少（分）。
   * 由 pipeline/core/jobs/confidence_history.py 產生；只供顯示，模型版本不同時不引用。
   * marginMiss／totalMiss：約一半的比賽，實際分差／總分和預測相差超過這個分數。
   */
  PICK_HISTORY: {
    'ml-v2.0': { seasons: 4, marginMiss: 9, totalMiss: 13,
      bins: { sure: { n: 2666, hits: 2020 }, lean: { n: 1666, hits: 1012 }, even: { n: 926, hits: 482 } } },
  },
  /**
   * 每場結論：看好哪一隊、大約贏幾分、把握程度。沒有預測回傳 null。
   * 分差用畫面上的整數比分相減；比分沒有站在看好的那一邊（或相同）時 margin 是 null，不寫贏幾分。
   */
  verdict(game) {
    const fav = this.favorite(game);
    if (!fav) return null;
    const grade = this.confidenceCategory(fav.prob);
    const team = this.teamShort(fav.team);
    const sc = this.predictedScore(game);
    const [h, a] = sc ? [this.wholeScore(sc.home), this.wholeScore(sc.away)] : [null, null];
    const d = sc ? (fav.side === 'home' ? h - a : a - h) : 0;
    const margin = d > 0 ? d : null;
    const by = grade === 'even' ? '' : margin ? `，約贏 ${margin} 分` : sc ? '，比分接近' : '';
    const text = grade === 'even' ? `五五波，略偏${team}` : `${grade === 'sure' ? '有把握看好' : '略看好'}${team}${by}`;
    return { grade, team, margin, total: sc ? h + a : null, short: `${this.CONFIDENCE_ZH[grade]}${by}`, text };
  },
  /** 這種把握過去猜對多少、比分通常差多少；沒有這個模型版本的歷史就回傳空字串 */
  historyText(game) {
    const fav = this.favorite(game);
    const hist = fav && this.PICK_HISTORY[game?.prediction?.model_version];
    if (!hist) return '';
    const key = this.confidenceCategory(fav.prob);
    const b = hist.bins[key];
    return `歷史回測 ${hist.seasons} 季，${this.confidenceRange(key)}的預測有 ${b.n.toLocaleString('en-US')} 場，猜對 ${this.pct(b.hits / b.n, 0)}。`
      + `比分只是估計：約一半的比賽，分差和預測相差超過 ${hist.marginMiss} 分，總分超過 ${hist.totalMiss} 分。`;
  },
  /** 台彩過線的一句話，放在比較表上方；沒有台彩定價回傳空字串 */
  crossingText(game) {
    if (!this.hasTwPricing(game)) return '';
    const crossing = this.marketRows(game, { includeH1Ml: true }).filter((r) => this.isCrossing(r.outcome));
    if (!crossing.length) return '台彩賠率下沒有模型過線的選項。';
    return crossing.length === 1 ? `模型過線的只有${crossing[0].option}。` : `模型過線的是${crossing[0].option} 等 ${crossing.length} 個。`;
  },
  /** 單場結論句（SPEC §5.5）：只講預測；台彩過線另外寫在比較表上方 */
  gameHeadline(game) {
    if (game.status !== 'scheduled') return `${this.matchupHeadline(game).text}。`;
    const v = this.verdict(game);
    return v ? `${v.text}。` : '還沒有模型預測。';
  },
  /** 已結束的比賽，賽前看好的一邊有沒有贏：'hit' / 'miss'；還沒結束、沒有預測或沒有比分回傳 null */
  pickResult(game) {
    const fav = this.favorite(game);
    if (game?.status !== 'final' || !fav || !this.hasActualScore(game) || game.score.home === game.score.away) return null;
    return (game.score.home > game.score.away ? 'home' : 'away') === fav.side ? 'hit' : 'miss';
  },
  /** 已結束的比賽猜對幾場：{ n, hits }，只數有預測、有比分的場次 */
  dayRecord(games) {
    const done = (games || []).map((g) => this.pickResult(g)).filter(Boolean);
    return { n: done.length, hits: done.filter((r) => r === 'hit').length };
  },
  /** 台彩比較的狀態與計數；計數範圍是未開賽場次中，台彩且已定價的所有 outcome */
  marketState(games) {
    const open = (games || []).filter((g) => g.status === 'scheduled');
    const outs = open.flatMap((g) => this.twOutcomes(g).map((x) => x.outcome));
    const n = outs.length;
    const m = outs.filter((o) => this.isCrossing(o)).length;
    const anyRaw = open.some((g) => Object.values(g?.odds?.twsport || {}).some((v) => v));
    const market = !open.length ? 'closed' : n ? (m ? 'crossing' : 'no_crossing') : anyRaw ? 'not_priced' : 'no_odds';
    return { market, n, m };
  },
  /**
   * 首頁大標（SPEC §5.2）：先講預測。未開賽的比賽裡勝率最高的一場；都開賽了就講猜對幾場。
   * 回傳 { kind, text, pick, record, market, n, m }；text 是純文字，過線數只給下面的說明用。
   */
  homeHeadline(games, dayWord) {
    const list = games || [];
    const record = this.dayRecord(list);
    const out = (kind, text, pick = null) => ({ kind, text, pick, record, ...this.marketState(list) });
    if (!list.length) return out('no_games', '這天沒有比賽');
    const total = `${dayWord} ${list.length} 場`;
    const open = list.filter((g) => g.status === 'scheduled');
    if (!open.length) {
      const ended = list.every((g) => g.status === 'final');
      if (ended && record.n) return out('finished', `${total}，模型猜對 ${record.hits} 場`);
      return out('started', `${total}，${ended ? '都已結束' : '都已開賽或結束'}`);
    }
    const picks = open.map((game) => ({ game, fav: this.favorite(game) })).filter((x) => x.fav)
      .sort((a, b) => b.fav.prob - a.fav.prob || String(a.game.date_utc).localeCompare(String(b.game.date_utc)));
    if (!picks.length) return out('no_prediction', `${total}，還沒有模型預測`);
    const top = picks[0];
    if (this.confidenceCategory(top.fav.prob) === 'even') return out('even', `${total}，都接近五五波`, top);
    return out('pick', `${total}，最看好${this.teamShort(top.fav.team)}，勝率 ${this.pct(top.fav.prob)}`, top);
  },
  /** 比較表窄版第三行：賠率 1.75，損益兩平 57.1%（整數盤改寫退款機率） */
  crossSubLine(o) {
    const push = Number(o?.push_prob) > 0;
    const be = push ? `，整數盤退款 ${this.pct(Number(o.push_prob))}`
      : o?.raw_implied_prob != null && Number.isFinite(Number(o.raw_implied_prob)) ? `，損益兩平 ${this.pct(Number(o.raw_implied_prob))}` : '';
    return `賠率 ${this.odds(o?.decimal_odds)}${be}`;
  },
  /**
   * 台彩比較表（首頁 5 種玩法；單場頁 includeH1Ml = true 為 6 種）。
   * 容器 600px 以下（.x-cmp 的 CSS）只留 選項、模型、期望值三欄：第一欄改成 玩法／選項／賠率與損益兩平 三行，
   * 過線圖隱藏，不必左右滑。
   */
  crossTable(game, { includeH1Ml = false } = {}) {
    const esc = (s) => this.esc(s);
    const body = this.marketRows(game, { includeH1Ml }).map((r) => {
      const o = r.outcome;
      const cross = this.isCrossing(o);
      const push = Number(o.push_prob) > 0;
      return `<tr class="${cross ? 'is-cross' : ''}">
        <th scope="row"><span class="x-mkt">${esc(this.MARKET_SHORT[r.market.market] || r.market.market_label)}</span><span class="x-opt">${esc(r.label)}</span><span class="x-sub">${esc(this.crossSubLine(o))}</span></th>
        <td class="x-pick x-c-wide">${esc(r.label)}</td>
        <td class="t-num x-c-wide">${this.odds(o.decimal_odds)}</td>
        <td class="t-num x-c-wide">${push ? '—' : this.pct(o.raw_implied_prob)}</td>
        <td class="t-num t-model">${this.pct(o.model_prob)}</td>
        <td class="t-chart x-c-wide">${this.crossChart(o)}</td>
        <td class="t-ev">${this.crossTag(o, { stale: this.isStaleQuote(o) })}</td>
      </tr>`;
    }).join('');
    return `<div class="p-scroll"><table class="p-table x-table x-cmp">
      <caption class="sr-only">${esc(this.teamShort(game.away))} 對 ${esc(this.teamShort(game.home))}：台彩盤口與模型比較</caption>
      <thead><tr><th scope="col"><span class="x-wide-only">玩法</span><span class="x-narrow-only">選項</span></th><th scope="col" class="x-c-wide">較有利的一邊</th><th scope="col" class="t-num x-c-wide">賠率</th><th scope="col" class="t-num x-c-wide">損益兩平</th><th scope="col" class="t-num">模型</th><th scope="col" class="t-chart x-c-wide">有沒有過線</th><th scope="col" class="t-ev">期望值</th></tr></thead>
      <tbody>${body}</tbody></table></div>`;
  },
  /** 過線圖圖例 */
  crossLegend() {
    return `<div class="x-legend" aria-hidden="true"><span><span class="x-legend-tick"></span>損益兩平</span>`
      + '<span><span class="x-legend-dot"></span>模型沒有過線</span><span><span class="x-legend-dot is-cross"></span>模型過線</span></div>';
  },
  /** 共用注意事項：資料品質旗標、台彩市場警示、盤口過舊（首頁展開列與單場頁共用） */
  gameNotes(game) {
    const ctx = { home: this.teamShort(game.home), away: this.teamShort(game.away) };
    const out = new Set();
    (game.prediction?.features?.data_quality?.flags || []).forEach((f) => out.add(this.reasonText(f, ctx)));
    this.twMarkets(game).forEach((m) => (m.warnings || []).forEach((w) => out.add(this.reasonText(w, ctx))));
    if (game.status === 'scheduled' && this.twOutcomes(game).some(({ outcome }) => this.isStaleQuote(outcome))) {
      out.add('有台彩賠率過舊，下注前先到決策中心同步');
    }
    return [...out];
  },
  /** 已有實際比分（進行中或已結束） */
  hasActualScore(game) {
    return (game?.status === 'live' || game?.status === 'final') && game?.score?.home != null && game?.score?.away != null;
  },

  /* ---------------- 單場對戰（SPEC §6）：只整理 API 已有的值 ---------------- */
  /**
   * 單場結論大標，兩行：第一行是看好哪隊、大約贏幾分，第二行是勝率與預估總分；已開賽先講比分。
   */
  matchupHeadline(game) {
    const fav = this.favorite(game);
    const out = (line1, line2 = '') => ({ line1, line2, text: line1 + (line2 ? `，${line2}` : '') });
    const team = fav ? this.teamShort(fav.team) : null;
    const pick = team ? `模型賽前看好${team}` : '這場沒有模型預測';
    if (game.status === 'postponed') return out('比賽延賽', team ? `模型原本看好${team}` : '');
    if (game.status !== 'scheduled') {
      if (!this.hasActualScore(game)) return out(game.status === 'live' ? '比賽進行中' : '比賽已結束', pick);
      const w = game.score.home >= game.score.away ? 'home' : 'away';
      const d = Math.abs(game.score.home - game.score.away);
      const lead = d === 0 ? '比分平手' : `${this.teamShort(game[w])}領先 ${d} 分`;
      if (game.status === 'live') return out(`比賽進行中，${lead}`, pick);
      const result = { hit: '，猜對', miss: '，猜錯' }[this.pickResult(game)] || '';
      return out(`${this.teamShort(game[w])}贏 ${d} 分`, `${pick}${result}`);
    }
    if (!fav) return out('還沒有模型預測');
    const v = this.verdict(game);
    return out(v.text, `勝率 ${this.pct(fav.prob)}${v.total ? `，預估總分 ${v.total}` : ''}`);
  },
  /** 為什麼看好：contributions 依絕對值排序取前 k 項（正值 = 有利主隊） */
  topContributions(features, k = 8) {
    const list = Array.isArray(features?.contributions) ? features.contributions : [];
    return list
      .map((c) => ({ label: String(c.label || c.feature || c.name || ''), feature: c.feature || null, value: Number(c.value) }))
      .filter((c) => Number.isFinite(c.value))
      .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
      .slice(0, k);
  },
  /** 中文句子裡夾英文或數字開頭／結尾的詞，前後各補一個空格（以 Elo 差距最明顯） */
  spaced(s) {
    const t = String(s ?? '');
    return `${/^[A-Za-z0-9]/.test(t) ? ' ' : ''}${t}${/[A-Za-z0-9]$/.test(t) ? ' ' : ''}`;
  },
  /**
   * 因素背後的事實：只讀預測當時存下的值（features），沒有存的因素回傳空字串，不自己算。
   * 休息天數和模型一樣以小時計，畫面取整數；0 天是背靠背。
   */
  factorFact(row, game) {
    const f = game?.prediction?.features || {};
    // 舊版預測沒有 feature 代碼，休息天數的算法也不同，只認得出 Elo
    const key = row.feature || (row.label === 'Elo 差距' ? 'elo_diff' : '');
    const ok = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
    const pair = (a, h, fmt) => (ok(a) && ok(h) ? `${this.teamShort(game.away)}${fmt(Number(a))}，${this.teamShort(game.home)}${fmt(Number(h))}` : '');
    if (key === 'rest_diff' || key === 'b2b_diff') return pair(f.rest_days_away, f.rest_days_home, (v) => (Math.round(v) <= 0 ? '背靠背' : `休 ${Math.round(v)} 天`));
    if (key === 'elo_diff') return pair(f.elo_away, f.elo_home, (v) => ` ${Math.round(v)}`);
    if (key === 'form10_diff') return pair(f.form_away_last10, f.form_home_last10, (v) => `近 10 場勝率 ${this.pct(v, 0)}`);
    if (key.startsWith('inj_')) {
      const [a, h] = [f.injuries?.away, f.injuries?.home];
      return a?.known && h?.known ? pair(a.n_out, h.n_out, (v) => `確定缺陣 ${v} 人`) : '';
    }
    return '';
  },
  /** 預測比分和勝率看好不同隊時的說明（兩者分開計算）；整數比分相同或方向一致時回傳空字串 */
  splitNote(game) {
    const fav = this.favorite(game);
    const sc = this.predictedScore(game);
    if (!fav || !sc) return '';
    const [h, a] = [this.wholeScore(sc.home), this.wholeScore(sc.away)];
    if (h === a || (h > a ? 'home' : 'away') === fav.side) return '';
    const other = this.teamShort(game[fav.side === 'home' ? 'away' : 'home']);
    return `預測比分是${other}多一點，勝率卻略偏${this.teamShort(fav.team)}：兩者分開計算，實力接近時可能不同邊。看好哪一隊以勝率為準。`;
  },
  /** 沒有預測時的說法：已開賽或結束的比賽不會再有賽前預測，不寫「還沒有」 */
  noPrediction(game) {
    return game?.status === 'scheduled' ? '還沒有模型預測' : '沒有賽前預測';
  },
  /** 因素說明句：幾項偏向看好的一邊、最明顯的兩項、對另一邊有利的項目 */
  contributionText(rows, game) {
    const fav = this.favorite(game);
    if (!fav || !rows.length) return '';
    const favT = this.teamShort(game[fav.side]);
    const other = fav.side === 'home' ? 'away' : 'home';
    const otherT = this.teamShort(game[other]);
    const forSide = (side) => rows.filter((r) => (side === 'home' ? r.value > 0 : r.value < 0));
    const pro = forSide(fav.side);
    const con = forSide(other);
    const n = rows.length;
    if (!pro.length) return `影響最大的 ${n} 項因素沒有一項偏向${favT}。`;
    let s = `影響最大的 ${n} 項因素${pro.length === n ? `都偏向${favT}` : `有 ${pro.length} 項偏向${favT}`}，`
      + `以${pro.slice(0, 2).map((r) => this.spaced(r.label)).join('和')}最明顯。`;
    if (con.length && con.length <= 2) s += `只有${con.map((r) => this.spaced(r.label)).join('和')}對${otherT}有利。`;
    else if (con.length) s += `另外 ${con.length} 項對${otherT}有利。`;
    return s;
  },
  /** 某隊近況：已結束且有比分的比賽，由舊到新，附分差與對手 */
  teamMargins(games, teamId) {
    return (games || [])
      .filter((g) => g?.score?.home != null && g?.score?.away != null && g.status !== 'scheduled')
      .slice()
      .sort((a, b) => String(a.date_utc).localeCompare(String(b.date_utc)))
      .map((g) => {
        const isHome = g.home?.id === teamId;
        const margin = isHome ? g.score.home - g.score.away : g.score.away - g.score.home;
        return { date_utc: g.date_utc, opp: isHome ? g.away : g.home, margin, win: margin > 0 };
      });
  },
  /** 近況大標：一隊只贏 3 場以內且差 3 場以上時點出來 */
  recentHeadline(away, home, game) {
    const n = Math.max(away.length, home.length);
    if (!n) return '近況';
    const wa = away.filter((x) => x.win).length;
    const wh = home.filter((x) => x.win).length;
    const worse = wa <= wh ? 'away' : 'home';
    const wWorse = Math.min(wa, wh);
    const gap = Math.abs(wa - wh);
    if (gap >= 3 && wWorse <= 3) return `近 ${n} 場，${this.teamShort(game[worse])}只贏 ${wWorse} 場`;
    if (gap >= 3) return `近 ${n} 場，${this.teamShort(game[worse === 'away' ? 'home' : 'away'])}多贏 ${gap} 場`;
    return `近 ${n} 場，兩隊戰績接近`;
  },
  /** 歷史對戰一句話；橫跨多個球季時提醒陣容不同 */
  h2hText(h2h, game) {
    const done = (h2h || []).filter((g) => g?.score?.home != null && g?.score?.away != null);
    if (!done.length) return '';
    const winsOf = (teamId) => done.filter((g) => (g.home?.id === teamId ? g.score.home > g.score.away : g.score.away > g.score.home)).length;
    const wh = winsOf(game.home?.id);
    const wa = done.length - wh;
    const lead = wh >= wa ? 'home' : 'away';
    const seasons = new Set(done.map((g) => g.season).filter(Boolean)).size;
    return `最近 ${done.length} 次交手${this.teamShort(game[lead])} ${Math.max(wh, wa)} 勝 ${Math.min(wh, wa)} 敗`
      + (seasons > 1 ? '，但橫跨好幾個球季，陣容已經不同。' : '。');
  },
  /** 上下半場對照台彩大小分盤線：{ h1, full }，各含 pred、line、cross（該盤有模型過線的選項） */
  halvesVsLines(game) {
    const p = game?.prediction;
    const sum = (a, b) => (a == null || b == null ? null : Number(a) + Number(b));
    const h1Pred = sum(p?.half1?.home, p?.half1?.away);
    const sc = this.predictedScore(game);
    const fullPred = sc ? sc.home + sc.away : null;
    const lineOf = (key) => {
      const m = this.twMarkets(game).find((x) => x.market === key);
      const o = m && (m.outcomes || []).find((x) => x.side === 'over' && x.display_line != null);
      return { line: o ? Number(o.display_line) : null, cross: !!m && game.status === 'scheduled' && (m.outcomes || []).some((x) => this.isCrossing(x)) };
    };
    const h1 = { pred: h1Pred, ...lineOf('h1_total') };
    const full = { pred: fullPred, ...lineOf('total') };
    const part = (name, x) => {
      if (x.pred == null || x.line == null) return null;
      const d = x.pred - x.line;
      return Math.abs(d) < 1 ? `${name}幾乎相同` : `${name}比盤口${d > 0 ? '高' : '低'} ${Math.abs(d).toFixed(1)} 分`;
    };
    const a = part('上半場總分', h1);
    const b = part('全場', full);
    const text = a && b ? `模型的${a}，${b}。` : a ? `模型的${a}。` : b ? `模型的${b.replace('全場', '全場總分')}。` : '';
    const gap = (x) => (x.pred == null || x.line == null ? null : Math.abs(x.pred - x.line));
    const g1 = gap(h1); const gf = gap(full);
    let heading = '上下半場預測';
    if (g1 != null && gf != null) {
      if (g1 >= 2 && g1 > gf * 1.5) heading = '上半場才是分歧所在';
      else if (gf >= 2 && gf > g1 * 1.5) heading = '分歧在全場總分';
      else if (g1 < 2 && gf < 2) heading = '總分和台彩盤口接近';
    }
    return { h1, full, text, heading };
  },
  /** 國際盤家數（台彩以外、有定價的不同莊家） */
  intlBooks(game) {
    const set = new Set();
    for (const m of game?.odds?.pricing?.markets || []) if (m.source !== 'twsport' && m.status === 'priced') set.add(m.bookmaker || m.source);
    return [...set];
  },
  /** 完賽幾天後，國際盤逐項定價會封存；原始賠率仍在 */
  intlPricingArchived(game) {
    return game?.status === 'final' && (game.odds?.international_books || []).length > 0 && !this.intlBooks(game).length;
  },
  INJURY_STATUS_ZH: { Out: '確定缺陣', Doubtful: '很可能缺陣', Questionable: '出賽存疑', Probable: '很可能出賽', Available: '可出賽' },
  /**
   * 本場傷病注意事項（不含可出賽），依嚴重程度排序。超過 6 人時只列主力，其他人數合成一句，
   * 完整名單在單場頁下方的「本場傷病名單」。
   */
  injuryNotes(injuries) {
    const rank = { Out: 0, Doubtful: 1, Questionable: 2, Probable: 3 };
    const all = (injuries || [])
      .filter((i) => i && i.status !== 'Available')
      .slice()
      .sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9));
    const list = all.length > 6 ? all.filter((i) => i.is_starter) : all;
    const notes = list.map((i) => {
      const who = `${this.teamShort(i.team_abbr)}${i.is_starter ? '主力' : ''} ${i.player_name || '未具名球員'}`;
      const st = this.INJURY_STATUS_ZH[i.status] || i.status || '狀態不明';
      const when = i.report_pending ? '上一次申報的狀態，這場還沒申報' : i.report_time_utc ? `${this.tpe(i.report_time_utc)} 更新` : '';
      const extra = [i.reason, when].filter(Boolean).join('，');
      return `${who} ${st}${extra ? `（${extra}）` : ''}`;
    });
    const rest = all.length - list.length;
    if (rest) notes.push(`另有 ${rest} 名非主力球員缺陣或存疑，見下方「本場傷病名單」`);
    return notes;
  },

  /* ---------------- 決策中心（SPEC §7）：只讀 /api/decision-board 已物化的值 ---------------- */
  DECISION_GROUP_ZH: { actionable: '可下', review: '需檢視', recorded: '已記錄', blocked: '受阻', inactive: '不可下', diagnostic: '國際盤診斷' },
  /** 金額：台幣寫「N 元」，其他幣別沿用 money */
  yuan(v, cur = 'TWD') {
    if (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) return '—';
    return !cur || cur === 'TWD' ? `${this.wholeAmount(v)} 元` : this.money(Math.round(Number(v)), cur);
  },
  /** 只給顯示用的整數金額，不帶單位；沒有值時是「—」。不可拿來計算或比較額度 */
  wholeAmount(v) {
    if (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) return '—';
    return Math.round(Number(v)).toLocaleString('en-US');
  },
  /** 前往登入的網址；date 有值時，登入後回到同一頁的那一天 */
  loginHref(path, search = '', date = null) {
    const q = new URLSearchParams(search);
    if (date) q.set('date', date);
    const query = q.toString();
    return `/login?next=${encodeURIComponent(path + (query ? `?${query}` : ''))}`;
  },
  /** 選項的盤口過舊（決策中心看 decision_status） */
  isStaleOpp(o) {
    return o?.decision_status === 'stale_odds';
  },
  /** 攤平所有台彩選項 → [{ o, g }]，依 ev_per_unit 由高到低；沒有 EV 的排最後，同分依開賽時間與 display_rank */
  decisionOpps(board) {
    const ev = (o) => (o.ev_per_unit != null && Number.isFinite(Number(o.ev_per_unit)) ? Number(o.ev_per_unit) : null);
    const list = [];
    for (const g of board?.games || []) for (const o of g.taiwan || []) list.push({ o, g });
    return list.sort((a, b) => {
      const x = ev(a.o); const y = ev(b.o);
      if (x === null && y !== null) return 1;
      if (y === null && x !== null) return -1;
      if (x !== null && y !== null && x !== y) return y - x;
      return String(a.g.tipoff_utc).localeCompare(String(b.g.tipoff_utc)) || (a.o.display_rank ?? 0) - (b.o.display_rank ?? 0);
    });
  },
  /** 篩選：all / open / cross / full / h1 / game:<id> */
  decisionFilter(rows, key) {
    if (key === 'open') return rows.filter(({ o }) => this.isActionable(o));
    if (key === 'cross') return rows.filter(({ o }) => this.isCrossing(o));
    if (key === 'full') return rows.filter(({ o }) => !String(o.market || '').startsWith('h1_'));
    if (key === 'h1') return rows.filter(({ o }) => String(o.market || '').startsWith('h1_'));
    if (String(key).startsWith('game:')) return rows.filter(({ g }) => String(g.game_id) === String(key).slice(5));
    return rows;
  },
  /**
   * 決策中心大標（SPEC §7.1，套用第一個符合的）。回傳 { kind, line1, pre, red, post, action, text }；
   * action：refresh / ledger / sync。金額只在額度有效、且每個可操作選項的上限相同時才寫。
   */
  decisionHeadline(board, dayWord = '今天') {
    const out = (kind, action, line1, pre = '', red = '', post = '') => ({ kind, action, line1, pre, red, post, text: line1 + pre + red + post });
    const b = board || {};
    if ((b.games || []).length === 0 && b.status !== 'unavailable') return out('no_games', 'refresh', `${dayWord}沒有 NBA 比賽`);
    if (b.status === 'unavailable' || !b.materialized) return out('not_materialized', 'refresh', '決策資料還沒產生');
    if (!b.risk_state?.capacity_valid) return out('recalculating', 'refresh', '額度重新計算中');
    if (b.bankroll?.configured === false) return out('no_bankroll', 'ledger', '先設定資金');
    const rows = this.decisionOpps(b);
    if (!rows.length) return out('no_odds', 'sync', '先同步台彩盤口');
    const crossing = rows.filter(({ o }) => this.isCrossing(o));
    if (crossing.length && crossing.every(({ o }) => this.isStaleOpp(o))) {
      return out('stale', 'sync', '先同步盤口，', `再看 ${crossing.length} 個模型過線選項`);
    }
    const open = rows.filter(({ o }) => this.isActionable(o));
    if (open.length) {
      // 比的是畫面上的字：顯示出來相同才合成一句
      const shown = open.map(({ o }) => (o.capacity_valid ? this.wholeAmount(o.suggested_stake_amount) : '—'));
      const same = shown.every((t) => t !== '—' && t === shown[0]);
      const cur = b.bankroll?.currency || 'TWD';
      const post = same ? `，${open.length > 1 ? '各自' : ''}最多 ${this.yuan(open[0].o.suggested_stake_amount, cur)}` : '';
      return out('open', 'sync', '', '', `${open.length} 個可下選項`, post);
    }
    return out('none', 'sync', `${dayWord}沒有可下的選項`);
  },
  /**
   * 決策中心可下（含需檢視）：有額度，而且國際盤檢核支持。全站只有這種選項用紅色。
   * decision-v1 的快照沒有國際盤否決，所以檢核結果要另外看，不能只看 status_group。
   */
  isActionable(o) {
    return (o?.status_group === 'actionable' || o?.status_group === 'review') && this.anchorCheck(o)?.state === 'supported';
  },
  /** 模型過線的選項為什麼不能下：「模型過線 16 個：9 個國際盤不支持，7 個無法檢核。」只數已物化的 decision_status */
  crossingBreakdown(board) {
    const crossing = this.decisionOpps(board).map(({ o }) => o).filter((o) => this.isCrossing(o));
    if (!crossing.length) return '';
    const n = (f) => crossing.filter(f).length;
    const is = (s) => (o) => o.decision_status === s;
    const known = ['anchor_not_supported', 'anchor_unavailable', 'already_recorded', 'stale_odds', 'risk_cap_reached'];
    const parts = [
      [n((o) => this.isActionable(o)), '個可下'], [n(is('anchor_not_supported')), '個國際盤不支持'],
      [n(is('anchor_unavailable')), '個無法檢核'], [n(is('already_recorded')), '個已記錄'], [n(is('stale_odds')), '個賠率過舊'],
      [n(is('risk_cap_reached')), '個額度用完'], [n((o) => !this.isActionable(o) && !known.includes(o.decision_status)), '個有其他限制'],
    ].filter(([k]) => k).map(([k, t]) => `${k} ${t}`);
    return `模型過線 ${crossing.length} 個：${parts.join('，')}。`;
  },
  /** 資料新鮮度要列的元件：台彩盤口、預測、傷病、賽程，其他來源異常時才加列（個人資金與曝險不算來源） */
  freshnessComponents(health) {
    const core = ['taiwan_odds', 'predictions', 'injuries', 'schedule'];
    const comps = health?.components || [];
    const bad = (c) => ['error', 'blocked', 'stale'].includes(c.status);
    return [
      ...core.map((k) => comps.find((c) => c.key === k)).filter(Boolean),
      ...comps.filter((c) => !core.includes(c.key) && !['bankroll', 'actual_exposure'].includes(c.key) && bad(c)),
    ];
  },
  /** system_health 各元件的中文名稱（頁尾列出異常來源用；沒有對照時用 API 的 label） */
  HEALTH_NAME: {
    taiwan_odds: '台彩賠率', predictions: '模型預測', injuries: '傷病報告', schedule: '賽程與比分',
    odds_api: '國際盤（診斷）', pricing: '定價', sizing: '理論注碼', paper_strategy: '前瞻驗證策略',
    decision_board: '決策資料', bankroll: '策略資金', actual_exposure: '實際下注彙總',
  },
  HEALTH_STATE: { healthy: '正常', waiting: '等待中', stale: '過期', blocked: '受阻', not_configured: '未設定', error: '錯誤' },
  /**
   * 讓 overall 變成 degraded 的元件（伺服器 readiness() 以 error、blocked、stale、not_configured 判定），
   * 回傳 [{ key, name, status, state }]；overall 不是 degraded 時回傳空陣列。
   */
  healthCauses(health) {
    if (health?.overall !== 'degraded') return [];
    return (health.components || [])
      .filter((c) => ['error', 'blocked', 'stale', 'not_configured'].includes(c.status))
      .map((c) => ({ key: c.key, name: this.HEALTH_NAME[c.key] || c.label || c.key, status: c.status, state: this.HEALTH_STATE[c.status] || c.status }));
  },

  /* ---------------- 模型戰績（SPEC §8）：只顯示 Python 報告已算好的數字 ---------------- */
  /** 大標：依 Wilson 下限（modelVerdict）；沒有樣本回傳等待中的說法 */
  performanceHeadline(wl) {
    const v = this.modelVerdict(wl);
    if (!v) return { kind: 'waiting', text: '本季的預測成績還在等資料' };
    const n = Number(wl.n);
    if (v === 'worse') return { kind: v, text: `近 ${n} 場，模型沒有比擲硬幣準` };
    if (v === 'slight') return { kind: v, text: `近 ${n} 場，模型只比擲硬幣好一點` };
    return { kind: v, text: `近 ${n} 場，模型猜對 ${(Number(wl.accuracy) * 100).toFixed(1)}%` };
  },
  /* ---------------- 把握度實際命中率（Python 物化的 confidence_bins，這裡只顯示） ---------------- */
  CONFIDENCE_ZH: { sure: '有把握', lean: '略看好', even: '五五波' },
  HIT_KEY: 'nba.hitRates.v1',
  confidenceRange(key) {
    const [hi, lo] = [Math.round(this.PROB_SURE * 100), Math.round(this.PROB_LEAN * 100)];
    return { sure: `勝率 ${hi}% 以上`, lean: `勝率 ${lo}% 到 ${hi}%`, even: `勝率不到 ${lo}%` }[key] || '';
  },
  /** 首頁與戰績頁讀到報告時留一份在這台裝置，單場頁直接用，不必多發請求 */
  saveHitRates(row) {
    const bins = row?.report?.evaluations?.final_t60?.win_logistic?.confidence_bins;
    try {
      if (!Array.isArray(bins) || row.stale) localStorage.removeItem(this.HIT_KEY);
      else localStorage.setItem(this.HIT_KEY, JSON.stringify({ at: row.generated_at, bins }));
    } catch { /* 無痕或封鎖儲存：單場頁只顯示連結 */ }
  },
  /** 超過 24 小時的不用 */
  readHitRates() {
    try {
      const v = JSON.parse(localStorage.getItem(this.HIT_KEY) || 'null');
      const age = Date.now() - new Date(v?.at).getTime();
      return Array.isArray(v?.bins) && age >= 0 && age < 24 * 3600 * 1000 ? v.bins : null;
    } catch { return null; }
  },
  /** 單場頁勝率旁的一句話：同樣把握的比賽最近猜對幾場；沒有資料回傳空字串 */
  hitRateText(prob, bins) {
    const key = this.confidenceCategory(prob);
    const b = (bins || []).find((x) => x.key === key);
    if (!b || !Number(b.n)) return '';
    return `近 14 天，${this.confidenceRange(key)}的預測有 ${b.n} 場，猜對 ${b.hits} 場（${this.pct(b.accuracy)}）${Number(b.n) < 30 ? '，場數還少' : ''}。`;
  },
  /** Brier 尺標：左 0.250、右 0.200（越右越準），超出貼齊邊緣；回傳 0–1 的位置 */
  BRIER_AXIS: [0.25, 0.2],
  brierPos(b) {
    if (b === null || b === undefined || !Number.isFinite(Number(b))) return null;
    const [l, r] = this.BRIER_AXIS;
    return Math.min(1, Math.max(0, (l - Number(b)) / (l - r)));
  },
  /**
   * 尺標標籤分層：boxes 依 x 由左到右排好，每個是標籤實際佔的 { left, right }（px）。
   * 第 0 層在線上方、第 1 層在線下方，再來是上方第二排、下方第二排……
   * 先照順序交錯上下（i % 2），放不下才往外找第一個不會和同層前一個標籤重疊（含 gap）的層。
   */
  labelLanes(boxes, gap = 12) {
    const lastRight = [];
    return boxes.map((b, i) => {
      const fits = (l) => lastRight[l] === undefined || lastRight[l] + gap <= b.left;
      let lane = fits(i % 2) ? i % 2 : 0;
      while (!fits(lane)) lane += 1;
      lastRight[lane] = b.right;
      return lane;
    });
  },
  SHADOW_TARGET_ZH: { margin: '分差', total: '全場總分', h1_margin: '半場分差', h1_total: '半場總分' },
  /** 影子實驗：標題依狀態（不可寫成已通過）、說明句依各項誤差差距（影子 − 正式，負值 = 影子較準） */
  shadowSummary(s) {
    if (!s || s.status === 'NOT_ACTIVATED') return { heading: '影子實驗還沒啟用', text: '' };
    const heading = s.status === 'READY_FOR_REVIEW' ? '影子實驗可以檢視了' : '影子實驗還不能換上線';
    const rows = Object.keys(this.SHADOW_TARGET_ZH).map((t) => ({ t, d: s.paired_mae_delta?.[t]?.candidate_minus_baseline }))
      .filter((r) => r.d !== null && r.d !== undefined && Number.isFinite(Number(r.d)));
    const n = s.n_adjusted_pairs ?? 0;
    if (!rows.length || !n) return { heading, text: `${s.version} 還沒有套用校正的已完賽樣本，不能判斷有沒有變準。` };
    const better = rows.filter((r) => Number(r.d) < 0).map((r) => this.SHADOW_TARGET_ZH[r.t]);
    const rest = rows.length - better.length;
    const pre = `${s.version} 在 ${n} 場套用校正後，`;
    if (!better.length) return { heading, text: `${pre}${rows.length} 項誤差都沒有變小。` };
    if (!rest) return { heading, text: `${pre}${rows.length} 項誤差都變小。` };
    return { heading, text: `${pre}只有${better.join('、')}的誤差變小，另外 ${rest} 項持平或略差。` };
  },

  /** 球員實力並行測試：滿 100 場才顯示比較，避免太早下結論。數字都由 Python 算好 */
  IMPACT_SHOW_FROM: 100,
  impactSummary(s, name = '球員實力') {
    if (!s || !s.timings) return null;
    const t = Object.values(s.timings);
    const n = Math.min(...t.map((x) => Number(x.n) || 0));
    const need = s.review_min_pairs;
    if (s.status === 'READY_FOR_REVIEW') {
      const ok = Object.values(s.checks || {}).length > 0 && Object.values(s.checks).every(Boolean);
      return { heading: `${name}測試可以檢視了`, show: true, text: ok ? `已比較 ${n} 場，符合換上條件；是否換上由使用者決定。` : `已比較 ${n} 場，還不符合換上條件，維持現行模型。` };
    }
    const show = n >= this.IMPACT_SHOW_FROM;
    return { heading: `${name}測試中`, show, text: `已比較 ${n} 場，滿 ${need} 場才檢視要不要換上。${show ? '下面的差距仍可能只是運氣。' : `滿 ${this.IMPACT_SHOW_FROM} 場後會顯示比較結果。`}` };
  },

  /* ---------------- 傷病、系統狀態（SPEC §10）：沒有設計稿，照 token 換樣式 ---------------- */
  /** 傷病狀態的字重等級：確定缺陣最重 */
  injuryWeight(status) {
    return { Out: 'is-out', Doubtful: 'is-doubtful', Questionable: 'is-questionable' }[status] || 'is-light';
  },
  /** 傷病頁大標：teams 為 /api/injuries/today 的 teams，dayWord 如「今天」或「12/18」 */
  injuriesHeadline(teams, dayWord, nGames = null) {
    const all = teams || [];
    if (nGames === 0) return { kind: 'no_games', text: `${dayWord}沒有 NBA 比賽`, lede: '' };
    const list = all.filter((t) => !t.report_pending);
    const waiting = all.length - list.length;
    const keyOut = list.reduce((s, t) => s + (Number(t.key_players_out) || 0), 0);
    const reports = list.reduce((s, t) => s + ((t.players || []).length), 0);
    if (!list.length) return { kind: 'empty', text: `${dayWord}還沒有傷病申報`, lede: `NBA 官方在賽前一天當地 17:00 前申報，之後賽前會多次更新；這裡每 30 分鐘更新一次。${waiting ? `下面 ${waiting} 隊是上一次申報的狀態。` : ''}` };
    const lede = `${list.length} 隊、${reports} 名球員。主力缺陣是指先發球員確定缺陣或很可能缺陣。${waiting ? `另外 ${waiting} 隊還沒申報這場，不算在內。` : ''}`;
    if (keyOut) return { kind: 'key_out', text: `${dayWord}有 ${keyOut} 名主力缺陣`, lede };
    return { kind: 'none', text: `${dayWord}沒有主力缺陣`, lede };
  },
  /** 系統狀態：會影響今天預測或盤口的異常（與頁首「資料異常」同一個判斷） */
  sourceIssue(s) {
    return !!s && s.operational !== false && (['stale', 'warning', 'blocked'].includes(s.state) || s.health === 'error');
  },
  /** 系統狀態排序：異常的即時來源 → 其他即時來源（依健康程度）→ 歷史與未使用來源 */
  sortSources(sources) {
    const sev = { error: 0, warn: 1, unknown: 2, ok: 3 };
    const rank = (s) => (this.sourceIssue(s) ? 0 : s.operational !== false ? 1 : 2);
    return [...(sources || [])].sort((a, b) => rank(a) - rank(b) || (sev[a.health] ?? 2) - (sev[b.health] ?? 2)
      || String(a.display_name || a.source_key).localeCompare(String(b.display_name || b.source_key)));
  },
  /** 系統狀態大標 */
  statusHeadline(sources) {
    const list = sources || [];
    if (!list.length) return { kind: 'empty', text: '還沒有資料來源紀錄' };
    const bad = list.filter((s) => this.sourceIssue(s)).length;
    return bad ? { kind: 'issue', text: `${bad} 個即時來源需要處理` } : { kind: 'ok', text: '即時資料來源都正常' };
  },

  /* ---------------- 我的帳本（SPEC §9）：以 Python 物化的 actual_performance 為準 ---------------- */
  DAY_START_REASON: { first_qualified_opportunity: '第一個合格機會出現時凍結', first_recorded_bet: '第一筆下注記錄時凍結' },
  /** 已結算筆數（勝、敗、退款；作廢的結果不算） */
  settledCount(p) {
    return p ? (Number(p.wins) || 0) + (Number(p.losses) || 0) + (Number(p.pushes) || 0) : 0;
  },
  /** 資金摘要仍代表目前的注單與資金（沒有附狀態的舊回應視為有效）；不是的話不能顯示額度 */
  bankrollCurrent(bankroll) {
    const st = bankroll?.summary_state;
    return !st || st.status === 'current';
  },
  /**
   * 帳本大標：回傳 { kind, line1, line2 }。
   * bankroll：/api/bankroll（configured、summary）；perf：actual_performance；
   * nBets / nPending：目前有效注單與待結算筆數（API 列表；物化摘要剛異動時比 perf 新）。
   */
  ledgerHeadline(bankroll, perf, nBets, nPending) {
    const cur = bankroll?.account?.currency || 'TWD';
    const yuan = (v) => this.yuan(v, cur);
    if (bankroll && bankroll.configured === false) return { kind: 'no_bankroll', line1: '還沒有設定資金，', line2: '先建立初始資金' };
    if (!perf) {
      return nBets ? { kind: 'computing', line1: `${nBets} 筆注單，`, line2: '結算結果還在計算' }
        : { kind: 'computing', line1: '帳本還在計算，', line2: '約一分鐘內更新' };
    }
    const settled = this.settledCount(perf);
    const n = Number(perf.n_bets) || 0;
    if (!n && !nBets) {
      const money = this.bankrollCurrent(bankroll) ? bankroll?.summary?.current_bankroll : null;
      return { kind: 'empty', line1: '還沒有注單，', line2: money != null ? `資金 ${yuan(money)}` : '資金摘要還在計算' };
    }
    if (!settled) {
      // 列表已有結算但物化摘要還沒重算：不說「還沒有結算結果」
      const fresh = nBets != null && nPending != null && nBets > nPending;
      return { kind: 'pending', line1: `${nPending ?? (Number(perf.pending) || n)} 筆待結算，`, line2: fresh ? '結算結果約一分鐘內更新' : '還沒有結算結果' };
    }
    const wl = `${perf.wins} 勝 ${perf.losses} 敗${Number(perf.pushes) ? ` ${perf.pushes} 和` : ''}`;
    const pnl = Math.round(Number(perf.realized_pnl) || 0);
    const line2 = pnl > 0 ? `目前賺 ${yuan(pnl)}` : pnl < 0 ? `目前賠 ${yuan(-pnl)}` : '目前打平';
    return { kind: 'settled', line1: `${settled} 筆結算，${wl}，`, line2 };
  },
  /** 已結算不到 30 筆時固定提醒（SPEC §9.2） */
  smallSampleText(p) {
    const n = this.settledCount(p);
    return n < 30 ? `${n} 筆太少，還看不出策略好壞` : '';
  },

  /** 前瞻命中率的說法：worse（命中率 < 50%）/ slight（Wilson 下限 ≤ 50%）/ better；樣本不足回傳 null */
  modelVerdict(wl) {
    if (!wl || !Number(wl.n) || wl.accuracy === null || wl.accuracy === undefined) return null;
    if (Number(wl.accuracy) < 0.5) return 'worse';
    const lo = Array.isArray(wl.accuracy_wilson_95) ? Number(wl.accuracy_wilson_95[0]) : NaN;
    if (!Number.isFinite(lo) || lo <= 0.5) return 'slight';
    return 'better';
  },

  /* ---------------------------- 讀屏訊息 ---------------------------- */
  /** 換日期、重新整理後念出結果；背景自動更新不要呼叫，避免一直打斷 */
  announce(text) {
    const el = document.getElementById('nba-live');
    if (!el) return;
    el.textContent = '';
    setTimeout(() => { el.textContent = text; }, 100);
  },

  /* ---------------------------- 捲動區 ---------------------------- */
  /**
   * 手機上單排、可左右滑的按鈕列：還有內容在畫面外的那一側淡出，選取的按鈕捲進畫面。
   * 全部放得下時不加任何效果。
   */
  scrollHint(el) {
    if (!el) return;
    const sync = () => {
      el.classList.toggle('has-left', el.scrollLeft > 2);
      el.classList.toggle('has-right', el.scrollLeft + el.clientWidth < el.scrollWidth - 2);
    };
    const on = el.querySelector('[aria-pressed="true"]');
    if (on && el.scrollWidth > el.clientWidth) {
      const [a, b] = [on.getBoundingClientRect(), el.getBoundingClientRect()];
      if (a.right > b.right - 28) el.scrollLeft += a.right - b.right + 28;
      else if (a.left < b.left + 28) el.scrollLeft -= b.left + 28 - a.left;
    }
    el.addEventListener('scroll', sync, { passive: true });
    sync();
  },
  /**
   * 表格外框 .p-scroll[data-scroll-label]：只有內容真的超出寬度、需要左右捲動時，
   * 才加 role="region"、tabindex="0" 和「…，可左右捲動」，讓鍵盤能捲動；
   * 不需要捲動（例如窄螢幕改成直排）時拿掉，避免讀屏與 Tab 多停一次。正在聚焦的不拿掉。
   */
  syncScrollRegions(root = document) {
    root.querySelectorAll('.p-scroll[data-scroll-label]').forEach((el) => {
      if (el.scrollWidth > el.clientWidth + 1) {
        el.setAttribute('role', 'region');
        el.setAttribute('tabindex', '0');
        el.setAttribute('aria-label', `${el.dataset.scrollLabel}，可左右捲動`);
      } else if (document.activeElement !== el) {
        el.removeAttribute('role');
        el.removeAttribute('tabindex');
        el.removeAttribute('aria-label');
      }
    });
  },

  /* ---------------------------- 驗證 ---------------------------- */
  async currentUser() {
    try {
      const d = await this.get('/api/auth/me');
      return d.authenticated ? d.user : null;
    } catch { return null; }
  },

  async renderAuthBox() {
    const box = document.getElementById('auth-box');
    if (!box) return null;
    const user = await this.currentUser();
    box.innerHTML = user
      ? `<span class="site-auth-email">${this.esc(user.email)}</span>
         <button type="button" id="logout-btn" class="p-btn">登出</button>`
      : `<a href="${location.pathname === '/login' ? '/login' : `/login?next=${encodeURIComponent(location.pathname + location.search)}`}" class="p-btn">登入</a>`;
    const out = document.getElementById('logout-btn');
    if (out) out.onclick = async () => {
      await this.post('/api/auth/logout');
      location.href = '/login';
    };
    return user;
  },
};

document.addEventListener('DOMContentLoaded', () => {
  NBA.renderAuthBox();
  NBA.syncNavDay();
  // 頁面腳本重畫內容或視窗寬度改變後，重新判斷哪些表格需要捲動（每個畫面更新最多一次）
  let queued = false;
  const sync = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; NBA.syncScrollRegions(); });
  };
  // 分頁切換、<details> 展開只改 hidden／open 屬性，也要重新判斷（本函式只改 role／tabindex／aria-label，不會自己觸發）
  if (window.MutationObserver) {
    new MutationObserver(sync).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'open'] });
  }
  window.addEventListener('resize', sync);
  sync();
});
window.NBA = NBA;

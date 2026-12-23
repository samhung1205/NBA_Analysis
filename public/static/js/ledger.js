/**
 * 我的帳本（docs/redesign/SPEC.md §9）：合併原 bets.js（注單）與 bankroll.js（策略資金）
 * ------------------------------------------------------------
 * 摘要以 Python 物化的 actual_performance / bankroll summary 為準；這裡只顯示與送出使用者輸入。
 * 注單與資金異動都是 append-only 稽核資料：結算、作廢、更正、出金、調整、沖銷都先確認；錯了只能更正或沖銷。
 */

(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => NBA.esc(s);
  const page = $('ledger-page');
  const betsRoot = $('bets-root');
  const formWrap = $('bet-form-wrap');
  const filtersEl = $('ledger-filters');
  const chartEl = $('ledger-chart');
  const summaryEl = $('bankroll-summary');
  const tablesEl = $('bankroll-tables');
  const brForm = $('bankroll-form');

  /* ------------------------------ 常數 ------------------------------ */

  const MARKETS = [['ml', '不讓分'], ['spread', '讓分'], ['total', '大小分'], ['h1_ml', '上半場不讓分'], ['h1_spread', '上半場讓分'], ['h1_total', '上半場大小分']];
  const SIDES_FOR = { ml: ['home', 'away'], spread: ['home', 'away'], total: ['over', 'under'], h1_ml: ['home', 'away', 'draw'], h1_spread: ['home', 'away'], h1_total: ['over', 'under'] };
  const NEEDS_LINE = { spread: true, total: true, h1_spread: true, h1_total: true };
  const RESULTS = [['pending', '待結算'], ['win', '贏'], ['lose', '輸'], ['push', '和局退款'], ['void', '取消']];
  const RECORD_STATUS = { voided: '已作廢', superseded: '已更正', deleted: '已刪除' };
  const GAME_STATE = { live: '進行中', final: '已結束', postponed: '延賽', scheduled: '未開賽' };
  const TYPE = { initial_funding: '初始資金', deposit: '存入', withdrawal: '提出', adjustment: '手動調整', reversal: '沖銷', bet_settlement: '注單結算損益', bet_settlement_reversal: '結算沖銷' };
  const BR_ERROR = {
    recalculation_pending: '資金正在重新計算，請約一分鐘後再試（不以過期餘額判斷出金）',
    exceeds_available_bankroll: '出金金額大於可用資金（已扣除未結算下注）',
    risk_state_changed: '另一個操作剛更新了資金，請重新整理後再試',
  };

  const label = (arr, v) => (arr.find((x) => x[0] === v) || [v, v])[1];
  const newRequestId = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
  const localNow = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const num = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
  const cur = () => bankroll?.account?.currency || 'TWD';
  const yuan = (v) => NBA.yuan(v, cur());
  const md = (d) => NBA.monthDay(d);
  const short = (abbr) => NBA.teamShort({ abbr });
  const sideText = (sel, home, away) => sel === 'home' ? short(home) : sel === 'away' ? short(away)
    : sel === 'over' ? '大' : sel === 'under' ? '小' : sel === 'draw' ? '和局' : sel;
  const optionText = (b) => {
    const line = b.line != null && NEEDS_LINE[b.market] ? `${NBA.NBSP}${NBA.lineText(b.line, /spread$/.test(b.market))}` : '';
    return `${label(MARKETS, b.market)}　${sideText(b.selection, b.home_abbr, b.away_abbr)}${line}`;
  };

  /* ------------------------------ 狀態 ------------------------------ */

  let bankroll = null;      // /api/bankroll
  let betsData = null;      // /api/bets（有效注單）
  let inactiveBets = null;  // include_inactive=1 時才讀
  let games = [];
  let tab = page.dataset.defaultTab === 'bankroll' ? 'bankroll' : 'bets';
  let filter = 'all';
  let brFlash = null;
  // 注單先顯示最近 PAGE 筆，「顯示更多」每次再加 PAGE 筆；切換篩選時重新從 PAGE 筆開始
  const PAGE = 20;
  let shown = PAGE;
  // 手動記錄表單在表格下方的寬度（主區塊窄於 700px，與 style.css 的 .lg-panel 斷點一致）
  const formBelow = () => (page.clientWidth || window.innerWidth) < 1178;

  /* ------------------------------ 大標與摘要 ------------------------------ */

  function perf() { return bankroll?.actual_performance || betsData?.actual_performance || null; }

  function renderHero() {
    const p = perf();
    const nBets = (betsData?.bets || []).length;
    const h = NBA.ledgerHeadline(bankroll, p, nBets, betsData ? betsData.bets.filter((b) => b.result === 'pending').length : undefined);
    $('ledger-headline').innerHTML = `${esc(h.line1)}<br>${esc(h.line2)}`;
    const settled = NBA.settledCount(p);
    const stat = (k, v) => `<div class="lg-stat"><dt>${k}</dt><dd class="p-num">${v}</dd></div>`;
    $('ledger-stats').innerHTML = p ? `<dl class="lg-stats">
      ${stat('已結算', `${settled} 筆`)}
      ${stat('勝 / 敗', `${p.wins ?? 0} / ${p.losses ?? 0}`)}
      ${stat('投注額', esc(yuan(p.total_staked_graded ?? 0)))}
      ${stat('報酬率', num(p.actual_yield) ? esc(NBA.signedPct(p.actual_yield, 1)) : '—')}
    </dl>` : '';
    const state = $('ledger-state');
    const pendingState = !!bankroll && !NBA.bankrollCurrent(bankroll);
    state.hidden = !pendingState;
    state.innerHTML = !pendingState ? '' : bankroll.summary_state.status === 'stale'
      ? `${NBA.alertTag('過期')} 資金摘要超過 10 分鐘沒有更新，更新前不顯示額度。`
      : `${NBA.alertTag('更新中')} 剛有異動，約一分鐘內更新。`;
    watchRecalc(pendingState);
    $('ledger-headline').closest('.lg-hero-main').querySelector('.lg-note')?.remove();
    if (p && h.kind === 'settled') {
      $('ledger-stats').insertAdjacentHTML('afterend', `<p class="p-note lg-note">你的實際下注紀錄，不是模型策略的成績（可能包含手動、超額確認或舊版注單）。</p>`);
    }
  }

  function renderSummary() {
    if (!bankroll || bankroll.status === 'unavailable') {
      summaryEl.innerHTML = bankroll ? '<p class="p-note">策略資金資料表還沒建立。</p>' : '';
      return;
    }
    if (!bankroll.configured) {
      summaryEl.innerHTML = `<h2 class="lg-cap-label">可用資金</h2><p class="lg-cap-big"><span class="lg-cap-num p-num">—</span></p>
        <p class="p-note">還沒有設定策略資金。到「資金異動」建立初始資金後，決策中心才會產生可下金額。</p>`;
      return;
    }
    const s = bankroll.summary;
    if (!s) { summaryEl.innerHTML = '<h2 class="lg-cap-label">可用資金</h2><p class="p-note">資金摘要還在計算（每分鐘更新一次）。</p>'; return; }
    const used = Number(s.daily_risk_used_fraction);
    const cap = Number(s.daily_risk_cap_fraction);
    const share = Number.isFinite(used) && cap > 0 ? Math.min(1, Math.max(0, used / cap)) : 0;
    const day = !bankroll.summary_betting_day || bankroll.summary_betting_day === NBA.tpeDateStr(0) ? '今日' : `${md(bankroll.summary_betting_day)} `;
    // 剛有異動或太久沒更新：舊的可用資金、剩餘額度、未結算都不是有效數字，和決策中心一樣改成「—」
    const valid = NBA.bankrollCurrent(bankroll);
    const usedText = `${day}已用 ${NBA.pct(used, 2)}${valid ? '' : `，上限 ${NBA.pct(cap, 0)}（上次計算）`}`;
    summaryEl.innerHTML = `
      <h2 class="lg-cap-label">可用資金</h2>
      <p class="lg-cap-big"><span class="lg-cap-num p-num">${valid ? NBA.wholeAmount(s.available_bankroll) : '—'}</span> <span class="lg-cap-unit">${!valid ? '重新計算中，更新前不顯示' : cur() === 'TWD' ? '元' : esc(cur())}</span></p>
      <div class="dc-meter" role="img" aria-label="${esc(`這個投注日已用 ${NBA.pct(used, 2)}，上限 ${NBA.pct(cap, 0)}${valid ? '' : '（上次計算）'}`)}"><span style="width:${(share * 100).toFixed(1)}%"></span></div>
      <div class="dc-cap-foot"><span>${esc(usedText)}${valid ? `，額度剩 ${esc(yuan(s.remaining_risk_budget_amount))}` : ''}</span>${valid ? `<span>未結算 ${esc(yuan(s.committed_open_stake))}</span>` : ''}</div>`;
  }

  /** 重新計算期間每分鐘讀一次資金摘要，算完就停；最多 10 次，只更新大標與額度，不動注單和填到一半的表單 */
  let recalcTimer = null;
  let recalcTries = 0;
  function watchRecalc(pending) {
    clearTimeout(recalcTimer);
    if (!pending) { recalcTries = 0; return; }
    if (recalcTries >= 10) return;
    recalcTimer = setTimeout(async () => {
      if (document.visibilityState !== 'visible') { watchRecalc(true); return; }
      recalcTries += 1;
      try { bankroll = await NBA.get('/api/bankroll'); } catch { /* 讀不到就維持「—」，下一分鐘再試 */ }
      renderHero();
      renderSummary();
    }, 60000);
  }

  function renderCounts() {
    const active = betsData?.bets || [];
    page.querySelector('[data-count="bets"]').textContent = betsData ? active.length : '';
    page.querySelector('[data-count="bankroll"]').textContent = bankroll?.ledger ? bankroll.ledger.length : '';
  }

  /* ------------------------------ 分頁 ------------------------------ */

  function setTab(next, focus = false) {
    tab = next;
    for (const t of ['bets', 'bankroll']) {
      const b = $(`lg-tab-${t}`);
      b.setAttribute('aria-selected', String(t === next));
      b.tabIndex = t === next ? 0 : -1;
      $(`lg-panel-${t}`).hidden = t !== next;
    }
    filtersEl.hidden = next !== 'bets';
    if (focus) $(`lg-tab-${next}`).focus();
  }
  page.querySelector('.lg-tabs').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-tab]');
    if (b) setTab(b.dataset.tab);
  });
  page.querySelector('.lg-tabs').addEventListener('keydown', (ev) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(ev.key)) return;
    ev.preventDefault();
    setTab(tab === 'bets' ? 'bankroll' : 'bets', true);
  });

  /* ------------------------------ 注單 ------------------------------ */

  const FILTERS = [['all', '全部'], ['pending', '待結算'], ['settled', '已結算'], ['inactive', '已作廢']];
  function filteredBets() {
    const active = betsData?.bets || [];
    if (filter === 'pending') return active.filter((b) => b.result === 'pending');
    if (filter === 'settled') return active.filter((b) => b.result !== 'pending');
    if (filter === 'inactive') return (inactiveBets || []).filter((b) => (b.record_status || 'active') !== 'active');
    return active;
  }
  function renderFilters() {
    const active = betsData?.bets || [];
    const counts = {
      all: active.length, pending: active.filter((b) => b.result === 'pending').length,
      settled: active.filter((b) => b.result !== 'pending').length,
      inactive: inactiveBets ? inactiveBets.filter((b) => (b.record_status || 'active') !== 'active').length : null,
    };
    filtersEl.innerHTML = FILTERS.map(([k, t]) => `<button type="button" class="dc-filter" data-filter="${k}" aria-pressed="${filter === k}">${t}${counts[k] != null ? ` <span class="p-num">${counts[k]}</span>` : ''}</button>`).join('');
  }
  filtersEl.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-filter]');
    if (!b) return;
    filter = b.dataset.filter;
    shown = PAGE;
    if (filter === 'inactive' && !inactiveBets) await loadInactive();
    renderFilters();
    renderBets();
    filtersEl.querySelector(`[data-filter="${filter}"]`)?.focus();
  });

  function pnlOf(b) {
    const active = (b.record_status || 'active') === 'active';
    if (!active || b.result === 'pending' || !num(b.payout) || !num(b.stake)) return null;
    return Number(b.payout) - Number(b.stake);
  }

  function betRow(b) {
    const active = (b.record_status || 'active') === 'active';
    const comp = b.legacy ? 'legacy' : b.strategy_compliance;
    const pnl = pnlOf(b);
    const matchup = `${short(b.away_abbr)} @ ${short(b.home_abbr)}`;
    const state = b.game_status === 'final' && num(b.home_pts) ? `${b.away_pts} 比 ${b.home_pts}` : GAME_STATE[b.game_status] || '';
    const ref = num(b.reference_decimal_odds) && Number(b.reference_decimal_odds) !== Number(b.odds) ? `，平台看到 ${NBA.odds(b.reference_decimal_odds)}` : '';
    const what = `#${b.id} ${matchup} ${optionText(b)}`;
    const result = active ? label(RESULTS, b.result) : RECORD_STATUS[b.record_status] || b.record_status;
    const actions = active
      ? `<button type="button" class="lg-act" data-fix="${b.id}" aria-label="更正 ${esc(what)}">更正</button>
         <button type="button" class="lg-act" data-void="${b.id}" aria-label="作廢 ${esc(what)}">作廢</button>
         <button type="button" class="lg-act" data-settle="${b.id}" aria-label="手動結算 ${esc(what)}">結算</button>`
      : `<span class="lg-why">${esc(String(b.void_reason || '').replace(/^corrected:/, '更正：'))}</span>`;
    return `<tr class="${active ? '' : 'is-inactive'}">
      <td class="lg-c-date p-num" data-label="日期">${esc(md(NBA.betDay(b)))}</td>
      <th scope="row" class="lg-c-pick">
        <span class="lg-pick">${esc(optionText(b))}</span>
        <span class="lg-pick-sub">${esc(matchup)}${state ? `，${esc(state)}` : ''}</span>
        <span class="lg-pick-sub">${esc(NBA.COMPLIANCE_TEXT[comp] || comp || '—')}${esc(ref)}${b.settlement_source === 'manual' ? '，手動結算' : ''}</span>
      </th>
      <td class="t-num" data-label="賠率">${NBA.odds(b.odds)}</td>
      <td class="t-num" data-label="金額">${esc(NBA.wholeAmount(b.stake))}</td>
      <td class="t-num lg-pnl" data-label="損益">${pnl == null ? '—' : esc(NBA.signedInt(pnl))}</td>
      <td class="lg-c-result${b.result === 'win' && active ? ' is-win' : ''}" data-label="結果">${esc(result)}</td>
      <td class="lg-c-act"${active ? '' : ' data-label="原因"'}>${actions}</td>
    </tr>`;
  }

  function renderBets() {
    if (!betsData) return;
    const list = filteredBets();
    const any = (betsData.bets || []).length;
    if (!any && filter === 'all') {
      betsRoot.innerHTML = `<div class="lg-empty"><h2 class="lg-h2">還沒有注單</h2>
        <p class="p-body">在台彩下注後，從決策中心按「記錄下注」，會一起保存當時的賠率、機率和額度。其他下注可以用${formBelow() ? '下方' : '右邊'}的表單手動補記。</p>
        <a class="p-btn-primary" href="/decision">去決策中心</a></div>`;
      chartEl.innerHTML = '';
      return;
    }
    const empty = { pending: '沒有待結算的注單。', settled: '還沒有已結算的注單。', inactive: '沒有已作廢或已更正的紀錄。', all: '沒有注單。' }[filter];
    const visible = list.slice(0, shown);
    const rest = list.length - visible.length;
    const more = rest > 0
      ? `<div class="lg-more"><button type="button" class="p-btn" data-more>顯示更多</button><span class="p-note">已顯示 ${visible.length} 筆，還有 ${rest} 筆</span></div>`
      : '';
    betsRoot.innerHTML = list.length ? `<div class="p-scroll" data-scroll-label="注單"><table class="p-table lg-table lg-bets">
        <caption class="sr-only">注單，新的在前</caption>
        <thead><tr><th scope="col">日期</th><th scope="col">選項</th><th scope="col" class="t-num">賠率</th><th scope="col" class="t-num">金額</th><th scope="col" class="t-num">損益</th><th scope="col">結果</th><th scope="col" class="lg-c-act">紀錄</th></tr></thead>
        <tbody>${visible.map(betRow).join('')}</tbody></table></div>
      ${more}
      <p class="p-note">更正會建立一筆新紀錄取代舊的，作廢會留下原因。兩種都不會刪掉原始紀錄；手動結算每次變更也都會記錄。</p>`
      : `<p class="p-body lg-none">${empty}</p>`;
    renderChart();
  }

  function renderChart() {
    const curve = betsData?.pnl_curve || [];
    const note = NBA.smallSampleText(perf());
    if (!curve.length) { chartEl.innerHTML = ''; return; }
    // 以實際寬度畫（不拉伸文字）；上方留給數值標籤、下方留給負值標籤與日期
    const W = Math.max(280, Math.round(chartEl.clientWidth || 640)); const H = 260; const padX = 28; const padTop = 40; const padBottom = 64;
    const vals = [0, ...curve.map((p) => Number(p.cumulative_pnl) || 0)];
    const max = Math.max(...vals); const min = Math.min(...vals);
    const span = max - min || 1;
    const x = (i) => padX + (i * (W - padX * 2)) / Math.max(1, curve.length);
    const y = (v) => padTop + ((max - v) * (H - padTop - padBottom)) / span;
    const pts = [[x(0), y(0)], ...curve.map((p, i) => [x(i + 1), y(Number(p.cumulative_pnl) || 0)])];
    const last = curve.length - 1;
    const hi = curve.reduce((a, p, i) => (Number(p.cumulative_pnl) > Number(curve[a].cumulative_pnl) ? i : a), 0);
    const lo = curve.reduce((a, p, i) => (Number(p.cumulative_pnl) < Number(curve[a].cumulative_pnl) ? i : a), 0);
    // 標出最後一筆、最高、最低；兩點太近（例如最低點就是倒數第二筆）時只留優先的那個，數字和日期才不會疊在一起
    const kept = [];
    for (const i of [last, hi, lo]) {
      if (kept.includes(i)) continue;
      if (kept.every((k) => Math.abs(pts[k + 1][0] - pts[i + 1][0]) >= 72)) kept.push(i);
    }
    const marks = kept.map((i) => {
      const v = Math.round(Number(curve[i].cumulative_pnl));
      const [px, py] = pts[i + 1];
      const above = v >= 0;
      return `<circle class="lg-ch-dot" cx="${px}" cy="${py}" r="5"></circle>
        <text class="lg-ch-val" x="${px}" y="${above ? py - 12 : py + 24}" text-anchor="middle">${esc(NBA.signedInt(v))}</text>
        <text class="lg-ch-x" x="${px}" y="${H - 4}" text-anchor="middle">${esc(NBA.tpe(curve[i].placed_at).slice(0, 5))}</text>`;
    }).join('');
    const final = Math.round(Number(curve[last].cumulative_pnl));
    chartEl.innerHTML = `<section class="lg-chart" aria-labelledby="lg-chart-h">
      <div class="lg-chart-head"><h2 class="lg-h3" id="lg-chart-h">累積損益</h2>${note ? `<p class="p-note">${esc(note)}</p>` : ''}</div>
      <svg class="lg-ch" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(`累積損益：${curve.length} 筆已結算，目前 ${NBA.signedInt(final)} 元`)}" >
        <line class="lg-ch-zero" x1="0" x2="${W}" y1="${y(0)}" y2="${y(0)}"></line>
        <text class="lg-ch-x" x="0" y="${y(0) - 6}">0 元</text>
        <polyline class="lg-ch-line" points="${pts.map((p) => p.join(',')).join(' ')}"></polyline>
        ${marks}
      </svg></section>`;
  }

  /* ------------------------------ 注單操作（沿用既有對話框） ------------------------------ */

  const allBets = () => [...(betsData?.bets || []), ...(inactiveBets || [])];
  const byId = (id) => allBets().find((x) => String(x.id) === String(id));
  const betSummary = (b) => `<dl class="dc-kv dc-kv-small lg-dlg-kv">
      <div><dt>注單</dt><dd>#${b.id}，${esc(short(b.away_abbr))} @ ${esc(short(b.home_abbr))}</dd></div>
      <div><dt>選項</dt><dd>${esc(optionText(b))}</dd></div>
      <div><dt>賠率 / 金額</dt><dd class="p-num">${NBA.odds(b.odds)} / ${esc(yuan(b.stake))}</dd></div>
    </dl>`;

  function openSettle(b) {
    NBA.dialog({
      title: `手動結算 #${b.id}`,
      body: `${betSummary(b)}
        <label class="rec-field"><span>結果</span><select name="result" class="inp">
          ${RESULTS.map(([v, t]) => `<option value="${v}"${b.result === v ? ' selected' : ''}>${t}</option>`).join('')}</select></label>
        <p class="p-note">手動結算會留下稽核紀錄；之後仍可改回，但每次變更都會被記錄。</p>`,
      confirmText: '確認結算',
      onConfirm: async (form) => {
        if (form.result.value === b.result) throw new Error('結果沒有變更');
        try { await NBA.patch(`/api/bets/${b.id}`, { result: form.result.value }); } catch (e) { throw new Error(e.data?.message || e.message); }
        flash(`已把 #${b.id} 的結果改成「${label(RESULTS, form.result.value)}」。${RECALC_NOTE}`);
        reload();
      },
    });
  }

  function confirmVoid(b) {
    NBA.dialog({
      title: `作廢注單 #${b.id}？`,
      body: `${betSummary(b)}
        <label class="rec-field"><span>作廢原因（必填；紀錄不會刪除，會保留稽核軌跡）</span>
          <input name="reason" type="text" maxlength="300" required class="inp" /></label>`,
      confirmText: '作廢這筆',
      onConfirm: async (form) => {
        const reason = form.reason.value.trim();
        if (!reason) { form.reason.focus(); throw new Error('請填寫作廢原因'); }
        try { await NBA.post(`/api/bets/${b.id}/void`, { reason }); } catch (e) { throw new Error(e.data?.message || e.message); }
        flash(`已作廢 #${b.id}，紀錄移到「已作廢」。${RECALC_NOTE}`);
        reload();
      },
    });
  }

  function openCorrection(b) {
    const requestId = newRequestId();
    let needConfirm = null;
    const dlg = NBA.dialog({
      title: `更正注單 #${b.id}`,
      body: `${betSummary(b)}
        <p class="p-note">更正會建立一筆新紀錄並把舊紀錄標為「已更正」，不會覆寫原紀錄。</p>
        <div class="rec-fields">
          <label class="rec-field"><span>更正後賠率</span><input name="odds" type="number" inputmode="decimal" step="0.01" min="1.01" value="${esc(b.odds)}" class="inp" /></label>
          <label class="rec-field"><span>更正後金額</span><input name="stake" type="number" inputmode="numeric" step="1" min="1" value="${esc(b.stake)}" class="inp" /></label>
          ${b.line != null ? `<label class="rec-field rec-wide"><span>更正後盤線</span><input name="line" type="number" inputmode="decimal" step="0.5" value="${esc(b.line)}" class="inp" /></label>` : ''}
          <label class="rec-field rec-wide"><span>更正原因（必填）</span><input name="reason" type="text" maxlength="300" class="inp" /></label>
        </div>
        <div class="corr-confirm"></div>`,
      confirmText: '建立更正',
      onConfirm: async (form, { root }) => {
        const odds = Number(form.odds.value);
        const stake = Number(form.stake.value);
        const reason = form.reason.value.trim();
        if (!(odds > 1)) { form.odds.focus(); throw new Error('賠率請填大於 1 的十進位數字'); }
        if (!(stake > 0)) { form.stake.focus(); throw new Error('金額請填大於 0 的數字'); }
        if (form.line && (form.line.value === '' || !Number.isFinite(Number(form.line.value)))) { form.line.focus(); throw new Error('請填盤線'); }
        if (!reason) { form.reason.focus(); throw new Error('請填寫更正原因'); }
        const payload = { odds, stake, reason, client_request_id: requestId };
        if (form.line) payload.line = Number(form.line.value);
        if (needConfirm) {
          if (!form.querySelector('[name=ack]')?.checked) throw new Error('請先勾選確認');
          payload.confirm_override = true;
        }
        let res;
        try {
          res = await NBA.post(`/api/bets/${b.id}/correction`, payload);
        } catch (e) {
          if (e.status === 409 && e.data?.error === 'confirmation_required') {
            needConfirm = e.data;
            root.querySelector('.corr-confirm').innerHTML = `<div class="rec-confirm">${NBA.confirmationHtml(e.data, { stake, currency: cur() })}
              <label class="rec-check"><input name="ack" type="checkbox" class="check" />我確認更正後的內容就是實際下注</label></div>`;
            root.querySelector('.dlg-msg').textContent = '需要確認後再送出一次';
            // 送出列黏在底部，先把確認區捲到中間，勾選框才不會被蓋住
            root.querySelector('.corr-confirm').scrollIntoView({ block: 'center' });
            root.querySelector('[name=ack]').focus({ preventScroll: true });
            return false;
          }
          throw new Error(e.data?.message || e.message);
        }
        // 舊的那筆已被取代，焦點改放到新紀錄的「更正」
        if (res?.id) refocus = { attr: 'data-fix', id: String(res.id) };
        flash(`已更正：新紀錄 #${res?.id ?? ''} 取代 #${b.id}。${RECALC_NOTE}`);
        reload();
      },
    });
    // 確認的是當時送出的內容：改了數字就要重新送出一次，先前的勾選不能沿用
    ['odds', 'stake', 'line'].forEach((n) => dlg.form[n]?.addEventListener('input', () => {
      if (!needConfirm) return;
      needConfirm = null;
      dlg.root.querySelector('.corr-confirm').innerHTML = '';
      dlg.root.querySelector('.dlg-msg').textContent = '內容已改，請再送出一次';
    }));
  }

  /** 更正、作廢、結算成功後留在表格上方的訊息（role="status"，讀屏會念），下一次操作時換掉 */
  const RECALC_NOTE = '額度與資金約一分鐘內更新。';
  function flash(text) { $('ledger-flash').textContent = text; }

  // 對話框關閉後表格會重畫：把焦點還給同一筆的同一個按鈕（找不到就給分頁）
  let refocus = null;
  function restoreFocus() {
    if (!refocus || (document.activeElement && document.activeElement !== document.body)) return;
    // 原本那筆已不在列表（作廢、結算後被篩掉）：放到成功訊息上，畫面會捲到那裡
    const el = betsRoot.querySelector(`[${refocus.attr}="${refocus.id}"]`) || ($('ledger-flash').textContent ? $('ledger-flash') : $(`lg-tab-${tab}`));
    refocus = null;
    el?.focus();
  }
  betsRoot.addEventListener('click', (ev) => {
    if (ev.target.closest('[data-more]')) {
      // 顯示更多：焦點移到新出現的第一筆，鍵盤使用者不會跳回頁首
      const first = shown;
      shown += PAGE;
      renderBets();
      const cell = betsRoot.querySelectorAll('tbody tr')[first]?.querySelector('th');
      if (cell) { cell.tabIndex = -1; cell.focus(); }
      return;
    }
    const t = ev.target.closest('[data-fix],[data-void],[data-settle]');
    if (!t) return;
    const attr = ['data-fix', 'data-void', 'data-settle'].find((a) => t.hasAttribute(a));
    refocus = { attr, id: t.getAttribute(attr) };
    flash('');
    const b = byId(t.dataset.fix || t.dataset.void || t.dataset.settle);
    if (!b) return;
    if (t.dataset.fix) openCorrection(b);
    else if (t.dataset.void) confirmVoid(b);
    else openSettle(b);
  });

  /* ------------------------------ 手動記錄表單 ------------------------------ */

  let pendingConfirm = null;
  function renderBetForm() {
    const preselect = new URLSearchParams(location.search).get('game_id');
    const gameById = (id) => games.find((g) => String(g.id) === String(id));
    const firstOpen = games.find((g) => g.status === 'scheduled');
    const selectedId = preselect && gameById(preselect) ? preselect : firstOpen ? String(firstOpen.id) : '';
    const options = games.map((g) => `<option value="${g.id}"${String(g.id) === selectedId ? ' selected' : ''}>${esc(NBA.tpe(g.date_utc).replace(/\(.\)/, ''))}　${esc(NBA.teamShort(g.away))} @ ${esc(NBA.teamShort(g.home))}${g.status !== 'scheduled' && GAME_STATE[g.status] ? `（${GAME_STATE[g.status]}）` : ''}</option>`).join('');
    formWrap.innerHTML = `
    <form id="bet-form" class="lg-form" novalidate>
      <h2 class="lg-h2">手動記錄下注</h2>
      <label class="rec-field"><span>比賽</span>
        <select name="game_id" required class="inp">${options || '<option value="">（今明兩日沒有賽程）</option>'}</select></label>
      <div class="rec-fields">
        <label class="rec-field"><span>玩法</span><select name="market" required class="inp">${MARKETS.map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select></label>
        <label class="rec-field"><span>方向</span><select name="selection" required class="inp"></select></label>
        <label class="rec-field rec-wide" id="line-wrap"><span>盤線（台彩單上的數字，例如 −5.5、228.5）</span>
          <input name="line" type="number" inputmode="decimal" step="0.5" class="inp" /></label>
        <label class="rec-field"><span>台彩實際賠率</span><input name="odds" type="number" inputmode="decimal" step="0.01" min="1.01" required class="inp" /></label>
        <label class="rec-field"><span>金額（${cur() === 'TWD' ? '元' : esc(cur())}）</span><input name="stake" type="number" inputmode="numeric" step="1" min="1" required class="inp" /></label>
      </div>
      <label class="rec-field"><span>下注時間，留空就是現在</span><input name="placed_at" type="datetime-local" max="${localNow()}" class="inp" /></label>
      <label class="rec-field"><span>下注管道</span><select name="source" class="inp"><option value="twsport">台灣運彩</option><option value="other">其他</option></select></label>
      <label class="rec-field"><span>備註（選填）</span><input name="note" type="text" maxlength="200" class="inp" /></label>
      <div id="bet-confirm"></div>
      <button type="submit" class="p-btn-primary lg-submit">新增紀錄</button>
      <p id="form-msg" class="rec-msg" role="status"></p>
      <p class="p-note">手動紀錄也會計入當日和同場額度。選讓分或大小分時，會多一欄填盤線。決策中心的機會請在那裡按「記錄下注」，會保留當時的盤口與額度對照。</p>
    </form>`;
    const form = $('bet-form');
    form.dataset.requestId = newRequestId();
    const clearConfirm = () => { pendingConfirm = null; $('bet-confirm').innerHTML = ''; };
    const syncSides = () => {
      const g = gameById(form.game_id.value);
      const allowed = SIDES_FOR[form.market.value] || ['home', 'away'];
      const prev = form.selection.value;
      const name = (v) => (v === 'home' ? `主隊　${g ? NBA.teamShort(g.home) : ''}` : v === 'away' ? `客隊　${g ? NBA.teamShort(g.away) : ''}` : v === 'over' ? '大分' : v === 'under' ? '小分' : '和局（上半場三向）');
      form.selection.innerHTML = allowed.map((v) => `<option value="${v}">${esc(name(v))}</option>`).join('');
      if (allowed.includes(prev)) form.selection.value = prev;
      const needLine = !!NEEDS_LINE[form.market.value];
      $('line-wrap').hidden = !needLine;
      form.line.required = needLine;
      if (!needLine) form.line.value = '';
      clearConfirm();
    };
    form.market.addEventListener('change', syncSides);
    form.game_id.addEventListener('change', syncSides);
    // 改了金額 / 賠率 / 盤線就要重新驗證，先前的確認不能沿用
    ['odds', 'stake', 'line', 'placed_at'].forEach((n) => form[n].addEventListener('input', clearConfirm));
    syncSides();

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const msg = $('form-msg');
      const say = (kind, text) => NBA.showMessage(msg, 'rec-msg', kind, text);
      const fail = (text, el) => { say('error', text); el && el.focus(); };
      const odds = Number(form.odds.value);
      const stake = Number(form.stake.value);
      if (!form.game_id.value) return fail('請選擇比賽', form.game_id);
      if (NEEDS_LINE[form.market.value] && (form.line.value === '' || !Number.isFinite(Number(form.line.value)))) return fail('這個玩法需要填盤線（台彩單上的數字）', form.line);
      if (!(odds > 1)) return fail('賠率請填大於 1 的十進位數字（例如台彩單上的 1.85）', form.odds);
      if (!(stake > 0)) return fail('金額請填大於 0 的數字', form.stake);
      if (form.placed_at.value && new Date(form.placed_at.value).getTime() > Date.now() + 5 * 60000) return fail('下注時間不能在未來', form.placed_at);
      const payload = {
        game_id: Number(form.game_id.value), market: form.market.value, selection: form.selection.value,
        line: NEEDS_LINE[form.market.value] ? Number(form.line.value) : null, odds, stake,
        note: form.note.value || null, source: form.source.value || 'twsport',
        placed_at: form.placed_at.value ? new Date(form.placed_at.value).toISOString() : undefined,
        client_request_id: form.dataset.requestId,
      };
      if (pendingConfirm) {
        const ack = $('bet-ack');
        if (!ack || !ack.checked) return fail('請先勾選確認', ack);
        payload.confirm_override = true;
        payload.override_reason = ($('bet-reason')?.value || '').trim();
        if (pendingConfirm.requires_reason && !payload.override_reason) return fail('請填寫原因', $('bet-reason'));
      }
      const btn = form.querySelector('[type=submit]');
      btn.disabled = true;
      say('', '送出中…');
      try {
        const res = await NBA.post('/api/bets', payload);
        const comp = res.bet?.strategy_compliance;
        clearConfirm();
        form.reset();
        form.dataset.requestId = newRequestId();
        syncSides();
        say('ok', `${res.replay ? '這筆先前已記錄' : '已記錄'} #${res.id}${comp ? `（${NBA.COMPLIANCE_TEXT[comp] || comp}）` : ''}；摘要約一分鐘內更新。`);
        reload();
      } catch (e) {
        if (e.status === 409 && e.data?.error === 'confirmation_required') {
          pendingConfirm = e.data;
          $('bet-confirm').innerHTML = `<div class="rec-confirm">${NBA.confirmationHtml(e.data, { stake, currency: cur() })}
              <label class="rec-check"><input id="bet-ack" type="checkbox" class="check" />我確認這是已在外部完成的實際下注</label>
              ${e.data.requires_reason ? '<label class="rec-field"><span>原因（必填）</span><input id="bet-reason" type="text" maxlength="300" class="inp" /></label>' : ''}</div>`;
          say('warn', '需要確認後再送出一次');
          $('bet-ack').focus();
        } else {
          fail(e.data?.message || e.message || '送出失敗，請稍後再試（同一筆重送不會重複建立）');
        }
      } finally {
        btn.disabled = false;
      }
    });
  }

  /* ------------------------------ 資金異動 ------------------------------ */

  function renderBankrollTables() {
    if (!bankroll || bankroll.status === 'unavailable') {
      tablesEl.innerHTML = bankroll ? `<div class="p-error" role="alert"><p>${NBA.alertTag('錯誤')} <strong>策略資金資料表還沒建立。</strong>需要先更新伺服器的資料庫。</p></div>` : '';
      return;
    }
    if (!bankroll.configured) {
      tablesEl.innerHTML = `<div class="lg-empty"><h2 class="lg-h2">還沒有資金紀錄</h2>
        <p class="p-body">策略資金是你手動維護的金額，不連結銀行或台彩帳戶。用${formBelow() ? '下方' : '右邊'}的表單建立初始資金後，決策中心才會產生可下金額；每個投注日的起始資金在當天第一次需要時凍結。</p></div>`;
      return;
    }
    const ls = bankroll.ledger || [];
    const ds = bankroll.day_snapshots || [];
    const who = { user: '你', pipeline: '系統結算' };
    tablesEl.innerHTML = `
      <section aria-labelledby="lg-ledger-h">
        <h2 class="lg-h3" id="lg-ledger-h">異動紀錄</h2>
        <div class="p-scroll" data-scroll-label="資金異動紀錄"><table class="p-table lg-table">
          <caption class="sr-only">資金異動紀錄，只能新增，供稽核</caption>
          <thead><tr><th scope="col">#</th><th scope="col">時間</th><th scope="col">類型</th><th scope="col" class="t-num">金額</th><th scope="col">關聯</th><th scope="col">原因</th><th scope="col">來源</th></tr></thead>
          <tbody>${ls.map((e) => `<tr><td class="p-num">${e.id}</td><td>${esc(NBA.tpe(e.recorded_at))}</td><th scope="row">${esc(TYPE[e.entry_type] || e.entry_type)}</th>
            <td class="t-num">${e.amount == null ? '沖銷原筆' : esc(NBA.wholeAmount(e.amount))}</td>
            <td>${e.bet_id ? `注單 #${e.bet_id}` : ''}${e.reverses_entry_id ? `沖銷 #${e.reverses_entry_id}` : ''}</td>
            <td class="t-wrap lg-reason">${esc(e.reason || '')}</td><td>${esc(who[e.recorded_by] || e.recorded_by)}</td></tr>`).join('')}</tbody>
        </table></div>
        <p class="p-note">紀錄只能新增，不能修改或刪除；錯了請用「沖銷」。金額合計和可用資金由系統計算，約一分鐘更新一次。</p>
      </section>
      <section aria-labelledby="lg-days-h" class="lg-days">
        <h2 class="lg-h3" id="lg-days-h">每日起始資金</h2>
        ${ds.length ? `<div class="p-scroll" data-scroll-label="每日起始資金"><table class="p-table lg-table">
          <caption class="sr-only">每個投注日凍結的起始資金，不可修改</caption>
          <thead><tr><th scope="col">投注日</th><th scope="col" class="t-num">起始資金</th><th scope="col" class="t-num">帳上餘額</th><th scope="col" class="t-num">扣除未結算</th><th scope="col">凍結時間</th><th scope="col">原因</th></tr></thead>
          <tbody>${ds.map((d) => `<tr><th scope="row" class="p-num">${esc(d.betting_day)}</th><td class="t-num">${esc(yuan(d.day_start_bankroll))}</td><td class="t-num">${esc(yuan(d.ledger_balance))}</td>
            <td class="t-num">${esc(yuan(d.open_stake_excluded))}</td><td>${esc(NBA.tpe(d.basis_as_of))}</td><td>${esc(NBA.DAY_START_REASON[d.established_reason] || NBA.reasonText(d.established_reason))}</td></tr>`).join('')}</tbody>
        </table></div>` : '<p class="p-body">還沒有凍結任何投注日。</p>'}
      </section>`;
  }

  function renderBankrollForm() {
    if (!bankroll || bankroll.status === 'unavailable') { brForm.innerHTML = ''; return; }
    const first = !bankroll.configured;
    const userEntries = (bankroll.ledger || []).filter((e) => e.recorded_by === 'user' && e.entry_type !== 'reversal');
    const requestId = newRequestId();
    brForm.innerHTML = `
    <form id="entry-form" class="lg-form" novalidate>
      <h2 class="lg-h2">${first ? '建立策略資金' : '新增資金異動'}</h2>
      <div class="rec-fields">
        <label class="rec-field"><span>類型</span><select name="entry_type" class="inp">
          ${first ? '<option value="initial_funding">初始資金</option>' : ['deposit', 'withdrawal', 'adjustment', 'reversal'].map((t) => `<option value="${t}">${TYPE[t]}</option>`).join('')}
        </select></label>
        <label class="rec-field" id="amount-wrap"><span>金額</span><input name="amount" type="number" inputmode="decimal" step="0.01" class="inp" /></label>
        ${first ? '<label class="rec-field"><span>幣別</span><input name="currency" value="TWD" maxlength="3" class="inp" /></label>' : ''}
        <label class="rec-field rec-wide" id="reverse-wrap" hidden><span>沖銷哪一筆</span>
          <select name="reverses_entry_id" class="inp">${userEntries.map((e) => `<option value="${e.id}">#${e.id} ${esc(TYPE[e.entry_type])} ${esc(yuan(e.amount))}</option>`).join('')}</select></label>
      </div>
      <label class="rec-field"><span>原因（調整、沖銷必填）</span><input name="reason" type="text" maxlength="300" class="inp" /></label>
      <button type="submit" class="p-btn-primary lg-submit">${first ? '建立資金' : '送出異動'}</button>
      <p id="entry-msg" class="rec-msg${brFlash ? (brFlash.ok ? ' is-ok' : ' is-error') : ''}" role="status">${brFlash ? `${brFlash.ok ? '' : `${NBA.alertTag('錯誤')} `}${esc(brFlash.text)}` : ''}</p>
      <p class="p-note">金額一律填正數，方向由類型決定；手動調整可以是負數。提出、調整、沖銷會先請你確認。</p>
    </form>`;
    brFlash = null;
    const form = $('entry-form');
    const sync = () => {
      const t = form.entry_type.value;
      $('reverse-wrap').hidden = t !== 'reversal';
      $('amount-wrap').hidden = t === 'reversal';
    };
    form.entry_type.addEventListener('change', sync);
    sync();
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const msg = $('entry-msg');
      const fail = (text, el) => { NBA.showMessage(msg, 'rec-msg', 'error', text); el && el.focus(); };
      const t = form.entry_type.value;
      const reason = form.reason.value.trim();
      const payload = { entry_type: t, reason: reason || null, client_request_id: requestId };
      if (t === 'reversal') {
        if (!form.reverses_entry_id.value) return fail('目前沒有可沖銷的使用者異動');
        payload.reverses_entry_id = Number(form.reverses_entry_id.value);
      } else {
        const a = form.amount.value === '' ? NaN : Number(form.amount.value);
        if (!Number.isFinite(a)) return fail('請填金額（數字）', form.amount);
        if (t === 'adjustment' ? a === 0 : a <= 0) return fail(t === 'adjustment' ? '調整金額不能是 0（可為負數）' : '金額請填大於 0 的數字；方向由類型決定', form.amount);
        payload.amount = a;
      }
      if ((t === 'adjustment' || t === 'reversal') && !reason) return fail(`${TYPE[t]}需要填寫原因`, form.reason);
      if (form.currency) payload.currency = form.currency.value.toUpperCase();
      const send = async () => {
        try {
          await NBA.post('/api/bankroll/entries', payload);
          // 成功訊息跨過重新載入保留（表單會重建）
          brFlash = { ok: true, text: `已記錄${TYPE[t]}${payload.amount != null ? ' ' + yuan(payload.amount) : ''}；資金摘要約一分鐘內更新。` };
          reload();
        } catch (e) {
          throw new Error(BR_ERROR[e.data?.error] || e.data?.message || e.message);
        }
      };
      // 出金 / 調整 / 沖銷會減少或改寫資金基準：先回顯金額再確認
      if (t === 'withdrawal' || t === 'adjustment' || t === 'reversal') {
        const target = t === 'reversal' ? (bankroll.ledger || []).find((e) => String(e.id) === String(payload.reverses_entry_id)) : null;
        NBA.dialog({
          title: `確認${TYPE[t]}？`,
          body: `<dl class="dc-kv dc-kv-small lg-dlg-kv">
              <div><dt>類型</dt><dd>${esc(TYPE[t])}</dd></div>
              ${t === 'reversal' ? `<div><dt>沖銷</dt><dd>#${target?.id ?? payload.reverses_entry_id} ${esc(TYPE[target?.entry_type] || '')} ${esc(yuan(target?.amount))}</dd></div>`
                : `<div><dt>金額</dt><dd class="p-num">${esc(yuan(payload.amount))}</dd></div>`}
              ${reason ? `<div><dt>原因</dt><dd>${esc(reason)}</dd></div>` : ''}
            </dl><p class="p-note">紀錄不可修改或刪除；錯了只能再沖銷。</p>`,
          confirmText: `確認${TYPE[t]}`,
          onConfirm: send,
        });
        return;
      }
      msg.className = 'rec-msg';
      msg.textContent = '送出中…';
      try { await send(); } catch (e) { fail(e.message); }
    });
  }

  /* ------------------------------ 載入 ------------------------------ */

  async function loadInactive() {
    try {
      const d = await NBA.get('/api/bets?include_inactive=1');
      inactiveBets = d.bets || [];
    } catch (e) {
      inactiveBets = [];
      betsRoot.innerHTML = `<div class="p-error" role="alert"><p>${NBA.alertTag('錯誤')} <strong>已作廢的紀錄沒有載入。</strong>${esc(e.message)}</p></div>`;
    }
  }

  function showError(where, text) {
    return `<div class="p-error" role="alert"><p>${NBA.alertTag('錯誤')} <strong>${esc(where)}沒有載入。</strong>伺服器回應：${esc(text)}。請稍後重試。</p>
      <button type="button" class="p-btn" data-retry>重試</button></div>`;
  }

  async function reload() {
    const [br, bets] = await Promise.allSettled([NBA.get('/api/bankroll'), NBA.get('/api/bets')]);
    if ([br, bets].some((r) => r.status === 'rejected' && r.reason?.status === 401)) { gate(); return; }
    bankroll = br.status === 'fulfilled' ? br.value : null;
    betsData = bets.status === 'fulfilled' ? bets.value : null;
    if (filter === 'inactive' || inactiveBets) await loadInactive();
    renderHero();
    renderSummary();
    renderCounts();
    renderFilters();
    if (betsData) { renderBets(); restoreFocus(); } else { betsRoot.innerHTML = showError('注單', bets.reason?.message || ''); chartEl.innerHTML = ''; }
    if (br.status === 'rejected') {
      summaryEl.innerHTML = '';
      tablesEl.innerHTML = showError('策略資金', br.reason?.message || '');
      brForm.innerHTML = '';
    } else {
      renderBankrollTables();
      if (!$('entry-form') || brFlash) {
        const rebuilt = !!$('entry-form');
        renderBankrollForm();
        // 送出成功後表單重建：焦點留在新表單的送出鈕，讀屏會念出狀態訊息
        if (rebuilt && document.activeElement === document.body) $('entry-form')?.querySelector('[type=submit]')?.focus();
      }
    }
  }

  function gate() {
    $('ledger-body').hidden = true;
    const next = encodeURIComponent(location.pathname + location.search);
    $('ledger-gate').innerHTML = `<div class="lg-gate"><h1 class="p-h1">登入後才能看我的帳本</h1>
      <p class="p-lede">注單、資金和損益都是你的私人資料，只給登入的使用者看。</p>
      <a class="p-btn-primary" href="/login?next=${next}">前往登入</a></div>`;
  }

  page.addEventListener('click', (ev) => { if (ev.target.closest('[data-retry]')) reload(); });
  // 寬度改變時重畫累積損益圖（圖以實際像素寬度繪製）
  let chartW = 0;
  if (window.ResizeObserver) {
    new ResizeObserver(([e]) => {
      const w = Math.round(e.contentRect.width);
      if (w && Math.abs(w - chartW) > 8) { chartW = w; if (betsData) renderChart(); }
    }).observe(chartEl);
  }

  (async function init() {
    const user = await NBA.currentUser();
    if (!user) { gate(); return; }
    try {
      const [t1, t2] = await Promise.all([NBA.get(`/api/games?date=${NBA.tpeDateStr(0)}`), NBA.get(`/api/games?date=${NBA.tpeDateStr(1)}`)]);
      games = [...(t1.games || []), ...(t2.games || [])];
    } catch { games = []; }
    await reload();
    renderBetForm();
    renderBankrollForm();
    // 還沒設定資金時，/ledger 直接打開「資金異動」讓使用者建立初始資金
    if (bankroll && bankroll.configured === false && page.dataset.defaultTab !== 'bankroll' && !(betsData?.bets || []).length) setTab('bankroll');
  })();
})();

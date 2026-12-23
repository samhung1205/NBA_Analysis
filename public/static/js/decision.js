/**
 * 決策中心（docs/redesign/SPEC.md §7；Phase D.5）
 * ------------------------------------------------------------
 * 只顯示 /api/decision-board（Python 物化）的結果：EV / Kelly / exposure / 剩餘額度全部由 Python 計算，
 * 這裡只做攤平、排序、篩選後的呈現與格式化（不做任何風險數學）。
 * capacity_valid 不是 true 時不顯示任何可下金額。平台不會自動下注：使用者在台灣運彩下注後，回來按「記錄下注」。
 */

(function () {
  const $ = (id) => document.getElementById(id);
  const headlineEl = $('decision-headline');
  const ledeEl = $('decision-lede');
  const banner = $('decision-banner');
  const ctaExtra = $('decision-cta-extra');
  const syncBtn = $('twsport-sync-button');
  const summaryEl = $('decision-summary');
  const gamesEl = $('decision-games');
  const evidenceEl = $('decision-evidence');
  const healthEl = $('decision-health');
  const modalRoot = $('record-modal-root');
  const dock = $('decision-dock');
  const picker = $('decision-date');
  const tabs = document.querySelectorAll('[data-dday]');
  // modal 掛在 body 下，開啟時才能把其餘頁面設為 inert（焦點不會跑到背景）
  document.body.appendChild(modalRoot);
  // 日期寫在網址（?date=），手機分頁被系統回收或重新整理後仍回到同一個 betting day
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const urlDate = new URLSearchParams(location.search).get('date');
  let currentDate = DATE_RE.test(urlDate || '') ? urlDate : NBA.tpeDateStr(0);
  let autoDate = !DATE_RE.test(urlDate || ''); // 沒有指定日期：今天的比賽都打完時改看明天
  let board = null;
  let loadSeq = 0;
  let lastLoadedAt = 0;
  let resumeAfterLoad = false;
  // 從單場頁過來時只列那一場（?game=）
  const urlGame = new URLSearchParams(location.search).get('game');
  let filterKey = /^\d+$/.test(urlGame || '') ? `game:${urlGame}` : 'all';
  let selKey = null;

  /*
   * 記錄草稿（只存在這台裝置）：去台彩下注途中被打斷、分頁被回收時，回來可以接著填。
   * 保留同一個 client_request_id：若上次其實已送出但沒收到回應，重送會被伺服器辨識為同一筆（replay），不會重複建立。
   */
  const DRAFT_KEY = 'nba.decision.recordDraft.v1';
  const DRAFT_TTL_MS = 12 * 3600 * 1000;
  function readDraft() {
    try {
      const d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
      if (!d || !d.request_id || Date.now() - d.saved_at > DRAFT_TTL_MS) { clearDraft(); return null; }
      return d;
    } catch { return null; }
  }
  function saveDraft(d) { try { localStorage.setItem(DRAFT_KEY, JSON.stringify({ ...d, saved_at: Date.now() })); } catch { /* 無痕或封鎖儲存：不影響記錄 */ } }
  function clearDraft() { try { localStorage.removeItem(DRAFT_KEY); } catch { /* 同上 */ } }

  // 選取列：同一個投注日重新整理或重開頁面後維持（只存在這個分頁）
  const SEL_KEY = 'nba.decision.selected.v1';
  function readSel(day) { try { const s = JSON.parse(sessionStorage.getItem(SEL_KEY) || 'null'); return s && s.day === day ? s.key : null; } catch { return null; } }
  // 明細放在哪：左右放得下時在右邊（side）；放不下時接在選取列下方（inline），一開始不展開，先看得到整份清單
  const page = $('decision-page');
  const layoutOf = (w) => (w > 1000 ? 'side' : w > 860 ? 'inline-wide' : 'inline');
  let layout = layoutOf(page.clientWidth || window.innerWidth);
  function saveSel(day, key) { try { sessionStorage.setItem(SEL_KEY, JSON.stringify({ day, key })); } catch { /* 不影響操作 */ } }

  // 跨物化穩定的機會鍵（opportunity id 依 snapshot 而變）：用於刷新後保留選取、焦點與草稿對應
  const oppKey = (o) => [o.game_id, o.market, o.side, o.bookmaker, o.display_line ?? ''].join('|');

  const esc = (s) => NBA.esc(s);
  const cur = () => (board?.bankroll || {}).currency || 'TWD';
  const yuan = (v) => NBA.yuan(v, cur());
  const pct = (v, d = 1) => (v == null || !Number.isFinite(Number(v)) ? '—' : NBA.pct(Number(v), d));
  const MARKET = NBA.MARKET_SHORT;
  const short = (t) => NBA.teamShort(t);
  const matchupShort = (g) => `${short(g.away)} @ ${short(g.home)}`;
  // 選項文字（純文字）：湖人 −3.5、小 112.5、湖人
  const sidePlain = (o, g) => {
    const s = o.side;
    const name = s === 'home' ? short(g.home) : s === 'away' ? short(g.away)
      : s === 'over' ? '大' : s === 'under' ? '小' : s === 'draw' ? '和局' : s;
    if (o.display_line == null || o.market_type === 'moneyline') return name;
    return `${name}${NBA.NBSP}${NBA.lineText(o.display_line, o.market_type === 'spread')}`;
  };
  const optionPlain = (o, g) => `${MARKET[o.market] || o.market} ${sidePlain(o, g)}`;
  const ago = (iso) => {
    if (!iso) return '—';
    return NBA.ago(Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  };
  const dayWord = (date) => (date === NBA.tpeDateStr(0) ? '今天' : date === NBA.tpeDateStr(1) ? '明天' : `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`);
  const isOpen = (o) => NBA.isActionable(o);
  const canRecordPrimary = (o) => !!o.capacity_valid && isOpen(o);

  /* ----------------------------- 大標 ----------------------------- */

  /** 大標下方的說明；需要警示標籤的情況回傳 { tag, text } */
  function ledeFor(h, d) {
    const rs = d.risk_state || {};
    switch (h.kind) {
      case 'no_games': return '選其他日期，或到今日賽事看賽程。';
      case 'not_materialized':
        return d.status === 'unavailable' ? '決策資料表還沒建立；下面只列賽程，不顯示任何金額。'
          : '決策資料每分鐘更新一次；產生前不顯示任何可下金額。';
      case 'recalculating': {
        const parts = [];
        if ((rs.reasons || []).some((r) => r !== 'materialization_stale')) parts.push('剛記錄的下注或資金異動還沒納入計算，約一分鐘內更新。');
        if (rs.materialization_stale) parts.push(`決策資料超過 10 分鐘沒有更新（最後確認 ${ago(d.last_confirmed_at)}）。`);
        return parts.join('') + '更新前不顯示可下金額，下面的期望值仍可參考。';
      }
      case 'no_bankroll': return '沒有策略資金就算不出可下金額；下面只列期望值，不顯示金額。';
      case 'no_odds': return '沒有台彩盤口就沒有可下的選項，也不會用國際盤代替。請在已開啟台彩頁面的 Chrome 按「同步台彩盤口」。';
      case 'stale': {
        const times = NBA.decisionOpps(d).filter(({ o }) => NBA.isCrossing(o)).map(({ o }) => o.odds_fetched_at).filter(Boolean).sort();
        return { tag: '賠率過舊', text: `台彩賠率是 ${times.length ? NBA.tpe(times[0], false) : '之前'} 抓的，目前可下額度是 0。同步後會重新計算期望值和額度。` };
      }
      case 'open': return `${NBA.crossingBreakdown(d)}可下，是模型和國際盤都算出正期望值；金額已扣掉你在這個投注日實際下的注，不保證獲利。在台彩下注後，回來按「記錄下注」。平台不會自動下注。`;
      default: return NBA.crossingBreakdown(d) || `台彩 ${NBA.decisionOpps(d).length} 個選項的期望值都不為正。`;
    }
  }

  function renderHero(d) {
    const h = NBA.decisionHeadline(d, dayWord(d.betting_day));
    const red = h.red ? `<span class="p-red">${esc(h.red)}</span>` : '';
    headlineEl.innerHTML = `${esc(h.line1)}${h.line1 && (h.pre || h.red || h.post) ? '<br>' : ''}${esc(h.pre)}${red}${esc(h.post)}`;
    const lede = ledeFor(h, d);
    ledeEl.innerHTML = lede.tag ? `${NBA.alertTag(lede.tag)} ${esc(lede.text)}` : esc(lede);
    setCta(h.action);
  }

  function setCta(action) {
    const sync = action === 'sync';
    syncBtn.classList.toggle('p-btn-primary', sync);
    syncBtn.classList.toggle('p-btn', !sync);
    ctaExtra.innerHTML = action === 'refresh' ? '<button type="button" class="p-btn-primary" data-act="refresh">重新整理</button>'
      : action === 'ledger' ? '<a class="p-btn-primary" href="/ledger">前往我的帳本</a>'
        : action === 'login' ? `<a class="p-btn-primary" href="/login?next=${encodeURIComponent(location.pathname + location.search)}">前往登入</a>` : '';
  }

  /** 大標下方的警示（沿用原 renderBanner 的條件；大標已說過的不再重複） */
  function renderBanner(d) {
    const items = []; // [警示標籤（可空）, 說明]
    const h = NBA.decisionHeadline(d, dayWord(d.betting_day));
    const rs = d.risk_state || {};
    if (rs.materialization_stale && h.kind !== 'recalculating') items.push(['過期', `決策資料超過 10 分鐘沒有更新（最後確認 ${esc(ago(d.last_confirmed_at))}），額度暫不視為有效。`]);
    if (d.bankroll && d.bankroll.configured === false && h.kind !== 'no_bankroll') items.push(['', '尚未設定策略資金：只顯示期望值，不產生可下金額。<a href="/ledger">前往我的帳本</a>']);
    if (d.actual_exposure?.incomplete) items.push(['資料不完整', '實際下注紀錄有缺漏，已下注比例可能低估，暫停新的可下額度。']);
    if (d.actual_exposure?.day_over_limit) items.push(['超過上限', `這個投注日已下注 ${pct(d.actual_exposure.day_fraction)}，超過上限 ${pct(d.actual_exposure.max_day_fraction, 0)}；剩餘 0（不修改已下注紀錄）。`]);
    if (d.system_health?.overall === 'degraded') items.push(['', '部分資料來源異常，頁尾「資料新不新鮮」列出是哪些來源。']);
    const draft = draftNotice(d);
    banner.innerHTML = draft || items.length
      ? `<ul class="dc-warn">${draft}${items.map(([c, m]) => `<li>${c ? `${NBA.alertTag(c)} ` : ''}${m}</li>`).join('')}</ul>` : '';
  }

  /** 找得到對應機會的草稿才回傳（先比 id，再比穩定鍵）；其他 betting day 的草稿回傳 null */
  function draftTarget(dr, d) {
    if (!dr || !d || dr.betting_day !== d.betting_day) return null;
    return findOpp(dr.opp_id) || findOppByKey(dr.key);
  }

  function draftNotice(d) {
    const dr = readDraft();
    if (!dr) return '';
    const otherDay = dr.betting_day !== d.betting_day;
    const hit = otherDay ? null : draftTarget(dr, d);
    const action = otherDay
      ? `<button type="button" class="p-btn" data-draft="goto">前往 ${esc(dr.betting_day)} 繼續</button>`
      : hit ? '<button type="button" class="p-btn" data-draft="resume">繼續記錄</button>'
        : `<a class="p-btn" href="/bets?game_id=${encodeURIComponent(dr.game_id)}">改用手動記錄</a>`;
    const gone = !otherDay && !hit ? '原選項已不在目前的清單，可能是盤口變動。' : '';
    return `<li class="dc-draft" role="status">
      <p>有一筆還沒送出的下注記錄：<strong>${esc(dr.label)}</strong>${otherDay ? `（${esc(dr.betting_day)}）` : ''}，${esc(ago(new Date(dr.saved_at).toISOString()))}填寫。${gone}</p>
      <span class="dc-draft-act">${action}<button type="button" class="p-btn" data-draft="discard">捨棄</button></span>
    </li>`;
  }

  /* ----------------------------- 額度區 ----------------------------- */

  function renderSummary(d) {
    const b = d.bankroll || {};
    const e = d.actual_exposure || {};
    const valid = !!d.risk_state?.capacity_valid;
    if (!d.materialized) { summaryEl.innerHTML = ''; return; }
    let big;
    let sub;
    if (b.configured === false) { big = '—'; sub = '尚未設定資金，<a href="/ledger">前往我的帳本</a>'; }
    else if (!valid) { big = '—'; sub = '重新計算中，更新前不顯示'; }
    else { big = NBA.wholeAmount(e.remaining_day_amount); sub = `元，可用資金 ${esc(yuan(b.available_bankroll))}`; }
    const used = Number(e.day_cap_used_share);
    const meter = e.day_fraction != null ? `
      <div class="dc-meter" role="img" aria-label="${esc(`這個投注日已用 ${pct(e.day_fraction)}，上限 ${pct(e.max_day_fraction, 0)}${valid ? '' : '（上次計算）'}`)}">
        <span style="width:${Number.isFinite(used) ? Math.min(100, Math.max(0, used * 100)).toFixed(1) : 0}%"></span>
      </div>
      <div class="dc-cap-foot"><span>已用 ${pct(e.day_fraction, 0)}，上限 ${pct(e.max_day_fraction, 0)}${valid ? '' : '（上次計算）'}</span>${valid && e.max_bet_amount != null ? `<span>單筆上限 ${esc(yuan(e.max_bet_amount))}</span>` : ''}</div>` : '';
    summaryEl.innerHTML = `
      <p class="dc-cap-label">${esc(dayWord(d.betting_day))}額度還剩</p>
      <p class="dc-cap-big"><span class="dc-cap-num p-num">${big}</span> <span class="dc-cap-sub">${sub}</span></p>
      ${meter}`;
  }

  /* ----------------------------- 選項表 ----------------------------- */

  function filters(rows, d) {
    // 額度重算或過期時不能說有幾個可下
    const openValid = !!d.risk_state?.capacity_valid;
    const count = (k) => (k === 'open' && !openValid ? 0 : NBA.decisionFilter(rows, k).length);
    const btn = (k, label) => {
      const n = count(k);
      return `<button type="button" class="dc-filter" data-filter="${esc(k)}" aria-pressed="${filterKey === k}"${n ? '' : ' disabled'}>${esc(label)} <span class="p-num">${k === 'open' && !openValid ? '—' : n}</span></button>`;
    };
    const games = (d.games || []).filter((g) => (g.taiwan || []).length);
    let per = '';
    if (games.length > 4) {
      per = `<label class="sr-only" for="dc-game-filter">只看一場比賽</label>
        <select id="dc-game-filter" class="p-select">
          <option value="">每一場</option>
          ${games.map((g) => `<option value="game:${g.game_id}"${filterKey === `game:${g.game_id}` ? ' selected' : ''}>${esc(matchupShort(g))}（${count(`game:${g.game_id}`)}）</option>`).join('')}
        </select>`;
    } else if (games.length > 1) {
      per = games.map((g) => btn(`game:${g.game_id}`, matchupShort(g))).join('');
    }
    return `<div class="dc-filters" role="group" aria-label="篩選選項">
      <div class="dc-filter-main">${btn('all', '全部選項')}${btn('open', '可下')}${btn('cross', '模型過線')}${btn('full', '全場')}${btn('h1', '上半場')}</div>
      ${per ? `<div class="dc-filter-games">${per}</div>` : ''}
    </div>`;
  }

  function optionRow(o, g, selected) {
    const k = esc(oppKey(o));
    const cross = NBA.isCrossing(o);
    const push = Number(o.push_prob) > 0;
    return `<tr class="${selected ? 'is-selected' : ''}${cross ? ' is-cross' : ''}${isOpen(o) ? ' is-go' : ''}" data-k="${k}">
      <td class="dc-c-wide">${esc(matchupShort(g))}</td>
      <td class="dc-c-wide">${esc(MARKET[o.market] || o.market)}</td>
      <th scope="row" class="dc-c-pick">
        <button type="button" class="dc-pick" data-sel="${k}" data-fk="sel|${k}" ${layout === 'side' ? `aria-pressed="${selected}"` : `aria-expanded="${selected}"`}>
          <span class="dc-pick-sub">${esc(matchupShort(g))}・${esc(MARKET[o.market] || o.market)}</span>
          <span class="dc-pick-main">${esc(sidePlain(o, g))}</span>
        </button>
      </th>
      <td class="t-num dc-c-wide">${NBA.odds(o.decimal_odds)}</td>
      <td class="t-num dc-c-wide">${push ? '—' : pct(o.raw_implied_prob)}</td>
      <td class="t-num t-model">${pct(o.model_prob)}</td>
      <td class="t-ev">${NBA.crossTag(o, { stale: NBA.isStaleOpp(o), actionable: isOpen(o) })}${anchorTag(o)}</td>
    </tr>`;
  }

  /** 選項列的國際盤檢核：只標模型過線的選項 */
  function anchorTag(o) {
    const a = NBA.anchorCheck(o);
    return a?.label && NBA.isCrossing(o) ? `<span class="dc-anchor-tag">${esc(a.label)}</span>` : '';
  }

  /** 明細的國際盤檢核 */
  function anchorDetail(o) {
    const a = NBA.anchorCheck(o);
    if (!a) return '';
    const head = `<h3 class="dc-h3">國際盤檢核</h3>`;
    if (a.state === 'unavailable') return `${head}<p class="p-note">無法檢核：${esc(a.why)}${NBA.isCrossing(o) ? '，所以不可下' : ''}。</p>`;
    const text = {
      unsupported: '用國際盤換算後不是正期望值，模型可能看錯，所以不可下。',
      supported: '用國際盤換算後也是正期望值。',
      none: '',
    }[a.state];
    return `${head}<dl class="dc-kv"><div class="dc-kv-strong"><dt>${esc(a.label || '用國際盤算的期望值')}</dt><dd class="p-num">${esc(NBA.signedPct(a.ev))}</dd></div></dl>
      <p class="p-note">${text}${a.books ? `至少 ${esc(a.books)} 家國際盤的中位數，` : ''}換算成台彩這個盤口與賠率。</p>`;
  }

  function missingNotes(d) {
    const labels = d.labels?.taiwan_odds || {};
    const list = (d.games || []).filter((g) => !(g.taiwan || []).length).map((g) => {
      const state = labels[g.taiwan_odds_state] || (g.game_status === 'final' ? '比賽已結束' : g.game_status === 'live' ? '比賽進行中' : '沒有台彩盤口');
      const why = (g.blockers || []).filter((b) => b !== 'decision_board_not_materialized').map((b) => NBA.reasonText(b));
      return `<li><a href="/games/${encodeURIComponent(g.game_id)}">${esc(matchupShort(g))}</a>，${esc(g.tipoff_display || '')}：${esc(state)}${g.taiwan_odds_reason ? `（${esc(g.taiwan_odds_reason)}）` : ''}${why.length ? `；${esc(why.join('、'))}` : ''}</li>`;
    });
    return list.length ? `<div class="dc-missing"><h3 class="dc-h3">沒有台彩選項的比賽</h3><ul class="dc-notes">${list.join('')}</ul>
      <p class="p-note">沒有台彩盤口就沒有可下的選項，不會用國際盤代替。設定和手動匯入方式見<a href="/static/twsport-sync-help.html">同步助手說明</a>。</p></div>` : '';
  }

  function renderBoard(d) {
    if (!d.games.length) {
      gamesEl.innerHTML = `<p class="p-body">${esc(d.betting_day)}（台灣日期）沒有賽事。賽季中如果是空的，請到<a href="/status">系統狀態</a>看賽程有沒有更新。</p>`;
      return;
    }
    const all = NBA.decisionOpps(d);
    if (!all.length) {
      gamesEl.innerHTML = `<h2 class="p-h2">台彩選項</h2>${missingNotes(d)}`;
      return;
    }
    // 額度重算中不留在「可下」；篩選沒有內容，或這天只有一場有選項（沒有逐場按鈕可以取消）時，回到全部
    const onlyGame = filterKey.startsWith('game:') && (d.games || []).filter((g) => (g.taiwan || []).length).length < 2;
    if (filterKey !== 'all' && (onlyGame || (filterKey === 'open' && !d.risk_state?.capacity_valid) || !NBA.decisionFilter(all, filterKey).length)) filterKey = 'all';
    syncGameParam();
    const rows = NBA.decisionFilter(all, filterKey);
    if (!rows.some(({ o }) => oppKey(o) === selKey)) {
      const remembered = readSel(d.betting_day);
      selKey = rows.some(({ o }) => oppKey(o) === remembered) ? remembered
        : layout === 'side' ? oppKey((rows.find(({ o }) => isOpen(o)) || rows[0]).o) : null;
    }
    const sel = rows.find(({ o }) => oppKey(o) === selKey);
    const side = layout === 'side';
    const inlineDetail = sel && !side ? `<tr class="dc-inline"><td colspan="${layout === 'inline' ? 3 : 7}">
        <div class="dc-detail" id="dc-detail" role="region" aria-labelledby="dc-detail-h">${detail(sel.o, sel.g, d)}</div></td></tr>` : '';
    gamesEl.innerHTML = `
      <h2 class="sr-only">台彩選項</h2>
      ${filters(all, d)}
      <div class="dc-grid">
        <div class="dc-table-wrap">
          <div class="p-scroll"><table class="p-table x-table dc-table">
            <caption class="sr-only">台彩選項，依期望值由高到低；${side ? '選取一列在旁邊看明細' : '選取一列在下方展開明細'}</caption>
            <thead><tr><th scope="col" class="dc-c-wide">對戰</th><th scope="col" class="dc-c-wide">玩法</th><th scope="col">選項</th><th scope="col" class="t-num dc-c-wide">賠率</th><th scope="col" class="t-num dc-c-wide">損益兩平</th><th scope="col" class="t-num">模型</th><th scope="col" class="t-ev">期望值</th></tr></thead>
            <tbody>${rows.map(({ o, g }) => optionRow(o, g, oppKey(o) === selKey) + (oppKey(o) === selKey ? inlineDetail : '')).join('')}</tbody>
          </table></div>
          ${missingNotes(d)}
        </div>
        ${side ? `<aside class="dc-detail" id="dc-detail" aria-labelledby="dc-detail-h">${sel ? detail(sel.o, sel.g, d) : ''}</aside>` : ''}
      </div>`;
    gamesEl.querySelectorAll('.dc-filter-main, .dc-filter-games').forEach((el) => NBA.scrollHint(el));
  }

  /* ----------------------------- 明細 ----------------------------- */

  function stakeReason(o, d) {
    if (o.capacity_valid) return '';
    if (!d.risk_state?.capacity_valid) return '額度重新計算中，更新前不顯示可下金額。';
    if (d.bankroll?.configured === false) return '尚未設定策略資金，沒有可下金額。';
    if (NBA.isStaleOpp(o)) return '賠率過舊，同步後才會開放額度。';
    if (o.status_group === 'recorded') return '這個選項已記錄過下注，不再補單。';
    if (!NBA.isCrossing(o)) return '期望值不為正，沒有可下金額。';
    if (o.decision_status === 'anchor_not_supported') return '模型過線，但國際盤不支持，不可下。';
    if (o.decision_status === 'anchor_unavailable') return '模型過線，但國際盤無法檢核，不可下。';
    return o.status_text?.zh ? `${o.status_text.zh}。` : '目前沒有可下金額。';
  }

  /** 主力缺陣寫出是誰；舊回應沒有名單時只寫人數 */
  function absenceNotes(g) {
    const list = g.key_absence_players || [];
    if (!list.length) return g.key_absences ? [`這場有 ${g.key_absences} 位主力缺陣，詳見傷病頁`] : [];
    return list.map((p) => `${short(p.team_abbr)}主力 ${p.name || '未具名球員'} ${NBA.INJURY_STATUS_ZH[p.status] || p.status}${p.report_pending ? '（上一次申報的狀態，這場還沒申報）' : ''}`);
  }

  function detail(o, g, d) {
    const k = oppKey(o);
    const cross = NBA.isCrossing(o);
    const ctx = { home: short(g.home), away: short(g.away) };
    const reasons = (o.reasons || []).map((r) => NBA.reasonText(r, ctx));
    const warn = [
      ...(o.warnings || []).filter((w) => w !== 'seed_fixture').map((w) => NBA.reasonText(w, ctx)),
      ...((g.prediction?.data_quality_flags) || []).filter((f) => f !== 'seed_fixture').map((f) => NBA.reasonText(f, ctx)),
      ...absenceNotes(g),
    ];
    const valid = !!o.capacity_valid;
    const e = d.actual_exposure || {};
    const riskOk = !!d.risk_state?.capacity_valid;
    // 額度有效時才有數字：這個選項不可下是 0 元；額度重算中或還沒設定資金是「—」，不寫成 0
    const stake = !riskOk || d.bankroll?.configured === false ? '—'
      : valid && o.suggested_stake_amount != null ? yuan(o.suggested_stake_amount) : yuan(0);
    const primary = canRecordPrimary(o);
    const verb = primary ? '記錄下注' : '我已下注';
    const label = `${matchupShort(g)} ${optionPlain(o, g)} 賠率 ${NBA.odds(o.decimal_odds)}`;
    const groupZh = NBA.DECISION_GROUP_ZH[o.status_group] || o.status_group || '—';
    const intl = g.international || [];
    const push = Number(o.push_prob) > 0;
    return `
      <p class="dc-d-meta">${esc(matchupShort(g))}，${esc(NBA.tpe(g.tipoff_utc, false))}<span class="dc-d-group">${esc(groupZh)}</span></p>
      <h2 class="dc-d-title" id="dc-detail-h">${esc(MARKET[o.market] || o.market)}　${esc(sidePlain(o, g))}</h2>
      <div class="dc-d-ev">
        <div><p class="dc-d-label">期望值</p><p class="dc-d-evnum p-num${isOpen(o) ? ' p-red' : ''}">${esc(NBA.signedPct(o.ev_per_unit))}</p></div>
        <div class="dc-d-odds"><p class="dc-d-label">台彩賠率</p><p class="dc-d-oddsnum p-num">${NBA.odds(o.decimal_odds)}</p></div>
      </div>
      ${o.odds_fetched_at && !NBA.isStaleOpp(o) ? `<p class="p-note dc-d-asof">這是 ${esc(NBA.tpe(o.odds_fetched_at))} 抓的賠率，開賽前可能會變。${isOpen(o) ? `下注前先核對台彩：盤線不同，或賠率低於 ${NBA.odds(o.decimal_odds)}，就先重新同步。` : ''}</p>` : ''}
      ${NBA.crossChart(o, { actionable: isOpen(o) })}
      <p class="dc-d-probs"><span>要贏過 <span class="p-num">${push ? '—' : pct(o.raw_implied_prob)}</span></span><span>模型 <span class="p-num">${pct(o.model_prob)}</span></span></p>
      ${anchorDetail(o)}
      <h3 class="dc-h3">能下多少</h3>
      <dl class="dc-kv">
        <div><dt>四分之一 Kelly（模型）</dt><dd class="p-num">約 ${pct(o.fractional_kelly_fraction)}</dd></div>
        ${o.market_anchor?.stake != null && cross ? `<div><dt>四分之一 Kelly（國際盤，已套單筆上限）</dt><dd class="p-num">約 ${pct(o.market_anchor.stake)}</dd></div>` : ''}
        <div><dt>單筆上限</dt><dd class="p-num">${riskOk && e.max_bet_amount != null ? esc(yuan(e.max_bet_amount)) : '—'}</dd></div>
        <div><dt>同場剩餘</dt><dd class="p-num">${riskOk && g.remaining_game_amount != null ? esc(yuan(g.remaining_game_amount)) : '—'}</dd></div>
        <div class="dc-kv-strong"><dt>目前可下</dt><dd class="p-num">${esc(stake)}</dd></div>
      </dl>
      ${valid ? '' : `<p class="p-note dc-d-why">${esc(stakeReason(o, d))}</p>`}
      <p class="p-note dc-d-why">Kelly 是用勝率和賠率算出來的下注比例；只用四分之一，比較保守。</p>
      ${reasons.length ? `<p class="p-note">原因：${esc(reasons.join('、'))}</p>` : ''}
      ${warn.length ? `<h3 class="dc-h3">先留意</h3><ul class="dc-notes">${warn.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
      <div class="dc-d-actions">
        <a class="p-btn" href="/games/${encodeURIComponent(g.game_id)}">看完整對戰</a>
        <button type="button" class="${primary ? 'p-btn-primary' : 'p-btn'}" data-opp="${o.id}" data-fk="rec|${esc(k)}" aria-label="${esc(`${verb}：${label}`)}">${verb}</button>
      </div>
      <details class="dc-more" data-k="calc|${esc(k)}">
        <summary data-fk="sum|calc|${esc(k)}">計算細節</summary>
        <dl class="dc-kv dc-kv-small">
          <div><dt>原始隱含</dt><dd>${pct(o.raw_implied_prob)}</dd></div>
          <div><dt>去水後（proportional-v1）</dt><dd>${pct(o.fair_no_vig_prob)}</dd></div>
          <div><dt>模型 勝／退款／輸</dt><dd>${pct(o.model_prob)} / ${pct(o.push_prob)} / ${pct(o.loss_prob)}</dd></div>
          <div><dt>差距（診斷，不判斷過線）</dt><dd>${esc(NBA.signedPct(o.edge_vs_fair))}</dd></div>
          <div><dt>完整 Kelly／四分之一</dt><dd>${pct(o.full_kelly_fraction, 2)} / ${pct(o.fractional_kelly_fraction, 2)}</dd></div>
          <div><dt>單筆上限後</dt><dd>${pct(o.single_bet_capped_fraction, 2)}</dd></div>
          <div><dt>理論比例（未扣已下注）</dt><dd>${pct(o.theoretical_final_fraction, 2)}</dd></div>
          <div><dt>扣掉已下注後</dt><dd>${pct(o.user_adjusted_fraction, 2)}</dd></div>
          <div><dt>同場已下／剩餘</dt><dd>${pct(o.actual_game_exposure, 2)} / ${pct(o.remaining_game_fraction, 2)}</dd></div>
          <div><dt>當日剩餘</dt><dd>${pct(o.remaining_day_fraction, 2)}</dd></div>
          <div><dt>縮放（同場 × 單日）</dt><dd>${esc(NBA.fixed(o.game_scale_factor, 3))} × ${esc(NBA.fixed(o.day_scale_factor, 3))}</dd></div>
          <div><dt>盤口時間</dt><dd>${esc(NBA.tpe(o.odds_fetched_at))}（最後確認 ${esc(ago(o.odds_last_seen_at))}）</dd></div>
          <div><dt>版本</dt><dd class="dc-break">${esc(o.artifact_version || '—')} · ${esc(o.pricing_version || '')}</dd></div>
          ${o.linked_bet_ids?.length ? `<div><dt>已記錄注單</dt><dd>#${o.linked_bet_ids.map(esc).join(', #')}${o.linked_actual_fraction != null ? `（${pct(o.linked_actual_fraction, 2)}）` : ''}</dd></div>` : ''}
          ${o.paper_decision_id ? `<div><dt>前瞻驗證紀錄</dt><dd>#${esc(o.paper_decision_id)}（開賽前 60 分鐘，不是實際下注）</dd></div>` : ''}
          ${g.paper_decision ? `<div><dt>本場前瞻驗證</dt><dd>${esc(NBA.reasonText(g.paper_decision.decision_status))}${g.paper_decision.no_bet_reason ? `，${esc(NBA.reasonText(g.paper_decision.no_bet_reason))}` : ''}</dd></div>` : ''}
        </dl>
      </details>
      ${intl.length ? `<details class="dc-more" data-k="intl|${g.game_id}">
        <summary data-fk="sum|intl|${g.game_id}">國際盤對照（${intl.length}），僅供診斷</summary>
        <p class="p-note">國際盤不是台彩，不能在台彩下注，也不是台彩的證據；只用來檢核上面的台彩選項。</p>
        <div class="p-scroll"><table class="p-table dc-intl"><caption class="sr-only">國際盤對照，僅供診斷</caption>
          <thead><tr><th scope="col">莊家</th><th scope="col">選項</th><th scope="col" class="t-num">賠率</th><th scope="col" class="t-num">期望值</th></tr></thead>
          <tbody>${intl.map((x) => `<tr><th scope="row">${esc(x.bookmaker)}</th><td>${esc(optionPlain(x, g))}</td><td class="t-num">${NBA.odds(x.decimal_odds)}</td><td class="t-num">${esc(NBA.signedPct(x.ev_per_unit))}</td></tr>`).join('')}</tbody>
        </table></div>
      </details>` : ''}`;
  }

  const rowEl = (key) => gamesEl.querySelector(`tr[data-k="${CSS.escape(key)}"]`);
  /** reveal：把那一列捲到畫面上方（底部列的「下一個可下」、恢復草稿）；一般點選時那一列留在原位，不跳動 */
  function select(key, { focus = false, reveal = false } = {}) {
    const before = rowEl(key)?.getBoundingClientRect().top;
    // 明細接在列下方時，再點一次就收起來
    selKey = layout !== 'side' && !reveal && key === selKey ? null : key;
    if (board) saveSel(board.betting_day, selKey);
    renderBoard(board);
    renderDock(board);
    if (focus) gamesEl.querySelector(`[data-fk="${CSS.escape(`sel|${key}`)}"]`)?.focus({ preventScroll: true });
    const row = rowEl(key);
    if (reveal) row?.scrollIntoView({ block: 'start' });
    else if (layout !== 'side' && before != null && row) window.scrollBy(0, row.getBoundingClientRect().top - before);
    else row?.scrollIntoView({ block: 'nearest' });
  }

  /* --------------------------- 手機底部額度列 --------------------------- */

  function openKeys() {
    return board ? NBA.decisionFilter(NBA.decisionOpps(board), filterKey).filter(({ o }) => canRecordPrimary(o)).map(({ o }) => oppKey(o)) : [];
  }

  function renderDock(d) {
    if (!dock) return;
    if (!d || !d.games.length) { dock.hidden = true; document.body.classList.remove('has-dock'); return; }
    const e = d.actual_exposure || {};
    const valid = !!d.risk_state?.capacity_valid;
    let value;
    let sub;
    if (!d.materialized) { value = '—'; sub = '決策資料還沒產生'; }
    else if (!valid) { value = '重新計算中'; sub = '更新前不顯示可下金額'; }
    else if (e.remaining_day_amount == null) { value = '—'; sub = '沒有可下金額'; }
    else { value = yuan(e.remaining_day_amount); sub = `已用 ${pct(e.day_fraction, 0)}，上限 ${pct(e.max_day_fraction, 0)}`; }
    const n = openKeys().length;
    const resumable = draftTarget(readDraft(), d);
    const btn = resumable
      ? '<button type="button" class="p-btn-primary" data-dock="resume">繼續記錄</button>'
      : n ? `<button type="button" class="p-btn" data-dock="next">下一個可下（${n}）</button>` : '';
    dock.innerHTML = `
      <div class="dock-text">
        <div class="dock-label">${esc(dayWord(d.betting_day))}額度還剩</div>
        <div class="dock-value p-num">${esc(value)}</div>
        <div class="dock-sub">${esc(sub)}</div>
      </div>${btn}`;
    dock.hidden = false;
    document.body.classList.add('has-dock');
  }

  function jumpToNextActionable() {
    const keys = openKeys();
    if (!keys.length) return;
    const i = keys.indexOf(selKey);
    const next = keys[(i + 1) % keys.length];
    select(next, { reveal: true });
    gamesEl.querySelector(`[data-fk="${CSS.escape(`rec|${next}`)}"]`)?.focus({ preventScroll: true });
  }

  /* --------------------------- 頁尾：新鮮度與證據 --------------------------- */

  // 名稱與狀態文字和頁尾「造成異常的是」同一份（NBA.HEALTH_NAME／HEALTH_STATE）
  const HEALTH_ZH = NBA.HEALTH_STATE;
  const HEALTH_LABEL = NBA.HEALTH_NAME;

  function renderHealth(d) {
    const h = d.system_health;
    // 頁尾「部分資料異常」：只看資料來源元件（個人 bankroll / exposure 未設定不算來源異常）
    NBA.setDataIssue(!!h && (h.components || []).some((c) =>
      !['bankroll', 'actual_exposure'].includes(c.key) && ['error', 'blocked', 'stale'].includes(c.status)));
    if (!h) { healthEl.innerHTML = ''; return; }
    const items = NBA.freshnessComponents(h).map((c) => {
      const bad = ['error', 'blocked', 'stale'].includes(c.status);
      const state = HEALTH_ZH[c.status] || c.status;
      const when = c.last_successful_update ? ago(c.last_successful_update) : '';
      return `<li class="dc-fresh-item">
        <span class="dc-fresh-name">${esc(HEALTH_LABEL[c.key] || c.label)}</span>
        <span class="dc-fresh-state">${bad ? `${NBA.alertTag(state)} ${esc(when)}` : esc([state, when].filter(Boolean).join('，'))}</span>
        ${c.detail ? `<span class="dc-fresh-detail">${esc(c.detail)}</span>` : ''}
      </li>`;
    }).join('');
    // overall 為 degraded 時列出原因：not_configured 與上面四項以外的來源不會出現在清單裡，不列出會找不到是哪一個
    const causes = NBA.healthCauses(h);
    const causeLine = causes.length
      ? `<p class="dc-fresh-cause">${NBA.alertTag('異常')} <strong>造成「部分資料來源異常」的是：</strong>${causes.map((c) => `${esc(c.name)}（${esc(c.state)}）`).join('、')}</p>`
      : '';
    healthEl.innerHTML = `<ul class="dc-fresh">${items}</ul>${causeLine}<p class="p-note"><a href="/status">完整系統狀態</a></p>`;
  }

  function renderEvidence(d) {
    const ev = d.evidence;
    if (!ev) { evidenceEl.innerHTML = ''; return; }
    const pp = ev.prospective_paper || {};
    const bs = pp.bootstrap || {};
    const tracked = pp.status === 'unavailable' ? '前瞻驗證還沒啟用'
      : `前瞻驗證已追蹤 ${pp.n_betting_days ?? 0} 個投注日（已結算 ${pp.n_graded_betting_days ?? 0} 日，前瞻紀錄 ${pp.n_bets ?? 0} 注）`;
    const ci = bs.status === 'ok' && Array.isArray(bs.yield_ci95)
      ? `每注報酬的 95% 信賴區間 ${NBA.signedPct(bs.yield_ci95[0])} 到 ${NBA.signedPct(bs.yield_ci95[1])}，只作描述。`
      : `信賴區間要等 ${pp.min_days_for_ci ?? 30} 個已結算投注日。`;
    const hist = ev.historical_betting_evidence?.status === 'available' ? '' : '目前沒有歷史投注績效證據。';
    evidenceEl.innerHTML = `<p class="p-note dc-evidence">${esc(`目前是前瞻驗證期：${tracked}，這個投注日你實際記錄了 ${d.summary?.n_actual_bets ?? 0} 筆。${ci}${hist}期望值為正不等於會獲利，前瞻結果不會改變策略或額度。`)}</p>`;
  }

  /* -------------------------- 記錄下注視窗 -------------------------- */

  function findOpp(id) {
    if (!board) return null;
    for (const g of board.games) for (const o of g.taiwan) if (o.id === id) return { o, g };
    return null;
  }
  function findOppByKey(key) {
    if (!board || !key) return null;
    for (const g of board.games) for (const o of g.taiwan) if (oppKey(o) === key) return { o, g };
    return null;
  }

  // datetime-local 需要本地時間字串；上限設為現在（伺服器也拒絕未來時間）
  const localNow = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);

  function setBackgroundInert(on) {
    for (const el of document.body.children) if (el !== modalRoot && el.tagName !== 'SCRIPT') el.toggleAttribute('inert', on);
    document.body.classList.toggle('modal-open', on);
  }

  function openRecord(id, trigger, draft) {
    const hit = findOpp(id);
    if (!hit) return;
    const { o, g } = hit;
    const currency = cur();
    const valid = o.capacity_valid;
    const primary = canRecordPrimary(o);
    const groupZh = NBA.DECISION_GROUP_ZH[o.status_group] || o.status_group || '—';
    const requestId = draft?.request_id || (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
    const returnFk = trigger?.dataset?.fk || `rec|${oppKey(o)}`;
    // 額度只在 Python 物化狀態有效時顯示；重算中 / 過期不顯示建議金額，也不預填
    const capacityText = valid && o.suggested_stake_amount != null
      ? `${yuan(o.suggested_stake_amount)}（投注日起始資金 ${yuan(o.day_start_bankroll)} 的 ${pct(o.user_adjusted_fraction, 2)}）`
      : '—（目前額度無法驗證）';
    const context = primary ? '' : `
        <p class="rec-context">目前狀態：${esc(groupZh)}${valid ? '' : '（額度無法驗證）'}。送出時會用最新的額度再檢查一次；超出時會先請你確認。</p>`;
    const fill = valid && o.suggested_stake_amount != null
      ? `<button type="button" class="p-btn rec-fill" data-fill="${Number(o.suggested_stake_amount)}">帶入建議上限 ${esc(yuan(o.suggested_stake_amount))}</button>` : '';
    modalRoot.innerHTML = `
    <div class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="rec-title">
      <form id="rec-form" class="modal-card" novalidate>
        <h2 id="rec-title" class="rec-title">記錄下注</h2>
        <p class="p-note rec-intro">請先在台灣運彩完成下注，再填入<strong>實際成交</strong>的賠率與金額。平台不會替你下注。</p>
        ${context}
        <dl class="dc-kv dc-kv-small rec-kv">
          <div><dt>比賽</dt><dd>${esc(matchupShort(g))}，${esc(g.tipoff_display)}</dd></div>
          <div><dt>來源</dt><dd>台灣運彩（${esc(o.bookmaker)}）</dd></div>
          <div><dt>選項</dt><dd>${esc(optionPlain(o, g))}</dd></div>
          <div><dt>平台看到的賠率</dt><dd class="p-num">${NBA.odds(o.decimal_odds)}（${esc(NBA.tpe(o.odds_fetched_at))}）</dd></div>
          <div><dt>建議最多新增</dt><dd>${esc(capacityText)}</dd></div>
          <div><dt>期望值（平台看到的賠率）</dt><dd class="p-num">${esc(NBA.signedPct(o.ev_per_unit))}，仍在前瞻驗證</dd></div>
        </dl>
        <div class="rec-fields">
          <label class="rec-field"><span>實際賠率</span>
            <input name="odds" type="number" inputmode="decimal" step="0.01" min="1.01" required value="${esc(draft?.odds ?? o.decimal_odds ?? '')}" class="inp" /></label>
          <label class="rec-field"><span>實際金額（${esc(currency === 'TWD' ? '元' : currency)}）</span>
            <input name="stake" type="number" inputmode="numeric" step="1" min="1" required value="${esc(draft?.stake ?? '')}" class="inp" /></label>
          ${fill ? `<div class="rec-wide">${fill}</div>` : ''}
          <label class="rec-field rec-wide"><span>下注時間（留空是現在；晚點才記錄請改成實際下注時間）</span>
            <input name="placed_at" type="datetime-local" max="${localNow()}" value="${esc(draft?.placed_at ?? '')}" class="inp" /></label>
          <label class="rec-field rec-wide"><span>備註（選填）</span>
            <input name="note" type="text" maxlength="200" value="${esc(draft?.note ?? '')}" class="inp" /></label>
        </div>
        <p id="rec-odds-note" class="p-note" hidden>實際賠率和平台看到的不同：兩者都會保存，參考盤口快照不會被覆寫。</p>
        <div id="rec-confirm" class="rec-confirm" hidden></div>
        <div class="modal-actions">
          <span id="rec-msg" class="rec-msg" role="status"></span>
          <button type="button" id="rec-cancel" class="p-btn">取消</button>
          <button type="submit" id="rec-submit" class="p-btn-primary">確認記錄</button>
        </div>
      </form>
    </div>`;
    const form = $('rec-form');
    const say = (kind, text) => NBA.showMessage($('rec-msg'), 'rec-msg', kind, text);
    const close = () => {
      modalRoot.innerHTML = '';
      setBackgroundInert(false);
      // 焦點回到該選項的按鈕（從底部列 / 提醒恢復草稿時，按鈕可能在畫面外，讓瀏覽器捲到它）
      document.querySelector(`[data-fk="${CSS.escape(returnFk)}"]`)?.focus();
    };
    const cancel = () => { clearDraft(); close(); renderBanner(board); renderDock(board); };
    setBackgroundInert(true);
    modalRoot.onkeydown = (ev) => { if (NBA.isEscape(ev)) { ev.preventDefault(); cancel(); } };
    $('rec-cancel').onclick = cancel;
    const syncOddsNote = () => { $('rec-odds-note').hidden = Number(form.odds.value) === Number(o.decimal_odds); };
    syncOddsNote();
    form.odds.addEventListener('input', syncOddsNote);
    form.querySelector('[data-fill]')?.addEventListener('click', (ev) => {
      form.stake.value = ev.currentTarget.dataset.fill;
      form.stake.dispatchEvent(new Event('input', { bubbles: true })); // 和手動改金額一樣清掉舊警告
      form.stake.dispatchEvent(new Event('input', { bubbles: true }));
      form.stake.focus();
    });
    // 一開始輸入就存草稿（同一個 request id），被打斷後可從提醒或底部列接著填
    form.addEventListener('input', () => saveDraft({
      opp_id: o.id, key: oppKey(o), game_id: g.game_id, betting_day: board.betting_day, request_id: requestId,
      label: `${matchupShort(g)} ${optionPlain(o, g)}${form.stake.value ? ` · ${form.stake.value}` : ''}`,
      odds: form.odds.value, stake: form.stake.value, placed_at: form.placed_at.value, note: form.note.value,
    }));
    (form.stake.value ? $('rec-submit') : form.stake).focus();
    let needConfirm = null;
    // 確認的是當時送出的內容：賠率、金額或時間改了就要重新檢查，先前的警告和勾選不能沿用
    const clearConfirm = () => {
      if (!needConfirm) return;
      needConfirm = null;
      $('rec-confirm').hidden = true;
      $('rec-confirm').innerHTML = '';
      say('', '內容已改，送出時會重新檢查額度');
    };
    ['odds', 'stake', 'placed_at'].forEach((n) => form[n].addEventListener('input', clearConfirm));
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!form.odds.value || !form.stake.value) { say('error', '請填實際賠率和金額'); (form.odds.value ? form.stake : form.odds).focus(); return; }
      const payload = {
        decision_opportunity_id: o.id, odds: Number(form.odds.value), stake: Number(form.stake.value),
        note: form.note.value || null, client_request_id: requestId,
        placed_at: form.placed_at.value ? new Date(form.placed_at.value).toISOString() : undefined,
      };
      if (needConfirm) {
        const box = form.querySelector('#rec-ack');
        if (!box || !box.checked) { say('error', '請勾選確認'); return; }
        payload.confirm_override = true;
        payload.override_reason = (form.querySelector('#rec-reason')?.value || '').trim();
        if (needConfirm.requires_reason && !payload.override_reason) { say('error', '請填寫原因'); return; }
      }
      $('rec-submit').disabled = true;
      say('', '送出中…');
      try {
        const res = await NBA.post('/api/bets', payload);
        clearDraft();
        showReceipt(res, payload);
      } catch (e) {
        $('rec-submit').disabled = false;
        if (e.status === 409 && e.data?.error === 'confirmation_required') {
          needConfirm = e.data;
          const box = $('rec-confirm');
          box.hidden = false;
          box.innerHTML = `${NBA.confirmationHtml(e.data, { stake: payload.stake, currency })}
            <label class="rec-check"><input id="rec-ack" type="checkbox" class="check" />我確認這是已在外部完成的實際下注</label>
            ${e.data.requires_reason ? '<label class="rec-field"><span>原因（必填）</span><input id="rec-reason" type="text" maxlength="300" class="inp" /></label>' : ''}`;
          say('warn', '需要確認後再送出一次');
          // 送出列黏在底部，先把確認區捲到中間，勾選框才不會被蓋住
          box.scrollIntoView({ block: 'center' });
          $('rec-ack').focus({ preventScroll: true });
        } else if (e.status === 409) {
          say('error', e.data?.message || e.message);
        } else {
          say('error', e.status ? e.message : `${e.message}（連線中斷？草稿已保留，可直接再按一次；同一筆不會重複建立）`);
        }
      }
    });

    // 成功後留在視窗裡顯示收據，按「完成」才關閉並重新載入決策板
    function showReceipt(res, payload) {
      const bet = res.bet || {};
      const compliance = bet.strategy_compliance || res.risk_check?.compliance;
      form.outerHTML = `
      <div class="modal-card" role="document">
        <h2 id="rec-title" class="rec-title">${res.replay ? `這筆先前已記錄（#${esc(res.id)}），沒有重複建立` : `已記錄 #${esc(res.id)}`}</h2>
        <p class="p-note" role="status">風險額度重新計算中，約一分鐘內更新；更新前決策中心不顯示可下金額。</p>
        <dl class="dc-kv dc-kv-small rec-kv">
          <div><dt>比賽</dt><dd>${esc(matchupShort(g))}</dd></div>
          <div><dt>選項</dt><dd>${esc(optionPlain(o, g))}</dd></div>
          <div><dt>實際賠率</dt><dd class="p-num">${NBA.odds(bet.odds ?? payload.odds)}</dd></div>
          <div><dt>實際金額</dt><dd class="p-num">${esc(yuan(bet.stake ?? payload.stake))}</dd></div>
          <div><dt>策略判定</dt><dd>${esc(NBA.COMPLIANCE_TEXT[compliance] || compliance || '—')}</dd></div>
        </dl>
        <div class="modal-actions">
          <a href="/bets" class="p-btn">查看投注紀錄</a>
          <button type="button" id="rec-done" class="p-btn-primary">完成</button>
        </div>
      </div>`;
      modalRoot.onkeydown = (ev) => { if (NBA.isEscape(ev)) { ev.preventDefault(); done(); } };
      const done = () => { close(); load(currentDate, { silent: true }); };
      $('rec-done').onclick = done;
      $('rec-done').focus();
    }
  }

  /* ------------------------------ 載入 ------------------------------ */

  /** ?game= 跟著逐場篩選走；換成其他篩選就拿掉 */
  function syncGameParam() {
    const url = new URL(location.href);
    const id = filterKey.startsWith('game:') ? filterKey.slice(5) : null;
    if (url.searchParams.get('game') === id) return;
    if (id) url.searchParams.set('game', id); else url.searchParams.delete('game');
    history.replaceState(history.state, '', url);
  }

  function syncDate(date) {
    if (picker) picker.value = date;
    const t = new Date(`${date}T00:00:00Z`);
    const wk = ['日', '一', '二', '三', '四', '五', '六'][t.getUTCDay()];
    const word = dayWord(date);
    const md = `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}（${wk}）`;
    const title = $('decision-title');
    if (title) title.textContent = `決策中心，${word === md.split('（')[0] ? '' : word + ' '}${md}`;
    document.title = `決策中心 ${md} — NBA 預測平台`;
    tabs.forEach((tb) => tb.setAttribute('aria-pressed', String(NBA.tpeDateStr(Number(tb.dataset.dday)) === date)));
    if (autoDate) return; // 還沒決定看哪一天：先不寫進網址，登入後才會照同一套規則
    NBA.setDay(date);
    const url = new URL(location.href);
    if (url.searchParams.get('date') !== date) {
      url.searchParams.set('date', date);
      history.replaceState(history.state, '', url);
    }
  }

  // 背景刷新時保留：展開中的細節、捲動位置、鍵盤焦點（以跨物化穩定的鍵對應）
  function captureView() {
    return {
      open: [...document.querySelectorAll('#decision-page details[open][data-k]')].map((el) => el.dataset.k),
      focus: document.activeElement?.closest?.('[data-fk]')?.dataset.fk || null,
      y: window.scrollY,
    };
  }
  function restoreView(v) {
    for (const k of v.open) document.querySelector(`#decision-page details[data-k="${CSS.escape(k)}"]`)?.setAttribute('open', '');
    if (Math.abs(window.scrollY - v.y) > 2) window.scrollTo(0, v.y);
    if (v.focus) document.querySelector(`[data-fk="${CSS.escape(v.focus)}"]`)?.focus({ preventScroll: true });
  }

  function clearAll() {
    summaryEl.innerHTML = '';
    banner.innerHTML = '';
    healthEl.innerHTML = '';
    evidenceEl.innerHTML = '';
    renderDock(null);
  }

  /**
   * silent：自動刷新 / 回到分頁 / 記錄完成後使用，不清空畫面、不閃佔位，保留閱讀狀態；記錄視窗開著時不刷新。
   * 失敗時一律改顯示錯誤、不保留舊額度（無法確認是否仍有效）。
   */
  async function load(date, { silent = false } = {}) {
    if (silent && modalRoot.innerHTML) return;
    const keep = silent && date === currentDate && board ? captureView() : null;
    const seq = ++loadSeq;
    if (date !== currentDate) { filterKey = 'all'; selKey = null; autoDate = false; }
    currentDate = date;
    syncDate(date);
    if (!keep) {
      headlineEl.textContent = '讀取決策資料…';
      ledeEl.textContent = '';
      gamesEl.innerHTML = '<div class="p-placeholder" aria-hidden="true"><span></span><span></span><span></span></div>';
      clearAll();
    }
    try {
      const next = await NBA.get(`/api/decision-board?date=${encodeURIComponent(date)}`);
      if (seq !== loadSeq) return; // 期間又切換了日期 / 重新載入：丟棄較舊的回應
      if (autoDate) {
        autoDate = false;
        const day = NBA.defaultDay(next.games);
        if (day !== date) { load(day); return; }
        syncDate(date);
      }
      board = next;
      lastLoadedAt = Date.now();
      renderHero(board);
      renderBanner(board);
      renderSummary(board);
      renderBoard(board);
      renderEvidence(board);
      renderHealth(board);
      renderDock(board);
      if (keep) restoreView(keep);
      else NBA.announce(`${headlineEl.textContent}。`);
      if (resumeAfterLoad) { resumeAfterLoad = false; resumeDraft(); }
    } catch (e) {
      if (seq !== loadSeq) return;
      board = null;
      clearAll();
      if (e.status === 401) {
        headlineEl.textContent = '登入後才能看決策中心';
        ledeEl.textContent = '決策中心包含你的策略資金與實際下注，只給登入的使用者看。';
        setCta('login');
        gamesEl.innerHTML = '';
      } else {
        headlineEl.textContent = '讀不到決策資料';
        ledeEl.textContent = '';
        setCta('refresh');
        gamesEl.innerHTML = `<div class="p-error" role="alert"><p>${NBA.alertTag('錯誤')} <strong>決策中心沒有載入。</strong>伺服器回應：${esc(e.message || String(e))}。讀不到時不顯示任何額度；請稍後重試，持續失敗請看<a href="/status">系統狀態</a>。</p>
          <button type="button" class="p-btn" data-act="refresh">重試</button></div>`;
      }
    }
  }

  function resumeDraft() {
    const dr = readDraft();
    const hit = draftTarget(dr, board);
    if (!hit) return;
    // 先選到那一列，關閉視窗時焦點才回得去
    filterKey = 'all';
    select(oppKey(hit.o), { reveal: true });
    openRecord(hit.o.id, null, dr);
  }

  /* ------------------------------ 事件 ------------------------------ */

  // 事件委派：背景刷新重建 DOM 後，按鈕仍然有效
  gamesEl.addEventListener('click', (ev) => {
    const rec = ev.target.closest('[data-opp]');
    if (rec) { openRecord(Number(rec.dataset.opp), rec); return; }
    const f = ev.target.closest('[data-filter]');
    if (f && !f.disabled) {
      filterKey = f.dataset.filter;
      renderBoard(board);
      renderDock(board);
      gamesEl.querySelector(`[data-filter="${CSS.escape(filterKey)}"]`)?.focus();
      return;
    }
    if (ev.target.closest('[data-act="refresh"]')) { load(currentDate); return; }
    if (ev.target.closest('a, summary, details, .dc-detail, .dc-inline')) return;
    const row = ev.target.closest('tr[data-k]');
    if (row) select(row.dataset.k, { focus: true });
  });
  gamesEl.addEventListener('change', (ev) => {
    if (ev.target.id !== 'dc-game-filter') return;
    filterKey = ev.target.value || 'all';
    renderBoard(board);
    renderDock(board);
    $('dc-game-filter')?.focus();
  });
  // 上下鍵在選項之間移動
  gamesEl.addEventListener('keydown', (ev) => {
    if (!['ArrowDown', 'ArrowUp'].includes(ev.key)) return;
    const btn = ev.target.closest('.dc-pick');
    if (!btn) return;
    const rows = [...gamesEl.querySelectorAll('tr[data-k]')];
    const i = rows.findIndex((r) => r.dataset.k === btn.dataset.sel);
    const next = rows[i + (ev.key === 'ArrowDown' ? 1 : -1)];
    if (!next) return;
    ev.preventDefault();
    select(next.dataset.k, { focus: true });
  });
  ctaExtra.addEventListener('click', (ev) => { if (ev.target.closest('[data-act="refresh"]')) load(currentDate); });
  banner.addEventListener('click', (ev) => {
    const act = ev.target.closest('[data-draft]')?.dataset.draft;
    if (act === 'resume') resumeDraft();
    else if (act === 'goto') { const dr = readDraft(); if (dr) { resumeAfterLoad = true; load(dr.betting_day); } }
    else if (act === 'discard') { clearDraft(); if (board) { renderBanner(board); renderDock(board); } }
  });
  dock?.addEventListener('click', (ev) => {
    const act = ev.target.closest('[data-dock]')?.dataset.dock;
    if (act === 'resume') resumeDraft();
    else if (act === 'next') jumpToNextActionable();
  });

  // 寬度跨過斷點時換明細的位置
  if (window.ResizeObserver) {
    new ResizeObserver(() => {
      const next = layoutOf(page.clientWidth);
      if (next === layout) return;
      layout = next;
      if (board && !modalRoot.innerHTML) { const v = captureView(); renderBoard(board); restoreView(v); }
    }).observe(page);
  }

  const pick = (date) => { autoDate = false; load(date); };
  tabs.forEach((t) => t.addEventListener('click', () => pick(NBA.tpeDateStr(Number(t.dataset.dday)))));
  if (picker) picker.addEventListener('change', () => picker.value && pick(picker.value));
  $('decision-refresh').addEventListener('click', () => load(currentDate));
  window.addEventListener('nba:twsport-synced', () => load(currentDate, { silent: true }));
  setInterval(() => { if (document.visibilityState === 'visible') load(currentDate, { silent: true }); }, 60000);
  // 從台彩 App 切回來（或頁面從 bfcache 還原）時立即更新，不等下一個 60 秒
  const refreshIfIdle = () => { if (document.visibilityState === 'visible' && Date.now() - lastLoadedAt > 20000) load(currentDate, { silent: true }); };
  document.addEventListener('visibilitychange', refreshIfIdle);
  window.addEventListener('pageshow', (ev) => { if (ev.persisted) refreshIfIdle(); });
  load(currentDate);
})();

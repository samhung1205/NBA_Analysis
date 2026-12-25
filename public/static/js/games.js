/**
 * 今日賽事（docs/redesign/SPEC.md §5）
 * ------------------------------------------------------------
 * 只讀目前選取日期的 /api/games?date=，加上頁面載入時讀一次 /api/metrics/prospective。
 * 勝率、模型過線、分類、結論句一律用 common.js 的共用函式；不在這裡重算機率、EV 或金額。
 */

(function () {
  const $ = (id) => document.getElementById(id);
  const listEl = $('games-list');
  const toolbarEl = $('games-toolbar');
  const headlineEl = $('games-headline');
  const ledeEl = $('games-lede');
  const modelEl = $('model-recent');
  const legendEl = document.querySelector('.gp-legend');
  const tabs = [...document.querySelectorAll('[data-day-tab]')];
  const datePicker = $('date-picker');
  const esc = (s) => NBA.esc(s);

  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const CATS = [
    ['all', '全部'], ['cross', '模型過線'], ['sure', '有把握'], ['lean', '略看好'], ['even', '五五波'],
  ];
  const SORTS = [['time', '時間'], ['conf', '把握高低']];
  const AUTO_OPEN_MAX = 3;
  const STATUS_TEXT = { live: '進行中', final: '已結束', postponed: '延賽' };

  const params = new URLSearchParams(location.search);
  const state = {
    date: null,
    games: [],
    ready: false, // 這一天的賽事已讀到；沒讀到時日期鈕不寫場數
    cat: CATS.some(([k]) => k === params.get('cat')) ? params.get('cat') : 'all',
    sort: SORTS.some(([k]) => k === params.get('sort')) ? params.get('sort') : 'time',
    open: new Map(), // game id → 使用者手動展開 / 收合；同一天重新載入時保留
    loadSeq: 0,
    narrow: false, // 手機寬度：一律先收合，第一個畫面才看得到多場預測
    loaded: false, // 第一次載入沿用網址的 ?cat=；之後換日期回到「全部」
  };

  const pctFmt = (v) => NBA.pct(v);
  /** 圖例引用的歷史回測；數字與單場頁相同 */
  const history = NBA.PICK_HISTORY['ml-v2.0'];
  const historyWord = (k) => `歷史回測約猜對 ${NBA.pct(history.bins[k].hits / history.bins[k].n, 0)}`;
  const legend = () => {
    if (!legendEl) return;
    legendEl.innerHTML = `有把握是勝率 ${Math.round(NBA.PROB_SURE * 100)}% 以上，${historyWord('sure')}；五五波是不到 ${Math.round(NBA.PROB_LEAN * 100)}%，${historyWord('even')}。比分只是估計，約一半的比賽分差會差 ${history.marginMiss} 分以上。`
      + `${state.narrow ? '點一場展開比較。' : `${AUTO_OPEN_MAX} 場以內自動展開，超過就先收合。`}`
      + '猜對、猜錯是拿賽前看好的一邊和賽果比。模型過線是指模型機率高過台彩賠率的損益兩平點，不是下注建議；'
      + `能不能下、能下多少只看<a href="/decision${state.date ? `?date=${encodeURIComponent(state.date)}` : ''}">決策中心</a>。`;
  };

  /* ----------------------------- 日期 ----------------------------- */
  const offsetOf = (date) => {
    for (let i = -1; i <= 2; i++) if (NBA.tpeDateStr(i) === date) return i;
    return null;
  };
  const DAY_WORDS = { '-1': '昨天', 0: '今天', 1: '明天', 2: '後天' };
  const md = (date) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
  const dayWord = (date) => DAY_WORDS[offsetOf(date)] ?? md(date);

  function syncDate() {
    tabs.forEach((t) => {
      const d = NBA.tpeDateStr(Number(t.dataset.dayTab));
      const on = d === state.date;
      const word = DAY_WORDS[t.dataset.dayTab];
      const count = on && state.ready ? `<span class="gp-day-n">${state.games.length} 場</span>` : '';
      t.innerHTML = `${word} <span class="p-num">${md(d)}</span>${count}`;
      t.setAttribute('aria-pressed', String(on));
    });
    if (datePicker) datePicker.value = state.date || '';
  }

  function syncUrl() {
    const url = new URL(location.href);
    url.searchParams.set('date', state.date);
    NBA.setDay(state.date);
    if (state.cat === 'all') url.searchParams.delete('cat'); else url.searchParams.set('cat', state.cat);
    if (state.sort === 'time') url.searchParams.delete('sort'); else url.searchParams.set('sort', state.sort);
    if (url.href !== location.href) history.replaceState(history.state, '', url);
  }

  /* ----------------------------- 分類 ----------------------------- */
  function catOf(g) {
    const fav = NBA.favorite(g);
    return fav ? NBA.confidenceCategory(fav.prob) : null;
  }
  const CAT_TEST = {
    all: () => true,
    cross: (g) => NBA.gameHasCrossing(g),
    sure: (g) => catOf(g) === 'sure',
    lean: (g) => catOf(g) === 'lean',
    even: (g) => catOf(g) === 'even',
  };

  function shownGames() {
    let list = state.games.filter(CAT_TEST[state.cat]);
    const time = (g) => new Date(g.date_utc).getTime() || 0;
    if (state.sort === 'conf') {
      const p = (g) => NBA.favorite(g)?.prob ?? -1;
      list = [...list].sort((a, b) => p(b) - p(a) || time(a) - time(b));
    } else {
      list = [...list].sort((a, b) => time(a) - time(b));
    }
    return list;
  }
  const isOpen = (g) => (state.open.has(g.id) ? state.open.get(g.id) : !state.narrow && state.games.length <= AUTO_OPEN_MAX);

  /* ----------------------------- 大標 ----------------------------- */
  /** 大標第二段起不在隊名或數字中間斷行；第一段（日期、場數）自成一行 */
  function headlineHtml(text) {
    const parts = text.split('，').map((x, i, all) => `<span class="gp-h-part">${esc(x)}${i < all.length - 1 ? '，' : ''}</span>`);
    return parts.length > 1 ? `${parts[0]}<br>${parts.slice(1).join('')}` : parts[0];
  }

  /** 台彩那一句：過線數放在這裡，不當大標 */
  function marketText(h) {
    const open = state.games.filter((g) => g.status === 'scheduled');
    const fetched = open.flatMap((g) => NBA.twMarkets(g).map((m) => m.odds_fetched_at)).filter(Boolean).sort();
    const sync = fetched.length
      ? `最舊的賠率是 ${esc(NBA.tpe(fetched[0]))} 抓的，<a href="/decision?date=${encodeURIComponent(state.date)}">下注前先同步</a>。` : '';
    return {
      crossing: `台彩 ${h.n} 個選項有 ${h.m} 個模型過線。${sync}`,
      no_crossing: `台彩 ${h.n} 個選項，模型都沒有過線。${sync}`,
      no_odds: '台彩還沒開盤。',
      not_priced: '台彩已有盤口，定價還沒算完。',
    }[h.market] || '';
  }

  function renderHero() {
    const h = NBA.homeHeadline(state.games, dayWord(state.date));
    headlineEl.innerHTML = headlineHtml(h.text);

    const sure = state.games.filter((g) => g.status === 'scheduled' && catOf(g) === 'sure').length;
    const line = Math.round(NBA.PROB_SURE * 100);
    const done = h.record.n && h.kind !== 'finished' ? `已結束的 ${h.record.n} 場猜對 ${h.record.hits} 場。` : '';
    let lede = '';
    if (h.kind === 'pick') {
      const { game, fav } = h.pick;
      const other = NBA.teamShort(game[fav.side === 'home' ? 'away' : 'home']);
      lede = `對${esc(other)}，${esc(NBA.tpe(game.date_utc, false))} 開賽。${sure ? `勝率 ${line}% 以上的有 ${sure} 場。` : `沒有勝率 ${line}% 以上的場次。`}`;
    } else if (h.kind === 'even') lede = `勝率最高的是${esc(NBA.teamShort(h.pick.fav.team))} ${pctFmt(h.pick.fav.prob)}。`;
    else if (h.kind === 'finished') {
      lede = `${h.record.n < state.games.length ? `有賽前預測的是 ${h.record.n} 場。` : ''}一天的場數很少，準不準要看<a href="/performance">模型戰績</a>。`;
    } else if (h.kind === 'started') lede = '比賽開始後，不再跟台彩賠率比較。';
    else if (h.kind === 'no_games') lede = '可以換一天看看。';
    ledeEl.innerHTML = lede + done + marketText(h);
  }

  /* ----------------------------- 工具列 ----------------------------- */
  function renderToolbar() {
    if (!state.games.length) { toolbarEl.hidden = true; toolbarEl.innerHTML = ''; return; }
    const counts = Object.fromEntries(CATS.map(([k]) => [k, state.games.filter(CAT_TEST[k]).length]));
    if (!counts[state.cat]) state.cat = 'all';
    const anyOpen = shownGames().some(isOpen);
    toolbarEl.hidden = false;
    toolbarEl.innerHTML = `
      <div class="gp-cats" role="group" aria-label="賽事分類">
        ${CATS.map(([k, label]) => `<button type="button" class="gp-cat" data-cat="${k}" aria-pressed="${state.cat === k}"${counts[k] ? '' : ' disabled'}>${label}<span class="p-num">${counts[k]}</span></button>`).join('')}
      </div>
      <div class="gp-sorts" role="group" aria-label="排序">
        <span class="gp-sorts-label" aria-hidden="true">排序</span>
        ${SORTS.map(([k, label]) => `<button type="button" class="gp-sort" data-sort="${k}" aria-pressed="${state.sort === k}">${label}</button>`).join('')}
        <button type="button" class="p-btn gp-flip" data-flip>${anyOpen ? '全部收合' : '全部展開'}</button>
      </div>`;
    NBA.scrollHint(toolbarEl.querySelector('.gp-cats'));
  }

  /* ----------------------------- 比賽列 ----------------------------- */
  const chevron = (up) => `<svg class="gr-chev" aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.5"><path d="${up ? 'M4 13l6-6 6 6' : 'M4 7l6 6 6-6'}"></path></svg>`;
  const hasActual = (g) => g.status !== 'scheduled' && g.score?.home != null && g.score?.away != null;
  const fixed1 = (v) => (v == null ? '—' : Number(v).toFixed(1));

  function pickCell(g) {
    if (g.status !== 'scheduled') {
      const result = { hit: '猜對', miss: '猜錯' }[NBA.pickResult(g)];
      return `<span class="gr-muted">${esc(STATUS_TEXT[g.status] || g.status)}${result ? '，' : ''}</span>${result ? `<strong class="gr-result is-${NBA.pickResult(g)}">${result}</strong>` : ''}`;
    }
    if (NBA.hasTwPricing(g)) {
      // 與「模型過線」分類同一範圍（含上半場獨贏），取 ev_per_unit 最大的一個
      const crossing = NBA.marketRows(g, { includeH1Ml: true }).filter((r) => NBA.isCrossing(r.outcome));
      if (!crossing.length) return '<span class="gr-muted">模型沒有過線</span>';
      const best = crossing[0];
      const stale = NBA.isStaleQuote(best.outcome);
      const notes = [stale ? NBA.alertTag('賠率過舊') : '', crossing.length > 1 ? `等 ${crossing.length} 個` : ''].filter(Boolean);
      const more = notes.length ? `<span class="gr-more">${notes.join(' ')}</span>` : '';
      return `<span class="x-pill">${esc(best.option)} <span class="p-num">${NBA.signedPct(best.outcome.ev_per_unit)}</span></span>${more}`;
    }
    const raw = Object.values(g.odds?.twsport || {}).some((v) => v);
    return `<span class="gr-muted">${raw ? '尚未定價' : '未開盤'}</span>`;
  }

  /** 比分是預測還是實際：每一列都寫，已開賽的再附上賽前預測。桌機寫在比分正下方，手機寫在時間下方 */
  function scoreKind(g, pred, actual) {
    if (!actual) return { word: pred ? '預測' : '', note: '' };
    return { word: g.status === 'live' ? '目前' : '實際',
      note: pred ? `賽前預測 <span class="p-num">${NBA.wholeScore(pred.away)}:${NBA.wholeScore(pred.home)}</span>` : '' };
  }

  /** 收合列的把握程度與預估分差；已開賽只留賽前的把握，比分欄已經是實際比分 */
  function sayText(g) {
    const v = NBA.verdict(g);
    return g.status === 'scheduled' ? v.short : `賽前${NBA.CONFIDENCE_ZH[v.grade]}`;
  }

  function collapsedRow(g, showTime) {
    const fav = NBA.favorite(g);
    const pred = NBA.predictedScore(g);
    const actual = hasActual(g);
    const sc = actual ? { away: g.score.away, home: g.score.home } : pred;
    // 整數相同時兩邊都深；不同時深色跟著勝率較高的一邊（phase-8 SPEC §8.2）
    const lead = NBA.scoreLead(sc, fav, actual);
    const isLead = (side) => lead === side || lead === 'both';
    const num = (v) => (v == null ? '—' : String(actual ? v : NBA.wholeScore(v)));
    const kind = scoreKind(g, pred, actual);
    let bar = '';
    if (fav) {
      const w = (fav.prob - 0.5) * 100;
      const left = fav.side === 'home' ? 50 : 50 - w;
      bar = `<span class="gr-lean-bar${fav.prob >= NBA.PROB_SURE ? '' : ' is-weak'}" style="left:${left.toFixed(1)}%;width:${w.toFixed(1)}%"></span>`;
    }
    return `
      <button type="button" class="gr-row" aria-expanded="false" data-toggle="${g.id}">
        <span class="gr-time p-num">${showTime ? NBA.tpe(g.date_utc, false) : ''}</span>
        ${kind.word ? `<span class="gr-kind-t">${kind.word}</span>` : ''}
        <span class="gr-teams">
          <span class="gr-name gr-name-away${isLead('away') ? ' is-lead' : ''}">${esc(NBA.teamShort(g.away))}</span>
          <span class="gr-num${isLead('away') ? ' is-lead' : ''}">${num(sc?.away)}</span>
          <span class="gr-sep p-num" aria-hidden="true">:</span>
          <span class="gr-num gr-num-home${isLead('home') ? ' is-lead' : ''}">${num(sc?.home)}</span>
          <span class="gr-name gr-name-home${isLead('home') ? ' is-lead' : ''}">${esc(NBA.teamShort(g.home))}</span>
          ${kind.word ? `<span class="gr-kind">${[kind.word, kind.note].filter(Boolean).join('，')}</span>` : ''}
        </span>
        <span class="gr-lean" aria-hidden="true"><span class="gr-lean-axis"></span>${bar}</span>
        <span class="gr-fav">${fav ? `<span>${esc(NBA.teamShort(fav.team))}</span> <span class="p-num">${pctFmt(fav.prob)}</span><span class="gr-say${NBA.verdict(g).grade === 'sure' ? ' is-sure' : ''}">${sayText(g).split('，').map((x, i, all) => `<span>${esc(x)}${i < all.length - 1 ? '，' : ''}</span>`).join('')}</span>` : `<span class="gr-muted">${g.status === 'scheduled' ? '還沒有預測' : '沒有賽前預測'}</span>`}</span>
        <span class="gr-pick">${kind.note ? `<span class="gr-kind-n">${kind.note}</span>` : ''}${pickCell(g)}</span>
        ${chevron(false)}
      </button>`;
  }

  function bigScore(v, actual) {
    return v == null ? '—' : esc(String(actual ? v : NBA.wholeScore(v)));
  }

  function scoreColumn(g) {
    const fav = NBA.favorite(g);
    const pred = NBA.predictedScore(g);
    const actual = hasActual(g);
    const sc = actual ? { away: g.score.away, home: g.score.home } : pred;
    // 整數相同時兩邊都深；不同時深色跟著勝率較高的一邊（phase-8 SPEC §8.2）
    const lead = NBA.scoreLead(sc, fav, actual);
    const isLead = (side) => lead === side || lead === 'both';
    const team = (side, tag) => `
      <div class="gr-team">
        <span class="gr-team-name"><span class="gr-team-tag">${tag}</span><span class="gr-team-zh${isLead(side) ? ' is-lead' : ''}">${esc(NBA.teamShort(g[side]))}</span></span>
        <span class="gr-big${isLead(side) ? ' is-lead' : ''}">${bigScore(sc?.[side], actual)}</span>
      </div>`;
    const state = actual || g.status !== 'scheduled'
      ? `<p class="gr-state">${actual ? (g.status === 'live' ? '目前比分' : '實際比分') : esc(STATUS_TEXT[g.status] || g.status)}${pred ? `，賽前預測 <span class="p-num">${fixed1(pred.away)} : ${fixed1(pred.home)}</span>` : ''}</p>`
      : (pred ? '<p class="gr-state">預測比分</p>' : '');
    let prob = '';
    if (fav) {
      const ap = 1 - fav.homeProb;
      prob = `
        <div class="gr-prob" aria-hidden="true">
          <span class="${fav.side === 'away' ? 'is-lead' : ''}" style="width:${(ap * 100).toFixed(1)}%"></span>
          <span class="${fav.side === 'home' ? 'is-lead' : ''}"></span>
        </div>
        <div class="gr-prob-labels">
          <span>${esc(NBA.teamShort(g.away))}勝 <span class="p-num">${pctFmt(ap)}</span></span>
          <span>${esc(NBA.teamShort(g.home))}勝 <span class="p-num">${pctFmt(fav.homeProb)}</span></span>
        </div>`;
    } else {
      prob = `<p class="p-note">${NBA.noPrediction(g)}。</p>`;
    }
    const split = NBA.splitNote(g);
    return `<div class="gr-score-col">${state}${team('away', '客')}${team('home', '主')}${prob}${split ? `<p class="p-note gr-split-note">${esc(split)}</p>` : ''}</div>`;
  }

  const oddsTable = (g) => NBA.crossTable(g);

  function halvesTable(g) {
    const p = g.prediction;
    if (!p) return '';
    const sc = NBA.predictedScore(g);
    const h1t = p.half1?.away != null && p.half1?.home != null ? p.half1.away + p.half1.home : null;
    const h2t = p.half2?.away != null && p.half2?.home != null ? p.half2.away + p.half2.home : null;
    const row = (label, a, b, c, strong) => `<tr><th scope="row"${strong ? ' class="is-strong"' : ''}>${label}</th><td class="t-num">${fixed1(a)}</td><td class="t-num">${fixed1(b)}</td><td class="t-num">${fixed1(c)}</td></tr>`;
    return `<div class="p-scroll"><table class="p-table gr-halves">
      <caption class="sr-only">上下半場預測比分</caption>
      <thead><tr><th scope="col">預測比分</th><th scope="col" class="t-num">上半場</th><th scope="col" class="t-num">下半場</th><th scope="col" class="t-num">全場</th></tr></thead>
      <tbody>
        ${row(esc(NBA.teamShort(g.away)), p.half1?.away, p.half2?.away, sc?.away, true)}
        ${row(esc(NBA.teamShort(g.home)), p.half1?.home, p.half2?.home, sc?.home, true)}
        ${row('總分', h1t, h2t, sc ? sc.away + sc.home : null, false)}
      </tbody></table></div>`;
  }

  const notes = (g) => NBA.gameNotes(g);

  function openRow(g) {
    const list = notes(g);
    const main = NBA.hasTwPricing(g)
      ? oddsTable(g)
      : `${halvesTable(g)}<p class="p-note">${g.status === 'scheduled' ? '台彩開盤後，這裡會改成各玩法和台彩賠率的比較。' : '比賽開始後，不再跟台彩賠率比較。'}</p>`;
    return `
      <button type="button" class="gr-head" aria-expanded="true" data-toggle="${g.id}">
        <span class="gr-time p-num">${NBA.tpe(g.date_utc, false)}</span>
        <span class="gr-headline">${esc(NBA.gameHeadline(g))}</span>
        ${chevron(true)}
      </button>
      <div class="gr-body">
        ${scoreColumn(g)}
        <div class="gr-main">
          ${main}
          <div class="gr-foot">
            ${list.length ? `<ul class="gr-notes">${list.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : '<span></span>'}
            <a class="p-btn" href="/games/${encodeURIComponent(g.id)}">看完整對戰</a>
          </div>
        </div>
      </div>`;
  }

  function renderList(focusId) {
    const list = shownGames();
    let prevTime = null;
    const rows = list.map((g) => {
      const open = isOpen(g);
      const t = NBA.tpe(g.date_utc, false);
      const showTime = !(state.sort === 'time' && t === prevTime);
      prevTime = open ? null : t;
      return `<article class="gr${open ? ' is-open' : ''}" data-game-id="${g.id}" aria-labelledby="gr-h-${g.id}"><h2 class="sr-only" id="gr-h-${g.id}">${esc(NBA.teamShort(g.away))} @ ${esc(NBA.teamShort(g.home))}</h2>${open ? openRow(g) : collapsedRow(g, showTime)}</article>`;
    }).join('');
    const header = list.length && !isOpen(list[0])
      ? `<div class="gr-row gr-hd" aria-hidden="true"><span>時間</span><span class="gr-teams"><span>客隊</span><span class="gr-hd-score">比分</span><span>主隊</span></span><span class="gr-hd-lean">勝率偏向哪一邊</span><span>模型看好</span><span class="gr-pick">${list.some((g) => g.status === 'scheduled') ? '模型過線選項' : '賽果'}</span></div>`
      : '';
    listEl.innerHTML = header + rows;
    if (focusId != null) listEl.querySelector(`[data-toggle="${CSS.escape(String(focusId))}"]`)?.focus();
  }

  function render(focusId) {
    syncDate();
    renderHero();
    renderToolbar();
    if (!state.games.length) {
      listEl.innerHTML = '';
    } else {
      renderList(focusId);
    }
    legend();
    syncUrl();
  }

  /* ----------------------------- 讀取 ----------------------------- */
  async function fetchGames(date) {
    const data = await NBA.get(`/api/games?date=${encodeURIComponent(date)}`);
    return data.games || [];
  }

  function showLoading(date) {
    state.date = date;
    state.games = [];
    state.ready = false;
    syncDate();
    headlineEl.textContent = `${dayWord(date)}的賽事`;
    ledeEl.textContent = '讀取中…';
    toolbarEl.hidden = true;
    listEl.innerHTML = '<div class="p-placeholder" aria-hidden="true"><span></span><span></span><span></span></div>';
  }

  function showLogin(date) {
    // 沒指定日期就維持不帶日期，登入後才會照「今天沒比賽改看明天」的規則
    const keepDate = date !== NBA.tpeDateStr(0) || new URLSearchParams(location.search).has('date');
    headlineEl.textContent = '登入後才能看今日賽事';
    ledeEl.textContent = '賽事預測和台彩盤口只給登入的使用者看。';
    toolbarEl.hidden = true;
    listEl.innerHTML = `<a class="p-btn-primary gp-login" href="${esc(NBA.loginHref(location.pathname, location.search, keepDate ? date : null))}">前往登入</a>`;
  }

  function showError(date, e) {
    if (e.status === 401) { showLogin(date); return; }
    headlineEl.textContent = '讀不到賽事資料';
    ledeEl.textContent = '';
    toolbarEl.hidden = true;
    listEl.innerHTML = `<div class="p-error" role="alert">
      <p>${NBA.alertTag('錯誤')} <strong>${esc(md(date))} 的賽事沒有載入。</strong>伺服器回應：${esc(e.message || String(e))}。可能是網路或伺服器暫時異常，請稍後重試；持續失敗請看<a href="/status">系統狀態</a>。</p>
      <button type="button" class="p-btn" data-retry>重試</button>
    </div>`;
  }

  /** keep：同一天重新載入時保留使用者已展開的列 */
  async function load(date, { keep = false, games = null } = {}) {
    const seq = ++state.loadSeq;
    state.narrow = listEl.clientWidth <= 600;
    if (!keep || date !== state.date) state.open = new Map();
    if (state.loaded && date !== state.date) state.cat = 'all';
    showLoading(date);
    try {
      const list = games || await fetchGames(date);
      if (seq !== state.loadSeq) return;
      state.games = list;
      state.ready = true;
      state.loaded = true;
      render();
      NBA.announce(`${headlineEl.textContent}。${toolbarEl.hidden ? '' : `列出 ${shownGames().length} 場。`}`);
    } catch (e) {
      if (seq !== state.loadSeq) return;
      showError(date, e);
    }
  }

  /** 沒有指定日期：預設今天；今天已沒有未開賽或進行中的比賽時改看明天 */
  async function initialLoad() {
    const urlDate = params.get('date');
    if (DATE_RE.test(urlDate || '')) return load(urlDate);
    const today = NBA.tpeDateStr(0);
    showLoading(today);
    let list;
    try {
      list = await fetchGames(today);
    } catch (e) {
      return showError(today, e);
    }
    const day = NBA.defaultDay(list);
    return day === today ? load(today, { games: list }) : load(day);
  }

  /* ----------------------------- 模型近況 ----------------------------- */
  async function loadModelRecent() {
    if (!modelEl) return;
    try {
      const d = await NBA.get('/api/metrics/prospective');
      const row = (d.reports || []).find((r) => r.key === 'prospective-model-v1');
      NBA.saveHitRates(row);
      const wl = row?.report?.evaluations?.final_t60?.win_logistic;
      const verdict = NBA.modelVerdict(wl);
      if (!verdict) { modelEl.hidden = true; return; }
      const say = {
        worse: '命中率不到一半，模型沒有比擲硬幣準，請保守看待。',
        slight: '只比擲硬幣好一點，請保守看待。',
        better: `可能落在 ${Math.round(wl.accuracy_wilson_95[0] * 100)}% 到 ${Math.round(wl.accuracy_wilson_95[1] * 100)}% 之間。`,
      }[verdict];
      const brier = wl.brier != null
        ? `機率評分 Brier <span class="p-num">${NBA.fixed(wl.brier, 3)}</span>，擲硬幣是 <span class="p-num">${NBA.fixed(wl.constant_50_brier ?? 0.25, 3)}</span>，越低越準。`
        : '';
      modelEl.innerHTML = `
        <h2 id="model-recent-title" class="gp-model-title">模型最近準不準</h2>
        <p class="gp-model-big"><span class="gp-model-pct p-num">${pctFmt(wl.accuracy)}</span><span>近 ${esc(wl.n)} 場命中率<span class="gp-model-comma">，</span></span></p>
        <p class="p-note gp-model-say">${say}</p>
        ${brier ? `<p class="p-note gp-model-brier">${brier}</p>` : ''}
        ${row.stale ? `<p class="p-note">${NBA.alertTag('過期')} 報告更新於 ${esc(NBA.tpe(row.generated_at))}，可能不是最新。</p>` : ''}
        <p class="p-note gp-model-link"><a href="/performance">看模型戰績</a></p>`;
      modelEl.hidden = false;
    } catch {
      modelEl.hidden = true;
    }
  }

  /* ----------------------------- 事件 ----------------------------- */
  tabs.forEach((tab) => tab.addEventListener('click', () => {
    const date = NBA.tpeDateStr(Number(tab.dataset.dayTab));
    load(date, { keep: date === state.date });
  }));
  datePicker?.addEventListener('change', () => {
    if (DATE_RE.test(datePicker.value)) load(datePicker.value, { keep: datePicker.value === state.date });
  });

  toolbarEl.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button');
    if (!btn || btn.disabled) return;
    if (btn.dataset.cat) state.cat = btn.dataset.cat;
    else if (btn.dataset.sort) state.sort = btn.dataset.sort;
    else if (btn.hasAttribute('data-flip')) {
      const anyOpen = shownGames().some(isOpen);
      state.games.forEach((g) => state.open.set(g.id, !anyOpen));
    } else return;
    renderToolbar();
    renderList();
    syncUrl();
    const sel = btn.dataset.cat ? `[data-cat="${btn.dataset.cat}"]` : btn.dataset.sort ? `[data-sort="${btn.dataset.sort}"]` : '[data-flip]';
    toolbarEl.querySelector(sel)?.focus();
  });

  listEl.addEventListener('click', (ev) => {
    if (ev.target.closest('[data-retry]')) { load(state.date); return; }
    const btn = ev.target.closest('[data-toggle]');
    if (!btn) return;
    const id = btn.dataset.toggle;
    const g = state.games.find((x) => String(x.id) === id);
    if (!g) return;
    state.open.set(g.id, !isOpen(g));
    renderToolbar();
    renderList(id);
  });

  legend();
  loadModelRecent();
  initialLoad();
})();

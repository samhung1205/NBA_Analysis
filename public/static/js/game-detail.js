/**
 * 單場對戰（docs/redesign/SPEC.md §6）
 * ------------------------------------------------------------
 * 只讀 GET /api/games/:id；盤口變動圖在打開「完整資料」時才讀 /api/odds/:id。
 * 勝率、模型過線、結論句用 common.js 的共用函式；機率、EV、Kelly、注碼全是 Python 物化的值，這裡只排版。
 */

(function () {
  const gameId = window.__GAME_ID__;
  const root = document.getElementById('game-detail');
  const esc = (s) => NBA.esc(s);
  const pct = (v, d = 1) => (v != null && Number.isFinite(Number(v)) ? NBA.pct(Number(v), d) : '—');
  const fixed1 = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v).toFixed(1) : '—');
  const STATUS_TEXT = { scheduled: '未開賽', live: '進行中', final: '已結束', postponed: '延賽' };
  const WEEK = ['日', '一', '二', '三', '四', '五', '六'];

  /** UTC → 台灣時間 { date: 'YYYY-MM-DD', md: '12/16（三）', hm: '09:00' } */
  const tpeParts = (iso) => {
    const t = new Date(new Date(iso).getTime() + 8 * 3600 * 1000);
    const p = (n) => String(n).padStart(2, '0');
    return {
      date: t.toISOString().slice(0, 10),
      md: `${t.getUTCMonth() + 1}/${t.getUTCDate()}（${WEEK[t.getUTCDay()]}）`,
      mdShort: `${t.getUTCMonth() + 1}/${t.getUTCDate()}`,
      hm: `${p(t.getUTCHours())}:${p(t.getUTCMinutes())}`,
    };
  };
  const sideName = (g, side) => NBA.teamShort(g[side]);

  /* ----------------------------- 頁首 ----------------------------- */
  function meta(d) {
    const g = d.game;
    const t = tpeParts(g.date_utc);
    const p = d.prediction;
    return `<p class="gd-meta">
      <a class="gd-back" href="/?date=${encodeURIComponent(t.date)}">回今日賽事</a>
      <span>${esc(t.md)}${esc(t.hm)}，${esc(STATUS_TEXT[g.status] || g.status)}</span>
      ${p?.created_at ? `<span class="gd-dim">預測更新 ${esc(NBA.tpe(p.created_at, false))}</span>` : ''}
    </p>`;
  }

  function headline(g) {
    const h = NBA.matchupHeadline(g);
    // 手機上只在逗號後換行，不把「預估總分 225」拆成兩行
    const parts = (s) => s.split('，').map((x, i, all) => `<span class="gp-h-part">${esc(x)}${i < all.length - 1 ? '，' : ''}</span>`).join('');
    return `<h1 class="p-h1 gd-h1">${parts(h.line1)}${h.line2 ? `，<br>${parts(h.line2)}` : ''}</h1>`;
  }

  /** 大比分：實際比分照原值，預測比分只到整數 */
  const bigNum = (v, actual) => (v == null ? '—' : String(actual ? v : NBA.wholeScore(v)));

  function scoreboard(g) {
    const fav = NBA.favorite(g);
    const pred = NBA.predictedScore(g);
    const actual = NBA.hasActualScore(g);
    const sc = actual ? { away: g.score.away, home: g.score.home } : pred;
    // 整數相同時兩邊都深；不同時深色跟著勝率較高的一邊（phase-8 SPEC §8.2）
    const lead = NBA.scoreLead(sc, fav, actual);
    const isLead = (side) => lead === side || lead === 'both';
    const team = (side, tag) => `
      <div class="gd-team gd-team-${side}${isLead(side) ? ' is-lead' : ''}">
        <span class="gd-team-tag">${tag}</span>
        <span class="gd-team-name">${esc(NBA.teamName(g[side]))}</span>
        <span class="gd-big" ${sc?.[side] == null ? '' : `aria-label="${actual ? '比分' : '預測'} ${esc(bigNum(sc[side], actual))}"`}>${esc(bigNum(sc?.[side], actual))}</span>
      </div>`;
    // 比分上方一定寫明是預測還是實際（首頁比賽列用同一組字）
    const kind = actual ? (g.status === 'live' ? '目前比分' : '實際比分') : pred ? '預測比分' : '';
    const sub = kind ? `<p class="gd-sub"><strong>${kind}</strong>${actual && pred
      ? `，賽前預測 <span class="p-num">${fixed1(pred.away)} : ${fixed1(pred.home)}</span>` : ''}</p>` : '';
    let prob = `<p class="p-note">${NBA.noPrediction(g)}，所以沒有勝率。</p>`;
    if (fav) {
      const ap = 1 - fav.homeProb;
      const label = `勝率 ${sideName(g, 'away')} ${pct(ap)}，${sideName(g, 'home')} ${pct(fav.homeProb)}`;
      prob = `<div class="gd-prob">
        <div class="gd-prob-bar" role="img" aria-label="${esc(label)}">
          <span class="${fav.side === 'away' ? 'is-lead' : ''}" style="width:${(ap * 100).toFixed(1)}%"></span>
          <span class="${fav.side === 'home' ? 'is-lead' : ''}"></span>
        </div>
        <div class="gd-prob-labels" aria-hidden="true">
          <span>${esc(sideName(g, 'away'))}勝 <span class="p-num">${pct(ap)}</span></span>
          <span>${esc(sideName(g, 'home'))}勝 <span class="p-num">${pct(fav.homeProb)}</span></span>
        </div>
        <p class="p-note gd-hit">${esc(NBA.historyText(g))}${esc(NBA.hitRateText(fav.prob, NBA.readHitRates()))}<a href="/performance">模型說的勝率準不準</a></p>
      </div>`;
    }
    const split = NBA.splitNote(g);
    return `<div class="gd-score">${sub}<div class="gd-teams">${team('away', '客')}${team('home', '主')}</div></div>${prob}${split ? `<p class="p-note gd-split-note">${esc(split)}</p>` : ''}`;
  }

  /* --------------------------- 跟台彩比 --------------------------- */
  function oddsNote(g) {
    const parts = ['損益兩平是 1 除以賠率。'];
    const fav = NBA.favorite(g);
    const ml = NBA.twMarkets(g).find((m) => m.market === 'ml');
    const o = fav && ml && (ml.outcomes || []).find((x) => x.side === fav.side);
    if (o && !NBA.isCrossing(o) && o.model_prob != null && o.raw_implied_prob != null
        && Number(o.model_prob) < Number(o.raw_implied_prob) && !(Number(o.push_prob) > 0)) {
      const vig = ml.market_overround != null ? `台彩抽水約 ${pct(ml.market_overround, 0)}，所以` : '';
      parts.push(`${vig}模型看好${sideName(g, fav.side)} ${pct(o.model_prob)}，仍低於賠率 ${NBA.odds(o.decimal_odds)} 需要的 ${pct(o.raw_implied_prob)}。`);
    }
    parts.push('每種玩法只列期望值較高的一邊。模型過線不是下注建議，能不能下、能下多少只看');
    return `${esc(parts.join(''))}<a href="${esc(decisionHref(g))}">決策中心</a>。`;
  }

  /** 決策中心的同一個投注日、只列這一場 */
  function decisionHref(g) {
    const day = NBA.twOutcomes(g).map(({ outcome }) => outcome.sizing?.betting_day).find(Boolean) || tpeParts(g.date_utc).date;
    return `/decision?date=${encodeURIComponent(day)}&game=${encodeURIComponent(g.id)}`;
  }

  function oddsSection(g) {
    const books = NBA.intlBooks(g);
    let body;
    if (NBA.hasTwPricing(g)) body = `<p class="p-body x-say">${esc(NBA.crossingText(g))}</p>${NBA.crossTable(g, { includeH1Ml: true })}`;
    else if (g.status !== 'scheduled') body = `<p class="p-body">比賽開始後，不再跟台彩賠率比較。${NBA.intlPricingArchived(g) ? '' : '完整定價留在頁尾的「完整資料」。'}</p>`;
    else if (Object.values(g.odds?.twsport || {}).some(Boolean)) body = '<p class="p-body">台彩已開盤，但定價還沒算完（每 5 分鐘算一次）。</p>';
    else body = '<p class="p-body">台彩還沒開盤。開盤並完成定價後，這裡會列出 6 種玩法跟模型的比較。這場沒有台彩盤口，也不會用國際盤代替。</p>';
    const intlBtn = books.length
      ? `<button type="button" class="p-btn" id="gd-intl-toggle" aria-expanded="false" aria-controls="gd-intl">對照 ${books.length} 家國際盤</button>`
      : '';
    return `<section class="p-section gd-sec" aria-labelledby="gd-odds-h">
      <div class="gd-sec-head"><h2 class="p-h2" id="gd-odds-h">跟台彩比，模型在哪個選項過線</h2>${NBA.hasTwPricing(g) ? NBA.crossLegend() : ''}</div>
      ${body}
      <div class="gd-odds-foot">
        <p class="p-note">${NBA.hasTwPricing(g) ? oddsNote(g) : `模型過線不是下注建議，能不能下、能下多少只看<a href="${esc(decisionHref(g))}">決策中心</a>。`}</p>
        ${intlBtn}
      </div>
      ${books.length ? `<div id="gd-intl" class="gd-intl" hidden>${intlTable(g, books)}</div>` : ''}
    </section>`;
  }

  function sideText(g, m, o) {
    return NBA.sideLabel(m, o, g);
  }

  function intlTable(g, books) {
    const rows = (g.odds?.pricing?.markets || [])
      .filter((m) => m.source !== 'twsport' && m.status === 'priced')
      .flatMap((m) => (m.outcomes || []).map((o, i) => `<tr>
        <th scope="row">${i === 0 ? esc(m.bookmaker || m.source) : ''}</th>
        <td>${i === 0 ? esc(NBA.MARKET_SHORT[m.market] || m.market_label || m.market) : ''}</td>
        <td>${esc(sideText(g, m, o))}</td>
        <td class="t-num">${NBA.odds(o.decimal_odds)}</td>
        <td class="t-num">${pct(o.fair_no_vig_prob)}</td>
        <td class="t-num">${pct(o.model_prob)}</td>
      </tr>`)).join('');
    return `<p class="p-note gd-intl-note"><strong>僅供診斷。</strong>國際盤不是台彩，不能在台彩下注，也不能當成台彩的證據；只用來檢核台彩選項。共 ${books.length} 家：${esc(books.join('、'))}。</p>
      <div class="p-scroll" data-scroll-label="國際盤對照"><table class="p-table gd-table">
        <caption class="sr-only">國際盤去水機率與模型機率（僅供診斷）</caption>
        <thead><tr><th scope="col">莊家</th><th scope="col">玩法</th><th scope="col">選項</th><th scope="col" class="t-num">賠率</th><th scope="col" class="t-num">去水後機率</th><th scope="col" class="t-num">模型</th></tr></thead>
        <tbody>${rows}</tbody></table></div>`;
  }

  /* --------------------------- 為什麼看好 --------------------------- */
  function whySection(g, p) {
    const fav = NBA.favorite(g);
    if (!fav) {
      return `<div class="gd-why"><h2 class="p-h2">模型怎麼看</h2><p class="p-body">${NBA.noPrediction(g)}，所以沒有因素拆解。</p></div>`;
    }
    const favT = sideName(g, fav.side);
    const rows = NBA.topContributions(p?.features, 8);
    const title = NBA.confidenceCategory(fav.prob) === 'even' ? `為什麼略偏${favT}` : `為什麼看好${favT}`;
    if (!rows.length) {
      return `<div class="gd-why"><h2 class="p-h2">${esc(title)}</h2><p class="p-body">這場的預測沒有附上因素拆解。</p></div>`;
    }
    const max = Math.max(...rows.map((r) => Math.abs(r.value))) || 1;
    const fact = (r) => { const t = NBA.factorFact(r, g); return t ? `<span class="gd-factor-fact">${esc(t)}</span>` : ''; };
    const items = rows.map((r) => {
      const side = r.value > 0 ? 'home' : r.value < 0 ? 'away' : null;
      const w = (Math.abs(r.value) / max) * 46;
      const forFav = side === fav.side;
      return `<li class="gd-factor">
        <span class="gd-factor-label">${esc(r.label)}${fact(r)}</span>
        <span class="gd-factor-track" aria-hidden="true"><span class="gd-factor-axis"></span>${side ? `<span class="gd-factor-bar gd-factor-${side}${forFav ? ' is-fav' : ''}" style="width:${w.toFixed(1)}%"></span>` : ''}</span>
        <span class="gd-factor-val p-num">${Math.abs(r.value).toFixed(2)}<span class="sr-only">，${side ? `有利${esc(sideName(g, side))}` : '不偏任何一邊'}</span></span>
      </li>`;
    }).join('');
    const unit = p?.features?.contributions_unit === 'log-odds' ? '長度是對勝率的影響大小（模型內部單位 log-odds），不是分數。' : '長度是影響大小。';
    return `<div class="gd-why">
      <h2 class="p-h2">${esc(title)}</h2>
      <p class="p-body gd-lede">${esc(NBA.contributionText(rows, g))}</p>
      <div class="gd-factors">
        <div class="gd-factor gd-factor-head" aria-hidden="true">
          <span class="gd-factor-label"></span>
          <span class="gd-factor-track gd-factor-sides"><span${fav.side === 'away' ? '' : ' class="gd-dim"'}>有利${esc(sideName(g, 'away'))}</span><span${fav.side === 'home' ? '' : ' class="gd-dim"'}>有利${esc(sideName(g, 'home'))}</span></span>
          <span class="gd-factor-val is-head">影響</span>
        </div>
        <ul class="gd-factor-list" aria-label="影響最大的 ${rows.length} 項因素">${items}</ul>
      </div>
      <p class="p-note">${esc(unit)}${rows.some((r) => /elo/i.test(r.label)) ? 'Elo 是依過去比賽勝負累積的球隊實力分數，越高越強。' : ''}</p>
    </div>`;
  }

  /* --------------------------- 上下半場、注意事項 --------------------------- */
  function halvesBlock(g, p) {
    if (!p) return '';
    const hv = NBA.halvesVsLines(g);
    const sum = (a, b) => (a == null || b == null ? null : Number(a) + Number(b));
    const sc = NBA.predictedScore(g);
    const num = (v, { cross = false, strong = false } = {}) => `<td class="t-num${cross ? ' is-cross' : ''}${strong ? ' is-strong' : ''}">${fixed1(v)}</td>`;
    const lineCell = (v, cross) => `<td class="t-num${cross ? ' is-cross' : ''}">${v == null ? '—' : esc(NBA.lineText(v))}</td>`;
    const hasLines = hv.h1.line != null || hv.full.line != null;
    return `<div class="gd-block">
      <h2 class="gd-h3">${esc(hv.heading)}</h2>
      <div class="p-scroll" data-scroll-label="上下半場預測"><table class="p-table gd-halves">
        <caption class="sr-only">上下半場預測比分${hasLines ? '，對照台彩大小分盤線' : ''}</caption>
        <thead><tr><th scope="col">預測比分</th><th scope="col" class="t-num">上半場</th><th scope="col" class="t-num">下半場</th><th scope="col" class="t-num">全場</th></tr></thead>
        <tbody>
          <tr><th scope="row" class="is-strong">${esc(sideName(g, 'away'))}</th>${num(p.half1?.away, { strong: true })}${num(p.half2?.away, { strong: true })}${num(sc?.away, { strong: true })}</tr>
          <tr><th scope="row" class="is-strong">${esc(sideName(g, 'home'))}</th>${num(p.half1?.home, { strong: true })}${num(p.half2?.home, { strong: true })}${num(sc?.home, { strong: true })}</tr>
          <tr><th scope="row">預測總分</th>${num(hv.h1.pred, { cross: hv.h1.cross })}${num(sum(p.half2?.home, p.half2?.away))}${num(hv.full.pred, { cross: hv.full.cross })}</tr>
          ${hasLines ? `<tr><th scope="row">台彩大小分</th>${lineCell(hv.h1.line, hv.h1.cross)}<td class="t-num">—</td>${lineCell(hv.full.line, hv.full.cross)}</tr>` : ''}
        </tbody></table></div>
      ${hv.text ? `<p class="p-note">${esc(hv.text)}${hv.h1.cross || hv.full.cross ? '粗體底線是模型過線的盤。' : ''}</p>` : ''}
    </div>`;
  }

  function notesBlock(d) {
    const g = d.game;
    const list = [...NBA.injuryNotes(d.injuries), ...NBA.gameNotes(g)];
    const tw = NBA.twMarkets(g).map((m) => m.odds_fetched_at).filter(Boolean).sort();
    if (g.status === 'scheduled' && tw.length) list.push(`台彩賠率擷取於 ${NBA.tpe(tw[0], false)}，下注前請再核對`);
    return `<div class="gd-block">
      <h2 class="gd-h3">看之前先留意</h2>
      ${list.length ? `<ul class="gd-notes">${list.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : '<p class="p-body">這場沒有傷病申報或資料警示。</p>'}
    </div>`;
  }

  /* ----------------------------- 近 10 場 ----------------------------- */
  function marginChart(g, side, rows, scale) {
    const team = sideName(g, side);
    const w = rows.filter((r) => r.win).length;
    if (!rows.length) {
      return `<div class="gd-form"><h3 class="gd-h4">${esc(team)}</h3><p class="p-note">沒有近期賽果資料。</p></div>`;
    }
    const maxPos = Math.max(0, ...rows.map((r) => r.margin)) * scale;
    const maxNeg = Math.max(0, ...rows.map((r) => -r.margin)) * scale;
    const label = `${team}近 ${rows.length} 場分差，由舊到新：${rows.map((r) => `${tpeParts(r.date_utc).mdShort} 對${NBA.teamShort(r.opp)} ${NBA.signedNum(r.margin, 0)}`).join('，')}`;
    const cols = rows.map((r) => {
      const h = Math.max(2, Math.abs(r.margin) * scale).toFixed(0);
      const val = `<span class="gd-bar-val p-num">${NBA.signedNum(r.margin, 0)}</span>`;
      return `<span class="gd-col">
        <span class="gd-col-up" style="height:${(maxPos + 22).toFixed(0)}px">${r.margin > 0 ? `${val}<span class="gd-bar is-win" style="height:${h}px"></span>` : ''}</span>
        <span class="gd-col-axis"></span>
        <span class="gd-col-down" style="height:${(maxNeg + 22).toFixed(0)}px">${r.margin <= 0 ? `<span class="gd-bar" style="height:${h}px"></span>${val}` : ''}</span>
      </span>`;
    }).join('');
    const first = rows[0]; const last = rows[rows.length - 1];
    return `<div class="gd-form">
      <h3 class="gd-h4">${esc(team)}<span class="gd-record">${w} 勝 ${rows.length - w} 敗</span></h3>
      <div class="gd-bars" role="img" aria-label="${esc(label)}">${cols}</div>
      <div class="gd-form-ends" aria-hidden="true"><span>${esc(tpeParts(first.date_utc).mdShort)} 對${esc(NBA.teamShort(first.opp))}</span><span>${esc(tpeParts(last.date_utc).mdShort)} 對${esc(NBA.teamShort(last.opp))}</span></div>
    </div>`;
  }

  function formSection(d) {
    const g = d.game;
    const away = NBA.teamMargins(d.recent_form?.away, g.away.id).slice(-10);
    const home = NBA.teamMargins(d.recent_form?.home, g.home.id).slice(-10);
    const maxAbs = Math.max(1, ...[...away, ...home].map((r) => Math.abs(r.margin)));
    const scale = Math.min(4, 84 / maxAbs);
    const h2h = NBA.h2hText(d.head_to_head, g);
    return `<section class="p-section gd-sec" aria-labelledby="gd-form-h">
      <h2 class="p-h2" id="gd-form-h">${esc(NBA.recentHeadline(away, home, g))}</h2>
      <div class="gd-forms">${marginChart(g, 'away', away, scale)}${marginChart(g, 'home', home, scale)}</div>
      <p class="p-note gd-lede">長條是每場分差，由左到右從舊到新。${esc(h2h)}</p>
    </section>`;
  }

  /* ----------------------------- 完整資料 ----------------------------- */
  function periodTable(g, p) {
    const s = g.score;
    const notPlayed = g.status === 'scheduled';
    const cell = (v) => `<td class="t-num">${notPlayed || v == null ? '—' : esc(String(v))}</td>`;
    const actual = (side) => `<tr><th scope="row">${esc(sideName(g, side))} 實際</th>
      ${(s.quarters?.[side] || [null, null, null, null]).map(cell).join('')}${cell(s.quarters?.[`${side}_ot`])}
      ${cell(s[`${side}_h1`])}${cell(s[`${side}_h2`])}${cell(s[side])}</tr>`;
    const pred = (side) => {
      if (!p) return '';
      const h1 = p.half1?.[side]; const h2 = p.half2?.[side];
      return `<tr><th scope="row">${esc(sideName(g, side))} 預測</th><td colspan="5" class="gd-dim">只預測半場，不預測逐節</td>
        <td class="t-num">${fixed1(h1)}</td><td class="t-num">${fixed1(h2)}</td><td class="t-num">${fixed1(h1 != null && h2 != null ? h1 + h2 : null)}</td></tr>`;
    };
    return `<h3 class="gd-h4">逐節比分</h3>
      <div class="p-scroll" data-scroll-label="逐節比分"><table class="p-table gd-table gd-period">
        <caption class="sr-only">逐節與半場比分${notPlayed ? '（未開賽，實際比分以「—」表示）' : ''}</caption>
        <thead><tr><th scope="col">隊伍</th><th scope="col" class="t-num">第 1 節</th><th scope="col" class="t-num">第 2 節</th><th scope="col" class="t-num">第 3 節</th><th scope="col" class="t-num">第 4 節</th><th scope="col" class="t-num">延長</th><th scope="col" class="t-num">上半場</th><th scope="col" class="t-num">下半場</th><th scope="col" class="t-num">全場</th></tr></thead>
        <tbody>${actual('away')}${actual('home')}${pred('away')}${pred('home')}</tbody>
      </table></div>
      ${p ? `<p class="p-note">${esc(NBA.marginText(g))}</p>` : ''}`;
  }

  const PRICING_STATUS = {
    market_only: '尚無有效預測（只有市場機率）', unsupported_settlement: '平手結算規則不明，不計算期望值',
    unsupported_market: '模型不支援這個玩法', rejected: '市場不完整或資料異常',
  };

  function pricingTable(d) {
    const g = d.game;
    const pr = g.odds?.pricing;
    const markets = pr?.markets || [];
    const archived = NBA.intlPricingArchived(g) ? '國際盤的逐項定價已封存，這裡不再顯示；賠率變動仍可在下方查看。' : '';
    if (!markets.length) {
      const msg = archived || (pr?.status === 'unavailable' ? '定價資料表還沒建立。'
        : pr?.status === 'not_priced' ? '已有盤口，定價還沒算完（每 5 分鐘算一次）。' : '沒有盤口資料。');
      return `<h3 class="gd-h4">全部定價</h3><p class="p-body">${msg}</p>`;
    }
    const ctx = { home: sideName(g, 'home'), away: sideName(g, 'away') };
    const rows = markets.map((m) => {
      const note = m.status !== 'priced' ? PRICING_STATUS[m.status] || m.status
        : (m.warnings || []).map((w) => NBA.reasonText(w, ctx)).join('、');
      return (m.outcomes || []).map((o, i) => `<tr${i === 0 ? ' class="gd-group"' : ''}>
        <th scope="row">${i === 0 ? esc(m.source === 'twsport' ? '台彩' : (m.bookmaker || m.source)) : ''}</th>
        <td>${i === 0 ? `${esc(m.market_label || m.market)}${note ? `<span class="gd-cell-note">${esc(note)}</span>` : ''}` : ''}</td>
        <td>${esc(sideText(g, m, o))}</td>
        <td class="t-num">${NBA.odds(o.decimal_odds)}</td>
        <td class="t-num">${pct(o.raw_implied_prob)}</td>
        <td class="t-num">${pct(o.fair_no_vig_prob)}</td>
        <td class="t-num">${pct(o.model_prob)}</td>
        <td class="t-num">${Number(o.push_prob) > 0 ? pct(o.push_prob) : o.model_prob != null ? '0' : '—'}</td>
        <td class="t-num">${NBA.signedPct(o.edge_vs_fair)}</td>
        <td class="t-num">${NBA.signedPct(o.ev_per_unit)}</td>
        <td class="t-num">${i === 0 ? pct(m.market_overround) : ''}</td>
      </tr>`).join('');
    }).join('');
    return `<h3 class="gd-h4">全部定價</h3>
      <p class="p-note">原始隱含是 1 除以賠率（含抽水）；去水後是同一盤口全部選項一起比例去水（${esc(pr.no_vig_method || '—')}）；退款是整數盤退款機率；差距是模型減去水後機率，只供參考，過線只看期望值。每家分開計算，不平均、不挑最佳盤。這張表不是下注建議。</p>
      ${archived ? `<p class="p-note">${archived}</p>` : ''}
      <div class="p-scroll" data-scroll-label="全部定價"><table class="p-table gd-table">
        <caption class="sr-only">全部盤口定價</caption>
        <thead><tr><th scope="col">來源</th><th scope="col">玩法</th><th scope="col">選項</th><th scope="col" class="t-num">賠率</th><th scope="col" class="t-num">原始隱含</th><th scope="col" class="t-num">去水後</th><th scope="col" class="t-num">模型</th><th scope="col" class="t-num">退款</th><th scope="col" class="t-num">差距</th><th scope="col" class="t-num">期望值</th><th scope="col" class="t-num">抽水</th></tr></thead>
        <tbody>${rows}</tbody></table></div>`;
  }

  const SIZING_STATUS = {
    eligible: '理論合格', exposure_scaled: '理論合格（已縮放）', no_positive_ev: '期望值不為正', stale_quote: '賠率過舊',
    unsupported_settlement: '結算不支援', market_not_open: '未開盤或已開賽', no_prediction: '沒有模型機率',
    invalid_probability: '機率異常', mutually_exclusive_positive_kelly: '互斥選項同時為正（拒絕）', unavailable: '不可用',
  };

  function sizingTable(d) {
    const g = d.game;
    const sz = g.odds?.sizing;
    const markets = g.odds?.pricing?.markets || [];
    const data = markets.flatMap((m) => (m.outcomes || []).filter((o) => o.sizing).map((o) => ({ m, o, s: o.sizing })));
    if (!sz || !data.length) {
      if (NBA.intlPricingArchived(g)) return '';
      return `<h3 class="gd-h4">理論注碼</h3><p class="p-body">${sz?.status === 'unavailable' ? '注碼資料表還沒建立。' : '還沒有注碼結果，定價後才會計算。'}</p>`;
    }
    const ctx = { home: sideName(g, 'home'), away: sideName(g, 'away') };
    const p2 = (v) => pct(v, 2);
    const pol = sz.policy || {};
    const ge = sz.game_exposure || {};
    const de = sz.daily_exposure || {};
    const rows = data.map(({ m, o, s }) => {
      const intl = m.source !== 'twsport';
      const label = intl ? '僅供診斷（國際盤）' : SIZING_STATUS[s.qualification_status] || s.qualification_status;
      const notes = [...(s.reasons || []), ...(s.warnings || [])].map((c) => NBA.reasonText(c, ctx)).join('、');
      return `<tr>
        <th scope="row">${esc(m.source === 'twsport' ? '台彩' : (m.bookmaker || m.source))}</th>
        <td>${esc(NBA.MARKET_SHORT[m.market] || m.market_label || m.market)}</td>
        <td>${esc(sideText(g, m, o))}</td>
        <td class="t-num">${NBA.odds(s.decimal_odds)}</td>
        <td class="t-num">${pct(s.p_win)} / ${pct(s.p_push)} / ${pct(s.p_loss)}</td>
        <td class="t-num">${NBA.signedPct(s.ev_per_unit)}</td>
        <td class="t-num">${p2(s.full_kelly_fraction)}</td>
        <td class="t-num">${p2(s.fractional_kelly_fraction)}</td>
        <td class="t-num">${p2(s.single_bet_capped_fraction)}</td>
        <td class="t-num">${p2(s.final_stake_fraction)}</td>
        <td>${esc(label)}</td>
        <td class="t-wrap gd-cell-wrap">${esc(notes)}</td>
      </tr>`;
    }).join('');
    return `<h3 class="gd-h4">理論注碼</h3>
      <p class="p-note">${esc(pol.risk_policy_version || sz.risk_policy_version || '')}：只用勝、退款、輸的機率與實際賠率算完整 Kelly，乘 ${esc(NBA.fixed(pol.kelly_multiplier, 2))}，再套單筆上限 ${p2(pol.max_bet_fraction)}、同場上限 ${p2(pol.max_game_fraction)}、單日上限 ${p2(pol.max_day_fraction)}，超過時等比例縮小。這些比例<strong>還沒扣掉你已經下的注</strong>，實際能下多少只看<a href="/decision?date=${encodeURIComponent(sz.betting_day || '')}">決策中心</a>。</p>
      <p class="p-note">投注日 <span class="p-num">${esc(sz.betting_day || '—')}</span>　同場曝險 <span class="p-num">${p2(ge.before)} → ${p2(ge.after)}</span>（縮放 × ${esc(NBA.fixed(ge.scale_factor, 3))}）　單日曝險 <span class="p-num">${p2(de.before)} → ${p2(de.after)}</span>（縮放 × ${esc(NBA.fixed(de.scale_factor, 3))}）　計算時點 ${esc(NBA.tpe(sz.analysis_as_of))}</p>
      <div class="p-scroll" data-scroll-label="理論注碼"><table class="p-table gd-table">
        <caption class="sr-only">理論注碼（資金比例，未扣已下注）</caption>
        <thead><tr><th scope="col">來源</th><th scope="col">玩法</th><th scope="col">選項</th><th scope="col" class="t-num">賠率</th><th scope="col" class="t-num">勝／退款／輸</th><th scope="col" class="t-num">期望值</th><th scope="col" class="t-num">完整 Kelly</th><th scope="col" class="t-num">分數 Kelly</th><th scope="col" class="t-num">單筆上限後</th><th scope="col" class="t-num">理論最終</th><th scope="col">資格</th><th scope="col">原因與警示</th></tr></thead>
        <tbody>${rows}</tbody></table></div>`;
  }

  function chartBlock(d) {
    if (!d.odds_history?.length) return '<h3 class="gd-h4">盤口變動</h3><p class="p-body">這場還沒有盤口快照。</p>';
    return `<h3 class="gd-h4">盤口變動</h3>
      <div class="gd-chart-ctl">
        <label for="chart-market">玩法</label>
        <select id="chart-market" class="p-select">
          <option value="spread">讓分盤線</option><option value="total">大小分盤線</option><option value="ml">不讓分賠率</option>
          <option value="h1_spread">上半場讓分</option><option value="h1_total">上半場大小</option>
        </select>
      </div>
      <div class="gd-chart"><canvas id="odds-chart" role="img" aria-label="盤口變動圖">盤口變動圖</canvas></div>
      <p id="chart-empty" class="p-body" hidden>這個玩法沒有盤口快照。</p>
      <div id="chart-error" class="p-error" role="alert" hidden></div>`;
  }

  function injuryTable(d) {
    if (!d.injuries?.length) return '';
    const rows = d.injuries.map((i) => `<tr>
      <th scope="row">${esc(NBA.teamShort(i.team_abbr))}</th>
      <td>${esc(i.player_name || '—')}${i.is_starter ? '（主力）' : ''}</td>
      <td class="${i.status === 'Out' ? 'is-strong' : ''}">${esc(NBA.INJURY_STATUS_ZH[i.status] || i.status)}</td>
      <td class="t-wrap">${esc(i.reason || '—')}</td>
      <td>${esc(NBA.tpe(i.report_time_utc))}</td></tr>`).join('');
    const waiting = [...new Set(d.injuries.filter((i) => i.report_pending).map((i) => NBA.teamShort(i.team_abbr)))];
    return `<h3 class="gd-h4">本場傷病名單</h3>
      ${waiting.length ? `<p class="p-note">${esc(waiting.join('、'))}還沒申報這場，列的是上一次申報的狀態。</p>` : ''}
      <div class="p-scroll" data-scroll-label="本場傷病名單"><table class="p-table gd-table"><caption class="sr-only">本場傷病名單</caption>
        <thead><tr><th scope="col">球隊</th><th scope="col">球員</th><th scope="col">狀態</th><th scope="col">原因</th><th scope="col">狀態更新</th></tr></thead>
        <tbody>${rows}</tbody></table></div>`;
  }

  function teamStatsTable(d) {
    if (!d.team_game_stats?.length) return '';
    const keys = [['pts', '得分'], ['fg_pct', '投籃命中率'], ['fg3_pct', '三分命中率'], ['ft_pct', '罰球命中率'],
      ['reb', '籃板'], ['ast', '助攻'], ['tov', '失誤'], ['pace', '節奏'], ['off_rtg', '進攻效率'], ['def_rtg', '防守效率']];
    const fmt = (k, v) => (v == null ? '—' : k.includes('pct') ? (v * 100).toFixed(1) + '%' : Number(v).toFixed(k === 'pace' || k.includes('rtg') ? 1 : 0));
    const head = d.team_game_stats.map((s) => `<th scope="col" class="t-num">${esc(NBA.teamShort(s))}</th>`).join('');
    const rows = keys.map(([k, l]) => `<tr><th scope="row">${l}</th>${d.team_game_stats.map((s) => `<td class="t-num">${fmt(k, s[k])}</td>`).join('')}</tr>`).join('');
    return `<h3 class="gd-h4">本場球隊數據</h3>
      <div class="p-scroll" data-scroll-label="本場球隊數據"><table class="p-table gd-table gd-narrow"><caption class="sr-only">本場球隊數據</caption>
        <thead><tr><th scope="col">項目</th>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  function recentTables(d) {
    const g = d.game;
    const table = (side) => {
      const rows = NBA.teamMargins(d.recent_form?.[side], g[side].id).reverse().map((r) => `<tr>
        <th scope="row">${esc(tpeParts(r.date_utc).mdShort)}</th><td>對${esc(NBA.teamShort(r.opp))}</td>
        <td class="t-num">${NBA.signedNum(r.margin, 0)}</td><td class="${r.win ? 'is-strong' : ''}">${r.win ? '勝' : '敗'}</td></tr>`).join('');
      return `<div><h4 class="gd-h5">${esc(sideName(g, side))}近況</h4>${rows ? `<table class="p-table gd-table"><caption class="sr-only">${esc(sideName(g, side))}近況，由新到舊</caption>
        <thead><tr><th scope="col">日期</th><th scope="col">對手</th><th scope="col" class="t-num">分差</th><th scope="col">勝敗</th></tr></thead><tbody>${rows}</tbody></table>` : '<p class="p-note">沒有資料。</p>'}</div>`;
    };
    const h2h = (d.head_to_head || []).map((x) => `<tr>
      <th scope="row">${esc(tpeParts(x.date_utc).mdShort)}</th><td>${esc(x.season || '')}</td>
      <td>${esc(NBA.teamShort(x.away))} @ ${esc(NBA.teamShort(x.home))}</td>
      <td class="t-num">${x.score.away ?? '—'} : ${x.score.home ?? '—'}</td></tr>`).join('');
    return `<h3 class="gd-h4">近況與歷史對戰</h3>
      <div class="gd-grid3">${table('away')}${table('home')}
        <div><h4 class="gd-h5">歷史對戰</h4>${h2h ? `<table class="p-table gd-table"><caption class="sr-only">歷史對戰，客隊比分在前</caption>
          <thead><tr><th scope="col">日期</th><th scope="col">球季</th><th scope="col">對戰</th><th scope="col" class="t-num">比分</th></tr></thead><tbody>${h2h}</tbody></table>` : '<p class="p-note">沒有交手紀錄。</p>'}</div>
      </div>`;
  }

  function featuresTable(p) {
    const f = p?.features;
    if (!f) return '<h3 class="gd-h4">原始特徵值</h3><p class="p-body">這場的預測沒有附上特徵值。</p>';
    const rows = Object.entries(f).filter(([k]) => k !== 'contributions')
      .map(([k, v]) => `<tr><th scope="row"><code>${esc(k)}</code></th><td class="t-wrap gd-cell-wrap"><code>${esc(typeof v === 'object' ? JSON.stringify(v) : String(v))}</code></td></tr>`).join('');
    return `<h3 class="gd-h4">原始特徵值</h3>
      <p class="p-note">模型 ${esc(p.model_version || '—')}，產出時間 ${esc(NBA.tpe(p.created_at))}。</p>
      <div class="p-scroll" data-scroll-label="原始特徵值"><table class="p-table gd-table gd-kv"><caption class="sr-only">原始特徵值（features_json）</caption><tbody>${rows}</tbody></table></div>`;
  }

  function moreSection(d) {
    return `<details class="gd-more" id="gd-more">
      <summary><span class="gd-more-title">完整資料</span><span class="p-note">逐節比分、全部定價、理論注碼、盤口變動、傷病、歷史對戰、原始特徵值</span>${chevron()}</summary>
      <div class="gd-more-body">
        ${periodTable(d.game, d.prediction)}
        ${pricingTable(d)}
        ${sizingTable(d)}
        ${chartBlock(d)}
        ${injuryTable(d)}
        ${teamStatsTable(d)}
        ${recentTables(d)}
        ${featuresTable(d.prediction)}
      </div>
    </details>`;
  }
  const chevron = () => '<svg class="gd-chev" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M5 7.5l5 5 5-5" fill="none" stroke="currentColor" stroke-width="2.4"/></svg>';

  /* ----------------------------- 盤口變動圖 ----------------------------- */
  let chart = null;
  let series = null;
  const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  /** 圖表顏色一律從 CSS 變數讀取；深淺改變時只換色，保留圖例目前的開關 */
  function paintChart({ data, options }) {
    const ink = cssVar('--ink'); const weak = cssVar('--bar-weak'); const line = cssVar('--line'); const muted = cssVar('--muted'); const paper = cssVar('--paper');
    for (const ds of data.datasets) ds.borderColor = ds.backgroundColor = ds.book === '台彩' ? ink : weak;
    for (const axis of Object.values(options.scales)) { axis.ticks.color = muted; axis.grid.color = line; axis.border = { color: line }; }
    options.plugins.legend.labels.color = ink;
    Object.assign(options.plugins.tooltip, { backgroundColor: paper, borderColor: ink, titleColor: ink, bodyColor: ink });
  }
  document.addEventListener('nba:themechange', () => {
    if (!chart) return;
    paintChart(chart.config);
    chart.update('none');
  });

  function drawChart(market) {
    const canvas = document.getElementById('odds-chart');
    const empty = document.getElementById('chart-empty');
    if (!canvas || !window.Chart) return;
    const list = (series || []).filter((s) => s.market === market);
    if (chart) { chart.destroy(); chart = null; }
    canvas.parentElement.hidden = !list.length;
    empty.hidden = !!list.length;
    if (!list.length) return;
    const numFont = cssVar('--font-num'); const textFont = cssVar('--font-text');
    const books = [...new Set(list.map((s) => (s.source === 'twsport' ? '台彩' : s.bookmaker || s.source)))];
    canvas.setAttribute('aria-label', `盤口變動圖：${books.join('、')}，共 ${list.length} 條序列`);
    const datasets = [];
    const add = (s, key, sideLabel, dashed) => {
      const tw = s.source === 'twsport';
      const group = `${tw ? '台彩' : '國際盤'}${sideLabel ? ` ${sideLabel}` : ''}`;
      datasets.push({
        label: group,
        legendGroup: group,
        book: tw ? '台彩' : s.bookmaker || s.source,
        sideLabel,
        data: s.points.map((p) => ({ x: p.t, y: p[key] })),
        borderWidth: tw ? 3 : 1.5,
        borderDash: dashed ? [5, 4] : [],
        tension: 0.2,
        pointRadius: tw ? 2.5 : 1.5,
      });
    };
    for (const s of list) {
      if (market === 'ml') { add(s, 'home_odds', '主隊', false); add(s, 'away_odds', '客隊', true); }
      else add(s, 'line', '', false);
    }
    // 台彩畫在最上層
    datasets.sort((a, b) => (a.book === '台彩') - (b.book === '台彩'));
    const labels = [...new Set(list.flatMap((s) => s.points.map((p) => p.t)))].sort();
    const config = {
      type: 'line',
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? false : undefined,
        interaction: { mode: 'nearest', intersect: false },
        scales: {
          x: { ticks: { font: { family: numFont, size: 12 }, callback(v) { return NBA.tpe(this.getLabelForValue(v)); } }, grid: {} },
          y: { ticks: { font: { family: numFont, size: 12 } }, grid: {} },
        },
        plugins: {
          legend: {
            labels: {
              font: { family: textFont, size: 13 }, boxWidth: 14,
              // 每個群組（台彩／國際盤，獨贏再分主客）只出現一次
              filter: (item, data) => data.datasets.findIndex((ds) => ds.legendGroup === data.datasets[item.datasetIndex].legendGroup) === item.datasetIndex,
            },
            onClick: (e, item, legend) => {
              const ch = legend.chart;
              const group = ch.data.datasets[item.datasetIndex].legendGroup;
              const hide = ch.isDatasetVisible(item.datasetIndex);
              ch.data.datasets.forEach((ds, i) => { if (ds.legendGroup === group) ch.setDatasetVisibility(i, !hide); });
              ch.update();
            },
          },
          tooltip: {
            borderWidth: 2, cornerRadius: 0, titleFont: { family: textFont }, bodyFont: { family: textFont },
            callbacks: {
              title: (items) => (items[0] ? NBA.tpe(items[0].label) : ''),
              label: (ctx) => `${ctx.dataset.book}${ctx.dataset.sideLabel ? ` ${ctx.dataset.sideLabel}` : ''}：${ctx.parsed.y}`,
            },
          },
        },
      },
    };
    paintChart(config);
    chart = new window.Chart(canvas, config);
  }

  async function openMore(d) {
    if (series !== null || !d.odds_history?.length) return;
    series = [];
    const errEl = document.getElementById('chart-error');
    try {
      series = (await NBA.get(`/api/odds/${gameId}`)).series || [];
    } catch (e) {
      series = null;
      if (errEl) { errEl.hidden = false; errEl.innerHTML = `<p>${NBA.alertTag('錯誤')} <strong>盤口變動沒有載入。</strong>伺服器回應：${esc(e.message || String(e))}。收合再打開「完整資料」可以重試。</p>`; }
      return;
    }
    if (errEl) errEl.hidden = true;
    const sel = document.getElementById('chart-market');
    drawChart(sel.value);
    sel.addEventListener('change', () => drawChart(sel.value));
  }

  /* ----------------------------- 載入 ----------------------------- */
  function render(d) {
    const g = d.game;
    const p = d.prediction;
    NBA.setDay(tpeParts(g.date_utc).date);
    root.innerHTML = `
      <section class="gd-top" aria-label="比賽摘要">
        ${meta(d)}
        ${headline(g)}
        ${scoreboard(g)}
      </section>
      <section class="p-section gd-sec gd-split" aria-label="模型因素、上下半場與注意事項">
        ${whySection(g, p)}
        <div class="gd-side">${halvesBlock(g, p)}${notesBlock(d)}</div>
      </section>
      ${oddsSection(g)}
      ${formSection(d)}
      ${moreSection(d)}`;
    root.removeAttribute('aria-busy');

    const btn = document.getElementById('gd-intl-toggle');
    if (btn) {
      btn.addEventListener('click', () => {
        const panel = document.getElementById('gd-intl');
        const open = btn.getAttribute('aria-expanded') !== 'true';
        btn.setAttribute('aria-expanded', String(open));
        panel.hidden = !open;
        btn.textContent = open ? `收起國際盤` : `對照 ${NBA.intlBooks(g).length} 家國際盤`;
      });
    }
    const more = document.getElementById('gd-more');
    more.addEventListener('toggle', () => { if (more.open) openMore(d); });
  }

  // /api/games/:id 的 odds 掛在外層；共用函式讀 game.odds / game.prediction，所以合併成同一個物件
  const merge = (d) => ({ ...d, game: { ...d.game, odds: d.odds, prediction: d.prediction } });

  async function load() {
    root.setAttribute('aria-busy', 'true');
    try {
      render(merge(await NBA.get(`/api/games/${gameId}`)));
    } catch (e) {
      root.removeAttribute('aria-busy');
      if (e.status === 401) {
        root.innerHTML = `<p class="gd-meta"><a href="/">回今日賽事</a></p>
          <div class="lg-gate"><h1 class="p-h1">登入後才能看這場比賽</h1>
          <p class="p-lede">賽事預測和台彩盤口只給登入的使用者看。</p>
          <a class="p-btn-primary" href="${esc(NBA.loginHref(location.pathname, location.search))}">前往登入</a></div>`;
        return;
      }
      root.innerHTML = `<p class="gd-meta"><a href="/">回今日賽事</a></p>
        <h1 class="p-h1">讀不到這場比賽</h1>
        <div class="p-error" role="alert">
          <p>${NBA.alertTag('錯誤')} <strong>比賽資料沒有載入。</strong>伺服器回應：${esc(e.message || String(e))}。可能是網路或伺服器暫時異常，請稍後重試；持續失敗請看<a href="/status">系統狀態</a>。</p>
          <button type="button" class="p-btn" id="gd-retry">重試</button>
        </div>`;
      document.getElementById('gd-retry').addEventListener('click', load);
    }
  }

  load();
})();

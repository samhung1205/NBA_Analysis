/**
 * 模型戰績（docs/redesign/SPEC.md §8）
 * ------------------------------------------------------------
 * 資料：/api/metrics/prospective（Python 物化的本季前瞻評估、影子實驗）與 /api/metrics（歷史回測）。
 * 只顯示報告已算好的數字，不在前端重算命中率、Brier 或信賴區間。個人損益移到我的帳本。
 */

(function () {
  const obsRoot = document.getElementById('model-observability-root');
  const metricsRoot = document.getElementById('metrics-root');
  const moneyText = document.getElementById('pf-money-text');
  const esc = (s) => NBA.esc(s);
  const num = (v) => v !== null && v !== undefined && Number.isFinite(Number(v));
  const pct = (v, d = 1) => (num(v) ? NBA.pct(Number(v), d) : '—');
  const fx = (v, d) => (num(v) ? Number(v).toFixed(d) : '—');
  const int = (v) => (num(v) ? Number(v).toLocaleString('en-US') : '—');
  const md = (iso) => (iso ? NBA.tpe(iso).slice(0, 5) : '—');
  const placeholder = '<div class="p-placeholder" aria-hidden="true"><span></span><span></span><span></span></div>';

  /* ----------------------------- 大標 ----------------------------- */

  function hero(row, failed) {
    if (failed) {
      return `<h1 class="p-h1 pf-h1">本季成績沒有載入</h1>
        <div class="p-error" role="alert"><p>${NBA.alertTag('錯誤')} <strong>讀不到本季的預測評估。</strong>伺服器回應：${esc(failed)}。下方的歷史回測不代表本季表現；請稍後重試。</p>
        <button type="button" class="p-btn" data-retry>重試</button></div>`;
    }
    const r = row?.report;
    const final = r?.evaluations?.final_t60;
    const wl = final?.win_logistic;
    const h = NBA.performanceHeadline(wl);
    if (h.kind === 'waiting') {
      return `<h1 class="p-h1 pf-h1">${esc(h.text)}</h1>
        <p class="p-lede">${r ? '近 14 天還沒有可以評分的已完賽比賽。' : '本季的評估報告還沒產生。'}歷史回測不代表本季表現，下面的回測只供參考。</p>
        ${row?.stale ? staleNote(row) : ''}`;
    }
    const [lo, hi] = Array.isArray(wl.accuracy_wilson_95) ? wl.accuracy_wilson_95 : [null, null];
    const range = Array.isArray(r.game_range_utc) ? `${md(r.game_range_utc[0])} 到 ${md(r.game_range_utc[1])}` : '近 14 天';
    const small = Number(wl.n) < 200 ? '樣本還小，' : '';
    return `<div class="pf-hero">
      <div class="pf-hero-main">
        <h1 class="p-h1 pf-h1">${esc(h.text)}</h1>
        <p class="p-lede">${esc(range)} 已完賽的場次，只評分當時就存下來的賽前預測，不用今天的模型回頭重算。</p>
        ${row.stale ? staleNote(row) : ''}
      </div>
      <aside class="pf-hit" aria-label="猜對勝負">
        <h2 class="pf-hit-label">猜對勝負</h2>
        <p class="pf-hit-big"><span class="pf-hit-num p-num">${pct(wl.accuracy)}</span> <span class="pf-hit-sub">${int(wl.n)} 場對 ${int(wl.hits)} 場</span></p>
        ${num(lo) && num(hi) ? `<p class="p-note pf-hit-note">${small}實際命中率可能落在 ${Math.round(lo * 100)}% 到 ${Math.round(hi * 100)}% 之間。</p>` : ''}
      </aside>
    </div>`;
  }

  function staleNote(row) {
    return `<p class="pf-stale" role="status">${NBA.alertTag('過期')} 這份報告是 ${esc(NBA.tpe(row.generated_at))} 產生的，只供歷史檢視。</p>`;
  }

  /* --------------------------- Brier 尺標 --------------------------- */

  function shortVersion(v) { return String(v || '').replace(/-seed$/, ''); }

  function brierScale(points) {
    const shown = points.filter((p) => NBA.brierPos(p.brier) !== null).sort((a, b) => NBA.brierPos(a.brier) - NBA.brierPos(b.brier));
    const marks = shown.map((p, i) => {
      const x = (NBA.brierPos(p.brier) * 100).toFixed(1);
      const below = i % 2 === 0;
      const edge = x < 12 ? ' is-left' : x > 88 ? ' is-right' : '';
      return `<li class="pf-mark${below ? ' is-below' : ''}${p.main ? ' is-main' : ''}${p.base ? ' is-base' : ''}${edge}" style="left:${x}%">
        <span class="pf-mark-dot"></span>
        <span class="pf-mark-text"><strong>${esc(p.label)}</strong><span class="p-num">${fx(p.brier, 3)}${p.sub ? `，${esc(p.sub)}` : ''}</span></span>
      </li>`;
    }).join('');
    const desc = shown.map((p) => `${p.label} ${fx(p.brier, 3)}`).join('、');
    return `<div class="pf-scale" role="img" aria-label="${esc(`Brier 分數，越小越準：${desc}`)}">
      <ol class="pf-scale-line" aria-hidden="true">${marks}</ol>
    </div>`;
  }

  /**
   * 寬版尺標：量每個標籤的實際寬度，用 NBA.labelLanes 分層，避免點太近時標籤互相蓋住。
   * 窄版（標籤改成清單、position: static）不需要分層。
   */
  function layoutScales() {
    metricsRoot.querySelectorAll('.pf-scale').forEach((scale) => {
      const marks = [...scale.querySelectorAll('.pf-mark')];
      if (!marks.length) return;
      if (getComputedStyle(marks[0]).position === 'static') {
        marks.forEach((m) => m.style.removeProperty('--lift'));
        scale.style.removeProperty('--up');
        scale.style.removeProperty('--down');
        return;
      }
      const texts = marks.map((m) => m.querySelector('.pf-mark-text'));
      const boxes = marks.map((m, i) => {
        const x = m.offsetLeft;
        const w = texts[i].offsetWidth;
        if (m.classList.contains('is-left')) return { left: x - 9, right: x - 9 + w };
        if (m.classList.contains('is-right')) return { left: x + 9 - w, right: x + 9 };
        return { left: x - w / 2, right: x + w / 2 };
      });
      const lanes = NBA.labelLanes(boxes);
      const step = Math.max(...texts.map((t) => t.offsetHeight)) + 8;
      let up = 0;
      let down = 0;
      marks.forEach((m, i) => {
        const below = lanes[i] % 2 === 1;
        const tier = Math.floor(lanes[i] / 2);
        m.classList.toggle('is-below', below);
        m.style.setProperty('--lift', `${tier * step}px`);
        if (below) down = Math.max(down, tier); else up = Math.max(up, tier);
      });
      scale.style.setProperty('--up', `${up * step}px`);
      scale.style.setProperty('--down', `${down * step}px`);
    });
  }

  /* --------------------------- 比較表 --------------------------- */

  function compareTable(rows) {
    const body = rows.map((r) => `<tr${r.main ? ' class="is-main"' : ''}>
      <th scope="row">${esc(r.label)}</th>
      <td class="t-num">${int(r.n)}</td><td class="t-num">${pct(r.acc)}</td><td class="t-num">${fx(r.brier, 4)}</td>
      <td class="t-num">${fx(r.ll, 4)}</td><td class="t-num">${fx(r.mm, 2)}</td><td class="t-num">${fx(r.mt, 2)}</td><td class="t-num">${fx(r.mh, 2)}</td>
    </tr>`).join('');
    return `<div class="p-scroll" data-scroll-label="預測來源比較"><table class="p-table pf-table">
      <caption class="sr-only">每場只計一筆；Brier、Log loss 與誤差都是越低越好，誤差單位是分</caption>
      <thead><tr><th scope="col">預測來源</th><th scope="col" class="t-num">場次</th><th scope="col" class="t-num">命中率</th><th scope="col" class="t-num">Brier</th>
        <th scope="col" class="t-num">Log loss</th><th scope="col" class="t-num">分差誤差</th><th scope="col" class="t-num">總分誤差</th><th scope="col" class="t-num">半場總分誤差</th></tr></thead>
      <tbody>${body}</tbody></table></div>`;
  }

  function prospectiveRows(r) {
    const v = r?.model_version || '本季';
    const row = (e, label, main) => e?.win_logistic?.n ? {
      label, main, n: e.win_logistic.n, acc: e.win_logistic.accuracy, brier: e.win_logistic.brier, ll: e.win_logistic.log_loss,
      mm: e.margin?.mae, mt: e.total?.mae, mh: e.h1_total?.mae, hits: e.win_logistic.hits,
    } : null;
    return [row(r?.evaluations?.final_t60, `本季 ${v}，賽前 60 分鐘`, true), row(r?.evaluations?.early, `本季 ${v}，最早的預測`, false)].filter(Boolean);
  }

  function backtestRows(ms) {
    return ms.map((m) => ({
      label: `回測 ${m.model_version}，${m.season ? `${m.season} 季` : '球季未標'}`, n: m.n_games, acc: m.accuracy, brier: m.brier,
      ll: m.log_loss, mm: m.mae_margin, mt: m.mae_total, mh: null, version: m.model_version, season: m.season,
    }));
  }

  function tableNotes(current, pros, ms) {
    const notes = [];
    const old = [...new Set(ms.map((m) => m.model_version).filter((v) => v !== current))];
    if (old.length) notes.push(current ? `回測用的是 ${old.join('、')}，不能直接當成現行版本 ${current} 的成績。` : `回測用的是 ${old.join('、')}；本季報告還沒產生，回測不能直接當成現行版本的成績。`);
    const [f, e] = pros;
    if (f && e && num(f.hits) && num(e.hits) && f.n === e.n) {
      const d = f.hits - e.hits;
      notes.push(d < 0 ? `賽前 60 分鐘的預測沒有比最早的更準，但只差 ${-d} 場，先繼續觀察。`
        : d > 0 ? `賽前 60 分鐘的預測比最早的多猜對 ${d} 場；樣本還小，不代表一定比較準。` : '賽前 60 分鐘和最早的預測猜對的場數相同。');
    }
    return notes.length ? `<p class="p-note pf-notes">${esc(notes.join(''))}</p>` : '';
  }

  /* --------------------------- 把握度命中率 --------------------------- */

  /** 模型說 69% 時實際多常猜對：依看好那一邊的勝率分三組，數字全部來自報告 */
  function confidenceSection(row) {
    const wl = row?.report?.evaluations?.final_t60?.win_logistic;
    if (!wl?.n) return '';
    const bins = Array.isArray(wl.confidence_bins) ? wl.confidence_bins : null;
    const head = '<h2 class="p-h2 pf-h2 pf-conf-h" id="pf-conf-h">模型說有把握時，實際多常猜對</h2>';
    if (!bins) {
      return `<section class="p-section pf-sec" aria-labelledby="pf-conf-h">${head}
        <p class="p-body">目前的報告還沒有按把握度分組，下次更新報告後會列在這裡。</p></section>`;
    }
    const range = (ci) => (Array.isArray(ci) && num(ci[0]) && num(ci[1]) ? `${Math.round(ci[0] * 100)}% 到 ${Math.round(ci[1] * 100)}%` : '—');
    const body = bins.map((b) => `<tr${b.key === 'sure' ? ' class="is-main"' : ''}>
      <th scope="row">${esc(NBA.CONFIDENCE_ZH[b.key] || b.key)}，${esc(NBA.confidenceRange(b.key))}</th>
      <td class="t-num">${int(b.n)}</td><td class="t-num">${pct(b.mean_probability)}</td><td class="t-num">${pct(b.accuracy)}</td><td class="t-num pf-conf-range">${range(b.accuracy_wilson_95)}</td></tr>`).join('');
    const small = bins.some((b) => Number(b.n) < 30);
    return `<section class="p-section pf-sec" aria-labelledby="pf-conf-h">${head}
      <div class="p-scroll" data-scroll-label="把握度命中率"><table class="p-table pf-table is-compact">
        <caption class="sr-only">近 14 天賽前 60 分鐘的預測，依模型看好那一邊的勝率分組</caption>
        <thead><tr><th scope="col">把握度</th><th scope="col" class="t-num">場次</th><th scope="col" class="t-num">模型說</th><th scope="col" class="t-num">實際猜對</th><th scope="col" class="t-num pf-conf-range">可能範圍</th></tr></thead>
        <tbody>${body}</tbody></table></div>
      <p class="p-note pf-notes">兩個百分比越接近，模型說的勝率越可信。${small ? '有些組別不到 30 場，差距可能只是運氣。' : ''}只算近 14 天、賽前 60 分鐘的預測；台彩開盤後，賽事頁的勝率改用分差分佈計算，可能差幾個百分點。</p>
    </section>`;
  }

  /* --------------------------- 比分誤差 --------------------------- */

  function maeSection(final) {
    const m = final?.margin?.mae; const t = final?.total?.mae; const h = final?.h1_total?.mae;
    if (![m, t, h].some(num)) return '';
    const col = (label, v, note) => `<div class="pf-mae">
      <h3 class="pf-mae-label">${label}</h3>
      <p class="pf-mae-big"><span class="p-num pf-mae-num">${fx(v, 1)}</span>${num(v) ? ' <span class="pf-mae-unit">分</span>' : ''}</p>
      <p class="p-note">${note}</p></div>`;
    const hNote = num(h) && num(t) && h < t ? '誤差比全場小，但比賽時間也只有一半。' : '上半場的預測總分平均差多少。';
    return `<section class="p-section pf-sec" aria-labelledby="pf-mae-h">
      <h2 class="p-h2 pf-h2" id="pf-mae-h">比分平均會差多少</h2>
      <div class="pf-maes">
        ${col('分差', m, num(m) ? `預測分差平均和實際差 ${fx(m, 1)} 分；模型只看好幾分的比賽，結果翻盤並不意外。` : '還沒有樣本。')}
        ${col('全場總分', t, '盤口和預測只差幾分時，不算明顯分歧。')}
        ${col('半場總分', h, hNote)}
      </div>
      <p class="p-note">本季賽前 60 分鐘的預測，與實際比分的平均絕對誤差。</p>
    </section>`;
  }

  /* --------------------------- 影子實驗 --------------------------- */

  function shadowSection(row) {
    const s = row?.report;
    const sum = NBA.shadowSummary(s);
    if (!s || s.status === 'NOT_ACTIVATED') {
      return `<section class="p-section pf-sec" aria-labelledby="pf-shadow-h"><h2 class="p-h2 pf-h2" id="pf-shadow-h">${esc(sum.heading)}</h2>
        <p class="p-note">啟用後只收集未來比賽的配對預測，不影響正式預測或下注額度。</p>${row?.stale ? staleNote(row) : ''}</section>`;
    }
    const deltas = Object.entries(NBA.SHADOW_TARGET_ZH).map(([t, label]) => ({ label, d: s.paired_mae_delta?.[t]?.candidate_minus_baseline, n: s.paired_mae_delta?.[t]?.n }));
    const scale = Math.max(0.05, ...deltas.filter((x) => num(x.d)).map((x) => Math.abs(x.d)));
    const bars = deltas.map(({ label, d, n }) => {
      const w = num(d) ? (Math.abs(d) / scale) * 50 : 0;
      const better = num(d) && d < 0;
      return `<tr${better ? ' class="is-better"' : ''}><th scope="row">${esc(label)}</th>
        <td class="pf-div"><span class="pf-div-axis"></span>${num(d) ? `<span class="pf-div-bar${better ? ' is-better' : ''}" style="${better ? 'right' : 'left'}:50%;width:${w.toFixed(1)}%"></span>` : ''}</td>
        <td class="t-num">${num(d) ? esc(NBA.signed(d, 3).replace('-', '−')) : '—'}</td><td class="t-num pf-div-n">${int(n)}</td></tr>`;
    }).join('');
    const note = `${md(s.activated_at)} 開始，已配對 ${int(s.n_pairs)} 場（已保存 ${int(s.n_captured)} 場、啟用後完賽 ${int(s.n_final_since_activation)} 場）${s.status === 'READY_FOR_REVIEW' ? '，樣本已夠人工檢視，但還沒有驗收通過' : '，仍在累積樣本'}。`
      + `影子版本不會自動切換，也不影響正式預測或額度。${s.collector_enabled === false ? '目前自動收集沒有開啟。' : ''}`;
    return `<section class="p-section pf-sec pf-shadow" aria-labelledby="pf-shadow-h">
      <div class="pf-shadow-text">
        <h2 class="p-h2 pf-h2" id="pf-shadow-h">${esc(sum.heading)}</h2>
        <p class="p-body">${esc(sum.text)}</p>
        <p class="p-note">${esc(note)}</p>
        ${row.stale ? staleNote(row) : ''}
      </div>
      <div class="p-scroll"><table class="p-table pf-divtable">
        <caption class="sr-only">已套用校正樣本的誤差差距（影子減正式），負值表示影子較準；不是獲利證明</caption>
        <thead><tr><th scope="col"><span class="sr-only">項目</span></th><th scope="col"><span class="pf-div-head"><span>影子較準</span><span>正式版較準</span></span></th>
          <th scope="col" class="t-num">誤差差距</th><th scope="col" class="t-num pf-div-n">場次</th></tr></thead>
        <tbody>${bars}</tbody></table></div>
    </section>`;
  }

  /* --------------------- 球員實力測試、定期回顧 --------------------- */

  const WHEN_ZH = { evening: '前一晚 22:00', 'T-60': '賽前 60 分鐘' };

  function impactSection(row) {
    const s = row?.report;
    const sum = NBA.impactSummary(s);
    if (!sum) return '';
    const body = Object.entries(WHEN_ZH).filter(([w]) => s.timings[w]?.formal).map(([w, label]) => {
      const t = s.timings[w];
      return ['formal', 'impact'].map((k) => `<tr${k === 'impact' ? ' class="is-main"' : ''}><th scope="row">${label}，${k === 'formal' ? '正式版' : '加入球員實力'}</th>
        <td class="t-num">${int(t.n)}</td><td class="t-num">${int(t[k].hits)}</td><td class="t-num">${fx(t[k].log_loss, 4)}</td><td class="t-num">${fx(t[k].margin_mae, 2)}</td></tr>`).join('');
    }).join('');
    return `<section class="p-section pf-sec" aria-labelledby="pf-impact-h">
      <h2 class="p-h2 pf-h2" id="pf-impact-h">${esc(sum.heading)}</h2>
      <p class="p-body">${esc(sum.text)}</p>
      <p class="p-note">兩個版本同時預測同一場比賽；測試版不影響網站上的預測、下注額度或通知。</p>
      ${row.stale ? staleNote(row) : ''}
      ${sum.show && body ? `<div class="p-scroll" data-scroll-label="球員實力比較"><table class="p-table pf-table is-compact">
        <caption class="sr-only">正式版與加入球員實力的比較；Log loss 與分差誤差越低越好</caption>
        <thead><tr><th scope="col">版本</th><th scope="col" class="t-num">場次</th><th scope="col" class="t-num">猜對</th><th scope="col" class="t-num">Log loss</th><th scope="col" class="t-num">分差誤差</th></tr></thead>
        <tbody>${body}</tbody></table></div>` : ''}
    </section>`;
  }

  function totalSection(row) {
    const s = row?.report?.total;
    const sum = NBA.impactSummary(s, '總分');
    if (!sum) return '';
    const body = Object.entries(WHEN_ZH).filter(([w]) => s.timings[w]?.formal).map(([w, label]) => {
      const t = s.timings[w];
      return ['formal', 'impact'].map((k) => `<tr${k === 'impact' ? ' class="is-main"' : ''}><th scope="row">${label}，${k === 'formal' ? '正式版' : '加入球員實力'}</th>
        <td class="t-num">${int(t.n)}</td><td class="t-num">${fx(t[k].total_mae, 2)}</td><td class="t-num">${fx(t[k].h1_total_mae, 2)}</td></tr>`).join('');
    }).join('');
    return `<section class="p-section pf-sec" aria-labelledby="pf-total-h">
      <h2 class="p-h2 pf-h2" id="pf-total-h">${esc(sum.heading)}</h2>
      <p class="p-body">${esc(sum.text)}</p>
      <p class="p-note">把球員實力用在總分預測；測試版不影響網站上的預測、下注額度或通知。</p>
      ${row.stale ? staleNote(row) : ''}
      ${sum.show && body ? `<div class="p-scroll" data-scroll-label="總分比較"><table class="p-table pf-table is-compact">
        <caption class="sr-only">總分預測，正式版與加入球員實力的比較；誤差越低越好</caption>
        <thead><tr><th scope="col">版本</th><th scope="col" class="t-num">場次</th><th scope="col" class="t-num">全場誤差</th><th scope="col" class="t-num">上半場誤差</th></tr></thead>
        <tbody>${body}</tbody></table></div>` : ''}
    </section>`;
  }

  function reviewSection(row) {
    const r = row?.report;
    const span = r?.month || r?.season_to_date;
    if (!span) return '';
    const names = { formal: '正式模型', impact: '加入球員實力', elo: 'Elo', market: '國際盤' };
    const body = Object.entries(WHEN_ZH).map(([w, label]) => Object.entries(names).map(([k, name]) => {
      const x = span[w]?.sources?.[k];
      return x?.n ? `<tr${k === 'formal' ? ' class="is-main"' : ''}><th scope="row">${label}，${name}</th><td class="t-num">${int(x.n)}</td>
        <td class="t-num">${pct(x.accuracy)}</td><td class="t-num">${fx(x.log_loss, 4)}</td><td class="t-num">${fx(x.margin_mae, 2)}</td><td class="t-num">${fx(x.total_mae, 2)}</td></tr>` : '';
    }).join('')).join('');
    const notes = (r.alerts || []).map((a) => `<li>${esc(a)}</li>`).join('');
    return `<section class="p-section pf-sec" aria-labelledby="pf-review-h">
      <h2 class="p-h2 pf-h2" id="pf-review-h">${esc(r.label)}回顧</h2>
      ${notes ? `<p class="p-body">需要調查：</p><ul class="p-body">${notes}</ul>` : r.month ? '<p class="p-body">這個月沒有需要調查的異常。</p>' : ''}
      <div class="p-scroll" data-scroll-label="定期回顧"><table class="p-table pf-table">
        <caption class="sr-only">各預測來源的表現；Log loss 與誤差越低越好，誤差單位是分</caption>
        <thead><tr><th scope="col">預測來源</th><th scope="col" class="t-num">場次</th><th scope="col" class="t-num">命中率</th><th scope="col" class="t-num">Log loss</th><th scope="col" class="t-num">分差誤差</th><th scope="col" class="t-num">總分誤差</th></tr></thead>
        <tbody>${body}</tbody></table></div>
      <p class="p-note">${esc(NBA.tpe(row.generated_at))} 產生，之後不再改寫。${r.revision_note ? `更正原因：${esc(r.revision_note)}。` : ''}單月場數少，命中率可能只因運氣上下差約 6 個百分點；回顧不會自動更改模型。</p>
    </section>`;
  }

  /* --------------------------- 回測細節 --------------------------- */

  function detailsSection(ms) {
    if (!ms.length) return '';
    const items = ms.map((m) => `<li class="pf-bt">
      <h3 class="pf-bt-h">回測 ${esc(m.model_version)}，${esc(m.season ? `${m.season} 季` : '球季未標')}</h3>
      <dl class="pf-kv">
        <div><dt>讓分命中</dt><dd class="p-num">${pct(m.ats_accuracy)}</dd></div>
        <div><dt>大小分命中</dt><dd class="p-num">${pct(m.ou_accuracy)}</dd></div>
        <div><dt>上半場命中</dt><dd class="p-num">${pct(m.h1_accuracy)}</dd></div>
        <div><dt>模擬投注報酬率</dt><dd>${num(m.sim_roi) ? `<span class="p-num">${esc(NBA.signedPct(m.sim_roi, 2))}</span>` : '沒有證據'}</dd></div>
        <div><dt>評估時間</dt><dd>${esc(NBA.tpe(m.evaluated_at))}</dd></div>
      </dl>
      ${m.notes ? `<p class="p-note">${esc(m.notes)}</p>` : ''}
    </li>`).join('');
    return `<details class="pf-more" id="pf-more">
      <summary><span class="pf-more-title">各次回測細節</span><span class="p-note">讓分、大小分、上半場命中率與每次回測的備註</span></summary>
      <ul class="pf-bts">${items}</ul>
      <p class="p-note">模擬投注報酬率只有在回測時保存了當時的台彩盤口才算得出來；沒有的話寫「沒有證據」，不是 0，也不是獲利證明。</p>
    </details>`;
  }

  /* ------------------------------ 組合 ------------------------------ */

  function renderMetrics(pros, metrics, metricsError) {
    const report = pros.row?.report;
    const current = report?.model_version || null;
    const final = report?.evaluations?.final_t60;
    const ms = metrics || [];
    const pRows = prospectiveRows(report);
    const bRows = backtestRows(ms);
    const points = [{ label: '擲硬幣', brier: final?.win_logistic?.constant_50_brier ?? 0.25, base: true }];
    if (pRows[0]) points.push({ label: `本季 ${current}`, brier: pRows[0].brier, sub: '賽前 60 分鐘', main: true });
    for (const b of bRows) points.push({ label: `回測 ${shortVersion(b.version)}`, brier: b.brier, sub: b.season || '' });
    const rows = [...pRows, ...bRows];
    const err = metricsError ? `<div class="p-error" role="alert"><p>${NBA.alertTag('錯誤')} <strong>歷史回測沒有載入。</strong>伺服器回應：${esc(metricsError)}。</p>
      <button type="button" class="p-btn" data-retry>重試</button></div>` : '';
    const brierSec = rows.length ? `<section class="p-section pf-sec" aria-labelledby="pf-brier-h">
      <div class="pf-sec-head"><h2 class="p-h2 pf-h2" id="pf-brier-h">機率準不準，差距一眼看</h2><p class="p-note"><span class="pf-wide">Brier 分數，越右邊越準</span><span class="pf-narrow">Brier 分數，越下面越準</span></p></div>
      <p class="p-note pf-brier-note">Brier 分數量的是機率離賽果多遠，越低越準：每場都說 50% 會得到 0.25，全部猜中又很有把握才會接近 0。Elo 是只看過去勝負的球隊實力分數，當作對照。</p>
      ${brierScale(points)}
      ${compareTable(rows)}
      ${tableNotes(current, pRows, ms)}
      ${err}
    </section>` : `<section class="p-section pf-sec"><h2 class="p-h2 pf-h2">機率準不準</h2>
      ${err || '<p class="p-body">還沒有本季評估，也沒有歷史回測資料。完成回測後會出現在這裡。</p>'}</section>`;
    metricsRoot.innerHTML = (pros.error ? '' : confidenceSection(pros.row)) + brierSec + maeSection(final) + (pros.error ? '' : reviewSection(pros.review) + impactSection(pros.impact) + totalSection(pros.impact) + shadowSection(pros.shadow)) + detailsSection(ms);
    metricsRoot.removeAttribute('aria-busy');
    layoutScales();
    // 有任何回測算出模擬報酬率時，頁尾不再說全部沒有證據
    if (ms.some((m) => num(m.sim_roi))) {
      moneyText.textContent = '模擬投注報酬率只在保存了當時台彩盤口的回測才算得出來，見「各次回測細節」；沒有盤口的回測寫「沒有證據」，不是 0。實際下注的結果記在我的帳本。';
    }
  }

  async function load() {
    obsRoot.setAttribute('aria-busy', 'true');
    metricsRoot.setAttribute('aria-busy', 'true');
    obsRoot.innerHTML = `<h1 class="p-h1 pf-h1">讀取模型戰績…</h1>${placeholder}`;
    metricsRoot.innerHTML = '';
    const [p, m] = await Promise.allSettled([NBA.get('/api/metrics/prospective'), NBA.get('/api/metrics')]);
    const reports = p.status === 'fulfilled' ? p.value.reports || [] : [];
    const pros = {
      error: p.status === 'rejected' ? (p.reason?.message || String(p.reason)) : null,
      row: reports.find((r) => r.key === 'prospective-model-v1') || null,
      shadow: reports.find((r) => r.key === 'adaptive-shadow-v1') || null,
      impact: reports.find((r) => r.key === 'player-impact-shadow-v1') || null,
      review: reports.find((r) => r.key.startsWith('model-review-v1/')) || null,
    };
    if (!pros.error) NBA.saveHitRates(pros.row);
    obsRoot.innerHTML = hero(pros.row, pros.error);
    obsRoot.removeAttribute('aria-busy');
    renderMetrics(pros, m.status === 'fulfilled' ? m.value.metrics : [], m.status === 'rejected' ? (m.reason?.message || String(m.reason)) : null);
  }

  document.getElementById('performance-page').addEventListener('click', (ev) => {
    if (ev.target.closest('[data-retry]')) load();
  });
  // 寬度改變或網頁字型載入後，標籤寬度會變，重新分層
  let scaleW = 0;
  if (window.ResizeObserver) {
    new ResizeObserver(([e]) => {
      const w = Math.round(e.contentRect.width);
      if (w && w !== scaleW) { scaleW = w; layoutScales(); }
    }).observe(metricsRoot);
  }
  document.fonts?.ready.then(layoutScales);
  load();
})();

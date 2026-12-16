/**
 * 系統狀態（SPEC §10）：各資料來源最後更新時間、失敗告警。
 * 異常的即時來源排最前面，該段標題線用 --alert。每分鐘自動刷新。
 */

(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => NBA.esc(s);
  const root = $('status-root');
  const overall = $('status-overall');
  const headline = $('status-headline');

  // 預期間隔：分鐘 → 人讀得懂的單位（10080 分 → 7 天）
  const interval = (m) => m == null ? '—' : m >= 1440 && m % 1440 === 0 ? `${m / 1440} 天` : m >= 60 && m % 60 === 0 ? `${m / 60} 小時` : `${m} 分`;
  const HEALTH = { ok: '正常', warn: '需留意', error: '失敗', unknown: '未知' };
  const STATES = {
    ...HEALTH, stale: '資料過期', warning: '執行警告', blocked: '需匯入盤口', waiting: '等待排程',
    standby: '備援待命', inactive: '未使用', historical: '歷史回填',
  };
  const CATEGORY = { games: '賽程／比分', stats: '數據', injury: '傷病', odds: '盤口', model: '模型', notify: '推播' };

  function row(s) {
    const issue = NBA.sourceIssue(s);
    const label = STATES[s.state] || HEALTH[s.health] || HEALTH.unknown;
    const errCls = s.operational !== false && s.health === 'error' ? ' is-alert' : '';
    const notes = [
      s.detail ? `<span class="st-note">${esc(s.detail)}</span>` : '',
      s.action ? `<span class="st-note st-action">${esc(s.action)}</span>` : '',
      s.last_error ? `<span class="st-note${errCls}">上次執行紀錄：${esc(s.last_error)}</span>` : '',
    ].join('');
    return `<tr class="${issue ? 'is-issue' : ''}">
      <th scope="row"><span class="st-name">${esc(s.display_name || s.source_key)}</span>
        <span class="st-key"><code>${esc(s.source_key)}</code>${s.category ? `，${esc(CATEGORY[s.category] || s.category)}` : ''}</span>${notes}</th>
      <td class="st-state${issue ? ' is-alert' : ''}" data-label="狀態">${esc(label)}</td>
      <td class="t-num" data-label="最後成功">${esc(NBA.ago(s.age_minutes))}<span class="st-sub">${esc(NBA.tpe(s.last_success_at))}</span></td>
      <td class="t-num" data-label="預期間隔">${esc(interval(s.expected_interval_min))}</td>
      <td data-label="最後執行">${esc(NBA.tpe(s.last_attempt_at))}${s.next_poll_at ? `<span class="st-sub">下次 ${esc(NBA.tpe(s.next_poll_at))}</span>` : ''}</td>
      <td class="t-num" data-label="寫入筆數">${s.records_updated ?? '—'}</td>
    </tr>`;
  }

  function group(id, title, list, alert) {
    if (!list.length) return '';
    return `<section class="p-section st-group${alert ? ' is-alert' : ''}" aria-labelledby="${id}">
      <h2 class="p-h2 st-h2" id="${id}">${esc(title)} <span class="p-num">${list.length}</span></h2>
      <div class="p-scroll" data-scroll-label="${esc(title)}">
        <table class="p-table st-table">
          <caption class="sr-only">${esc(title)}</caption>
          <thead><tr><th scope="col">來源</th><th scope="col">狀態</th><th scope="col" class="t-num">最後成功</th><th scope="col" class="t-num">預期間隔</th><th scope="col">最後執行</th><th scope="col" class="t-num">寫入筆數</th></tr></thead>
          <tbody>${list.map(row).join('')}</tbody>
        </table>
      </div>
    </section>`;
  }

  // 台彩自動擷取被阻擋時的合規備援（不繞過防護；HAR 含登入資訊，不要分享或提交）
  const HAR_HELP = `<section class="p-section st-har" id="har-help" aria-labelledby="har-h">
      <h2 class="p-h2 st-h2" id="har-h">台彩盤口手動匯入（自動擷取被阻擋時）</h2>
      <ol class="st-steps">
        <li>一般 Chrome → 開發者工具 → Network，載入台彩 NBA 聯盟與相關比賽的全場／上半場盤口 → 匯出 HAR（sanitized，含回應內容），存到 <code>pipeline/captures/</code>。</li>
        <li>離線檢查涵蓋範圍：<code>.venv/bin/python run_twsport_har.py captures/&lt;檔名&gt;.har --inspect</code></li>
        <li>比對資料庫（不寫入）：<code>.venv/bin/python run_twsport_har.py captures/&lt;檔名&gt;.har</code></li>
        <li>確認目標資料庫後匯入並刪檔：<code>… --import --delete-after</code></li>
      </ol>
      <p class="p-note">建議在開賽前 120～60 分鐘內擷取並盡快匯入；完整說明見 <code>docs/production-runbook.md</code> §7。</p>
      <p class="st-warn">HAR 檔可能含登入資訊，請勿分享或提交到版本庫。</p>
    </section>`;

  let loaded = false;
  async function load() {
    root.setAttribute('aria-busy', 'true');
    try {
      const d = await NBA.get('/api/system/status');
      const sources = d.sources || [];
      NBA.setDataIssue(sources.some((s) => NBA.sourceIssue(s)));
      const h = NBA.statusHeadline(sources);
      headline.textContent = h.text;
      headline.classList.toggle('is-alert', h.kind === 'issue');
      const live = sources.filter((s) => s.operational !== false);
      overall.innerHTML = `<dl class="st-facts">
          <div><dt>整體</dt><dd>${esc(HEALTH[d.overall] || HEALTH.unknown)}</dd></div>
          <div><dt>即時來源過期</dt><dd class="p-num">${live.filter((s) => s.state === 'stale').length}</dd></div>
          <div><dt>警告／受阻</dt><dd class="p-num">${live.filter((s) => ['warning', 'blocked'].includes(s.state)).length}</dd></div>
          <div><dt>歷史回填警告</dt><dd class="p-num">${sources.filter((s) => s.operational === false && ['warn', 'error'].includes(s.health)).length}</dd></div>
        </dl>
        <p class="p-note">檢查時間 ${esc(NBA.tpe(d.checked_at))}，資料庫驅動 <code>${esc(d.db_driver)}</code>，階段 <code>${esc(d.stage)}</code>。每分鐘自動更新。${d.note ? ` ${esc(d.note)}` : ''}</p>`;

      if (!sources.length) {
        root.innerHTML = `<div class="p-section"><p class="p-body">還沒有任何資料來源紀錄。排程器啟動後會寫入 <code>data_sources</code> 表。</p></div>`;
        return;
      }
      const sorted = NBA.sortSources(sources);
      root.innerHTML = group('st-g-issue', '需要處理', sorted.filter((s) => NBA.sourceIssue(s)), true)
        + group('st-g-live', '即時來源', sorted.filter((s) => !NBA.sourceIssue(s) && s.operational !== false), false)
        + group('st-g-hist', '歷史與未使用的來源', sorted.filter((s) => s.operational === false), false)
        + HAR_HELP;
      loaded = true;
    } catch (e) {
      // 自動刷新失敗時保留上一份內容，只在上方說明
      const err = `<div class="p-error" role="alert"><p><strong>系統狀態沒有載入。</strong>伺服器回應：${esc(e.message)}。${loaded ? '下面是上一次成功讀到的內容。' : ''}請稍後重試。</p>
        <button type="button" class="p-btn" data-retry>重試</button></div>`;
      if (loaded) {
        root.querySelector('.p-error')?.remove();
        root.insertAdjacentHTML('afterbegin', err);
      } else {
        headline.textContent = '系統狀態沒有載入';
        root.innerHTML = err;
      }
    } finally {
      root.setAttribute('aria-busy', 'false');
    }
  }

  root.addEventListener('click', (ev) => { if (ev.target.closest('[data-retry]')) load(); });
  load();
  setInterval(load, 60000); // 每分鐘自動刷新
})();

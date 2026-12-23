/**
 * 傷病（SPEC §10）：每隊一段、粗線分隔、用表格；狀態用文字加字重，確定缺陣最重。
 * 資料：GET /api/injuries/today?date=YYYY-MM-DD（台灣時間日期）
 */

(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => NBA.esc(s);
  const root = $('injuries-root');
  const headline = $('injuries-headline');
  const summary = $('injuries-summary');
  const picker = $('inj-date');
  const tabs = [...document.querySelectorAll('[data-inj-tab]')];
  const RANK = { Out: 0, Doubtful: 1, Questionable: 2, Probable: 3, Available: 4 };

  const dayWord = (date) => date === NBA.tpeDateStr(0) ? '今天' : date === NBA.tpeDateStr(1) ? '明天'
    : `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))} `;

  const GAME_STATE = { live: '進行中', final: '已結束', postponed: '延賽' };
  function gameLine(g) {
    if (!g) return '';
    const when = g.status === 'scheduled' ? `${NBA.tpe(g.date_utc, false)} 開賽` : GAME_STATE[g.status] || '';
    return `<p class="ij-game">${g.is_home ? '主場' : '客場'}對${esc(NBA.teamShort(g.opponent_abbr))}${when ? `，${esc(when)}` : ''}<a href="/games/${encodeURIComponent(g.id)}" aria-label="看對${esc(NBA.teamShort(g.opponent_abbr))}這場的預測">看這場預測</a></p>`;
  }

  function teamSection(t) {
    const name = NBA.teamName(t.team);
    const players = [...(t.players || [])].sort((a, b) => (RANK[a.status] ?? 9) - (RANK[b.status] ?? 9)
      || Number(!!b.is_starter) - Number(!!a.is_starter));
    const rows = players.map((p) => `<tr>
        <th scope="row"><span class="ij-player">${esc(p.name || '未具名球員')}</span>${p.is_starter ? '<span class="ij-key">主力</span>' : ''}</th>
        <td data-label="位置">${esc(p.position || '—')}</td>
        <td class="ij-status ${NBA.injuryWeight(p.status)}" data-label="狀態">${esc(NBA.INJURY_STATUS_ZH[p.status] || p.status || '狀態不明')}</td>
        <td class="t-wrap" data-label="原因">${esc(p.reason || '—')}</td>
        <td class="ij-time" data-label="狀態更新">${esc(NBA.tpe(p.report_time_utc))}</td>
      </tr>`).join('');
    const id = `ij-${esc(t.team?.abbr || Math.random().toString(36).slice(2, 7))}`;
    return `<section class="p-section ij-team" aria-labelledby="${id}">
      <div class="ij-team-head">
        <h2 class="p-h2 ij-h2" id="${id}">${esc(name)}</h2>
        ${gameLine(t.game)}
        <p class="ij-count">${t.report_pending ? '<strong>這場還沒申報</strong>' : `${t.key_players_out ? `<strong>主力缺陣 ${t.key_players_out} 人</strong>，` : ''}共 ${players.length} 人`}</p>
      </div>
      ${t.report_pending ? '<p class="p-note ij-pending">下面是上一次申報的狀態，這場可能不同。</p>' : ''}
      <div class="p-scroll" data-scroll-label="${esc(name)}傷病名單">
        <table class="p-table ij-table"><colgroup><col class="ij-c-player"><col class="ij-c-pos"><col class="ij-c-st"><col><col class="ij-c-time"></colgroup>
          <caption class="sr-only">${esc(name)}傷病名單，依狀態由重到輕</caption>
          <thead><tr><th scope="col">球員</th><th scope="col">位置</th><th scope="col">狀態</th><th scope="col">原因</th><th scope="col">狀態更新</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </section>`;
  }

  let seq = 0;
  async function load(date) {
    const my = ++seq;
    picker.value = date;
    tabs.forEach((t) => t.setAttribute('aria-pressed', String(NBA.tpeDateStr(Number(t.dataset.injTab)) === date)));
    const url = new URL(location.href);
    url.searchParams.set('date', date);
    history.replaceState(null, '', url);
    NBA.setDay(date);
    root.setAttribute('aria-busy', 'true');
    try {
      const d = await NBA.get(`/api/injuries/today?date=${encodeURIComponent(date)}`);
      if (my !== seq) return;
      const teams = d.teams || [];
      const h = NBA.injuriesHeadline(teams, dayWord(date), d.total_games);
      headline.textContent = h.text;
      summary.textContent = h.lede;
      NBA.announce(`${h.text}。`);
      root.innerHTML = teams.length ? teams.map(teamSection).join('')
        : d.total_games === 0 ? '' : `<div class="p-section"><p class="p-body">${esc(date)}（台灣時間）出賽的球隊都沒有傷病申報。官方還沒發布時也會這樣，可以晚點再看。</p></div>`;
    } catch (e) {
      if (my !== seq) return;
      headline.textContent = '傷病申報沒有載入';
      summary.textContent = '';
      root.innerHTML = `<div class="p-error" role="alert"><p>${NBA.alertTag('錯誤')} <strong>讀取 ${esc(date)} 的傷病資料失敗。</strong>伺服器回應：${esc(e.message)}。請稍後重試。</p>
        <button type="button" class="p-btn" data-retry>重試</button></div>`;
    } finally {
      if (my === seq) root.setAttribute('aria-busy', 'false');
    }
  }

  tabs.forEach((tab) => tab.addEventListener('click', () => load(NBA.tpeDateStr(Number(tab.dataset.injTab)))));
  picker.addEventListener('change', () => picker.value && load(picker.value));
  root.addEventListener('click', (ev) => { if (ev.target.closest('[data-retry]')) load(picker.value || NBA.knownDefaultDay()); });

  load(NBA.urlDay() || NBA.knownDefaultDay());
})();

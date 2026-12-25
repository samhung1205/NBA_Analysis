/**
 * 改版共用判斷回歸（docs/redesign/SPEC.md §5、§13）：勝率取值、把握分類邊界、過線判斷、結論句與首頁大標順序。
 * 在 Node vm 中載入瀏覽器用的 public/static/js/common.js，不連網、不碰資料庫。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const src = await readFile(new URL('../public/static/js/common.js', import.meta.url), 'utf8')
const storage = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) } }
const navLinks = ['/', '/decision', '/injuries', '/performance', '/ledger'].map((href) => ({ href, getAttribute() { return this.href }, setAttribute(_, v) { this.href = v } }))
const localStorage = storage()
const ctx = { window: { localStorage, sessionStorage: storage() }, localStorage, document: { addEventListener() {}, querySelectorAll: () => navLinks }, location: { origin: 'http://x', pathname: '/', search: '' }, console, URL, URLSearchParams }
vm.createContext(ctx)
vm.runInContext(src, ctx)
const NBA = ctx.window.NBA

let passed = 0
const test = (name, fn) => { fn(); passed++; console.log(`  ✓ ${name}`) }
// vm 內建立的陣列／物件屬於另一個 realm，先轉成一般 JSON 再比對
const deq = (actual, expected) => assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected)

const outcome = (side, o = {}) => ({ side, display_line: null, decimal_odds: 1.9, raw_implied_prob: 0.526, model_prob: 0.5,
  push_prob: 0, edge_vs_fair: 0, ev_per_unit: -0.05, sizing: null, ...o })
const market = (mk, outcomes, o = {}) => ({ source: 'twsport', market: mk, market_label: mk, status: 'priced', line: null,
  odds_fetched_at: '2026-12-16T01:00:00Z', warnings: [], outcomes, ...o })
const game = ({ hwp = 0.6, markets = [], status = 'scheduled', pred = true, twsport = {} } = {}) => ({
  id: 1, status, date_utc: '2026-12-16T01:00:00Z',
  home: { abbr: 'CLE' }, away: { abbr: 'SAS' },
  score: { home: null, away: null },
  prediction: pred ? { home_win_prob: hwp, pred_margin: 3,
    half1: { home: 55, away: 53 }, half2: { home: 56.5, away: 54.4 } } : null,
  odds: { twsport, pricing: { markets } },
})

console.log('\n▌勝率取值（SPEC §5.3）')
test('台彩 ml 已定價時用 ml home outcome 的 model_prob，不用 prediction', () => {
  const g = game({ hwp: 0.40, markets: [market('ml', [outcome('home', { model_prob: 0.62 }), outcome('away', { model_prob: 0.38 })])] })
  deq({ ...NBA.homeWinProb(g) }, { prob: 0.62, source: 'twsport_ml' })
  assert.equal(NBA.favorite(g).side, 'home')
})
test('ml 未定價、只有國際盤 ml、或 model_prob 為空時退回 prediction.home_win_prob', () => {
  const unpriced = game({ hwp: 0.40, markets: [market('ml', [outcome('home', { model_prob: 0.62 })], { status: 'not_priced' })] })
  const intl = game({ hwp: 0.40, markets: [market('ml', [outcome('home', { model_prob: 0.62 })], { source: 'oddsapi' })] })
  const nullProb = game({ hwp: 0.40, markets: [market('ml', [outcome('home', { model_prob: null })])] })
  for (const g of [unpriced, intl, nullProb]) deq({ ...NBA.homeWinProb(g) }, { prob: 0.40, source: 'prediction' })
})
test('看好客隊時回傳客隊與 1 − 主勝率；沒有任何來源回傳 null', () => {
  const fav = NBA.favorite(game({ hwp: 0.30 }))
  assert.equal(fav.side, 'away'); assert.ok(Math.abs(fav.prob - 0.70) < 1e-12)
  assert.equal(NBA.favorite(game({ pred: false })), null)
})

console.log('\n▌把握分類邊界（SPEC §5.4）')
test('0.65 剛好是有把握、0.55 剛好是略看好，以下為五五波', () => {
  assert.equal(NBA.confidenceCategory(0.65), 'sure')
  assert.equal(NBA.confidenceCategory(0.6499999), 'lean')
  assert.equal(NBA.confidenceCategory(0.55), 'lean')
  assert.equal(NBA.confidenceCategory(0.5499999), 'even')
  assert.equal(NBA.confidenceCategory(0.5), 'even')
  assert.equal(NBA.confidenceCategory(null), null)
})
test('門檻是具名常數', () => {
  assert.equal(NBA.PROB_SURE, 0.65); assert.equal(NBA.PROB_LEAN, 0.55)
})
test('三個把握分類互斥，加總等於有預測的場數', () => {
  const games = [0.2, 0.35, 0.45, 0.5, 0.55, 0.6, 0.65, 0.9].map((hwp) => game({ hwp })).concat(game({ pred: false }))
  const cats = games.map((g) => NBA.favorite(g) && NBA.confidenceCategory(NBA.favorite(g).prob))
  const n = (c) => cats.filter((x) => x === c).length
  assert.equal(n('sure') + n('lean') + n('even'), games.filter((g) => g.prediction).length)
  deq([n('sure'), n('lean'), n('even')], [4, 3, 1]) // 主勝 0.35 → 客隊 0.65，剛好有把握
})

console.log('\n▌過線判斷（SPEC §1、§5.6）')
test('只看 ev_per_unit > 0：edge_vs_fair 為正但 EV 為負不算過線', () => {
  assert.equal(NBA.isCrossing(outcome('home', { edge_vs_fair: 0.04, ev_per_unit: -0.01 })), false)
  assert.equal(NBA.isCrossing(outcome('home', { edge_vs_fair: -0.01, ev_per_unit: 0.002 })), true)
  assert.equal(NBA.isCrossing(outcome('home', { ev_per_unit: 0 })), false)
  assert.equal(NBA.isCrossing(outcome('home', { ev_per_unit: null })), false)
})
test('已開賽的比賽不標過線', () => {
  const markets = [market('total', [outcome('over', { ev_per_unit: 0.05 }), outcome('under')])]
  assert.equal(NBA.gameHasCrossing(game({ markets })), true)
  assert.equal(NBA.gameHasCrossing(game({ markets, status: 'live' })), false)
})
test('標籤：過線實心、盤口過舊改紅框加「賠率過舊」警示標籤、其他為灰色數字', () => {
  const o = outcome('home', { ev_per_unit: 0.065, sizing: { qualification_status: 'stale_quote' } })
  assert.equal(NBA.crossState(o, NBA.isStaleQuote(o)), 'stale')
  assert.match(NBA.crossTag(o, { stale: true }), /x-tag-stale.*<span class="p-alert">賠率過舊<\/span>/)
  assert.equal(NBA.crossState(outcome('home', { ev_per_unit: 0.065 }), false), 'cross')
  assert.match(NBA.crossTag(outcome('home', { ev_per_unit: -0.014 })), /x-ev">−1\.4%/)
})
test('比較表每種玩法只列 EV 較高的一邊、依 EV 由高到低、沒有 EV 排最後；首頁不含上半場獨贏', () => {
  const g = game({ markets: [
    market('ml', [outcome('home', { ev_per_unit: -0.07 }), outcome('away', { ev_per_unit: -0.10 })]),
    market('h1_ml', [outcome('home', { ev_per_unit: 0.2 }), outcome('away', { ev_per_unit: -0.3 })]),
    market('total', [outcome('over', { display_line: 224.5, ev_per_unit: null }), outcome('under', { display_line: 224.5, ev_per_unit: null })]),
    market('h1_total', [outcome('over', { display_line: 115.5, ev_per_unit: -0.2 }), outcome('under', { display_line: 115.5, ev_per_unit: 0.065 })]),
    market('spread', [outcome('home', { display_line: 4.5, ev_per_unit: -0.09 }), outcome('away', { display_line: -4.5, ev_per_unit: -0.069 })]),
  ] })
  const rows = NBA.marketRows(g)
  deq(rows.map((r) => r.market.market), ['h1_total', 'spread', 'ml', 'total'])
  // 選項名稱裡的空格是不換行空格（REVIEW-0-7 小地方），避免大標把「小」和「115.5」拆成兩行
  deq(rows.map((r) => r.label), ['小\u00A0115.5', '馬刺\u00A0−4.5', '騎士', '大\u00A0224.5'])
  assert.equal(NBA.marketRows(g, { includeH1Ml: true })[0].market.market, 'h1_ml')
})
test('過線圖：整數盤（push_prob > 0）不畫圖，改寫退款機率', () => {
  assert.match(NBA.crossChart(outcome('over', { push_prob: 0.021 })), /整數盤，退款機率 2\.1%/)
  const chart = NBA.crossChart(outcome('under', { raw_implied_prob: 0.571, model_prob: 0.80, ev_per_unit: 0.4 }))
  assert.match(chart, /aria-label="損益兩平 57\.1%，模型 80\.0%，模型過線"/)
  assert.match(chart, /x-dot" style="left:100\.0%/) // 超出 75% 貼齊右緣
})

console.log('\n▌結論句順序（SPEC §5.5）')
const scored = (hwp, home, away, o = {}) => {
  const g = game({ hwp, ...o })
  g.prediction.half1 = { home: home - 50, away: away - 50 }; g.prediction.half2 = { home: 50, away: 50 }
  return g
}
test('每場結論：看好哪隊、約贏幾分、把握程度；門檻剛好 65%、55% 時算較高一級', () => {
  assert.equal(NBA.gameHeadline(game({ pred: false })), '還沒有模型預測。')
  assert.equal(NBA.verdict(game({ pred: false })), null)
  assert.equal(NBA.gameHeadline(scored(0.65, 112.4, 105.2)), '有把握看好騎士，約贏 7 分。')
  assert.equal(NBA.gameHeadline(scored(0.4, 105, 109)), '略看好馬刺，約贏 4 分。')
  assert.equal(NBA.gameHeadline(scored(0.55, 108, 105)), '略看好騎士，約贏 3 分。')
  assert.equal(NBA.gameHeadline(scored(0.549, 108, 105)), '五五波，略偏騎士。')
  deq({ ...NBA.verdict(scored(0.65, 112.4, 105.2)) }, { grade: 'sure', team: '騎士', margin: 7, total: 217, short: '有把握，約贏 7 分', text: '有把握看好騎士，約贏 7 分' })
})
test('分差等於畫面上兩個整數相減；比分相同或站在另一隊時不寫贏幾分', () => {
  assert.equal(NBA.verdict(scored(0.7, 110.5, 105.4)).margin, 111 - 105)
  assert.equal(NBA.verdict(scored(0.6, 110.2, 110.4)).text, '略看好騎士，比分接近')
  assert.equal(NBA.verdict(scored(0.6, 108, 110)).margin, null)
})
test('台彩過線不寫進結論，另外一句放在比較表上方', () => {
  const one = [market('h1_total', [outcome('over', { display_line: 115.5 }), outcome('under', { display_line: 115.5, ev_per_unit: 0.065 })])]
  const g = scored(0.7, 112, 105, { markets: one })
  assert.equal(NBA.gameHeadline(g), '有把握看好騎士，約贏 7 分。')
  assert.equal(NBA.crossingText(g), '模型過線的只有上半場大小 小\u00A0115.5。')
  const two = [...one, market('spread', [outcome('home', { display_line: 4.5, ev_per_unit: 0.01 }), outcome('away', { display_line: -4.5 })])]
  assert.equal(NBA.crossingText(game({ markets: two })), '模型過線的是上半場大小 小\u00A0115.5 等 2 個。')
  assert.equal(NBA.crossingText(game({ markets: [market('ml', [outcome('home', { ev_per_unit: -0.07 }), outcome('away')])] })), '台彩賠率下沒有模型過線的選項。')
  assert.equal(NBA.crossingText(game()), '')
})
test('歷史回測只引用同一個模型版本，並寫出比分的誤差', () => {
  const g = scored(0.7, 112, 105)
  g.prediction.model_version = 'ml-v2.0'
  assert.equal(NBA.historyText(g), '歷史回測 4 季，勝率 65% 以上的預測有 2,666 場，猜對 76%。比分只是估計：約一半的比賽，分差和預測相差超過 9 分，總分超過 13 分。')
  g.prediction.model_version = 'ml-v3.0'; assert.equal(NBA.historyText(g), '')
  assert.equal(NBA.historyText(game({ pred: false })), '')
})
test('預測沒有盤口時，即使五五波也先檢查「沒有預測」', () => {
  assert.equal(NBA.gameHeadline(game({ pred: false, markets: [] })), '還沒有模型預測。')
})

console.log('\n▌首頁大標（SPEC §5.2）')
test('先講最看好的一場與勝率；過線數不當大標，只留給說明句', () => {
  assert.equal(NBA.homeHeadline([], '今天').text, '這天沒有比賽')
  const one = [market('ml', [outcome('home', { model_prob: 0.6, edge_vs_fair: 0.05, ev_per_unit: -0.01 }), outcome('away')]),
    market('total', [outcome('over', { ev_per_unit: 0.03 }), outcome('under')])]
  const h = NBA.homeHeadline([game({ markets: one }), game({ hwp: 0.306 })], '明天')
  assert.equal(h.text, '明天 2 場，最看好馬刺，勝率 69.4%')
  deq([h.kind, h.market, h.n, h.m], ['pick', 'crossing', 4, 1])
  assert.equal(h.pick.fav.side, 'away')
})
test('沒有台彩盤口也照樣有大標；都不到 55% 說五五波；沒有預測另行說明', () => {
  const h = NBA.homeHeadline([game({ hwp: 0.6 })], '今天')
  deq([h.text, h.market], ['今天 1 場，最看好騎士，勝率 60.0%', 'no_odds'])
  assert.equal(NBA.homeHeadline([game({ hwp: 0.53 }), game({ hwp: 0.48 })], '今天').text, '今天 2 場，都接近五五波')
  assert.equal(NBA.homeHeadline([game({ pred: false })], '後天').text, '後天 1 場，還沒有模型預測')
  assert.equal(NBA.homeHeadline([game({ twsport: { ml: { home_odds: 1.8 } } })], '今天').market, 'not_priced')
})
test('已開賽的比賽不當最看好的一場；都結束了改說猜對幾場', () => {
  const fin = (hwp, home, away) => ({ ...game({ hwp, status: 'final' }), score: { home, away } })
  const mixed = NBA.homeHeadline([fin(0.9, 100, 90), game({ hwp: 0.6 })], '今天')
  assert.equal(mixed.text, '今天 2 場，最看好騎士，勝率 60.0%')
  deq(mixed.record, { n: 1, hits: 1 })
  const all = [fin(0.7, 110, 100), fin(0.3, 110, 100), { ...game({ pred: false, status: 'final' }), score: { home: 1, away: 0 } }]
  const h = NBA.homeHeadline(all, '昨天')
  deq([h.kind, h.text, h.record.n], ['finished', '昨天 3 場，模型猜對 1 場', 2])
  assert.equal(NBA.homeHeadline([{ ...game({ status: 'live' }), score: { home: 5, away: 9 } }], '今天').text, '今天 1 場，都已開賽或結束')
})
test('猜對／猜錯只給已結束且有預測、有比分的比賽', () => {
  const g = (status, hwp, home, away) => ({ ...game({ hwp, status }), score: { home, away } })
  assert.equal(NBA.pickResult(g('final', 0.7, 110, 100)), 'hit')
  assert.equal(NBA.pickResult(g('final', 0.7, 100, 110)), 'miss')
  assert.equal(NBA.pickResult(g('live', 0.7, 110, 100)), null)
  assert.equal(NBA.pickResult(g('final', 0.7, null, null)), null)
  assert.equal(NBA.gameHeadline(g('final', 0.7, 100, 110)), '馬刺贏 10 分，模型賽前看好騎士，猜錯。')
})

console.log('\n▌跨頁日期')
test('今天都打完或沒有比賽就看明天；傷病頁沿用同一個結果', () => {
  const [today, tomorrow] = [NBA.tpeDateStr(0), NBA.tpeDateStr(1)]
  assert.equal(NBA.knownDefaultDay(), today)
  assert.equal(NBA.defaultDay([{ status: 'final' }, { status: 'live' }]), today)
  assert.equal(NBA.defaultDay([{ game_status: 'scheduled' }]), today)
  assert.equal(NBA.defaultDay([{ game_status: 'final' }, { game_status: 'postponed' }]), tomorrow)
  assert.equal(NBA.knownDefaultDay(), tomorrow)
  localStorage.setItem(NBA.DEFAULT_DAY_KEY, JSON.stringify({ today: '2020-01-01', day: '2020-01-02' }))
  assert.equal(NBA.knownDefaultDay(), today) // 前一天留下的判斷不沿用
})
test('導覽的賽事、決策、傷病帶著正在看的日期；過去的日期不帶', () => {
  const tomorrow = NBA.tpeDateStr(1)
  NBA.setDay(tomorrow)
  deq(navLinks.map((a) => a.href), [`/?date=${tomorrow}`, `/decision?date=${tomorrow}`, `/injuries?date=${tomorrow}`, '/performance', '/ledger'])
  NBA.setDay(NBA.tpeDateStr(-1))
  deq(navLinks.map((a) => a.href), ['/', '/decision', '/injuries', '/performance', '/ledger'])
})

console.log('\n▌把握度命中率')
test('只顯示報告裡同一組的數字；沒有資料或過期就不寫', () => {
  const bins = [{ key: 'sure', n: 42, hits: 29, accuracy: 29 / 42 }, { key: 'lean', n: 12, hits: 7, accuracy: 7 / 12 }, { key: 'even', n: 0, hits: 0, accuracy: null }]
  assert.equal(NBA.hitRateText(0.694, bins), '近 14 天，勝率 65% 以上的預測有 42 場，猜對 29 場（69.0%）。')
  assert.match(NBA.hitRateText(0.6, bins), /12 場，猜對 7 場（58\.3%），場數還少。$/)
  assert.equal(NBA.hitRateText(0.52, bins), ''); assert.equal(NBA.hitRateText(0.7, null), '')
  const row = (at, o = {}) => ({ generated_at: at, report: { evaluations: { final_t60: { win_logistic: { confidence_bins: bins } } } }, ...o })
  NBA.saveHitRates(row(new Date().toISOString())); assert.equal(NBA.readHitRates().length, 3)
  NBA.saveHitRates(row(new Date(Date.now() - 25 * 3600e3).toISOString())); assert.equal(NBA.readHitRates(), null)
  NBA.saveHitRates(row(new Date().toISOString(), { stale: true })); assert.equal(NBA.readHitRates(), null)
})

console.log('\n▌其他')
test('負號用 U+2212，−0.0 顯示為 0.0', () => {
  assert.equal(NBA.signedNum(-2.5), '−2.5'); assert.equal(NBA.signedNum(-0.04), '0.0'); assert.equal(NBA.signedPct(0.065), '+6.5%')
})
test('資料品質旗標換成隊名，未知代碼原樣顯示', () => {
  assert.equal(NBA.reasonText('injury_unmatched_players:home', { home: '拓荒者', away: '金塊' }), '拓荒者有傷兵姓名對不上，傷病影響可能估不準')
  assert.equal(NBA.reasonText('data_quality:no_prev_season:away', { home: 'A', away: '金塊' }), '金塊缺少上季資料')
  assert.equal(NBA.reasonText('brand_new_flag:home'), 'brand_new_flag:home')
})
test('模型近況說法：命中率不到一半、Wilson 下限 ≤ 50%、其他', () => {
  assert.equal(NBA.modelVerdict({ n: 78, accuracy: 0.49, accuracy_wilson_95: [0.38, 0.6] }), 'worse')
  assert.equal(NBA.modelVerdict({ n: 78, accuracy: 0.551, accuracy_wilson_95: [0.44, 0.66] }), 'slight')
  assert.equal(NBA.modelVerdict({ n: 300, accuracy: 0.62, accuracy_wilson_95: [0.56, 0.67] }), 'better')
  assert.equal(NBA.modelVerdict({ n: 0 }), null)
})

console.log('\n▌單場對戰（SPEC §6）')
test('單場大標：已開賽或結束先講比分；未開賽第一行講結論，第二行講勝率與總分', () => {
  assert.equal(NBA.matchupHeadline(game({ pred: false })).line1, '還沒有模型預測')
  const finNoPred = { ...game({ pred: false, status: 'final' }), score: { home: 112, away: 105 } }
  assert.equal(NBA.matchupHeadline(finNoPred).text, '騎士贏 7 分，這場沒有模型預測')
  const fin = { ...game({ hwp: 0.3, status: 'final' }), score: { home: 101, away: 110 } }
  deq({ ...NBA.matchupHeadline(fin) }, { line1: '馬刺贏 9 分', line2: '模型賽前看好馬刺，猜對', text: '馬刺贏 9 分，模型賽前看好馬刺，猜對' })
  assert.equal(NBA.matchupHeadline(scored(0.7, 112, 105)).text, '有把握看好騎士，約贏 7 分，勝率 70.0%，預估總分 217')
  // 勝率看好馬刺、預測比分卻是騎士領先：以勝率為準，大標不寫分差（phase-8 SPEC §8.2）
  assert.equal(NBA.matchupHeadline(scored(0.4, 108, 105)).line1, '略看好馬刺，比分接近')
  assert.equal(NBA.matchupHeadline(game({ hwp: 0.52 })).line1, '五五波，略偏騎士')
})
test('因素依絕對值取前 8 項；負值有利客隊、正值有利主隊；說明句計數正確', () => {
  const contributions = [0.05, -0.28, -0.23, 0.2, -0.2, -0.19, -0.18, -0.17, -0.13, 0.01, -0.3]
    .map((value, i) => ({ label: `f${i}`, value }))
  const rows = NBA.topContributions({ contributions }, 8)
  deq(rows.map((r) => r.label), ['f10', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7'])
  assert.equal(NBA.contributionText(rows, game({ hwp: 0.34 })), '影響最大的 8 項因素有 7 項偏向馬刺，以 f10 和 f1 最明顯。只有 f3 對騎士有利。')
  assert.equal(NBA.contributionText(rows.filter((r) => r.value < 0), game({ hwp: 0.34 })), '影響最大的 7 項因素都偏向馬刺，以 f10 和 f1 最明顯。')
  assert.equal(NBA.contributionText(rows.filter((r) => r.value > 0), game({ hwp: 0.34 })), '影響最大的 1 項因素沒有一項偏向馬刺。')
  deq(NBA.topContributions({ contributions: [{ label: 'x', value: 'NaN' }] }), [])
})
test('因素事實只讀預測存下的值；沒有存或傷病未知就不寫', () => {
  const g = game({ hwp: 0.34 })
  g.prediction.features = { rest_days_away: 0.04, rest_days_home: 1.98, elo_away: 1610.4, elo_home: 1498.6, form_away_last10: 0.7, form_home_last10: null,
    injuries: { away: { known: true, n_out: 2 }, home: { known: false, n_out: 0 } } }
  const fact = (feature, label = '') => NBA.factorFact({ feature, label }, g)
  assert.equal(fact('rest_diff'), '馬刺背靠背，騎士休 2 天')
  assert.equal(fact('elo_diff'), '馬刺 1610，騎士 1499')
  assert.equal(fact(null, 'Elo 差距'), '馬刺 1610，騎士 1499')
  assert.equal(fact(null, '休息天數差'), '') // 舊版預測的休息天數算法不同
  assert.equal(fact('form10_diff'), '')
  assert.equal(fact('inj_n_out_diff'), '')
  assert.equal(fact('margin10_diff'), '')
  g.prediction.features.injuries.home.known = true
  assert.equal(fact('inj_n_out_diff'), '馬刺確定缺陣 2 人，騎士確定缺陣 0 人')
})
test('比分和勝率看好不同隊才說明；已開賽沒有預測不寫「還沒有」', () => {
  const g = game({ hwp: 0.52 })
  const set = (home, away) => { g.prediction.half1 = { home, away }; g.prediction.half2 = { home: 50, away: 50 } }
  set(50, 53); assert.match(NBA.splitNote(g), /^預測比分是馬刺多一點，勝率卻略偏騎士/)
  set(53, 50); assert.equal(NBA.splitNote(g), '')
  set(50, 50); assert.equal(NBA.splitNote(g), '')
  assert.equal(NBA.splitNote(game({ pred: false })), '')
  assert.equal(NBA.noPrediction({ status: 'scheduled' }), '還沒有模型預測')
  assert.equal(NBA.noPrediction({ status: 'final' }), '沒有賽前預測')
})
test('近況分差由舊到新，未完賽不算；大標點出只贏 3 場以內的一隊', () => {
  const g = (d, hid, aid, hs, as) => ({ date_utc: d, status: 'final', home: { id: hid, abbr: 'X' }, away: { id: aid, abbr: 'Y' }, score: { home: hs, away: as } })
  const list = [g('2026-12-10', 1, 9, 100, 90), g('2026-12-01', 9, 1, 120, 100), { ...g('2026-12-12', 1, 9, null, null), status: 'scheduled' }]
  deq(NBA.teamMargins(list, 1).map((r) => [r.margin, r.win]), [[-20, false], [10, true]])
  const mk = (wins, n = 10) => Array.from({ length: n }, (_, i) => ({ win: i < wins, margin: i < wins ? 5 : -5 }))
  const gm = game()
  assert.equal(NBA.recentHeadline(mk(7), mk(2), gm), '近 10 場，騎士只贏 2 場')
  assert.equal(NBA.recentHeadline(mk(9), mk(5), gm), '近 10 場，馬刺多贏 4 場')
  assert.equal(NBA.recentHeadline(mk(5), mk(6), gm), '近 10 場，兩隊戰績接近')
})
test('上下半場對照台彩盤線：差距說明、標題與過線紅字', () => {
  const markets = [market('h1_total', [outcome('over', { display_line: 115.5 }), outcome('under', { display_line: 115.5, ev_per_unit: 0.06 })]),
    market('total', [outcome('over', { display_line: 224.5 }), outcome('under', { display_line: 224.5 })])]
  const g = game({ markets })
  g.prediction.half1 = { home: 53.8, away: 58.3 }; g.prediction.half2 = { home: 55.6, away: 56.8 }
  const hv = NBA.halvesVsLines(g)
  assert.ok(Math.abs(hv.h1.pred - 112.1) < 1e-9); assert.equal(hv.h1.line, 115.5); assert.equal(hv.h1.cross, true); assert.equal(hv.full.cross, false)
  assert.equal(hv.text, '模型的上半場總分比盤口低 3.4 分，全場幾乎相同。')
  assert.equal(hv.heading, '上半場才是分歧所在')
  assert.equal(NBA.halvesVsLines({ ...g, status: 'final' }).h1.cross, false)
})
test('國際盤家數只算台彩以外已定價的莊家；傷病依嚴重程度排序、不列可出賽', () => {
  const g = game({ markets: [market('ml', []), market('ml', [], { source: 'oddsapi', bookmaker: 'pinnacle' }),
    market('spread', [], { source: 'oddsapi', bookmaker: 'pinnacle' }), market('ml', [], { source: 'oddsapi', bookmaker: 'bet365' }),
    market('ml', [], { source: 'oddsapi', bookmaker: 'draftkings', status: 'rejected' })] })
  deq(NBA.intlBooks(g), ['pinnacle', 'bet365'])
  const inj = [{ team_abbr: 'CLE', player_name: 'A', status: 'Probable' }, { team_abbr: 'CLE', player_name: 'B', status: 'Available' },
    { team_abbr: 'SAS', player_name: 'C', status: 'Out', is_starter: 1, reason: 'Knee', report_time_utc: '2026-12-15T18:00:00Z' }]
  deq(NBA.injuryNotes(inj), [`馬刺主力 C 確定缺陣（Knee，${NBA.tpe(inj[2].report_time_utc)} 更新）`, '騎士 A 很可能出賽'])
  deq(NBA.injuryNotes([{ ...inj[2], report_pending: true }]), ['馬刺主力 C 確定缺陣（Knee，上一次申報的狀態，這場還沒申報）'])
  // 超過 6 人：只列主力，其他合成一句
  const many = [inj[2], ...Array.from({ length: 7 }, (_, k) => ({ team_abbr: 'CLE', player_name: `P${k}`, status: 'Out', is_starter: 0 }))]
  assert.equal(NBA.injuryNotes(many).length, 2)
  assert.equal(NBA.injuryNotes(many)[1], '另有 7 名非主力球員缺陣或存疑，見下方「本場傷病名單」')
})

console.log('\n▌決策中心（SPEC §7）')
const opp = (o = {}) => ({ game_id: 1, market: 'spread', side: 'home', display_line: -3.5, ev_per_unit: 0.05, decision_status: 'qualified',
  status_group: 'actionable', capacity_valid: true, suggested_stake_amount: 200, display_rank: 1,
  market_anchor: { status: 'ok', ev: 0.02, stake: 0.004, n_books: 5 }, ...o })
const dgame = (id, taiwan, tip = '2026-12-16T01:00:00Z') => ({ game_id: id, tipoff_utc: tip, home: { abbr: 'CLE' }, away: { abbr: 'SAS' }, taiwan, international: [] })
const board = (o = {}) => ({ status: 'ok', materialized: true, risk_state: { capacity_valid: true }, bankroll: { configured: true, currency: 'TWD' },
  games: [dgame(1, [opp(), opp({ market: 'total', side: 'under', ev_per_unit: 0.03 })])], ...o })
test('大標套用第一個符合的條件（順序依 §7.1）', () => {
  const h = (b) => NBA.decisionHeadline(b)
  assert.equal(h(board({ games: [] })).text, '今天沒有 NBA 比賽')
  assert.equal(h(board({ status: 'unavailable', materialized: false })).text, '決策資料還沒產生')
  // 未物化優先於額度重算與未設定資金
  assert.equal(h(board({ materialized: false, risk_state: { capacity_valid: false }, bankroll: { configured: false } })).kind, 'not_materialized')
  assert.equal(h(board({ risk_state: { capacity_valid: false }, bankroll: { configured: false } })).text, '額度重新計算中')
  assert.equal(h(board({ bankroll: { configured: false } })).action, 'ledger')
  assert.equal(h(board({ games: [dgame(1, [])] })).text, '先同步台彩盤口')
  const stale = h(board({ games: [dgame(1, [opp({ decision_status: 'stale_odds', status_group: 'blocked' }), opp({ ev_per_unit: 0.01, decision_status: 'stale_odds', status_group: 'blocked' }), opp({ ev_per_unit: -0.02, status_group: 'inactive', decision_status: 'no_positive_ev' })])] }))
  deq({ t: stale.text, red: stale.red, a: stale.action }, { t: '先同步盤口，再看 2 個模型過線選項', red: '', a: 'sync' })
  assert.equal(h(board()).text, '2 個可下選項，各自最多 200 元')
  assert.equal(h(board({ games: [dgame(1, [opp()])] })).text, '1 個可下選項，最多 200 元')
  assert.equal(h(board({ games: [dgame(1, [opp(), opp({ suggested_stake_amount: 150 })])] })).text, '2 個可下選項')
  assert.equal(h(board({ games: [dgame(1, [opp({ ev_per_unit: -0.01, status_group: 'inactive' })])] })).text, '今天沒有可下的選項')
  assert.equal(NBA.decisionHeadline(board({ games: [dgame(1, [opp({ ev_per_unit: -0.01, status_group: 'inactive' })])] }), '明天').text, '明天沒有可下的選項')
})
test('decision-v2：國際盤不支持或無法檢核的過線選項不算可下、不用紅色，並說明原因', () => {
  const no = opp({ decision_status: 'anchor_not_supported', status_group: 'inactive', capacity_valid: false, market_anchor: { status: 'ok', ev: 0, n_books: 5 } })
  const unknown = opp({ market: 'h1_total', decision_status: 'anchor_unavailable', status_group: 'blocked', capacity_valid: false,
    market_anchor: { status: 'unavailable', reason: 'h1_not_supported', ev: null } })
  const b = board({ games: [dgame(1, [no, unknown, no])] })
  assert.equal(NBA.decisionHeadline(b).text, '今天沒有可下的選項')
  assert.equal(NBA.crossingBreakdown(b), '模型過線 3 個：2 個國際盤不支持，1 個無法檢核。')
  assert.equal(NBA.crossingBreakdown(board({ games: [dgame(1, [opp(), unknown])] })), '模型過線 2 個：1 個可下，1 個無法檢核。')
  assert.equal(NBA.crossingBreakdown(board({ games: [dgame(1, [opp({ ev_per_unit: -0.1 })])] })), '')
  assert.equal(NBA.anchorCheck(no).state, 'unsupported')
  assert.equal(NBA.isActionable(no) || NBA.isActionable(unknown), false)
  // 國際盤 EV 四捨五入成 0 但已通過（有 stake）→ 仍是支持
  assert.equal(NBA.anchorCheck(opp({ market_anchor: { status: 'ok', ev: 0, stake: 0, n_books: 3 } })).state, 'supported')
  assert.match(NBA.crossTag(opp(), { actionable: true }), /x-tag is-go/)
  assert.doesNotMatch(NBA.crossTag(no), /is-go/)
})
test('decision-v1 的舊快照：qualified 但國際盤不支持或沒有檢核，不當成可下', () => {
  assert.equal(NBA.isActionable(opp({ market_anchor: { status: 'ok', ev: -0.1, n_books: 5 } })), false)
  assert.equal(NBA.isActionable(opp({ market_anchor: null })), false)
  assert.equal(NBA.isActionable(opp({ market_anchor: { status: 'ok', ev: 0.01, n_books: 5 } })), true)
})
test('額度無效時大標不寫金額；有一個過線選項過舊時不算全部過舊', () => {
  const b = board({ games: [dgame(1, [opp({ capacity_valid: false }), opp({ market: 'total', capacity_valid: false })])] })
  assert.equal(NBA.decisionHeadline(b).text, '2 個可下選項')
  const mixed = board({ games: [dgame(1, [opp(), opp({ market: 'total', decision_status: 'stale_odds', status_group: 'blocked' })])] })
  assert.equal(NBA.decisionHeadline(mixed).text, '1 個可下選項，最多 200 元')
})
test('選項攤平後依期望值排序、沒有期望值排最後；篩選只看 ev_per_unit 與玩法', () => {
  const b = board({ games: [
    dgame(1, [opp({ market: 'h1_total', ev_per_unit: 0.02 }), opp({ market: 'ml', ev_per_unit: null })]),
    dgame(2, [opp({ game_id: 2, market: 'spread', ev_per_unit: 0.09 }), opp({ game_id: 2, market: 'total', ev_per_unit: -0.04, edge_vs_fair: 0.03 })], '2026-12-16T03:00:00Z'),
  ] })
  const rows = NBA.decisionOpps(b)
  deq(rows.map(({ o, g }) => [g.game_id, o.market]), [[2, 'spread'], [1, 'h1_total'], [2, 'total'], [1, 'ml']])
  deq(NBA.decisionFilter(rows, 'cross').map(({ o }) => o.market), ['spread', 'h1_total'])
  deq(NBA.decisionFilter(rows, 'open').map(({ o }) => o.market), Array.from(rows).filter(({ o }) => NBA.isActionable(o)).map(({ o }) => o.market))
  deq(NBA.decisionFilter(rows, 'h1').map(({ o }) => o.market), ['h1_total'])
  deq(NBA.decisionFilter(rows, 'full').map(({ o }) => o.market), ['spread', 'total', 'ml'])
  deq(NBA.decisionFilter(rows, 'game:1').map(({ o }) => o.market), ['h1_total', 'ml'])
})
test('資料新鮮度：固定四項，其他來源異常才加列，個人資金不算', () => {
  const c = (key, status) => ({ key, status })
  const h = { components: [c('schedule', 'healthy'), c('predictions', 'healthy'), c('injuries', 'stale'), c('taiwan_odds', 'healthy'),
    c('odds_api', 'stale'), c('pricing', 'healthy'), c('bankroll', 'blocked'), c('sizing', 'not_configured')] }
  deq(NBA.freshnessComponents(h).map((x) => x.key), ['taiwan_odds', 'predictions', 'injuries', 'schedule', 'odds_api'])
  assert.equal(NBA.yuan(1999.9999), '2,000 元')
  assert.equal(NBA.yuan(null), '—')
  assert.equal(NBA.yuan(1999.6, 'USD'), '2,000 USD')
  assert.equal(NBA.wholeAmount(1999.6), '2,000')
  assert.equal(NBA.wholeAmount('97000.4'), '97,000')
  assert.equal(NBA.wholeAmount(0), '0')
  for (const v of [null, undefined, '', 'x', Infinity]) assert.equal(NBA.wholeAmount(v), '—')
})

console.log('\n▌模型戰績（SPEC §8）')
test('大標依 Wilson 下限：命中率不到 50% → 沒有比擲硬幣準；下限 ≤ 0.5 → 只好一點；> 0.5 → 猜對 x%', () => {
  const h = (wl) => NBA.performanceHeadline(wl).text
  assert.equal(h({ n: 78, accuracy: 0.551, accuracy_wilson_95: [0.44, 0.66] }), '近 78 場，模型只比擲硬幣好一點')
  assert.equal(h({ n: 78, accuracy: 0.49, accuracy_wilson_95: [0.38, 0.6] }), '近 78 場，模型沒有比擲硬幣準')
  assert.equal(h({ n: 400, accuracy: 0.6, accuracy_wilson_95: [0.5, 0.65] }), '近 400 場，模型只比擲硬幣好一點')
  assert.equal(h({ n: 400, accuracy: 0.6, accuracy_wilson_95: [0.551, 0.647] }), '近 400 場，模型猜對 60.0%')
  assert.equal(NBA.performanceHeadline({ n: 0 }).kind, 'waiting')
  assert.equal(NBA.performanceHeadline(null).kind, 'waiting')
})
test('Brier 尺標左 0.250、右 0.200，超出範圍貼齊邊緣', () => {
  assert.equal(NBA.brierPos(0.25), 0); assert.equal(NBA.brierPos(0.2), 1)
  assert.ok(Math.abs(NBA.brierPos(0.2464) - 0.072) < 1e-9)
  assert.equal(NBA.brierPos(0.3), 0); assert.equal(NBA.brierPos(0.15), 1); assert.equal(NBA.brierPos(null), null)
})
test('影子實驗：未達 READY_FOR_REVIEW 不能寫可換上線；說明句依誤差差距正負', () => {
  const d = (m, t, hm, ht) => ({ margin: { candidate_minus_baseline: m }, total: { candidate_minus_baseline: t },
    h1_margin: { candidate_minus_baseline: hm }, h1_total: { candidate_minus_baseline: ht } })
  const s = { version: 'adaptive-shadow-v1', status: 'COLLECTING', n_adjusted_pairs: 235, paired_mae_delta: d(0.019, 0.044, 0.006, -0.134) }
  deq({ ...NBA.shadowSummary(s) }, { heading: '影子實驗還不能換上線',
    text: 'adaptive-shadow-v1 在 235 場套用校正後，只有半場總分的誤差變小，另外 3 項持平或略差。' })
  assert.equal(NBA.shadowSummary({ ...s, status: 'READY_FOR_REVIEW' }).heading, '影子實驗可以檢視了')
  assert.equal(NBA.shadowSummary({ ...s, paired_mae_delta: d(-1, -1, -1, -1) }).text, 'adaptive-shadow-v1 在 235 場套用校正後，4 項誤差都變小。')
  assert.equal(NBA.shadowSummary({ ...s, n_adjusted_pairs: 0, paired_mae_delta: d(null, null, null, null) }).text,
    'adaptive-shadow-v1 還沒有套用校正的已完賽樣本，不能判斷有沒有變準。')
  assert.equal(NBA.shadowSummary({ status: 'NOT_ACTIVATED' }).heading, '影子實驗還沒啟用')
})

test('球員實力測試：未滿 100 場不顯示比較，檢視結論依 Python 的條件', () => {
  const s = (n, extra = {}) => ({ status: 'COLLECTING', review_min_pairs: 400, timings: { evening: { n }, 'T-60': { n: n + 3 } }, ...extra })
  assert.equal(NBA.impactSummary(null), null); assert.equal(NBA.impactSummary({ status: 'NOT_ACTIVATED' }), null)
  assert.equal(NBA.impactSummary(s(99)).show, false); assert.equal(NBA.impactSummary(s(100)).show, true)
  assert.ok(NBA.impactSummary(s(99)).text.startsWith('已比較 99 場，滿 400 場才檢視'))
  assert.ok(NBA.impactSummary(s(400, { status: 'READY_FOR_REVIEW', checks: { a: true, b: true } })).text.includes('符合換上條件；'))
  assert.ok(NBA.impactSummary(s(400, { status: 'READY_FOR_REVIEW', checks: { a: true, b: false } })).text.includes('還不符合換上條件'))
  assert.equal(NBA.impactSummary(s(5)).heading, '球員實力測試中'); assert.equal(NBA.impactSummary(s(5), '總分').heading, '總分測試中')
})

console.log('\n▌我的帳本（SPEC §9）')
test('帳本大標：未設定資金 → 沒注單 → 只有待結算 → 已結算（賺、賠、打平）', () => {
  const br = { configured: true, account: { currency: 'TWD' }, summary: { current_bankroll: 5000 } }
  const perf = (o) => ({ n_bets: 0, wins: 0, losses: 0, pushes: 0, voids: 0, pending: 0, realized_pnl: 0, ...o })
  const t = (...a) => { const h = NBA.ledgerHeadline(...a); return h.line1 + h.line2 }
  assert.equal(t({ configured: false }, null, 0), '還沒有設定資金，先建立初始資金')
  assert.equal(t(br, perf(), 0), '還沒有注單，資金 5,000 元')
  assert.equal(t(br, perf({ n_bets: 2, pending: 2 }), 2), '2 筆待結算，還沒有結算結果')
  assert.equal(t(br, perf({ n_bets: 4, wins: 2, losses: 1, pending: 1, realized_pnl: 48.4 }), 4), '3 筆結算，2 勝 1 敗，目前賺 48 元')
  assert.equal(t(br, perf({ n_bets: 3, wins: 1, losses: 1, pushes: 1, realized_pnl: -100 }), 3), '3 筆結算，1 勝 1 敗 1 和，目前賠 100 元')
  assert.equal(t(br, perf({ n_bets: 2, wins: 1, losses: 1, realized_pnl: 0 }), 2), '2 筆結算，1 勝 1 敗，目前打平')
  assert.equal(t(br, perf({ n_bets: 2, pending: 2 }), 3, 3), '3 筆待結算，還沒有結算結果')
  assert.equal(t(br, perf({ n_bets: 3, pending: 3 }), 3, 2), '2 筆待結算，結算結果約一分鐘內更新')
  assert.equal(NBA.ledgerHeadline(br, null, 3).kind, 'computing')
  // 剛有異動時不顯示舊資金
  assert.equal(t({ ...br, summary_state: { status: 'recalculation_pending' } }, perf(), 0), '還沒有注單，資金摘要還在計算')
  deq(['current', 'recalculation_pending', 'stale', 'not_materialized'].map((status) => NBA.bankrollCurrent({ summary_state: { status } })), [true, false, false, false])
})
test('已結算不到 30 筆固定提醒；作廢的結果不算已結算', () => {
  assert.equal(NBA.smallSampleText({ wins: 2, losses: 1, pushes: 0, voids: 5 }), '3 筆太少，還看不出策略好壞')
  assert.equal(NBA.smallSampleText({ wins: 20, losses: 10, pushes: 0 }), '')
  assert.equal(NBA.smallSampleText(null), '0 筆太少，還看不出策略好壞')
  assert.equal(NBA.DAY_START_REASON.first_qualified_opportunity, '第一個合格機會出現時凍結')
})

console.log('\n▌傷病、系統狀態（SPEC §10）')
test('傷病大標：沒有申報 → 有主力缺陣（含很可能缺陣）→ 沒有；確定缺陣字重最重', () => {
  assert.equal(NBA.injuriesHeadline([], '今天').text, '今天還沒有傷病申報')
  const teams = [{ key_players_out: 2, players: [{}, {}, {}] }, { key_players_out: 1, players: [{}] }]
  const h = NBA.injuriesHeadline(teams, '明天')
  assert.equal(h.text, '明天有 3 名主力缺陣')
  assert.match(h.lede, /^2 隊、4 名球員/)
  // 還沒申報這場的球隊不算進主力缺陣，也不算進隊數
  const p = NBA.injuriesHeadline([...teams, { report_pending: true, key_players_out: 0, players: [{}] }], '明天', 3)
  assert.equal(p.text, '明天有 3 名主力缺陣')
  assert.match(p.lede, /^2 隊、4 名球員.*另外 1 隊還沒申報這場/)
  assert.equal(NBA.injuriesHeadline([{ report_pending: true, players: [{}] }], '明天', 1).text, '明天還沒有傷病申報')
  assert.equal(NBA.injuriesHeadline([], '今天', 0).text, '今天沒有 NBA 比賽')
  assert.equal(NBA.injuriesHeadline([{ key_players_out: 0, players: [{}] }], '12/18').text, '12/18沒有主力缺陣')
  assert.equal(NBA.injuryWeight('Out'), 'is-out')
  assert.equal(NBA.injuryWeight('Probable'), 'is-light')
})
test('系統狀態：異常的即時來源排最前，歷史來源排最後；大標計數只算即時來源', () => {
  const src = [
    { source_key: 'hist', display_name: 'A 歷史', operational: false, health: 'error', state: 'error' },
    { source_key: 'ok', display_name: 'B 正常', operational: true, health: 'ok', state: 'ok' },
    { source_key: 'stale', display_name: 'C 過期', operational: true, health: 'warn', state: 'stale' },
    { source_key: 'err', display_name: 'D 失敗', operational: true, health: 'error', state: 'error' },
    { source_key: 'wait', display_name: 'E 等待', operational: true, health: 'ok', state: 'waiting' },
  ]
  deq(NBA.sortSources(src).map((s) => s.source_key), ['err', 'stale', 'ok', 'wait', 'hist'])
  assert.equal(NBA.statusHeadline(src).text, '2 個即時來源需要處理')
  assert.equal(NBA.statusHeadline([src[1]]).text, '即時資料來源都正常')
  assert.equal(NBA.statusHeadline([]).kind, 'empty')
  assert.equal(NBA.sourceIssue(src[0]), false)
})

test('尺標標籤分層：間距夠時上下交錯，擠在一起時往外開新層，同層不重疊', () => {
  const box = (x, w = 100) => ({ left: x - w / 2, right: x + w / 2 })
  // 間距足夠：與原本一樣上下交錯
  deq(NBA.labelLanes([box(100), box(400), box(700)]), [0, 1, 0])
  // 回測 6 筆擠在 0.22–0.23 附近（相距 20px）：每層只放得下一個，逐層往外
  const crowded = [box(500), box(520), box(540), box(560), box(580), box(600)]
  const lanes = NBA.labelLanes(crowded)
  deq(lanes, [0, 1, 2, 3, 4, 5])
  // 不論怎麼分，同一層相鄰兩個標籤至少相距 gap
  const wide = [box(50), box(90), box(130), box(400), box(420), box(900)]
  const ls = NBA.labelLanes(wide, 12)
  const last = {}
  wide.forEach((b, i) => {
    if (last[ls[i]] !== undefined) assert.ok(last[ls[i]] + 12 <= b.left, `lane ${ls[i]} overlaps at ${i}`)
    last[ls[i]] = b.right
  })
  deq(NBA.labelLanes([]), [])
})

console.log('\n▌階段 0–7 檢查修正（docs/redesign/phase-8/REVIEW-0-7.md）')
test('A2 注單投注日：有 betting_day 用它；只有 date_utc 換算台北日期（含跨日）；兩者都沒有顯示「—」，不用今天代替', () => {
  assert.equal(NBA.betDay({ betting_day: '2026-12-17', date_utc: '2026-12-15T01:00:00Z' }), '2026-12-17')
  // UTC 12/16 16:30 = 台北 12/17 00:30：換算後跨日
  assert.equal(NBA.betDay({ betting_day: null, date_utc: '2026-12-16T16:30:00Z' }), '2026-12-17')
  assert.equal(NBA.betDay({ date_utc: '2026-12-16T15:59:00Z' }), '2026-12-16')
  assert.equal(NBA.betDay({ betting_day: '', date_utc: null }), null)
  assert.equal(NBA.betDay({}), null)
  assert.equal(NBA.monthDay(NBA.betDay({ date_utc: '2026-12-16T16:30:00Z' })), '12/17')
  assert.equal(NBA.monthDay(NBA.betDay({})), '—')
  assert.equal(NBA.tpeDateOf('not a date'), null)
})
test('A3 比較表窄版：第一欄有 玩法／選項／賠率與損益兩平 三行，寬版欄位標 x-c-wide', () => {
  assert.equal(NBA.crossSubLine(outcome('home', { decimal_odds: 1.75, raw_implied_prob: 0.5714 })), '賠率 1.75，損益兩平 57.1%')
  assert.equal(NBA.crossSubLine(outcome('over', { decimal_odds: 1.9, push_prob: 0.021 })), '賠率 1.90，整數盤退款 2.1%')
  assert.equal(NBA.crossSubLine(outcome('home', { raw_implied_prob: null })), '賠率 1.90')
  const g = game({ markets: [market('h1_total', [outcome('over', { display_line: 115.5 }), outcome('under', { display_line: 115.5, ev_per_unit: 0.065 })])] })
  const html = NBA.crossTable(g)
  assert.match(html, /class="p-table x-table x-cmp"/)
  assert.match(html, /<th scope="row"><span class="x-mkt">上半場大小<\/span><span class="x-opt">小 115\.5<\/span><span class="x-sub">賠率 1\.90，損益兩平 52\.6%<\/span><\/th>/)
  // 窄版只留 選項、模型、期望值：其他欄都標 x-c-wide
  const cells = html.match(/<td class="[^"]*"/g)
  deq(cells.map((c) => c.includes('x-c-wide')), [true, true, true, false, true, false])
})
test('B7 首頁結論句：勝率不到 55% 時，有沒有過線都說五五波', () => {
  const none = [market('total', [outcome('over', { display_line: 224.5 }), outcome('under', { display_line: 224.5 })])]
  assert.equal(NBA.gameHeadline(game({ hwp: 0.505, markets: none })), '五五波，略偏騎士。')
  const cross = [market('total', [outcome('over', { display_line: 224.5, ev_per_unit: 0.02 }), outcome('under', { display_line: 224.5 })])]
  assert.equal(NBA.gameHeadline(game({ hwp: 0.495, markets: cross })), '五五波，略偏馬刺。')
})
test('B8 部分資料來源異常：列出 error、blocked、stale、not_configured 的元件，含頁尾四項以外的來源', () => {
  const comp = (key, status, label = key) => ({ key, status, label })
  const h = { overall: 'degraded', components: [comp('taiwan_odds', 'healthy'), comp('predictions', 'healthy'), comp('injuries', 'waiting'),
    comp('schedule', 'healthy'), comp('odds_api', 'not_configured'), comp('pricing', 'stale'), comp('mystery', 'error', '新來源'), comp('bankroll', 'not_configured')] }
  deq(NBA.healthCauses(h).map((c) => `${c.name}（${c.state}）`), ['國際盤（診斷）（未設定）', '定價（過期）', '新來源（錯誤）', '策略資金（未設定）'])
  // 頁尾原本的四項 + 其他壞掉的來源都不包含 not_configured，所以會「四項全部正常」
  assert.ok(NBA.freshnessComponents(h).every((c) => c.status !== 'not_configured'))
  deq(NBA.healthCauses({ ...h, overall: 'healthy' }), [])
  deq(NBA.healthCauses(null), [])
})
test('累積損益數字加千分位：+1,268、−1,268、0', () => {
  assert.equal(NBA.signedInt(-1268), '−1,268')
  assert.equal(NBA.signedInt(1268.4), '+1,268')
  assert.equal(NBA.signedInt(0.3), '0')
  assert.equal(NBA.signedInt(null), '—')
})
test('對話框 Esc：焦點在展開的選項上時只收選單，不關對話框', () => {
  const at = (tag) => ({ closest: (s) => (s === tag ? {} : null) })
  assert.equal(NBA.isEscape({ key: 'Escape', target: at('input') }), true)
  assert.equal(NBA.isEscape({ key: 'Escape', target: at('option') }), false)
  assert.equal(NBA.isEscape({ key: 'Enter', target: at('input') }), false)
})

console.log('\n▌大比分整數（phase-8 SPEC §8.2）')
test('先取一位小數再取整數，0.5 進位；沒有值回傳 null', () => {
  for (const [v, want] of [[49.2 + 49.3, 99], [53.8 + 55.6, 109], [115.1, 115], [109.5, 110], [113.4, 113]]) assert.equal(NBA.wholeScore(v), want, String(v))
  assert.equal(NBA.wholeScore(null), null); assert.equal(NBA.wholeScore(undefined), null)
})
test('深淺：整數相同兩邊都深；不同時跟著勝率，不跟著比分', () => {
  const home = { side: 'home' }; const away = { side: 'away' }
  assert.equal(NBA.scoreLead({ home: 110.4, away: 109.6 }, home), 'both') // 差 0.8，但都顯示 110
  assert.equal(NBA.scoreLead({ home: 115, away: 110 }, home), 'home')
  assert.equal(NBA.scoreLead({ home: 112, away: 110 }, away), 'away') // 比分主隊高、勝率客隊高
  assert.equal(NBA.scoreLead({ home: 108, away: 110 }, null), 'away') // 沒有勝率才看分數
  assert.equal(NBA.scoreLead(null, home), 'home'); assert.equal(NBA.scoreLead(null, null), null)
})
test('實際比分看分數，不看勝率', () => {
  assert.equal(NBA.scoreLead({ home: 101, away: 110 }, { side: 'home' }, true), 'away')
  assert.equal(NBA.scoreLead({ home: 100, away: 100 }, { side: 'home' }, true), 'both')
})
test('預測分差留在「完整資料」，一位小數；單場大標用整數比分相減', () => {
  assert.equal(NBA.marginText(game()), '預測分差：騎士多 4.1 分。')
  assert.equal(NBA.marginText(game({ pred: false })), '')
  const one = [market('h1_total', [outcome('over', { display_line: 115.5 }), outcome('under', { display_line: 115.5, ev_per_unit: 0.065 })])]
  assert.equal(NBA.matchupHeadline(game({ hwp: 0.7, markets: one })).text, '有把握看好騎士，約贏 5 分，勝率 70.0%，預估總分 219')
})

console.log('\n▌警示標籤與紅色（phase-8 SPEC §8.1）')
const root = new URL('../', import.meta.url)
const css = await readFile(new URL('public/static/style.css', root), 'utf8')
test('錯誤訊息加「錯誤」標籤並跳脫內容；其他訊息只有文字', () => {
  const el = {}
  NBA.showMessage(el, 'rec-msg', 'error', '<b>壞了</b>')
  assert.equal(el.className, 'rec-msg is-error'); assert.equal(el.innerHTML, '<span class="p-alert">錯誤</span> &lt;b&gt;壞了&lt;/b&gt;')
  const ok = {}
  NBA.showMessage(ok, 'rec-msg', '', '送出中…')
  deq(ok, { className: 'rec-msg', textContent: '送出中…' })
})
test('--red 只出現在決策中心可下的樣式；--alert 只出現在警示標籤', () => {
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [m[1].trim(), m[2]])
  const using = (name) => rules.filter(([, body]) => body.includes(`var(${name})`)).map(([sel]) => sel)
  deq(using('--red'), ['.p-red', '.x-table tr.is-go .t-model', '.x-chart.is-go .x-seg', '.x-chart.is-go .x-dot', '.x-tag.is-go'])
  deq(using('--alert'), ['.p-alert'])
})

console.log('\n▌夜間版（phase-8 SPEC §8.3）')
const tokens = (re, name) => {
  const m = css.match(re); assert.ok(m, name)
  return Object.fromEntries([...m[1].matchAll(/([\w-]+):\s*([^;]+);/g)].map((x) => [x[1], x[2].trim()]))
}
const light = tokens(/^:root \{([^}]*)\}/m, '淺色')
const autoDark = tokens(/@media screen and \(prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme="light"\]\) \{([^}]*)\}/, '自動夜間')
const manualDark = tokens(/@media screen \{\s*:root\[data-theme="dark"\] \{([^}]*)\}/, '手動夜間')
test('兩段夜間 token 的值相同，淺色和夜間的 token 名稱一致', () => {
  deq(manualDark, autoDark)
  deq(Object.keys(light), Object.keys(autoDark))
  assert.equal(light['color-scheme'], 'light'); assert.equal(autoDark['color-scheme'], 'dark')
})
test('文字對比至少 4.5:1，落後方大比分與框線至少 3:1', () => {
  const lum = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((a, c, i) => a + c * [0.2126, 0.7152, 0.0722][i], 0)
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }
  for (const t of [light, autoDark]) {
    for (const [fg, bg] of [['ink', 'paper'], ['ink', 'selected'], ['ink', 'field'], ['muted', 'paper'], ['muted', 'selected'], ['muted', 'field'], ['red', 'paper'], ['red', 'selected'],
      ['on-ink', 'ink'], ['on-ink', 'muted'], ['on-red', 'red'], ['on-alert', 'alert']]) assert.ok(ratio(t[`--${fg}`], t[`--${bg}`]) >= 4.5, `${fg}/${bg}`)
    for (const [fg, bg] of [['score-dim', 'paper'], ['field-line', 'paper']]) assert.ok(ratio(t[`--${fg}`], t[`--${bg}`]) >= 3, `${fg}/${bg}`)
  }
})

const { THEME_HEAD, THEME_SWITCH } = await import('../src/lib/theme.ts')
const help = await readFile(new URL('public/static/twsport-sync-help.html', root), 'utf8')
const { readdir } = await import('node:fs/promises')
const files = (await Promise.all(['src', 'public/static'].map(async (d) => (await readdir(new URL(d, root), { recursive: true }))
  .filter((f) => /\.(ts|tsx|js|css|html|svg)$/.test(f)).map((f) => `${d}/${f}`)))).flat()
const sources = await Promise.all(files.map(async (f) => [f, await readFile(new URL(f, root), 'utf8')]))
test('token 定義以外沒有寫死的色碼（例外：theme-color 的兩個值、favicon.svg）', () => {
  const COLOR = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|lab)\(/gi
  const bad = []
  for (const [f, raw] of sources) {
    if (f.endsWith('favicon.svg')) continue
    let text = raw.replace(/<meta name="theme-color"[^>]*>/g, '').replace(/&#\d+;/g, '')
    if (f.endsWith('style.css')) text = text.replace(/^:root \{[^}]*\}/m, '').replace(/:root:not\(\[data-theme="light"\]\) \{[^}]*\}/, '').replace(/:root\[data-theme="dark"\] \{[^}]*\}/, '')
    for (const m of text.matchAll(COLOR)) bad.push(`${f}: ${m[0]}`)
  }
  deq(bad, [])
})
test('theme-color 等於淺色與夜間的 --paper；說明頁的防閃白程式與切換控制項和其他頁相同', () => {
  deq([...THEME_HEAD.matchAll(/content="([^"]+)"/g)].map((m) => m[1]), [light['--paper'], autoDark['--paper']])
  assert.ok(help.includes(THEME_HEAD)); assert.ok(help.includes(THEME_SWITCH))
  assert.ok(help.indexOf(THEME_HEAD) < help.indexOf('rel="stylesheet"'))
})
test('防閃白程式：只接受 light / dark，其他值與封鎖 localStorage 時是自動', () => {
  const code = THEME_HEAD.match(/<script>([\s\S]*)<\/script>/)[1]
  const run = (getItem) => {
    const attrs = {}; const metas = { light: {}, dark: {} }
    const doc = { documentElement: { setAttribute: (k, v) => { attrs[k] = v }, removeAttribute: (k) => { delete attrs[k] } },
      querySelector: (q) => { const m = metas[q.match(/data-mode="(\w+)"/)[1]]; return { setAttribute: (k, v) => { m[k] = v } } } }
    const win = { localStorage: { getItem } }
    vm.runInNewContext(code, { window: win, document: doc })
    return { theme: attrs['data-theme'], light: metas.light.media, dark: metas.dark.media }
  }
  deq(run(() => 'dark'), { theme: 'dark', light: 'not all', dark: 'all' })
  deq(run(() => 'light'), { theme: 'light', light: 'all', dark: 'not all' })
  const auto = { light: '(prefers-color-scheme: light)', dark: '(prefers-color-scheme: dark)' }
  deq(run(() => null), auto); deq(run(() => 'sepia'), auto)
  deq(run(() => { throw new Error('SecurityError') }), auto)
})

test('前往登入的網址會帶回原頁、篩選和日期，且通過站內路徑檢查', () => {
  const back = (href) => NBA.safeNext(new URL(href, 'https://x.test').searchParams.get('next'), 'https://x.test')
  assert.equal(back(NBA.loginHref('/')), '/')
  assert.equal(back(NBA.loginHref('/', '?date=2026-12-20&cat=cross', '2026-12-23')), '/?date=2026-12-23&cat=cross')
  assert.equal(back(NBA.loginHref('/games/12', '')), '/games/12')
})

test('國際盤檢核：只有模型過線的選項才下結論，缺資料時說明無法檢核', () => {
  const o = (ev, a) => outcome('home', { ev_per_unit: ev, market_anchor: a })
  const ok = (ev) => ({ status: 'ok', reason: null, prob: 0.5, ev, n_books: 8 })
  assert.equal(NBA.anchorCheck(o(0.05, undefined)), null)
  assert.equal(NBA.anchorCheck(o(0.05, ok(-0.1))).label, '國際盤不支持')
  assert.equal(NBA.anchorCheck(o(0.05, ok(0))).label, '國際盤不支持')
  assert.equal(NBA.anchorCheck(o(0.05, ok(0.01))).label, '國際盤也支持')
  assert.equal(NBA.anchorCheck(o(-0.05, ok(-0.1))).label, '')
  const h1 = NBA.anchorCheck(o(0.05, { status: 'unavailable', reason: 'h1_not_supported', ev: null }))
  deq([h1.label, h1.ev, h1.why], ['無法檢核', null, '沒有國際上半場盤可對照'])
})

test('完賽後國際盤逐項定價已封存時才顯示說明，不影響未完賽或仍有定價的比賽', () => {
  const books = [{ id: 1, bookmaker: 'pinnacle' }]
  const priced = { source: 'oddsapi', bookmaker: 'pinnacle', status: 'priced', outcomes: [] }
  const tw = { ...priced, source: 'twsport', bookmaker: 'twsport' }
  const g = (status, markets, international_books = books) => ({ status, odds: { international_books, pricing: { markets } } })
  assert.equal(NBA.intlPricingArchived(g('final', [])), true)
  assert.equal(NBA.intlPricingArchived(g('final', [tw])), true)
  assert.equal(NBA.intlPricingArchived(g('final', [priced])), false)
  assert.equal(NBA.intlPricingArchived(g('scheduled', [])), false)
  assert.equal(NBA.intlPricingArchived(g('final', [], [])), false)
  assert.equal(NBA.intlPricingArchived({ status: 'final' }), false)
})

console.log(`\n${passed} passed`)

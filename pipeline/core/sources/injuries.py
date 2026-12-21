"""
NBA 官方傷病報告 fetcher（套件 nbainjuries，解析官方 PDF）
------------------------------------------------------------
規格書 §1.1：2021-22 起有資料；賽前一日 17:00（ET）前申報，賽前會多次更新。

時間語意（C.5A 修正的根因）：
  nbainjuries 的 timestamp 是「美東當地時間的 naive datetime」——報告 PDF 檔名就是 ET
  （例如 Injury-Report_2026-01-15_05_30PM.pdf）。舊版直接傳 UTC，會差 4~5 小時，
  永遠找不到「剛發布」的報告。這裡一律：UTC → to_et_naive() → 傳給套件；
  DB 的 report_time_utc 再由 et_naive_to_utc() 轉回 UTC。

報告頻率：
  - 2025-12-22 09:00 ET 起為每 15 分鐘一份（檔名 HH_MMAM/PM）；
  - 之前為整點（檔名 HHAM/PM）。套件內部會把舊制的分鐘歸零，所以舊制時段只需探測整點。
  - 搜尋最近一份報告時以 interval_minutes（預設 15，可用 30 / 60）往回探測。

需要本機/容器有 Java 執行環境（套件透過 jpype+tabula 解析 PDF）。
"""
from __future__ import annotations

import logging
import re
import unicodedata
from datetime import datetime, timedelta
from typing import Callable, Iterator


from ..timeutil import et_naive_to_utc, ensure_utc, to_et_naive

log = logging.getLogger(__name__)

# nbainjuries._util 的舊/新檔名制度分界（美東 naive）
NEW_FORMAT_START_ET = datetime(2025, 12, 22, 9, 0)
VALID_INTERVALS = (15, 30, 60)


def check_report_valid(ts_et: datetime) -> bool:
    """ts_et：美東 naive datetime。"""
    from nbainjuries import injury

    try:
        return bool(injury.check_reportvalid(ts_et))
    except Exception as e:  # noqa: BLE001
        log.debug("injury report 尚未發布 %s: %s", ts_et, e)
        return False


class ReportNotPublished(Exception):
    """該時間點沒有報告（官方靜態檔 403/404）。與暫時性錯誤 / 解析失敗區分，回填據此記為 missing。"""


def fetch_injury_report_strict(ts_et: datetime) -> list[dict]:
    """同 fetch_injury_report，但「報告不存在」拋 ReportNotPublished（歷史回填用，省下先 check 的一次往返）。"""
    try:
        return fetch_injury_report(ts_et)
    except Exception as e:  # noqa: BLE001
        msg = str(e)
        if type(e).__name__ == "URLRetrievalError" and ("403" in msg or "404" in msg):
            raise ReportNotPublished(msg) from e
        raise


def fetch_injury_report(ts_et: datetime) -> list[dict]:
    """ts_et：美東 naive datetime。回傳 [{game_date, matchup, team, player_name, status, reason}]"""
    return assemble_report_rows(_read_report_tables(ts_et))


# ------------------------------------------------------------------ #
# PDF 表格 → 列                                                         #
# ------------------------------------------------------------------ #
#
# 原因欄換行時，PDF 會把球員 / 狀態垂直置中，原因則分成上下數行。套件的 get_reportdata() 丟掉座標，
# 只靠「上下列有沒有球員」猜換行：單行原因的球員若夾在兩個多行原因之間，就會被當成三行原因的中間行，
# 把上一位的最後一行與下一位的第一行併進來。套件原本用「原因同時含 '-' 與 ';'」排除這種情況，
# 但 2026-27 起官方原因不再有 ';'，這個保護失效。
# 這裡改讀 tabula 的座標輸出（同一套 area / columns），用行距分出每位球員的儲存格。

_COLUMNS = ("Game Date", "Game Time", "Matchup", "Team", "Player Name", "Current Status", "Reason")
_REASON = len(_COLUMNS) - 1
_PLAYER, _STATUS = 4, 5
# 同一儲存格內相鄰兩行的 top 差 ≤14pt；不同球員 ≥18pt（2021-22 起各季報告實測）
_MAX_LINE_GAP_PT = 16.0

# 原因無法確定屬於哪位球員時寫這個值，不猜。狀態與球員同一行，不受影響。
UNPARSED_REASON = "Reason could not be parsed from official report"


def _read_report_tables(ts_et: datetime) -> list[dict]:
    """下載一份報告並以 tabula 取出含座標的表格（每頁一個）。版面參數沿用 nbainjuries。"""
    from io import BytesIO

    import tabula
    from nbainjuries import _constants as c, _parser, injury

    seasons = c.dictkeydts
    if ts_et < datetime(2023, 5, 2, 17, 30):
        area, columns = c.area_params2223_a, c.cols_params2223_a
    elif ts_et <= seasons["2223"]["ploffend"]:
        area, columns = c.area_params2223_b, c.cols_params2223_b
    elif seasons["2324"]["regseastart"] <= ts_et <= seasons["2324"]["ploffend"]:
        area, columns = c.area_params2324, c.cols_params2324
    elif seasons["2425"]["regseastart"] <= ts_et <= seasons["2425"]["ploffend"]:
        area, columns = c.area_params2425, c.cols_params2425
    else:
        area, columns = c.area_params2526, c.cols_params2526

    # 403/404 → URLRetrievalError（fetch_injury_report_strict 依此判斷尚未發布）
    resp = _parser.validate_injrepurl(injury.gen_url(ts_et), headers=c.requestheaders)
    return tabula.read_pdf(BytesIO(resp.content), stream=True, area=area, columns=columns,
                           pages="all", output_format="json")


def _squash(cells) -> list[str]:
    return [re.sub(r"[\W_]+", "", c).lower() for c in cells]


def _not_submitted(reason: str | None) -> bool:
    """整隊尚未申報的標記。不可被 UNPARSED_REASON 蓋掉，否則該隊會被當成已申報、全員健康。"""
    return "NOT YET SUBMITTED" in (reason or "").upper()


def _page_blocks(table: dict) -> list[list[list[str]]]:
    """一頁的文字行 → 依行距分組；每組是同一個表格列（一位球員或一隊 NOT YET SUBMITTED）的所有行。"""
    blocks: list[list[list[str]]] = []
    last_top = None
    for row in table["data"]:
        cells = [" ".join((c.get("text") or "").split()) for c in row]
        if not any(cells) or _squash(cells) == _squash(_COLUMNS):
            continue
        if len(cells) != len(_COLUMNS):
            raise ValueError(f"傷病報告欄數異常：預期 {len(_COLUMNS)}，實際 {len(cells)}")
        top = min(c["top"] for c, text in zip(row, cells) if text)
        if last_top is None or top - last_top > _MAX_LINE_GAP_PT:
            blocks.append([])
        blocks[-1].append(cells)
        last_top = top
    return blocks


def assemble_report_rows(tables: list[dict]) -> list[dict]:
    """tabula JSON（每頁一個 table）→ 報告列。純函式，不連網。

    - 一組只有一位球員：該組所有行依序接成他的原因。
    - 頁首只有原因文字：接續上一頁最後一位球員。
    - 其餘對不上球員的文字（行距或版面改變）：相關球員的原因標成 UNPARSED_REASON。
    """
    if not tables or not any(
            _squash(c.get("text") or "" for c in row) == _squash(_COLUMNS) for row in tables[0]["data"]):
        raise ValueError("傷病報告第一頁找不到預期的欄位標題（PDF 版面可能已變更）")

    out: list[dict] = []
    current = [""] * _PLAYER               # 賽事日 / 時間 / 對戰 / 球隊只印在第一列，往下沿用
    orphan = False                         # 上一組文字找不到球員 → 下一位球員的原因也不可信
    for table in tables:
        for i, block in enumerate(_page_blocks(table)):
            anchors = ([line for line in block if line[_PLAYER] or line[_STATUS] or _not_submitted(line[_REASON])]
                       or [line for line in block if any(line[:_PLAYER])])
            if not anchors:
                text = " ".join(line[_REASON] for line in block)
                if i == 0 and out and not orphan:
                    if out[-1]["reason"] != UNPARSED_REASON:
                        out[-1]["reason"] = " ".join(filter(None, (out[-1]["reason"], text)))
                    continue
                log.warning("傷病報告有無法對應球員的原因文字：%r", text)
                if out and not _not_submitted(out[-1]["reason"]):
                    out[-1]["reason"] = UNPARSED_REASON
                orphan = True
                continue
            # 多位球員被分在同一組時，只有每行都自成一列才能確定歸屬
            shared = len(anchors) > 1 and len(anchors) != len(block)
            if shared:
                log.warning("傷病報告有 %d 列的原因無法分開", len(anchors))
            if len(anchors) == 1:              # 賽事欄位不一定與球員同一行
                for line in block:
                    current = [new or old for new, old in zip(line[:_PLAYER], current)]
            for line in anchors:
                current = [new or old for new, old in zip(line[:_PLAYER], current)]
                reason = line[_REASON] if len(anchors) > 1 else " ".join(ln[_REASON] for ln in block if ln[_REASON])
                if (shared or orphan) and not _not_submitted(reason):
                    reason = UNPARSED_REASON
                out.append({
                    "game_date": current[0] or None,
                    "matchup": current[2] or None,
                    "team": current[3] or None,
                    "player_name": line[_PLAYER] or None,
                    "status": line[_STATUS] or None,
                    "reason": reason or None,
                })
                orphan = False
    return out


# ------------------------------------------------------------------ #
# 找最近一份已發布報告                                                   #
# ------------------------------------------------------------------ #

def candidate_report_times(now_utc: datetime, *, interval_minutes: int = 15,
                           lookback_hours: int = 6) -> Iterator[datetime]:
    """由新到舊產生要探測的美東 naive 時間點。

    在 UTC 軸上以 interval 步進（美東與 UTC 差整數小時，15/30/60 分鐘網格一致），
    再轉成 ET naive，因此不受夏令/冬令切換影響；秋季回撥重複的那一小時以 ET 值去重。
    舊制（整點）時段略過非整點候選。
    """
    if interval_minutes not in VALID_INTERVALS:
        raise ValueError(f"interval_minutes 必須是 {VALID_INTERVALS}，收到 {interval_minutes}")
    now = ensure_utc(now_utc)
    floored = now.replace(minute=(now.minute // interval_minutes) * interval_minutes,
                          second=0, microsecond=0)
    seen: set[datetime] = set()
    steps = lookback_hours * 60 // interval_minutes
    for i in range(steps + 1):
        et = to_et_naive(floored - timedelta(minutes=interval_minutes * i))
        if et in seen:
            continue
        seen.add(et)
        if et < NEW_FORMAT_START_ET and et.minute != 0:
            continue
        yield et


def find_latest_report(now_utc: datetime, *, interval_minutes: int = 15, lookback_hours: int = 6,
                       check: Callable[[datetime], bool] | None = None) -> datetime | None:
    """回傳最近一份已發布報告的美東 naive 時間；找不到回 None。"""
    check = check or check_report_valid
    for et in candidate_report_times(now_utc, interval_minutes=interval_minutes,
                                     lookback_hours=lookback_hours):
        if check(et):
            return et
    return None


def report_time_utc(ts_et: datetime) -> datetime:
    """報告的 ET naive 時間 → DB 要存的 aware UTC。"""
    return et_naive_to_utc(ts_et)


# ------------------------------------------------------------------ #
# 球員姓名對應                                                          #
# ------------------------------------------------------------------ #

_SUFFIXES = {"jr", "sr", "ii", "iii", "iv", "v"}


def normalize_player_name(raw) -> str | None:
    """官方報告是 'Last, First'（例 'Jackson Jr., Jaren'），球員表是 'First Last'
    （'Jaren Jackson Jr.'）。兩邊都轉成同一個比對 key：去重音、去標點、去 Jr./III 後綴。"""
    if not isinstance(raw, str) or not raw.strip():
        return None
    name = raw.strip()
    if "," in name:
        last, _, first = name.partition(",")
        name = f"{first.strip()} {last.strip()}"
    name = unicodedata.normalize("NFKD", name)
    name = "".join(c for c in name if not unicodedata.combining(c)).lower()
    name = re.sub(r"[.'’`]", "", name)
    name = re.sub(r"[^a-z0-9\s-]", " ", name)
    tokens = [t for t in name.split() if t not in _SUFFIXES]
    return " ".join(tokens) or None

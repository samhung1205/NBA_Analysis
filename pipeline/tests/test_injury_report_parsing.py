"""傷病 PDF 換行合併：原因只能歸給自己的球員（離線，座標取自 2026-10-26 18:00 ET 等官方報告）"""
from datetime import datetime

import pytest

from core.sources import injuries as inj

HEADER = ["Game Date", "Game Time", "Matchup", "Team", "Player Name", "Current Status", "Reason"]


def line(top, reason="", player="", status="", team="", matchup="", date=""):
    cells = [date, "", matchup, team, player, status, reason]
    # tabula 的空儲存格 top = 0，不能拿來算行距
    return [{"text": t, "top": top if t else 0.0, "height": 6.1 if t else 0.0} for t in cells]


def page(*lines, header=False):
    head = [[{"text": t, "top": 108.6, "height": 6.7} for t in HEADER]] if header else []
    return {"data": head + list(lines)}


def reasons(*pages):
    return {r["player_name"]: (r["status"], r["reason"]) for r in inj.assemble_report_rows(list(pages))}


def test_single_line_reason_between_two_wrapped_reasons_stays_separate():
    # 正式資料的錯誤樣式："Tendinitis Injury/Illness - Right Knee Surgery Injury/Illness - Left Shoulder"
    got = reasons(page(
        line(174.0, "Injury/Illness - Right Patellar", date="10/26/2026", matchup="OKC@ATL"),
        line(181.0, player="Holmgren, Chet", status="Out", team="Oklahoma City Thunder"),
        line(188.0, "Tendinitis"),
        line(210.0, "Injury/Illness - Right Knee Surgery", "Sorber, Thomas", "Questionable"),
        line(232.1, "Injury/Illness - Left Shoulder"),
        line(239.1, player="Wallace, Cason", status="Doubtful"),
        line(246.1, "Soreness"),
        header=True))
    assert got == {
        "Holmgren, Chet": ("Out", "Injury/Illness - Right Patellar Tendinitis"),
        "Sorber, Thomas": ("Questionable", "Injury/Illness - Right Knee Surgery"),
        "Wallace, Cason": ("Doubtful", "Injury/Illness - Left Shoulder Soreness"),
    }


def test_reason_continued_on_next_page_goes_to_last_player_of_previous_page():
    got = reasons(
        page(line(494.6, "Injury/Illness - Right Wrist", "Diallo, Alpha", "Out", "Denver Nuggets"), header=True),
        page(line(82.8, "Sprain/Personal Reasons"),
             line(104.8, "Injury/Illness - Right Ankle Sprain", "Johnson, Cameron", "Doubtful"),
             line(126.9, "Injury/Illness - Bilateral Hamstring"),
             line(133.9, player="Jones, Spencer", status="Out"),
             line(140.9, "Injury Management")))
    assert got == {
        "Diallo, Alpha": ("Out", "Injury/Illness - Right Wrist Sprain/Personal Reasons"),
        "Johnson, Cameron": ("Doubtful", "Injury/Illness - Right Ankle Sprain"),
        "Jones, Spencer": ("Out", "Injury/Illness - Bilateral Hamstring Injury Management"),
    }


def test_wrapped_reason_split_by_page_break_after_player_line():
    got = reasons(
        page(line(491.8, "Injury/Illness - Left Tibia; Non-"),
             line(498.8, player="Ntilikina, Frank", status="Out"), header=True),
        page(line(83.8, "Displaced Fracture"),
             line(105.8, "Rest", "Washington, P.J.", "Out")))
    assert got == {"Ntilikina, Frank": ("Out", "Injury/Illness - Left Tibia; Non- Displaced Fracture"),
                   "Washington, P.J.": ("Out", "Rest")}


def test_three_line_reason_and_dash_reason():
    # 2026-02-04：三行原因（行距 14pt）緊鄰單行；2024-11-08："-" 是官方原文，舊解析會吃進前後兩行
    got = reasons(page(
        line(130.2, "Injury/Illness - Right Hamstring;"),
        line(144.2, "Injury Management; Left Hip", "Green, Jalen", "Questionable"),
        line(158.2, "Contusion"),
        line(180.2, "-", "Peterson, Drew", "Available"),
        line(202.2, "Injury/Illness - Right Knee; Injury"),
        line(209.2, player="Kornet, Luke", status="Out"),
        line(216.2, "Management"),
        header=True))
    assert got == {
        "Green, Jalen": ("Questionable", "Injury/Illness - Right Hamstring; Injury Management; Left Hip Contusion"),
        "Peterson, Drew": ("Available", "-"),
        "Kornet, Luke": ("Out", "Injury/Illness - Right Knee; Injury Management"),
    }


def test_2021_layout_tighter_rows_and_repeated_header():
    # 2021-22 版面：球員間距 18pt，儲存格內 4pt，且每頁重複欄位標題
    got = reasons(
        page(line(79.0, "Injury/Illness - Right Knee; Bone bruise; + Health and safety"),
             line(83.0, player="Nunn, Kendrick", status="Out"),
             line(87.0, "protocols"), header=True),
        page(line(79.0, "Injury/Illness - Left Wrist; Ligament Tear", "Williams, Patrick", "Out"),
             line(97.0, "Rest", "Brooks, Armoni", "Questionable"), header=True))
    assert got == {
        "Nunn, Kendrick": ("Out", "Injury/Illness - Right Knee; Bone bruise; + Health and safety protocols"),
        "Williams, Patrick": ("Out", "Injury/Illness - Left Wrist; Ligament Tear"),
        "Brooks, Armoni": ("Questionable", "Rest"),
    }


def test_game_columns_carry_down_and_not_yet_submitted_row_is_kept():
    rows = inj.assemble_report_rows([page(
        line(130.2, "Rest", "Conley, Mike", "Out", "Minnesota Timberwolves", "MIN@BOS", "01/10/2024"),
        line(152.2, "G League - Two-Way", "Clark, Jaylen", "Out"),
        line(175.2, "NOT YET SUBMITTED", team="Boston Celtics"), header=True)])
    assert [(r["game_date"], r["matchup"], r["team"], r["player_name"], r["reason"]) for r in rows] == [
        ("01/10/2024", "MIN@BOS", "Minnesota Timberwolves", "Conley, Mike", "Rest"),
        ("01/10/2024", "MIN@BOS", "Minnesota Timberwolves", "Clark, Jaylen", "G League - Two-Way"),
        ("01/10/2024", "MIN@BOS", "Boston Celtics", None, "NOT YET SUBMITTED"),
    ]


def test_unattributable_text_is_marked_and_keeps_player_status():
    # 頁中出現沒有球員的文字：前後兩位都可能是主人 → 兩位都標明，其他人不受影響
    got = reasons(page(
        line(130.2, "Rest", "A, A", "Out"),
        line(152.2, "Injury/Illness - Left Knee", "B, B", "Doubtful"),
        line(174.2, "Soreness"),
        line(196.2, "Injury/Illness - Right Foot", "C, C", "Questionable"),
        line(218.2, "Personal Reasons", "D, D", "Out"), header=True))
    assert got == {"A, A": ("Out", "Rest"), "B, B": ("Doubtful", inj.UNPARSED_REASON),
                   "C, C": ("Questionable", inj.UNPARSED_REASON), "D, D": ("Out", "Personal Reasons")}


def test_players_closer_than_expected_are_not_merged():
    # 若官方把列距縮到與行距相同：有獨立原因的球員照原列；夾著換行文字時標明無法解析
    clean = reasons(page(line(130.0, "Rest", "A, A", "Out"), line(140.0, "-", "B, B", "Available"), header=True))
    assert clean == {"A, A": ("Out", "Rest"), "B, B": ("Available", "-")}
    mixed = reasons(page(line(130.0, "Rest", "A, A", "Out"), line(137.0, "Injury/Illness - Left"),
                         line(144.0, "", "B, B", "Available"), line(151.0, "Knee"), header=True))
    assert mixed == {"A, A": ("Out", inj.UNPARSED_REASON), "B, B": ("Available", inj.UNPARSED_REASON)}


def test_unparsed_marker_never_hides_not_yet_submitted():
    # NOT YET SUBMITTED 若被蓋掉，該隊會被當成「已申報、無人受傷」而影響預測
    orphan = inj.assemble_report_rows([page(
        line(130.2, "NOT YET SUBMITTED", team="Boston Celtics"), line(152.2, "Soreness"),
        line(174.2, "NOT YET SUBMITTED", team="Miami Heat"), header=True)])
    assert [(r["team"], r["reason"]) for r in orphan] == [
        ("Boston Celtics", "NOT YET SUBMITTED"), ("Miami Heat", "NOT YET SUBMITTED")]
    crowded = inj.assemble_report_rows([page(
        line(130.0, "Injury/Illness - Left"), line(137.0, "", "A, A", "Out", "Denver Nuggets"), line(144.0, "Knee"),
        line(151.0, "NOT YET SUBMITTED", team="Boston Celtics"), header=True)])
    assert [(r["team"], r["player_name"], r["reason"]) for r in crowded] == [
        ("Denver Nuggets", "A, A", inj.UNPARSED_REASON), ("Boston Celtics", None, "NOT YET SUBMITTED")]


def test_changed_layout_fails_loudly():
    with pytest.raises(ValueError):
        inj.assemble_report_rows([page(line(130.2, "Rest", "A, A", "Out"))])      # 沒有欄位標題
    with pytest.raises(ValueError):
        inj.assemble_report_rows([])


# ---------------- 下載與版面參數 ---------------- #

@pytest.mark.parametrize("ts", [
    datetime(2021, 12, 20, 17), datetime(2023, 5, 2, 17), datetime(2023, 5, 5, 17), datetime(2023, 8, 1, 17),
    datetime(2024, 1, 10, 17), datetime(2025, 1, 10, 17), datetime(2025, 8, 1, 17), datetime(2026, 12, 20, 18, 15),
])
def test_layout_matches_nbainjuries_and_missing_report_is_reported(monkeypatch, ts):
    tabula = pytest.importorskip("tabula")
    from nbainjuries import _parser, injury
    from nbainjuries._exceptions import URLRetrievalError

    package, ours = {}, {}
    monkeypatch.setattr(_parser, "extract_injrepurl", lambda url, **kw: package.update(url=url, **kw))
    injury.get_reportdata(ts, return_df=True)

    class Resp:
        content = b"%PDF"

    monkeypatch.setattr(_parser, "validate_injrepurl", lambda url, **kw: ours.update(url=url) or Resp())
    monkeypatch.setattr(tabula, "read_pdf", lambda f, **kw: ours.update(kw) or [
        page(line(130.2, "Rest", "Conley, Mike", "Out"), header=True)])
    assert [r["player_name"] for r in inj.fetch_injury_report(ts)] == ["Conley, Mike"]
    assert (ours["url"], ours["area"], ours["columns"]) == (package["url"], package["area_headpg"], package["cols_headpg"])
    assert ours["pages"] == "all" and ours["output_format"] == "json"

    def missing(url, **kw):
        raise URLRetrievalError(url, Exception("403 Client Error: Forbidden"))

    monkeypatch.setattr(_parser, "validate_injrepurl", missing)
    with pytest.raises(inj.ReportNotPublished):
        inj.fetch_injury_report_strict(ts)

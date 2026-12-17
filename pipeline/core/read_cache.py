"""Reuse small result sets only after Postgres verifies their current content."""
from collections import OrderedDict
from copy import deepcopy
from threading import Lock

_ROWS = OrderedDict()
_LOCK = Lock()
_MAX_ENTRIES = 16
_MAX_ROWS_PER_ENTRY = 2500


def read_unchanged(cur, key, select, params, *, order_by="id"):
    """Query and validate the result in one SQL statement and one snapshot.

    The SELECT must return a unique non-null id. An empty result still carries
    a revision so deleted rows cannot survive in the cache.
    """
    with _LOCK:
        previous = _ROWS.get(key)
    revision = previous[0] if previous else None
    cur.execute(
        f"""WITH picked AS MATERIALIZED ({select}),
            version AS (SELECT md5(COALESCE(string_agg(md5(p::text), '' ORDER BY p.id), ''))
                              AS result_revision FROM picked p)
            SELECT version.result_revision, p.*
            FROM version LEFT JOIN picked p ON version.result_revision IS DISTINCT FROM %s
            ORDER BY {order_by}""",
        (*params, revision),
    )
    fetched = cur.fetchall()
    current = fetched[0]["result_revision"]
    if previous is not None and current == revision:
        with _LOCK:
            if key in _ROWS:
                _ROWS.move_to_end(key)
        return deepcopy(previous[1])
    rows = [{k: v for k, v in row.items() if k != "result_revision"} for row in fetched if row["id"] is not None]
    with _LOCK:
        if len(rows) <= _MAX_ROWS_PER_ENTRY:
            _ROWS[key] = (current, deepcopy(rows))
            _ROWS.move_to_end(key)
            if len(_ROWS) > _MAX_ENTRIES:
                _ROWS.popitem(last=False)
        else:
            _ROWS.pop(key, None)
    return rows


# Large monitoring payloads change a few IDs at a time. Keep one bounded
# revision map per report. A single statement returns the complete ordered
# key set plus only changed rows, even under READ COMMITTED.
_REPORTS = {}
_REPORT_TIMES = {"monitor-predictions": ("created_at",),
                 "shadow-pairs": ("scheduled_tipoff", "observed_at")}


def _disk_report(cur, key):
    """Only public model projections. No credentials, bets or account rows."""
    import os
    from pathlib import Path
    from .production.input_cache import _digest

    root = os.getenv("MODEL_ARTIFACT_DIR")
    if not root or key not in _REPORT_TIMES:
        return None
    info = cur.connection.info
    cur.execute("SELECT current_schema() AS scope")
    namespace = _digest([info.host, info.port, info.dbname, info.user, cur.fetchone()["scope"]])
    return Path(root) / ".runtime-cache" / "reports" / f"{namespace}-{key}.json"


def _load_report(path, key):
    from datetime import datetime
    from .production.input_cache import _read

    def decode(body):
        rows = {}
        for rev, row in body:
            for name in _REPORT_TIMES[key]:
                row[name] = datetime.fromisoformat(row[name])
            rows[row["id"]] = (rev, row)
        return rows

    return _read(path, key, decode) or {}


def _save_report(path, key, current):
    from .production.input_cache import _write
    body = [(rev, {**row, **{name: row[name].isoformat() for name in _REPORT_TIMES[key]}})
            for rev, row in current.values()]
    _write(path, key, body)


def report_rows(cur, key, select, params, *, order_by):
    import json
    import logging

    path = _disk_report(cur, key)
    with _LOCK:
        prior = _REPORTS.get(key)
    if prior is None:
        prior = _load_report(path, key) if path else {}
    known = {str(k): v[0] for k, v in prior.items()}
    cur.execute(f"""WITH picked AS MATERIALIZED ({select}),
        checked AS MATERIALIZED (
            SELECT p.id, md5(p::text) AS rev FROM picked p
        ), prior AS (SELECT * FROM jsonb_each_text(%s::jsonb))
        SELECT c.id AS report_id, c.rev AS report_rev, changed.*
        FROM picked p JOIN checked c ON c.id=p.id
        LEFT JOIN prior ON prior.key=p.id::text
        LEFT JOIN picked changed ON changed.id=c.id AND prior.value IS DISTINCT FROM c.rev
        ORDER BY {order_by}""", (*params, json.dumps(known)))
    current = {}
    downloads = 0
    for row in cur.fetchall():
        ident = row.pop("report_id")
        rev = row.pop("report_rev")
        if row["id"] is None:
            if prior[ident][0] != rev:
                raise RuntimeError("report revision mismatch")
            row = prior[ident][1]
        else:
            downloads += 1
        current[ident] = (rev, row)
    with _LOCK:
        if len(current) <= _MAX_ROWS_PER_ENTRY:
            _REPORTS[key] = current
        else:
            _REPORTS.pop(key, None)
    if path and len(current) <= _MAX_ROWS_PER_ENTRY and (downloads or len(current) != len(prior)):
        _save_report(path, key, current)
    logging.getLogger(__name__).info("[report-cache] %s total=%d downloaded=%d", key, len(current), downloads)
    return [deepcopy(row) for _, row in current.values()]

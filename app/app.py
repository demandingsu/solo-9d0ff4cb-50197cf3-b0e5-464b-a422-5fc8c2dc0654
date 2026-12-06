"""马赛克样墙核对平台 —— Flask 后端。

数据模型（SQLite）：
  versions        色稿版本：版本号、发布时间
  cells           每格样墙：格号、当前稿色、当前色所属稿版本
  cell_snapshots  每次发布时改动格的稿色快照（用于还原“领稿当时”的稿色）
  records         施工实贴登记：格号、实贴色、领稿版、登记次序

“最后一笔为准”的判定：同一格的多笔登记（含旧记录晚到/重传），
以平板登记次序 client_seq 最大的一笔为准（record_seq 仅作同次序兜底与流水）；
record_uid 去重保证重传幂等。
"""
from __future__ import annotations

import os
import sqlite3
import uuid
from datetime import datetime, timezone

from flask import Flask, g, jsonify, render_template, request, send_from_directory

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.environ.get(
    "MOSAIC_DB", os.path.join(BASE_DIR, "..", "instance", "mosaic.db")
)
GRID_ROWS = 8
GRID_COLS = 10
CELL_COUNT = GRID_ROWS * GRID_COLS

SEED_PALETTE_A = ["#E63946", "#F4A261", "#2A9D8F", "#264653", "#E9C46A"]
SEED_PALETTE_B = ["#457B9D", "#A8DADC", "#F1FAEE", "#E63946", "#2A9D8F"]


# --------------------------------------------------------------------------- #
# 数据库
# --------------------------------------------------------------------------- #
def get_db() -> sqlite3.Connection:
    if "db" not in g:
        os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
        conn = sqlite3.connect(DB_PATH, timeout=30)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA foreign_keys=ON")
        g.db = conn
    return g.db


def close_db(_exc=None):
    db = g.pop("db", None)
    if db is not None:
        db.close()


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


SCHEMA = """
CREATE TABLE IF NOT EXISTS versions (
    version     INTEGER PRIMARY KEY,
    created_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cells (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    cell_no       INTEGER NOT NULL UNIQUE,
    current_color TEXT NOT NULL,
    draft_version INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cell_snapshots (
    cell_no   INTEGER NOT NULL,
    version   INTEGER NOT NULL,
    color     TEXT NOT NULL,
    PRIMARY KEY (cell_no, version)
);
CREATE TABLE IF NOT EXISTS records (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    record_uid    TEXT NOT NULL UNIQUE,
    cell_no       INTEGER NOT NULL,
    actual_color  TEXT NOT NULL,
    draft_version INTEGER NOT NULL,
    client_seq    INTEGER NOT NULL,
    client_ts     TEXT NOT NULL,
    received_at   TEXT NOT NULL,
    record_seq    INTEGER NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_records_cell ON records(cell_no, record_seq);
"""


def init_db(seed: bool = True) -> None:
    """建表并写入初始样墙（仅在空库时播种）。"""
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    try:
        conn.executescript(SCHEMA)
        if conn.execute("SELECT COUNT(*) FROM versions").fetchone()[0] == 0 and seed:
            conn.execute(
                "INSERT INTO versions(version, created_at) VALUES (1, ?)", (now_iso(),)
            )
            for n in range(1, CELL_COUNT + 1):
                palette = (
                    SEED_PALETTE_A if n <= CELL_COUNT // 2 else SEED_PALETTE_B
                )
                color = palette[(n - 1) % len(palette)]
                conn.execute(
                    "INSERT INTO cells(cell_no, current_color, draft_version)"
                    " VALUES (?, ?, 1)",
                    (n, color),
                )
                conn.execute(
                    "INSERT INTO cell_snapshots(cell_no, version, color)"
                    " VALUES (?, 1, ?)",
                    (n, color),
                )
        conn.commit()
    finally:
        conn.close()


def color_at_version(db: sqlite3.Connection, cell_no: int, version: int) -> str | None:
    """还原某格在指定领稿版时的稿色：取 <= 该版本的最近一条快照。"""
    row = db.execute(
        "SELECT color FROM cell_snapshots WHERE cell_no = ? AND version <= ?"
        " ORDER BY version DESC LIMIT 1",
        (cell_no, version),
    ).fetchone()
    return row["color"] if row else None


# --------------------------------------------------------------------------- #
# 校验
# --------------------------------------------------------------------------- #
def is_hex_color(value: str) -> bool:
    if len(value) != 7 or value[0] != "#":
        return False
    try:
        int(value[1:], 16)
    except ValueError:
        return False
    return True


def uuid_ish(value: str) -> bool:
    try:
        uuid.UUID(value)
        return True
    except (ValueError, AttributeError, TypeError):
        return False


# --------------------------------------------------------------------------- #
# 应用工厂
# --------------------------------------------------------------------------- #
def create_app() -> Flask:
    app = Flask(__name__, static_folder="static", template_folder="templates")
    app.teardown_appcontext(close_db)
    init_db()

    # ------------------------------ 页面 ------------------------------- #
    @app.route("/")
    def index():
        return render_template("index.html")

    @app.route("/designer")
    def designer_page():
        return render_template("designer.html")

    @app.route("/worker")
    def worker_page():
        return render_template("worker.html")

    @app.route("/review")
    def review_page():
        return render_template("review.html")

    @app.route("/sw.js")
    def service_worker():
        return send_from_directory(
            os.path.join(BASE_DIR, "static"),
            "sw.js",
            mimetype="application/javascript",
        )

    # ------------------------------ API ------------------------------- #
    @app.get("/api/state")
    def api_state():
        """施工页领稿：当前稿版本、每格当前色、每格最后一笔实贴。"""
        db = get_db()
        version = db.execute(
            "SELECT MAX(version) AS v FROM versions"
        ).fetchone()["v"]
        cells = [
            dict(r)
            for r in db.execute(
                "SELECT cell_no, current_color AS color, draft_version"
                " FROM cells ORDER BY cell_no"
            )
        ]
        latest = latest_records(db)
        return jsonify(
            {
                "version": version,
                "cells": cells,
                "latest_records": latest,
                "server_time": now_iso(),
            }
        )

    @app.get("/api/draft")
    def api_draft():
        """设计页取稿：版本历史 + 每格当前色。"""
        db = get_db()
        versions = [
            dict(r) for r in db.execute("SELECT * FROM versions ORDER BY version")
        ]
        cells = [
            dict(r)
            for r in db.execute(
                "SELECT cell_no, current_color AS color, draft_version"
                " FROM cells ORDER BY cell_no"
            )
        ]
        return jsonify({"versions": versions, "cells": cells})

    @app.post("/api/draft/publish")
    def api_publish():
        """设计师发布新一版色稿：只提交有改动的格子，并写快照。"""
        payload = request.get_json(force=True, silent=True) or {}
        changes = payload.get("changes")
        if not isinstance(changes, list) or not changes:
            return jsonify({"error": "changes 必须为非空数组"}), 400
        norm: dict[int, str] = {}
        for ch in changes:
            if not isinstance(ch, dict):
                return jsonify({"error": "change 项格式错误"}), 400
            cell_no = ch.get("cell_no")
            color = str(ch.get("color") or "").strip().upper()
            if not isinstance(cell_no, int) or not (1 <= cell_no <= CELL_COUNT):
                return jsonify({"error": f"非法格号: {cell_no!r}"}), 400
            if not is_hex_color(color):
                return jsonify({"error": f"非法色号: {color!r}"}), 400
            norm[cell_no] = color

        db = get_db()
        db.execute("BEGIN IMMEDIATE")
        try:
            new_version = (
                db.execute("SELECT MAX(version) AS v FROM versions").fetchone()["v"]
                + 1
            )
            db.execute(
                "INSERT INTO versions(version, created_at) VALUES (?, ?)",
                (new_version, now_iso()),
            )
            for cell_no, color in norm.items():
                db.execute(
                    "UPDATE cells SET current_color = ?, draft_version = ?"
                    " WHERE cell_no = ?",
                    (color, new_version, cell_no),
                )
                db.execute(
                    "INSERT INTO cell_snapshots(cell_no, version, color)"
                    " VALUES (?, ?, ?)",
                    (cell_no, new_version, color),
                )
            db.commit()
        except Exception:
            db.rollback()
            raise
        return jsonify(
            {"ok": True, "version": new_version, "changed_cells": sorted(norm)}
        )

    @app.post("/api/records/sync")
    def api_sync():
        """施工登记提交/补交。

        入参：{records: [{record_uid, cell_no, actual_color, draft_version,
                          client_seq, client_ts}, ...]}
        - record_uid 幂等：重传（含旧记录晚到）不产生新序号、不覆盖更晚登记
        - 每笔新登记获得全局递增 record_seq（收件流水）；每格“最后一笔”
          按平板 client_seq 最大者判定，旧记录晚到不会反超
        """
        payload = request.get_json(force=True, silent=True) or {}
        batch = payload.get("records")
        if not isinstance(batch, list) or not batch:
            return jsonify({"error": "records 必须为非空数组"}), 400

        prepared = []
        seen_uid = set()
        for item in batch:
            if not isinstance(item, dict):
                return jsonify({"error": "登记项格式错误"}), 400
            uid = str(item.get("record_uid", "")).strip()
            cell_no = item.get("cell_no")
            color = str(item.get("actual_color") or "").strip().upper()
            draft_version = item.get("draft_version")
            client_seq = item.get("client_seq")
            client_ts = str(item.get("client_ts", "")).strip()
            if not uuid_ish(uid):
                return jsonify({"error": "record_uid 非法"}), 400
            if not isinstance(cell_no, int) or not (1 <= cell_no <= CELL_COUNT):
                return jsonify({"error": f"非法格号: {cell_no!r}"}), 400
            if not is_hex_color(color):
                return jsonify({"error": f"非法实贴色: {color!r}"}), 400
            if not isinstance(draft_version, int) or draft_version < 1:
                return jsonify({"error": "领稿版非法"}), 400
            if not isinstance(client_seq, int) or client_seq < 0:
                return jsonify({"error": "client_seq 非法"}), 400
            if not client_ts:
                return jsonify({"error": "client_ts 不能为空"}), 400
            if uid in seen_uid:
                continue
            seen_uid.add(uid)
            prepared.append(
                (uid, cell_no, color, draft_version, client_seq, client_ts)
            )

        db = get_db()
        accepted, duplicates = [], []
        db.execute("BEGIN IMMEDIATE")
        try:
            next_seq = (
                db.execute(
                    "SELECT COALESCE(MAX(record_seq), 0) + 1 AS n FROM records"
                ).fetchone()["n"]
            )
            for uid, cell_no, color, draft_version, client_seq, client_ts in prepared:
                existed = db.execute(
                    "SELECT record_seq FROM records WHERE record_uid = ?", (uid,)
                ).fetchone()
                if existed:
                    duplicates.append(
                        {"record_uid": uid, "record_seq": existed["record_seq"]}
                    )
                    continue
                db.execute(
                    "INSERT INTO records(record_uid, cell_no, actual_color,"
                    " draft_version, client_seq, client_ts, received_at, record_seq)"
                    " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        uid, cell_no, color, draft_version, client_seq,
                        client_ts, now_iso(), next_seq,
                    ),
                )
                accepted.append(
                    {"record_uid": uid, "cell_no": cell_no, "record_seq": next_seq}
                )
                next_seq += 1
            db.commit()
        except Exception:
            db.rollback()
            raise

        return jsonify(
            {
                "ok": True,
                "accepted": accepted,
                "duplicates": duplicates,
                "latest_records": latest_records(db),
            }
        )

    @app.get("/api/review")
    def api_review():
        """换砖清单：仅列实贴色 != 当前稿色的格子，并分类。

        - 改稿：实贴色 == 领稿当时（draft_version）的稿色
        - 贴错：实贴色 != 领稿当时的稿色
        未登记格子不入清单。
        """
        db = get_db()
        cells = {r["cell_no"]: dict(r) for r in db.execute("SELECT * FROM cells")}
        items = []
        for r in latest_record_rows(db):
            cell = cells[r["cell_no"]]
            if r["actual_color"] == cell["current_color"]:
                continue
            issued_color = color_at_version(db, r["cell_no"], r["draft_version"])
            category = "改稿" if r["actual_color"] == issued_color else "贴错"
            items.append(
                {
                    "cell_no": r["cell_no"],
                    "actual_color": r["actual_color"],
                    "target_color": cell["current_color"],
                    "issued_version": r["draft_version"],
                    "issued_color": issued_color,
                    "category": category,
                    "client_seq": r["client_seq"],
                    "record_seq": r["record_seq"],
                    "received_at": r["received_at"],
                }
            )
        return jsonify({"items": items, "total": len(items)})

    @app.get("/api/records")
    def api_all_records():
        """全部登记流水（演示/排查用）。"""
        db = get_db()
        rows = [
            dict(r)
            for r in db.execute(
                "SELECT record_uid, cell_no, actual_color, draft_version,"
                " client_seq, client_ts, received_at, record_seq"
                " FROM records ORDER BY record_seq"
            )
        ]
        return jsonify({"records": rows})

    @app.get("/healthz")
    def healthz():
        return jsonify({"ok": True, "time": now_iso()})

    return app


def latest_record_rows(db: sqlite3.Connection) -> list[sqlite3.Row]:
    """每格“最后登记的一笔”。

    判定键为平板登记次序 client_seq（同一台平板单调递增），
    服务器收件序号 record_seq 仅作同次序时的兜底与审计流水。
    这样旧记录晚到（收件更晚但登记更早）不会反超真正的最后一笔。
    """
    return db.execute(
        "SELECT r.* FROM records r WHERE r.id = ("
        "  SELECT id FROM records r2 WHERE r2.cell_no = r.cell_no"
        "  ORDER BY r2.client_seq DESC, r2.record_seq DESC LIMIT 1)"
    ).fetchall()


def latest_records(db: sqlite3.Connection) -> dict:
    out = {}
    for r in latest_record_rows(db):
        out[r["cell_no"]] = {
            "actual_color": r["actual_color"],
            "draft_version": r["draft_version"],
            "received_at": r["received_at"],
            "record_uid": r["record_uid"],
            "record_seq": r["record_seq"],
            "client_seq": r["client_seq"],
        }
    return out


app = create_app()

if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8000"))
    app.run(host="0.0.0.0", port=port)

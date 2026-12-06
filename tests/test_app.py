"""后端集成测试：发布、同步、幂等、晚到记录、换砖分类。"""
import importlib
import os
import sys
import tempfile
import uuid

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "app"))


@pytest.fixture()
def client(tmp_path, monkeypatch):
    db_file = tmp_path / "test.db"
    monkeypatch.setenv("MOSAIC_DB", str(db_file))
    import app as app_module
    importlib.reload(app_module)  # 让模块级 DB_PATH 指向临时库
    app_module.app.config["TESTING"] = True
    with app_module.app.test_client() as c:
        yield c


def _rec(cell_no, color, draft_version, seq, uid=None, ts="2026-12-05T10:00:00+00:00"):
    return {
        "record_uid": uid or str(uuid.uuid4()),
        "cell_no": cell_no,
        "actual_color": color,
        "draft_version": draft_version,
        "client_seq": seq,
        "client_ts": ts,
    }


def test_seed_state(client):
    res = client.get("/api/state")
    assert res.status_code == 200
    data = res.get_json()
    assert data["version"] == 1
    assert len(data["cells"]) == 80
    assert data["cells"][0]["cell_no"] == 1
    assert data["latest_records"] == {}


def test_publish_creates_version_and_snapshot(client):
    # 改 1、2 两格发布 v2
    res = client.post("/api/draft/publish", json={
        "changes": [
            {"cell_no": 1, "color": "#111111"},
            {"cell_no": 2, "color": "#222222"},
        ]
    })
    assert res.status_code == 200
    assert res.get_json()["version"] == 2

    draft = client.get("/api/draft").get_json()
    c1 = next(c for c in draft["cells"] if c["cell_no"] == 1)
    c3 = next(c for c in draft["cells"] if c["cell_no"] == 3)
    assert c1["color"] == "#111111" and c1["draft_version"] == 2
    assert c3["draft_version"] == 1  # 未改的格仍属 v1
    assert len(draft["versions"]) == 2


def test_publish_validation(client):
    r = client.post("/api/draft/publish", json={"changes": []})
    assert r.status_code == 400
    r = client.post("/api/draft/publish", json={
        "changes": [{"cell_no": 999, "color": "#fff"}]
    })
    assert r.status_code == 400
    r = client.post("/api/draft/publish", json={
        "changes": [{"cell_no": 1, "color": "red"}]
    })
    assert r.status_code == 400


def test_sync_and_review_no_change_not_listed(client):
    # 实贴色与稿一致：不进换砖清单
    state = client.get("/api/state").get_json()
    color1 = state["cells"][0]["color"]
    res = client.post("/api/records/sync", json={
        "records": [_rec(1, color1, 1, 1)]
    })
    assert res.status_code == 200
    assert len(res.get_json()["accepted"]) == 1
    review = client.get("/api/review").get_json()
    assert review["total"] == 0


def test_review_classifies_wrong_tile(client):
    # 格 1 贴成与稿不同、也与任何旧稿无关的颜色 -> 贴错
    res = client.post("/api/records/sync", json={
        "records": [_rec(1, "#0F0F0F", 1, 1)]
    })
    assert res.status_code == 200
    review = get_review(client)
    item = next(i for i in review["items"] if i["cell_no"] == 1)
    assert item["category"] == "贴错"
    assert item["actual_color"] == "#0F0F0F"
    assert item["issued_version"] == 1


def test_review_classifies_draft_change(client):
    # 1) 先按 v1 稿色登记格 1（与稿一致）
    state = client.get("/api/state").get_json()
    v1_color = state["cells"][0]["color"]
    client.post("/api/records/sync", json={
        "records": [_rec(1, v1_color, 1, 1)]
    })
    # 2) 设计师把格 1 改成新色发布 v2
    client.post("/api/draft/publish", json={
        "changes": [{"cell_no": 1, "color": "#ABCDEF"}]
    })
    # 3) 清单中格 1：实贴=旧稿色，与当前稿不同；实贴符合领稿 v1 -> 改稿
    review = get_review(client)
    item = next(i for i in review["items"] if i["cell_no"] == 1)
    assert item["category"] == "改稿"
    assert item["actual_color"] == v1_color
    assert item["target_color"] == "#ABCDEF"
    assert item["issued_color"] == v1_color


def test_idempotent_retransmission(client):
    uid = str(uuid.uuid4())
    payload = {"records": [_rec(5, "#123456", 1, 1, uid=uid)]}
    first = client.post("/api/records/sync", json=payload).get_json()
    second = client.post("/api/records/sync", json=payload).get_json()
    assert len(first["accepted"]) == 1
    assert len(second["accepted"]) == 0
    assert len(second["duplicates"]) == 1
    # 流水里只有一笔
    rows = client.get("/api/records").get_json()["records"]
    assert len(rows) == 1
    assert rows[0]["record_uid"] == uid


def test_late_old_record_does_not_override_latest(client):
    """旧记录晚到：A 登记次序更晚（client_seq=100）且先同步到服务器，
    B 登记次序更早（client_seq=90）但晚到；每格仍以登记次序更晚的 A 为准。"""
    uid_a = str(uuid.uuid4())
    uid_b = str(uuid.uuid4())
    # A 先到（实际登记时间更晚）
    client.post("/api/records/sync", json={
        "records": [_rec(7, "#AAAAAA", 1, 100, uid=uid_a,
                         ts="2026-12-05T12:00:00+00:00")]
    })
    # B 晚到，但 client_ts 是早上（模拟平板离线积压的旧登记）
    client.post("/api/records/sync", json={
        "records": [_rec(7, "#BBBBBB", 1, 90, uid=uid_b,
                         ts="2026-12-05T08:00:00+00:00")]
    })
    state = client.get("/api/state").get_json()
    latest = state["latest_records"]["7"]
    # 最后登记的一笔 = A（client_seq 更大），晚到的旧登记 B 不反超
    assert latest["record_uid"] == uid_a
    assert latest["actual_color"] == "#AAAAAA"
    # 但收件流水里两笔都在，record_seq 按服务器收件顺序单调递增
    rows = client.get("/api/records").get_json()["records"]
    assert [r["record_seq"] for r in rows] == [1, 2]  # 序号单调
    # 核对页同样以 A 为准
    review = get_review(client)
    item7 = next(i for i in review["items"] if i["cell_no"] == 7)
    assert item7["actual_color"] == "#AAAAAA"


def test_last_registration_wins_same_cell(client):
    """同格多笔登记：每格以 record_seq 最大的一笔的实贴色和领稿版为准。"""
    u1, u2, u3 = str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid4())
    client.post("/api/records/sync", json={"records": [
        _rec(3, "#111111", 1, 1, uid=u1),
        _rec(3, "#222222", 1, 2, uid=u2),
        _rec(3, "#333333", 2, 3, uid=u3),
    ]})
    latest = client.get("/api/state").get_json()["latest_records"]["3"]
    assert latest["actual_color"] == "#333333"
    assert latest["draft_version"] == 2
    assert latest["record_seq"] == 3


def test_batch_partial_duplicate(client):
    """一批里混合新单与重传单：新单入库，重传单幂等忽略。"""
    uid = str(uuid.uuid4())
    client.post("/api/records/sync", json={"records": [
        _rec(9, "#999999", 1, 1, uid=uid),
    ]})
    res = client.post("/api/records/sync", json={"records": [
        _rec(9, "#999999", 1, 1, uid=uid),       # 重传
        _rec(10, "#888888", 1, 2),               # 新单
    ]}).get_json()
    assert len(res["accepted"]) == 1
    assert len(res["duplicates"]) == 1
    rows = client.get("/api/records").get_json()["records"]
    assert len(rows) == 2


def test_worker_flow_then_draft_change_mixed_review(client):
    """端到端组合：格1贴错、格2改稿、格3正常，清单只含前两者且分类正确。"""
    state = client.get("/api/state").get_json()
    c1 = next(c for c in state["cells"] if c["cell_no"] == 1)
    c2 = next(c for c in state["cells"] if c["cell_no"] == 2)
    # 格 1 贴错；格 2 按 v1 稿贴；格 3 按 v1 稿贴
    client.post("/api/records/sync", json={"records": [
        _rec(1, "#0F0F0F", 1, 1),
        _rec(2, c2["color"], 1, 2),
        _rec(3, state["cells"][2]["color"], 1, 3),
    ]})
    # 发布 v2：只改格 2
    client.post("/api/draft/publish", json={
        "changes": [{"cell_no": 2, "color": "#FF00FF"}]
    })
    review = get_review(client)
    nos = {i["cell_no"]: i for i in review["items"]}
    assert set(nos) == {1, 2}          # 格 3 与当前稿一致，不入清单
    assert nos[1]["category"] == "贴错"
    assert nos[2]["category"] == "改稿"
    assert nos[2]["actual_color"] == c2["color"]
    assert nos[2]["target_color"] == "#FF00FF"




def get_review(c):
    return c.get("/api/review").get_json()

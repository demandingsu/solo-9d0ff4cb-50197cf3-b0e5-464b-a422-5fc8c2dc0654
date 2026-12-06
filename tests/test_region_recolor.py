"""连片换色（/api/draft/recolor-region）后端测试。

覆盖：
- 预览接口的四连通同色分量（种子竖条 S1 = {1,11,21,31} #E63946）；
- 整片换色发新版、版本与快照；
- 点选保留格：保留格仍为原色通路，两侧待换格照样换色（“保留格连通”）；
- 两页交错改稿：第二页在预览后发布改动，第一页发布时按最新稿复核，
  被隔断 / 已变色的原定待换格进入 skipped 并注明原因；
- 起点被另一页改色 -> 不发新版；预览范围外即使变成原色也不得越界；
- 全部保留 / 新色同原色 -> 无格可换，不发新版；
- 参数校验；
- 与施工领稿、旧登记核对的联动（旧登记仍按领稿版稿色判「改稿」，新领稿取新版）。
"""
import importlib
import os
import sys
import uuid

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "app"))

NEW_COLOR = "#7C3AED"
ORIGIN = "#E63946"
S1 = [1, 11, 21, 31]          # 种子稿左上第一条竖带，四格同为 #E63946
S2 = [2, 12, 22, 32]          # 相邻竖带 #F4A261


@pytest.fixture()
def appmod(tmp_path, monkeypatch):
    db_file = tmp_path / "region.db"
    monkeypatch.setenv("MOSAIC_DB", str(db_file))
    import app as app_module

    importlib.reload(app_module)  # 让模块级 DB_PATH 指向临时库并重新播种
    app_module.app.config["TESTING"] = True
    return app_module


@pytest.fixture()
def page_a(appmod):
    """模拟设计师 A 页面：独立 test client（独立请求连接）。"""
    return appmod.app.test_client()


@pytest.fixture()
def page_b(appmod):
    """模拟另一个设计师页面 / 标签页：第二个 client。"""
    return appmod.app.test_client()


def region_payload(start=11, preview=None, keep=None, color=NEW_COLOR,
                    origin=ORIGIN, base_version=1):
    return {
        "start_cell": start,
        "color": color,
        "origin_color": origin,
        "preview_cells": list(preview if preview is not None else S1),
        "keep_cells": list(keep or []),
        "base_version": base_version,
    }


def draft_colors(client):
    data = client.get("/api/draft").get_json()
    return {c["cell_no"]: c["color"] for c in data["cells"]}, data


def test_region_preview_endpoint(appmod, page_a):
    r = page_a.get("/api/draft/region-preview?start_cell=11")
    assert r.status_code == 200
    data = r.get_json()
    assert data["version"] == 1
    assert data["origin_color"] == ORIGIN
    assert data["preview_cells"] == S1  # 上下左右四连通，不含横向异色邻居 12/10
    r2 = page_a.get("/api/draft/region-preview?start_cell=999")
    assert r2.status_code == 400
    r3 = page_a.get("/api/draft/region-preview?start_cell=abc")
    assert r3.status_code == 400


def test_region_recolor_all_cells_publishes_version(appmod, page_a):
    r = page_a.post("/api/draft/recolor-region", json=region_payload(start=11))
    assert r.status_code == 200
    res = r.get_json()
    assert res["published"] is True
    assert res["version"] == 2
    assert res["recolored"] == S1
    assert res["skipped"] == []

    colors, draft = draft_colors(page_a)
    assert [colors[n] for n in S1] == [NEW_COLOR] * 4
    assert colors[12] == "#F4A261"          # 竖带外的邻格不受影响
    assert [v["version"] for v in draft["versions"]] == [1, 2]
    # 新稿快照逐格写入 v2，且可还原领稿版颜色
    db = _conn(appmod)
    try:
        for n in S1:
            assert appmod.color_at_version(db, n, 2) == NEW_COLOR
            assert appmod.color_at_version(db, n, 1) == ORIGIN
    finally:
        db.close()


def _conn(appmod):
    import sqlite3
    db = sqlite3.connect(appmod.DB_PATH)
    db.row_factory = sqlite3.Row
    return db


def test_region_keep_middle_cell_bridges_both_sides(page_a):
    """起点=1（竖带顶端），保留中间格 #11：
    发布复核的通路 1 -> 11(保留,仍原色) -> 21 -> 31 必须穿过保留格，
    因此 #21、#31 与起点 #1 全部换色，只有 #11 被跳过并保留原色。"""
    r = page_a.post("/api/draft/recolor-region",
                    json=region_payload(start=1, keep=[11]))
    res = r.get_json()
    assert r.status_code == 200 and res["published"] is True
    assert res["version"] == 2
    assert res["recolored"] == [1, 21, 31]
    assert len(res["skipped"]) == 1
    skip = res["skipped"][0]
    assert skip["cell_no"] == 11 and skip["reason"] == "kept"
    assert skip["current_color"] == ORIGIN

    colors, _ = draft_colors(page_a)
    assert colors[1] == NEW_COLOR
    assert colors[11] == ORIGIN              # 保留格仍是原色
    assert colors[21] == NEW_COLOR          # 保留格“下方两侧”之一
    assert colors[31] == NEW_COLOR          # 连通到的最远端也换色


def test_region_keep_cell_between_start_and_far_side(page_a):
    """起点 #11、保留 #21（位于起点与远端 #31 之间）：#31 仍须换色。"""
    r = page_a.post("/api/draft/recolor-region",
                    json=region_payload(start=11, keep=[21]))
    res = r.get_json()
    assert res["published"] is True
    assert res["recolored"] == [1, 11, 31]
    assert [s["cell_no"] for s in res["skipped"]] == [21]
    assert res["skipped"][0]["reason"] == "kept"
    colors, _ = draft_colors(page_a)
    assert colors[21] == ORIGIN and colors[31] == NEW_COLOR


def test_region_interleaved_two_pages_blocks_path(appmod, page_a, page_b):
    """两页交错改稿：A 页预览 S1（保留 #11）后尚未发布；
    B 页先把通路中的 #21 改成 #123456 发布 v2；A 再发布时按最新稿复核：
    #21 不再是原色 -> 通路在 #21 处断开，#31 不可达；
    实际只换仍与起点相连的 #1；跳过清单给出 kept/color_changed/disconnected。"""
    # B 页交错改稿：普通逐格发布，改 A 预览通路里的 #21
    rb = page_b.post("/api/draft/publish",
                     json={"changes": [{"cell_no": 21, "color": "#123456"}]})
    assert rb.status_code == 200 and rb.get_json()["version"] == 2

    # A 页用预览时的旧计划发布（base_version 仍为 1）
    ra = page_a.post("/api/draft/recolor-region",
                     json=region_payload(start=1, keep=[11], base_version=1))
    res = ra.get_json()
    assert ra.status_code == 200
    assert res["published"] is True
    assert res["version"] == 3                    # B 的 v2 之后 A 发 v3
    assert res["recolored"] == [1]                # 仅起点一侧仍连通
    by_no = {s["cell_no"]: s for s in res["skipped"]}
    assert set(by_no) == {11, 21, 31}
    assert by_no[11]["reason"] == "kept"
    assert by_no[21]["reason"] == "color_changed"
    assert by_no[21]["current_color"] == "#123456"
    assert by_no[31]["reason"] == "disconnected"

    colors, draft = draft_colors(page_a)
    assert colors[1] == NEW_COLOR
    assert colors[11] == ORIGIN                   # A 标记保留
    assert colors[21] == "#123456"                # B 的交错改动原样保留
    assert colors[31] == ORIGIN                   # 被隔断，未换
    assert [v["version"] for v in draft["versions"]] == [1, 2, 3]


def test_region_interleaved_start_changed_aborts(page_a, page_b):
    """另一页把起点本身改色 -> A 的连片发布整单作废，不产生新版。"""
    rb = page_b.post("/api/draft/publish",
                     json={"changes": [{"cell_no": 11, "color": "#FFFFFF"}]})
    assert rb.get_json()["version"] == 2

    ra = page_a.post("/api/draft/recolor-region",
                     json=region_payload(start=11))
    res = ra.get_json()
    assert ra.status_code == 200
    assert res["published"] is False
    assert res["reason"] == "start_color_changed"
    assert res["start_current_color"] == "#FFFFFF"

    colors, draft = draft_colors(page_a)
    assert colors[11] == "#FFFFFF"
    assert colors[1] == ORIGIN and colors[31] == ORIGIN
    assert [v["version"] for v in draft["versions"]] == [1, 2]  # 没有 v3


def test_region_interleaved_change_outside_preview_ignored(page_a, page_b):
    """交错改动落在预览范围外：不影响 A 的连片发布。"""
    page_b.post("/api/draft/publish",
                json={"changes": [{"cell_no": 5, "color": "#000000"}]})
    res = page_a.post("/api/draft/recolor-region",
                      json=region_payload(start=11)).get_json()
    assert res["published"] is True and res["version"] == 3
    assert res["recolored"] == S1 and res["skipped"] == []


def test_region_path_cannot_leave_preview_range(page_a, page_b):
    """B 把预览外的邻格 #12 改成与原色相同的 #E63946（制造“越界同色”诱惑）；
    A 的通路仍被限制在 preview_cells=S1 内，不得扩散到 #12。"""
    page_b.post("/api/draft/publish",
                json={"changes": [{"cell_no": 12, "color": ORIGIN}]})
    res = page_a.post("/api/draft/recolor-region",
                      json=region_payload(start=11)).get_json()
    assert res["published"] is True
    assert res["recolored"] == S1
    colors, _ = draft_colors(page_a)
    assert colors[12] == ORIGIN                    # 预览外格不被本次换色


def test_region_all_kept_no_publish(page_a):
    res = page_a.post("/api/draft/recolor-region",
                      json=region_payload(start=11, keep=S1)).get_json()
    assert res["published"] is False
    assert res["reason"] == "nothing_to_recolor"
    assert {s["cell_no"]: s["reason"] for s in res["skipped"]} == {
        n: "kept" for n in S1
    }
    _, draft = draft_colors(page_a)
    assert [v["version"] for v in draft["versions"]] == [1]


def test_region_new_color_same_as_origin_no_publish(page_a):
    res = page_a.post("/api/draft/recolor-region",
                      json=region_payload(color=ORIGIN)).get_json()
    assert res["published"] is False
    assert res["reason"] == "same_color"
    _, draft = draft_colors(page_a)
    assert [v["version"] for v in draft["versions"]] == [1]


@pytest.mark.parametrize("payload,field", [
    (region_payload(start=999), "start_cell"),
    (region_payload(start="11"), "start_cell"),
    (region_payload(preview=[2, 12]), "preview"),        # 起点 11 不在预览中
    (region_payload(color="red"), "color"),
    (region_payload(origin="#GG0000"), "origin_color"),
    (region_payload(keep=[999]), "keep"),
    (region_payload(keep=[2]), "keep"),                # 保留格不在预览 S1
    (region_payload(preview=[]), "preview"),
    (region_payload(keep="nope"), "keep"),
    (region_payload(base_version=0), "base_version"),
])
def test_region_validation(page_a, payload, field):
    r = page_a.post("/api/draft/recolor-region", json=payload)
    assert r.status_code == 400, (field, r.get_json())
    assert "error" in r.get_json()


def test_region_worker_old_registration_vs_new_draft(page_a):
    """施工员按 v1 领稿并把 #11 贴成 v1 稿色；设计师连片换色发 v2 后：
    - 施工页 /api/state 领到 v2 新色；
    - 核对页该笔旧登记仍按领稿版 v1 的稿色判定为「改稿」，目标色为新色。"""
    state = page_a.get("/api/state").get_json()
    assert state["version"] == 1
    uid = str(uuid.uuid4())
    sync = page_a.post("/api/records/sync", json={"records": [{
        "record_uid": uid,
        "cell_no": 11,
        "actual_color": ORIGIN,           # 按 v1 稿色贴
        "draft_version": 1,
        "client_seq": 1,
        "client_ts": "2026-12-06T09:00:00+00:00",
    }]})
    assert sync.status_code == 200

    pub = page_a.post("/api/draft/recolor-region",
                      json=region_payload(start=11, color="#000000")).get_json()
    assert pub["published"] is True and pub["version"] == 2

    state2 = page_a.get("/api/state").get_json()
    assert state2["version"] == 2
    c11 = next(c for c in state2["cells"] if c["cell_no"] == 11)
    assert c11["color"] == "#000000"

    review = page_a.get("/api/review").get_json()
    item = next(i for i in review["items"] if i["cell_no"] == 11)
    assert item["category"] == "改稿"
    assert item["actual_color"] == ORIGIN
    assert item["issued_version"] == 1
    assert item["issued_color"] == ORIGIN
    assert item["target_color"] == "#000000"


def test_region_kept_cell_matches_worker_record_not_listed(page_a):
    """保留格 #21 原色不变：施工员按 v1 原色登记 #21，连片发布后该格仍与当前稿一致，
    不进换砖清单（保留决策不制造无谓换砖）。"""
    page_a.post("/api/records/sync", json={"records": [{
        "record_uid": str(uuid.uuid4()),
        "cell_no": 21, "actual_color": ORIGIN, "draft_version": 1,
        "client_seq": 1, "client_ts": "2026-12-06T09:01:00+00:00",
    }]})
    res = page_a.post("/api/draft/recolor-region",
                      json=region_payload(start=11, keep=[21], color="#000000"))
    assert res.get_json()["published"] is True
    review = page_a.get("/api/review").get_json()
    assert {i["cell_no"] for i in review["items"]} == set()


def test_plan_region_recolor_pure_articulation_case():
    """直接构造最新稿颜色映射，验证纯函数对“保留关节格 + 两侧”的判定。

    使用真实 8x10 坐标：竖带 {1,11,21,31} 同色 C；预览即该集合；
    保留关节格 21（它是 11 与 31 之间的唯一四连通通道）。
    """
    import app as app_module

    c = {n: ORIGIN for n in S1}
    plan = app_module.plan_region_recolor(
        c, start=11, origin_color=ORIGIN,
        preview_set=set(S1), keep_set={21},
    )
    assert plan["abort"] is None
    assert plan["recolored"] == [1, 11, 31]
    assert {s["cell_no"]: s["reason"] for s in plan["skipped"]} == {21: "kept"}

    # 若关节格 21 被另一页改成别的色，则 31 不可达 -> disconnected
    c2 = dict(c)
    c2[21] = "#ABCDEF"
    plan2 = app_module.plan_region_recolor(
        c2, start=11, origin_color=ORIGIN,
        preview_set=set(S1), keep_set=set(),
    )
    assert plan2["recolored"] == [1, 11]
    reasons = {s["cell_no"]: s["reason"] for s in plan2["skipped"]}
    assert reasons == {21: "color_changed", 31: "disconnected"}

    # 起点变色 -> 直接 abort
    plan3 = app_module.plan_region_recolor(
        {**c, 11: "#000000"}, 11, ORIGIN, set(S1), set()
    )
    assert plan3["abort"] == "start_color_changed"

"""端到端 HTTP 实测：模拟平板与设计页的完整业务故事。"""
import json
import urllib.request

BASE = "http://127.0.0.1:8000"


def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        BASE + path, data=data, method=method,
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        return resp.status, json.loads(resp.read().decode())


def rec(uid, cell_no, color, ver, seq, ts):
    return {
        "record_uid": uid, "cell_no": cell_no, "actual_color": color,
        "draft_version": ver, "client_seq": seq, "client_ts": ts,
    }


# ---------- 1. 初始领稿 v1 ----------
st, state = call("GET", "/api/state")
assert st == 200 and state["version"] == 1
colors = {c["cell_no"]: c["color"] for c in state["cells"]}
print(f"[1] 领稿 v1，共 {len(colors)} 格；格2稿色 {colors[2]}，格6稿色 {colors[6]}")

# ---------- 2. 平板 v1 下登记：格1贴错、格2照旧稿、格3照旧稿 ----------
uid1, uid2, uid3 = "11111111-1111-4111-8111-111111111111", \
                   "22222222-2222-4222-8222-222222222222", \
                   "33333333-3333-4333-8333-333333333333"
st, r = call("POST", "/api/records/sync", {"records": [
    rec(uid1, 1, "#0F0F0F", 1, 1, "2026-12-05T09:01:00+00:00"),   # 贴错
    rec(uid2, 2, colors[2], 1, 2, "2026-12-05T09:02:00+00:00"),   # 照旧稿
    rec(uid3, 3, colors[3], 1, 3, "2026-12-05T09:03:00+00:00"),   # 照旧稿
]})
assert st == 200 and len(r["accepted"]) == 3
print("[2] v1 登记 3 笔，全部 accepted")

# ---------- 3. 设计师发布 v2：改格2、格4 ----------
st, pub = call("POST", "/api/draft/publish", {"changes": [
    {"cell_no": 2, "color": "#ABCDEF"},
    {"cell_no": 4, "color": "#123456"},
]})
assert pub["version"] == 2
print(f"[3] 发布 v2，改动格 {pub['changed_cells']}")

# ---------- 4. 平板重新领稿 v2 后登记：格4按新稿（一致）、格5贴错 ----------
st, state2 = call("GET", "/api/state")
assert state2["version"] == 2
colors2 = {c["cell_no"]: c["color"] for c in state2["cells"]}
uid4, uid5 = "44444444-4444-4444-8444-444444444444", \
             "55555555-5555-4555-8555-555555555555"
st, r = call("POST", "/api/records/sync", {"records": [
    rec(uid4, 4, colors2[4], 2, 4, "2026-12-05T10:04:00+00:00"),  # 与当前稿一致
    rec(uid5, 5, "#777777", 2, 5, "2026-12-05T10:05:00+00:00"),   # 贴错
]})
assert len(r["accepted"]) == 2
print("[4] v2 登记 2 笔（格4一致、格5贴错）")

# ---------- 5. 断网场景：格6 两笔登记，旧的一笔晚到 ----------
# 离线时先登记 seq=6（旧），再登记 seq=7（新）；联网后 seq=7 的先交、seq=6 的晚到
uid6old, uid6new = "66666666-6666-4666-8666-666666666666", \
                   "77777777-7777-4777-8777-777777777777"
st, r = call("POST", "/api/records/sync", {"records": [
    rec(uid6new, 6, "#606060", 2, 7, "2026-12-05T10:07:00+00:00"),
]})
assert len(r["accepted"]) == 1
st, r = call("POST", "/api/records/sync", {"records": [
    rec(uid6old, 6, colors[6], 2, 6, "2026-12-05T10:06:00+00:00"),  # 晚到的旧登记
]})
assert len(r["accepted"]) == 1
st, state3 = call("GET", "/api/state")
latest6 = state3["latest_records"]["6"]
assert latest6["record_uid"] == uid6new and latest6["actual_color"] == "#606060", latest6
print(f"[5] 格6旧登记晚到：最后一笔仍为新登记 {latest6['actual_color']}（client_seq=7）")

# ---------- 6. 重传幂等：uid1 原封不动再交一次 ----------
st, r = call("POST", "/api/records/sync", {"records": [
    rec(uid1, 1, "#0F0F0F", 1, 1, "2026-12-05T09:01:00+00:00"),
]})
assert len(r["accepted"]) == 0 and len(r["duplicates"]) == 1
st, rows = call("GET", "/api/records")
assert len(rows["records"]) == 7  # 仍是 7 笔，重传不入库
print("[6] 重传 uid1 -> duplicate，流水仍 7 笔，幂等 OK")

# ---------- 7. 换砖清单 ----------
st, review = call("GET", "/api/review")
by_no = {i["cell_no"]: i for i in review["items"]}
print(f"[7] 换砖清单 {review['total']} 格：{sorted(by_no)}")
for no in sorted(by_no):
    it = by_no[no]
    print(f"    格{no:>2} [{it['category']}] 实贴 {it['actual_color']} -> "
          f"目标 {it['target_color']}（领稿 v{it['issued_version']}，"
          f"领稿时稿色 {it['issued_color']}）")

# 断言业务规则
assert set(by_no) == {1, 2, 5, 6}, set(by_no)          # 3、4 与当前稿一致，不入清单
assert by_no[1]["category"] == "贴错"
assert by_no[5]["category"] == "贴错"
assert by_no[2]["category"] == "改稿"                  # 格2 实贴=v1稿色，稿已变
assert by_no[2]["actual_color"] == colors[2]
assert by_no[2]["target_color"] == "#ABCDEF"
assert by_no[6]["category"] == "贴错"
assert by_no[6]["actual_color"] == "#606060"           # 晚到旧登记未反超
print("\n全部端到端断言通过 ✔")

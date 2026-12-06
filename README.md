# 马赛克样墙核对平台

返工前核对一面马赛克样墙：哪些格子是**贴错**，哪些是**照旧稿贴的（改稿）**。
Flask + SQLite 单体应用，三页 Web 界面，施工页支持平板断网登记、联网补交。
改稿页在原有「逐格改色攒批发布」之外，新增**连片换色**：点起点、选新色，
预览上下左右四连通的同色格，可点选保留格，发布时按最新稿复核通路后整片发版。

## 业务规则与实现映射

| 需求 | 实现 |
| --- | --- |
| SQLite 保存色稿和实贴记录 | `versions` / `cells` / `cell_snapshots` / `records` 四张表，WAL 模式 |
| 设计师逐格改色 | `/designer` 「逐格改色」模式：点格选色，多格攒批后发布，生成新版本并写稿色快照（`POST /api/draft/publish`） |
| **连片换色：起点 + 新色 + 四连通同色预览** | `/designer` 「连片换色」模式：浏览器端 `floodSameColor`（与后端 `flood_same_color` 同算法）沿上下左右 BFS 出同色分量并即时着色预览；服务端 `GET /api/draft/region-preview` 可权威复算 |
| **点选其中几格保留原色，保留格仍能连通两侧** | 预览格点击切换 `keep_cells`；保留格不改色、当前色仍是原色，复核 BFS **允许路径穿过保留格**，故保留的中间格不会把两侧待换格隔断；保留格本身进跳过清单（原因 `kept`） |
| **发布按最新稿判断：路径在预览范围内、只经过仍是原色的格** | `POST /api/draft/recolor-region` 在 `BEGIN IMMEDIATE` 写事务内重读全部最新稿色，`plan_region_recolor()` 从起点 BFS，邻格必须同时满足「在 `preview_cells` 内」且「当前色 == 预览时原色」 |
| **仍与起点相连的待换格一并换色，发新版并列跳过格** | 实际换色 = 预览集合 − 保留集合 − 不可达格；成功则插入 `versions` 新版本、更新 `cells` 并逐格写 `cell_snapshots`；响应 `recolored` 与 `skipped[{cell_no,reason}]`，原因 `kept` / `color_changed` / `disconnected`，页面渲染结果表 |
| **起点变色或无格可换时不发新版** | 起点最新色 ≠ `origin_color` → `published:false, reason:"start_color_changed"`；换色集合为空（全部保留 / 通路全断 / 新色同原色）→ `reason:"nothing_to_recolor"` / `"same_color"`；两种情况都不写 `versions` |
| 两页交错改稿 | 两个设计页各自持有预览计划；后发布的一页先改稿，先预览的一页发布时由服务端按最新稿复核：被改动的通路格标 `color_changed`，其远端格标 `disconnected`，起点被改则整单作废（见 `tests/test_region_recolor.py` 的交错用例与 `tests/browser_region_demo.js` 场景二/三） |
| 施工员同平板领稿、登记实贴色 | `/worker`：打开即领当前稿；登记时锁定**领稿版**写入每条记录 |
| 断网也能登记，联网后补交，失败留待再交 | Service Worker 缓存页面外壳（缓存名 `mosaic-shell-v2`）+ `localStorage` 离线队列；`online` 事件/手动/定时三种触发补交；请求失败整批留队，UID 不变，重试幂等 |
| 旧记录晚到或重传，每格以最后登记的一笔为准 | 每格按平板**登记次序 `client_seq` 最大**的一笔取实贴色与领稿版；`record_uid` 唯一约束保证重传幂等，晚到的旧登记不会反超 |
| 仅实贴色与当前稿不同的格子进换砖清单 | `GET /api/review` 过滤 `actual_color == current_color` 的格子 |
| 写出格号、实贴色、目标色 | 清单表格三列直出，另附领稿版、领稿时稿色、登记次序/流水号 |
| 符合当时领的稿 → 改稿，否则 → 贴错 | 用 `cell_snapshots` 还原领稿版当时的稿色比对，相等标「改稿」，不等标「贴错」；连片发版同样逐格写快照，旧登记核对逻辑无需改动 |

### 连片换色的判定细节

设预览时起点原色为 `C0`，预览范围 `P` 为当时起点所在的四连通同色分量，
设计师点选的保留集为 `K ⊆ P`，新色为 `C1`。发布事务内取最新稿颜色 `cur`：

1. 若 `cur[start] ≠ C0`（预览后起点被任何一页改色）→ 整单不发版，返回 `start_color_changed`；
2. 从起点做 BFS，可进入的邻格必须 `n ∈ P` 且 `cur[n] == C0`。
   保留格 `K` 中的格子没有被本操作改色，发布前 `cur[n]` 仍是 `C0`，
   所以路径可以穿过它们——这就是「保留格仍能连通两侧」；
3. `recolored = sorted(P − K ∩ reachable)`（实际为 `P 中不在 K 且在可达集`）；
4. `P` 中其余格子全部列入 `skipped`：在 `K` 中 → `kept`；
   自身最新色已不是 `C0` → `color_changed`（交错改稿直接改到该格）；
   否则（仍是原色但被变色格挡住）→ `disconnected`；
5. `recolored` 为空 → 不发版（`nothing_to_recolor`）；`C1 == C0` → `same_color` 不发版；
6. 成功时版本号 `MAX(version)+1`，只对 `recolored` 写 `cells` 与 `cell_snapshots`。

并发安全：复核与写版在同一个 `BEGIN IMMEDIATE` 事务内，SQLite 写锁串行化，
两个设计页同时发布不会出现「按旧稿判断、覆盖新稿」的竞态。

### 关键判定：为什么用 client_seq 而不是服务器收件时间

同一条离线队列里，旧登记可能比新登记更晚送到服务器（晚到）。
若按服务器收件序号判定，晚到的旧登记会反客为主。因此“最后一笔”按平板本地
单调递增的 `client_seq` 判定，服务器收件序号 `record_seq` 仅作同次序兜底与审计流水。

## 目录结构

```
.
├── app/
│   ├── app.py                 # Flask 应用：建表、API、换砖分类、连片复核规划
│   ├── templates/             # index / designer / worker / review 四页
│   └── static/
│       ├── style.css          # 含连片预览/保留/结果表样式
│       ├── sw.js              # Service Worker：离线外壳缓存（shell-v2）
│       └── js/
│           ├── common.js
│           ├── designer.js    # 逐格模式 + 连片模式（预览/保留/发布/结果）
│           ├── worker.js
│           └── review.js
├── tests/
│   ├── test_app.py            # pytest 后端集成测试（原 11 项）
│   ├── test_region_recolor.py # 连片换色后端测试（23 个用例/参数项）
│   ├── e2e_http.py            # 纯 HTTP 端到端业务故事（真实起服务）
│   ├── browser_region_demo.js # Playwright 浏览器自测：保留连通 + 两页交错 + 领稿联动
│   └── artifacts/             # 浏览器自测截图（01~05）
├── instance/mosaic.db        # 运行期 SQLite（compose 中改为命名卷 /data）
├── Dockerfile
├── docker-compose.yml
└── requirements.txt
```

## 启动

### 方式一：Docker Compose（交付方式）

```bash
docker compose up --build
# 浏览器打开 http://localhost:8000 ，从导航进入「设计师 · 改稿」，
# 点「🧩 连片换色（四连通）」即可演示。
```

数据保存在命名卷 `mosaic-data`（容器内 `/data/mosaic.db`），重建容器不丢数据。
容器以 gunicorn 单进程 8 线程运行，写库走 `BEGIN IMMEDIATE` 串行化。

连片演示推荐路径（种子稿左上第一条竖带 `#1/#11/#21/#31` 同为 `#E63946`）：

1. 切到「连片换色」，点格 **#1** 作起点 → 预览圈出 `#1 #11 #21 #31` 四格；
2. 选新色（如黑色 `#000000`）→ 三个待换格即时显示新色；
3. 点中间格 **#11** 标记「保留原色」→ 斜纹紫框；
4. 点「发布连片换色（3 格）」→ 生成 v2：`#1/#21/#31` 换色，
   结果表列出跳过格 `#11（手动保留原色）`；保留格 `#11` 仍在原位并连通上下。

交错改稿演示：开两个浏览器标签都停在 `/designer`；A 页对另一条竖带
（如 `#2/#12/#22/#32`）预览并保留 `#12` 后先不发布；在 B 页用逐格模式把
通路格 `#22` 改色发布；回到 A 页发布 → 服务端按最新稿只换仍连通的 `#2`，
跳过清单给出 `#12 kept / #22 color_changed / #32 disconnected`。

### 方式二：本地裸跑（无 Docker 环境时）

```bash
pip install -r requirements.txt
python app/app.py          # 默认 0.0.0.0:8000，库在 instance/mosaic.db
```

## 页面与 API

- `/` 导航与流程说明
- `/designer` 设计师改稿（逐格 + 连片两种模式）
  - `GET /api/draft`；`POST /api/draft/publish`（逐格攒批）
  - `GET /api/draft/region-preview?start_cell=11`（服务端复算四连通同色分量）
  - `POST /api/draft/recolor-region`（连片发布，契约见下）
- `/worker` 施工员领稿登记（`GET /api/state`、`POST /api/records/sync`）
- `/review` 换砖清单（`GET /api/review`，支持改稿/贴错筛选）
- `GET /api/records` 全部登记流水；`GET /healthz` 健康检查

`POST /api/draft/recolor-region` 请求体：

```json
{
  "start_cell": 1,
  "color": "#000000",
  "origin_color": "#E63946",
  "preview_cells": [1, 11, 21, 31],
  "keep_cells": [11],
  "base_version": 1
}
```

成功：`{"ok":true,"published":true,"version":2,"recolored":[1,21,31],
"skipped":[{"cell_no":11,"reason":"kept","origin_color":"#E63946",
"current_color":"#E63946"}], "reachable":[1,11,21,31], ...}`。
业务中止（HTTP 200）：`{"published":false,"reason":"start_color_changed|
nothing_to_recolor|same_color", ...}`；参数非法返回 400 `{"error": ...}`。

## 自测结果（本环境实测，2026-12-06）

1. **后端测试**：`PYTHONPATH=.pylibs/lib/python3.11/site-packages \
   python3 -m pytest tests/ -q` → **34 passed**。
   - 原 `tests/test_app.py` **11 项全部仍通过**（播种、发布快照、校验、幂等重传、
     晚到旧登记不反超、同格多笔最后一笔为准、改稿/贴错分类、混合场景）。
   - 新增 `tests/test_region_recolor.py` **23 个用例/参数项全部通过**，覆盖：
     预览接口分量正确性；整片发版与快照；**保留中间关节格后两侧仍换色**
     （起点 #1 保留 #11 → 换 `[1,21,31]`，#11 留原色；起点 #11 保留 #21 → #31 仍换）；
     **两页交错**（B 先改通路格 #21 发 v2，A 旧计划发布发 v3，仅换 #1，
     跳过 `#11 kept / #21 color_changed / #31 disconnected`）；
     起点被另一页改色 → `start_color_changed` 且无 v3；交错改动在预览范围外不影响；
     预览外邻格变成同色也不得越界；全部保留 / 新色同原色不发版；10 组参数校验；
     连片发版后施工员领 v2、旧 v1 登记在核对页正确判「改稿」；保留格与旧登记一致不入清单；
     纯函数关节格构造用例。
2. **HTTP 端到端**（`tests/e2e_http.py`，对 gunicorn 真实起服务、全新库）：
   贴错/改稿/正常混合、晚到旧登记、重传幂等、换砖清单 4 格分类断言全部通过。
   另对 gunicorn 手动冒烟新接口：预览、保留发版 v3、陈旧计划遇起点变色中止均符合预期。
3. **浏览器端到端**（`tests/browser_region_demo.js`，Playwright 1.65 + 无头 Chromium 159，
   脚本自启 Flask、临时库、1440px 视口）：**35 项检查全部 PASS，无页面 console 错误**，
   四个故事与上述 UI 流程一致，并生成截图 `tests/artifacts/01..05*.png`：
   - `01-region-preview-keep.png`：起点 #1、新色黑、保留 #11（斜纹紫框）的预览态；
   - `02-region-published-keep.png`：发布 v2 后的绿色结果表与换色落墙；
   - `03-interleaved-two-pages.png`：两页交错后 v4 结果（#2 换色，三格跳过及原因）；
   - `04-start-color-changed.png`：起点变色中止警告；
   - `05-worker-latest-draft.png`：施工页领到 v5，#1 新色、保留格 #11 原色。
   复跑命令（已装 Playwright 的常规环境）：
   ```bash
   npm install playwright && npx playwright install chromium   # 任意独立目录
   NODE_PATH=<playwright的node_modules> node tests/browser_region_demo.js
   ```
   本沙箱无 root，Chromium 运行库以 `apt-get download` + `dpkg-deb -x` 根less解压到
   `/tmp/chromelibs`、文泉驿/Noto 字体装到 `/tmp/nphome/.local/share/fonts` 后运行。
4. **交付形态核对**：`docker-compose.yml` 经 PyYAML 解析通过（服务/端口/环境/命名卷正确）；
   Dockerfile 未新增任何第三方依赖（新功能仅用 Flask + 标准库），`.dockerignore` 已排除
   `tests/`、`.pylibs/`、`instance/`；Docker CMD 的等价命令
   `python -m gunicorn --bind 0.0.0.0:8000 --workers 1 --threads 8 --timeout 60 app.app:app`
   已在本环境实际启动并通过 `/healthz`、E2E 与新接口验证（本地为 gunicorn 27，
   镜像按 `requirements.txt` 安装 gunicorn 23.0.0，命令行兼容）。

> 仓库内保留 pytest 与 HTTP/浏览器脚本，可在装了 Python 依赖（浏览器脚本另需 Playwright）
> 的环境复跑。浏览器脚本与截图不进入 Docker 镜像。

## 余项与限制

- **本沙箱没有 docker CLI / 守护进程**（`command -v docker` 为空），因此未实际执行
  `docker compose up --build`；已做 Compose YAML 校验、Dockerfile/上下文核对，
  并用与 CMD 等价的 gunicorn 命令完成了真实运行验证。在有 Docker 的环境执行
  `docker compose up --build` 即可交付演示；如构建环境无外网，需先备好基础镜像与 pip 源。
- 浏览器自测用的 Playwright 装在沙箱 `/tmp/pwnode`、Chromium 与系统库在 `/tmp` 下，
  不属于仓库内容；仓库只保留 `tests/browser_region_demo.js` 与截图证据，
  复跑需按上文安装 Playwright。截图中的中文字形依赖运行环境的 CJK 字体；
  普通桌面/容器浏览器自带或可安装字体，不影响功能与 DOM 断言。
- 业务设定为**同一台平板**登记，`client_seq` 按单设备递增；多台平板同时登记时，
  同 `client_seq` 冲突由服务器 `record_seq` 兜底，多设备严格因果排序需另加设备 ID。
- 连片预览范围由浏览器按当前 `/api/draft` 稿计算并随请求上报；服务端不强制该集合
  等于某历史版本的分量（只把它作为路径边界），所有关键判定（起点原色、通路原色、
  可达性、发版）均在发布事务内按最新稿重做，因此交错改稿安全。
- 补交按整批提交：若服务端判定整批非法（400，属客户端数据错误）会整批留队重试；
  网络类失败（断网/5xx）同样留队，不会丢单。
- 色号统一为 `#RRGGBB`；未做账号权限，三端靠入口区分角色（演示用途）。

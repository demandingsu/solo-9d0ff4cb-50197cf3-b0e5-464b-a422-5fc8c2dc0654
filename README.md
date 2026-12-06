# 马赛克样墙核对平台

返工前核对一面马赛克样墙：哪些格子是**贴错**，哪些是**照旧稿贴的（改稿）**。
Flask + SQLite 单体应用，三页 Web 界面，施工页支持平板断网登记、联网补交。

## 业务规则与实现映射

| 需求 | 实现 |
| --- | --- |
| SQLite 保存色稿和实贴记录 | `versions` / `cells` / `cell_snapshots` / `records` 四张表，WAL 模式 |
| 设计师逐格改色 | `/designer`：点格选色，多格攒批后发布，生成新版本并写稿色快照 |
| 施工员同平板领稿、登记实贴色 | `/worker`：打开即领当前稿；登记时锁定**领稿版**写入每条记录 |
| 断网也能登记，联网后补交，失败留待再交 | Service Worker 缓存页面外壳 + `localStorage` 离线队列；`online` 事件/手动/定时三种触发补交；请求失败整批留队，UID 不变，重试幂等 |
| 旧记录晚到或重传，每格以最后登记的一笔为准 | 每格按平板**登记次序 `client_seq` 最大**的一笔取实贴色与领稿版；`record_uid` 唯一约束保证重传幂等，晚到的旧登记不会反超 |
| 仅实贴色与当前稿不同的格子进换砖清单 | `GET /api/review` 过滤 `actual_color == current_color` 的格子 |
| 写出格号、实贴色、目标色 | 清单表格三列直出，另附领稿版、领稿时稿色、登记次序/流水号 |
| 符合当时领的稿 → 改稿，否则 → 贴错 | 用 `cell_snapshots` 还原领稿版当时的稿色比对，相等标「改稿」，不等标「贴错」 |

### 关键判定：为什么用 client_seq 而不是服务器收件时间

同一条离线队列里，旧登记可能比新登记更晚送到服务器（晚到）。
若按服务器收件序号判定，晚到的旧登记会反客为主。因此“最后一笔”按平板本地
单调递增的 `client_seq` 判定，服务器收件序号 `record_seq` 仅作同次序兜底与审计流水。

## 目录结构

```
.
├── app/
│   ├── app.py                 # Flask 应用：建表、API、换砖分类
│   ├── templates/             # index / designer / worker / review 四页
│   └── static/
│       ├── style.css
│       ├── sw.js              # Service Worker：离线外壳缓存
│       └── js/                # common / designer / worker / review
├── tests/
│   ├── test_app.py            # pytest 后端集成测试（11 项）
│   └── e2e_http.py            # 纯 HTTP 端到端业务故事
├── instance/mosaic.db         # 运行期 SQLite（compose 中改为命名卷 /data）
├── Dockerfile
├── docker-compose.yml
└── requirements.txt
```

## 启动

### 方式一：Docker Compose（交付方式）

```bash
docker compose up --build
# 浏览器打开 http://localhost:8000
```

数据保存在命名卷 `mosaic-data`（容器内 `/data/mosaic.db`），重建容器不丢数据。
容器以 gunicorn 单进程 8 线程运行，写库走 `BEGIN IMMEDIATE` 串行化。

### 方式二：本地裸跑（无 Docker 环境时）

```bash
pip install -r requirements.txt
python app/app.py          # 默认 0.0.0.0:8000，库在 instance/mosaic.db
```

## 页面与 API

- `/` 导航与流程说明
- `/designer` 设计师改稿（`GET /api/draft`、`POST /api/draft/publish`）
- `/worker` 施工员领稿登记（`GET /api/state`、`POST /api/records/sync`）
- `/review` 换砖清单（`GET /api/review`，支持改稿/贴错筛选）
- `GET /api/records` 全部登记流水；`GET /healthz` 健康检查

## 自测结果（本环境实测）

1. **后端单元/集成测试**：`pytest tests/test_app.py` → **11 passed**。
   覆盖播种、发布版本与快照、参数校验、幂等重传、旧记录晚到不反超、
   同格多笔最后一笔为准、改稿/贴错分类、一致格不入清单。
2. **HTTP 端到端**（`tests/e2e_http.py`，真实起服务）：贴错/改稿/正常混合场景、
   晚到旧登记、重传幂等、换砖清单 4 格分类全部断言通过。
3. **浏览器端到端**（Playwright + 无头 Chromium，共 35 项检查全过）：
   - 断网登记 2 笔 → 本机队列持久化、离线刷新不丢、SW 接管 → 联网自动补交、流水转「已同步」；
   - 在线但请求失败 → 记录留队显示「待补交」→ 恢复后再交成功；
   - 旧登记晚到不反超、重传 duplicate 不重复入库；
   - 设计页 UI 发布 v2 → 按 v1 领稿的登记在核对页正确标「改稿」，筛选器生效；
   - 三页 80 格渲染正常。

> 浏览器测试脚本未纳入仓库（依赖 Playwright 运行环境）；仓库内保留 pytest 与 HTTP 端到端，
> 可在任意装了 Python 依赖的环境复跑。

## 余项与限制

- 业务设定为**同一台平板**登记，`client_seq` 按单设备递增；多台平板同时登记时，
  同 `client_seq` 冲突由服务器 `record_seq` 兜底，多设备严格因果排序需另加设备 ID。
- 补交按整批提交：若服务端判定整批非法（400，属客户端数据错误）会整批留队重试；
  网络类失败（断网/5xx）同样留队，不会丢单。
- 色号统一为 `#RRGGBB`；未做账号权限，三端靠入口区分角色（演示用途）。
- 本沙箱无 Docker 守护进程，compose 文件已做 YAML 校验、gunicorn 启动命令已在本地等价验证，
  但未实际执行 `docker compose up`。

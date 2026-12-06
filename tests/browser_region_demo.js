/*
 * 连片换色 · 浏览器端到端自测（Playwright + 无头 Chromium）。
 *
 * 自举：脚本用临时 SQLite 库启动 app/app.py（与 Docker 同一 Flask 应用），
 * 然后在真实 /designer 页面上跑四条故事：
 *   1. 保留格连通：起点 #1、新色黑、保留中间格 #11 -> 发布 v2，
 *      #1/#21/#31 换色，#11 保留原色（通路穿过保留格连通两侧）；
 *   2. 两页交错改稿：A 页对 S2（#2,#12,#22,#32）预览并保留 #12，
 *      B 页（第二个设计页）用逐格流程把通路格 #22 改成 #123456 发 v3，
 *      A 再发布 -> v4 只换 #2，跳过 #12(kept)/#22(color_changed)/#32(disconnected)；
 *   3. 起点变色：A 对底部条带 #41 预览，B 把起点 #41 改色发 v5，
 *      A 发布被拒（published=false, start_color_changed），不产生 v6；
 *   4. 施工联动：API 模拟施工员按 v1 登记 #11（实贴 #E63946），
 *      /api/review 判「改稿」，目标色为场景一的新色 #000000；/worker 领稿显示最新版。
 *
 * 运行（本沙箱）：
 *   LD_LIBRARY_PATH=/tmp/chromelibs/usr/lib/x86_64-linux-gnu:/tmp/chromelibs/lib/x86_64-linux-gnu \
 *   HOME=/tmp/nphome NODE_PATH=/tmp/pwnode/node_modules \
 *   node tests/browser_region_demo.js
 * 常规环境：在能 `npm i playwright && npx playwright install chromium` 的环境，
 *   直接 `node tests/browser_region_demo.js`（脚本会自动启动本机 8123 端口服务）。
 */
const { chromium } = require("playwright");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "..");
const PORT = process.env.DEMO_PORT || "8123";
const BASE = `http://127.0.0.1:${PORT}`;
const DB = process.env.MOSAIC_DB || `/tmp/browser-region-${Date.now()}.db`;
const SHOT_DIR = process.env.SHOT_DIR || path.join(__dirname, "artifacts");
fs.mkdirSync(SHOT_DIR, { recursive: true });

// 沙箱内依赖装在仓库旁的 .pylibs；常规环境已 pip install flask 时该目录不存在，自动跳过。
const BUNDLED_PYLIBS = path.join(REPO_ROOT, ".pylibs", "lib", "python3.11", "site-packages");
const PYTHONPATH = [fs.existsSync(BUNDLED_PYLIBS) ? BUNDLED_PYLIBS : null, process.env.PYTHONPATH]
  .filter(Boolean)
  .join(":");

let failures = 0;
function check(name, cond, extra) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? `  :: ${extra}` : ""}`);
  if (!cond) failures += 1;
}

async function waitHealthy(timeoutMs = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return true;
    } catch (_) {
      /* 服务尚未起来 */
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error("server healthz timeout");
}

async function api(path, options) {
  const r = await fetch(`${BASE}${path}`, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  return { status: r.status, json: await r.json() };
}

async function tileBg(page, no) {
  return page.$eval(`.tile[data-cell-no="${no}"]`, (el) =>
    getComputedStyle(el).backgroundColor
  );
}

async function waitToast(page, fragment) {
  await page.waitForFunction(
    (frag) => {
      const t = document.querySelector(".toast");
      return t && t.textContent.includes(frag);
    },
    fragment,
    { timeout: 8000 }
  );
}

async function main() {
  const server = spawn("python3", [path.join(REPO_ROOT, "app", "app.py")], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PYTHONPATH,
      MOSAIC_DB: DB,
      PORT,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (d) => process.stdout.write(`[server] ${d}`));
  server.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));

  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-gpu"],
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  const pageA = await context.newPage();
  const pageB = await context.newPage();
  pageA.on("console", (m) => {
    if (m.type() === "error") console.log("[pageA console.error]", m.text());
  });
  pageB.on("console", (m) => {
    if (m.type() === "error") console.log("[pageB console.error]", m.text());
  });

  try {
    await waitHealthy();
    console.log(`\n== 浏览器自测开始，服务 ${BASE}，库 ${DB} ==\n`);

    // ---------------- 场景一：保留格连通 ----------------
    await pageA.goto(`${BASE}/designer`, { waitUntil: "networkidle" });
    await pageA.click("#modeRegionBtn");
    await pageA.waitForSelector("#regionPanel:not([hidden])");
    check("切换到连片换色面板", await pageA.isVisible("#regionPanel"));

    await pageA.click('.tile[data-cell-no="1"]');
    await pageA.waitForFunction(
      () => document.querySelectorAll("#regionPreviewInfo .rp-chip").length === 4,
      null,
      { timeout: 8000 }
    );
    const info1 = await pageA.locator("#regionStartInfo").innerText();
    check("起点 #1 预览到 S1 四格", info1.includes("#1") && info1.includes("4"), info1.replace(/\s+/g, " "));

    await pageA.fill("#regionPicker", "#000000");
    await pageA.waitForFunction(
      () => {
        const t = document.querySelector('.tile[data-cell-no="21"]');
        return t && getComputedStyle(t).backgroundColor === "rgb(0, 0, 0)";
      },
      null,
      { timeout: 5000 }
    );
    check("选新色后预览待换格显示新色（#21 变黑）", (await tileBg(pageA, 21)) === "rgb(0, 0, 0)");

    // 点中间格 #11 标记保留
    await pageA.click('.tile[data-cell-no="11"]');
    await pageA.waitForFunction(
      () => document.querySelectorAll("#regionKeepList .keep-chip").length === 1
    );
    check("点预览格 #11 后出现保留芯片", (await pageA.locator("#regionKeepList").innerText()).includes("#11"));
    check("保留格 #11 仍为原色 rgb(230,57,70)", (await tileBg(pageA, 11)) === "rgb(230, 57, 70)");
    check("保留格带 rp-keep 样式", await pageA.$eval('.tile[data-cell-no="11"]', (el) => el.classList.contains("rp-keep")));
    check("远端 #31 仍为待换预览（新色黑）", (await tileBg(pageA, 31)) === "rgb(0, 0, 0)");
    await pageA.screenshot({ path: `${SHOT_DIR}/01-region-preview-keep.png`, fullPage: true });

    const pubLabel1 = await pageA.locator("#regionPublish").innerText();
    check("发布按钮显示 3 格", pubLabel1.includes("3 格"), pubLabel1);
    await pageA.click("#regionPublish");
    await pageA.waitForSelector("#regionResult.ok", { timeout: 10000 });
    const res1 = await pageA.locator("#regionResult").innerText();
    check("场景一发布 v2 且换 3 格", res1.includes("已发布 v2") && res1.includes("实际换色 3 格"), res1.replace(/\s+/g, " ").slice(0, 160));
    check("结果列出跳过格 #11 / 手动保留", res1.includes("#11") && res1.includes("手动保留原色"));
    await pageA.screenshot({ path: `${SHOT_DIR}/02-region-published-keep.png`, fullPage: true });

    let draft = (await api("/api/draft")).json;
    const cm = Object.fromEntries(draft.cells.map((c) => [c.cell_no, c.color]));
    check("落库：#1/#21/#31=#000000", [1, 21, 31].every((n) => cm[n] === "#000000"), JSON.stringify({ 1: cm[1], 11: cm[11], 21: cm[21], 31: cm[31] }));
    check("落库：保留格 #11 仍是 #E63946", cm[11] === "#E63946");
    check("版本数为 2", draft.versions.length === 2);

    // ---------------- 场景二：两页交错改稿 ----------------
    await pageB.goto(`${BASE}/designer`, { waitUntil: "networkidle" });
    await pageA.click('.tile[data-cell-no="2"]'); // A 对 S2 开新预览（会话已在发布后清空）
    await pageA.waitForFunction(
      () => document.querySelectorAll("#regionPreviewInfo .rp-chip").length === 4,
      null,
      { timeout: 8000 }
    );
    await pageA.fill("#regionPicker", "#0E7490");
    await pageA.click('.tile[data-cell-no="12"]'); // 保留中间格 #12
    await pageA.waitForFunction(
      () => document.querySelectorAll("#regionKeepList .keep-chip").length === 1
    );

    // B 页用逐格流程交错改通路格 #22 并发版
    await pageB.click("#modeCellBtn");
    await pageB.click('.tile[data-cell-no="22"]');
    await pageB.waitForSelector("#editPanel:not([hidden])");
    await pageB.fill("#colorPicker", "#123456");
    await pageB.click("#applyColor");
    await pageB.click("#publishBtn");
    await waitToast(pageB, "已发布 v3");
    await pageB.waitForFunction(() => {
      const el = document.getElementById("curVersion");
      return el && el.textContent === "v3";
    });
    check("B 页交错发布 v3（改 #22）", true);

    // A 页按旧预览发布 -> 服务端按最新稿复核
    await pageA.click("#regionPublish");
    await pageA.waitForSelector("#regionResult.ok", { timeout: 10000 });
    const res2 = await pageA.locator("#regionResult").innerText();
    check("交错后 A 发布为 v4", res2.includes("已发布 v4"), res2.replace(/\s+/g, " ").slice(0, 200));
    check("A 实际只换仍连通的 #2（1 格）", res2.includes("实际换色 1 格") && res2.includes("#2"));
    check("跳过 #12 手动保留", res2.includes("#12") && res2.includes("手动保留原色"));
    check("跳过 #22 最新稿已变色", res2.includes("#22") && res2.includes("最新稿中该格已变色"));
    check("跳过 #32 通路隔断", res2.includes("#32") && res2.includes("原色通路被改动隔断"));
    await pageA.screenshot({ path: `${SHOT_DIR}/03-interleaved-two-pages.png`, fullPage: true });

    draft = (await api("/api/draft")).json;
    const cm2 = Object.fromEntries(draft.cells.map((c) => [c.cell_no, c.color]));
    check("交错落库：#2=#0E7490", cm2[2] === "#0E7490", cm2[2]);
    check("交错落库：保留 #12=#F4A261", cm2[12] === "#F4A261", cm2[12]);
    check("交错落库：B 的 #22=#123456 保留", cm2[22] === "#123456", cm2[22]);
    check("交错落库：隔断 #32=#F4A261 未换", cm2[32] === "#F4A261", cm2[32]);
    check("版本数为 4", draft.versions.length === 4, `versions=${draft.versions.length}`);

    // ---------------- 场景三：起点变色 -> 不发新版 ----------------
    await pageA.click('.tile[data-cell-no="41"]'); // 底部条带 {41,51,61,71} #457B9D
    await pageA.waitForFunction(
      () => document.querySelectorAll("#regionPreviewInfo .rp-chip").length === 4,
      null,
      { timeout: 8000 }
    );
    await pageA.fill("#regionPicker", "#FF6B35");

    // B 页把起点 #41 改掉并发 v5
    await pageB.click('.tile[data-cell-no="41"]');
    await pageB.waitForSelector("#editPanel:not([hidden])");
    await pageB.fill("#colorPicker", "#FFFFFF");
    await pageB.click("#applyColor");
    await pageB.click("#publishBtn");
    await waitToast(pageB, "已发布 v5");
    await pageB.waitForFunction(() => document.getElementById("curVersion").textContent === "v5");

    await pageA.click("#regionPublish");
    await pageA.waitForSelector("#regionResult.warn", { timeout: 10000 });
    const res3 = await pageA.locator("#regionResult").innerText();
    check("起点变色时 A 收到未发布警告", res3.includes("未发布新版") && res3.includes("起点"), res3.replace(/\s+/g, " ").slice(0, 200));
    check("警告中带出起点最新色 #FFFFFF", res3.includes("#FFFFFF"));
    await pageA.screenshot({ path: `${SHOT_DIR}/04-start-color-changed.png`, fullPage: true });

    draft = (await api("/api/draft")).json;
    const cm3 = Object.fromEntries(draft.cells.map((c) => [c.cell_no, c.color]));
    check("起点变色中止后版本仍为 5（无 v6）", draft.versions.length === 5, `versions=${draft.versions.length}`);
    check("#41 为 B 改的 #FFFFFF", cm3[41] === "#FFFFFF");
    check("底部条带其余格 #51/#61/#71 未被 A 换色", [51, 61, 71].every((n) => cm3[n] === "#457B9D"));

    // ---------------- 场景四：施工领稿 + 旧登记核对 ----------------
    // 场景一里 #1 已由 #E63946 换为 #000000，而 #11 是被保留的格（仍 #E63946）。
    const uid1 = "aaaaaaaa-1111-4111-8111-111111111111";
    const uid11 = "bbbbbbbb-2222-4222-8222-222222222222";
    const sync = await api("/api/records/sync", {
      method: "POST",
      body: JSON.stringify({
        records: [
          {
            record_uid: uid1, cell_no: 1, actual_color: "#E63946",
            draft_version: 1, client_seq: 1, client_ts: "2026-12-06T09:00:00+00:00",
          },
          {
            record_uid: uid11, cell_no: 11, actual_color: "#E63946",
            draft_version: 1, client_seq: 2, client_ts: "2026-12-06T09:01:00+00:00",
          },
        ],
      }),
    });
    check("施工员 v1 登记 #1/#11 被接受", sync.status === 200 && sync.json.accepted.length === 2);

    const review = (await api("/api/review")).json;
    const item1 = review.items.find((i) => i.cell_no === 1);
    check("核对页 #1 分类为「改稿」（旧登记按领稿 v1 颜色核对）",
      item1 && item1.category === "改稿" && item1.issued_color === "#E63946" &&
      item1.target_color === "#000000" && item1.issued_version === 1,
      JSON.stringify(item1));
    check("保留格 #11 稿色未变且旧登记一致 -> 不进换砖清单",
      !review.items.some((i) => i.cell_no === 11),
      `items=${review.items.map((i) => i.cell_no).join(",")}`);

    const pageC = await context.newPage();
    await pageC.goto(`${BASE}/worker`, { waitUntil: "networkidle" });
    await pageC.waitForFunction(() => document.getElementById("draftVersion").textContent !== "未领稿");
    const workerVer = await pageC.locator("#draftVersion").innerText();
    check("施工页打开即领到最新稿 v5", workerVer.trim() === "v5", workerVer);
    check("施工页墙面 #1 为当前稿新色（黑）", (await tileBg(pageC, 1)) === "rgb(0, 0, 0)");
    check("施工页墙面保留格 #11 仍为原色（红）", (await tileBg(pageC, 11)) === "rgb(230, 57, 70)");
    await pageC.screenshot({ path: `${SHOT_DIR}/05-worker-latest-draft.png`, fullPage: true });

    console.log(`\n截图目录：${SHOT_DIR}`);
  } catch (e) {
    failures += 1;
    console.error("浏览器脚本异常：", e);
    await pageA.screenshot({ path: `${SHOT_DIR}/error.png`, fullPage: true }).catch(() => {});
  } finally {
    await browser.close();
    server.kill("SIGTERM");
    setTimeout(() => process.exit(failures === 0 ? 0 : 1), 300);
  }
  if (failures === 0) console.log("BROWSER_ALL_PASS");
  else console.log(`BROWSER_FAILURES=${failures}`);
}

main();

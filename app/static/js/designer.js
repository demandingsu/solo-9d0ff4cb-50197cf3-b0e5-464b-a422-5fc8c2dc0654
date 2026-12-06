// 设计师改稿页
// 两种方式：
//   1) 逐格改色（原有）：点格 -> 选色 -> 应用到该格 -> 攒批 -> POST /api/draft/publish
//   2) 连片换色（新增）：点起点 -> 选新色 -> 四连通同色预览 -> 点选保留格
//      -> POST /api/draft/recolor-region；服务端按最新稿复核路径后发新版，
//      返回实际换色格与被跳过的原定待换格。
(function () {
  const { api, toast, renderWall, shadeText } = window.Mosaic;

  const GRID_ROWS = 8;
  const GRID_COLS = 10;
  const DEFAULT_REGION_COLOR = "#7C3AED";

  let baseCells = [];          // 服务器当前稿（最近一次 /api/draft）
  let colorByNo = new Map();   // cell_no -> 大写稿色
  let currentVersion = 1;
  let working = new Map();     // 逐格模式未发布改动：cell_no -> 新色
  let selected = null;         // 逐格模式当前选中格

  let mode = "cell";           // 'cell' | 'region'
  let region = null;           // 连片会话
  let regionBusy = false;

  const wallEl = document.getElementById("wall");
  const editPanel = document.getElementById("editPanel");
  const picker = document.getElementById("colorPicker");
  const regionPanel = document.getElementById("regionPanel");
  const regionPicker = document.getElementById("regionPicker");
  const regionResult = document.getElementById("regionResult");
  const wallLegend = document.getElementById("wallLegend");

  const REASON_TEXT = {
    kept: "手动保留原色",
    color_changed: "最新稿中该格已变色",
    disconnected: "原色通路被改动隔断",
    start_color_changed: "起点在最新稿中已变色",
    nothing_to_recolor: "没有仍与起点相连的待换格",
    same_color: "新色与原色相同",
  };

  const CELL_LEGEND =
    "逐格模式：点格子选中，在上方面板选色并「应用到该格」；格角 ✏️ 表示已加入待发布改动，可在下方表格撤销。";
  const REGION_LEGEND =
    "连片模式：琥珀框「起」= 起点；蓝框 = 本次将换为新色的预览格；紫框斜纹「保」= 点选保留原色的格" +
    "（保留格不改色，仍可连通两侧）。再点预览中的格子可切换保留。";

  // ------------------------------ 网格几何 ------------------------------ //
  function neighbors4(no) {
    const row = (no - 1) / GRID_COLS | 0;
    const col = (no - 1) % GRID_COLS;
    const out = [];
    if (row > 0) out.push(no - GRID_COLS);
    if (row + 1 < GRID_ROWS) out.push(no + GRID_COLS);
    if (col > 0) out.push(no - 1);
    if (col + 1 < GRID_COLS) out.push(no + 1);
    return out;
  }

  // 与后端 flood_same_color 同一算法：四连通 + 同色，含起点。
  function floodSameColor(start, color) {
    const seen = new Set([start]);
    const queue = [start];
    while (queue.length) {
      const cur = queue.shift();
      for (const nb of neighbors4(cur)) {
        if (!seen.has(nb) && (colorByNo.get(nb) || "").toUpperCase() === color) {
          seen.add(nb);
          queue.push(nb);
        }
      }
    }
    return [...seen].sort((a, b) => a - b);
  }

  // ------------------------------- 加载稿 ------------------------------- //
  async function load(options = {}) {
    const data = await api("/api/draft");
    baseCells = data.cells;
    colorByNo = new Map(
      baseCells.map((c) => [c.cell_no, String(c.color).toUpperCase()])
    );
    currentVersion = data.versions[data.versions.length - 1].version;
    if (options.clearWorking !== false) working.clear();
    document.getElementById("curVersion").textContent = "v" + currentVersion;
    document.getElementById("versionMeta").textContent =
      "共 " + data.versions.length + " 版 · 最近发布 " +
      data.versions[data.versions.length - 1].created_at;
    draw();
  }

  function currentColorOf(cellNo) {
    return working.has(cellNo) ? working.get(cellNo) : colorByNo.get(cellNo);
  }

  // -------------------------------- 绘制 -------------------------------- //
  function draw() {
    renderWall(wallEl, baseCells, {
      extra: (c) => {
        const tags = [];
        if (mode === "cell" && working.has(c.cell_no)) {
          tags.push('<span class="mark">✏️</span>');
        }
        if (mode === "region" && region) {
          if (c.cell_no === region.start) {
            tags.push('<span class="rp-tag rp-tag-start">起</span>');
          }
          if (region.keep.has(c.cell_no)) {
            tags.push('<span class="rp-tag rp-tag-keep">保</span>');
          } else if (region.preview.includes(c.cell_no)) {
            tags.push('<span class="rp-tag rp-tag-target">换</span>');
          }
        }
        return tags.join("");
      },
      onClick: (c, tile) => onTileClick(c.cell_no, tile),
    });

    // 逐格模式：还原工作区颜色
    if (mode === "cell") {
      for (const [no, color] of working) {
        const tile = wallEl.querySelector(`[data-cell-no="${no}"]`);
        if (tile) paintTileColor(tile, color);
      }
    }

    // 连片模式：预览着色与状态框
    if (mode === "region" && region) paintRegionTiles();

    wallLegend.textContent = mode === "region" ? REGION_LEGEND : CELL_LEGEND;
    renderChangeTable();
    updateRegionPanel();
  }

  function paintTileColor(tile, color) {
    tile.style.background = color;
    tile.style.color = shadeText(color);
    const hex = tile.querySelector(".hex");
    if (hex) hex.textContent = color;
  }

  function paintRegionTiles() {
    const newColor = region.newColor;
    for (const no of region.preview) {
      const tile = wallEl.querySelector(`[data-cell-no="${no}"]`);
      if (!tile) continue;
      tile.classList.add("rp-preview");
      if (no === region.start) tile.classList.add("rp-start");
      if (region.keep.has(no)) {
        tile.classList.add("rp-keep");
        if (!tile.querySelector(".rp-veil")) {
          const veil = document.createElement("i");
          veil.className = "rp-veil";
          tile.appendChild(veil);
        }
      } else {
        // 待换格：直接预览新色
        tile.classList.add("rp-target");
        paintTileColor(tile, newColor);
      }
    }
  }

  function renderChangeTable() {
    const tbody = document.querySelector("#changeTable tbody");
    tbody.innerHTML = "";
    const entries = [...working.entries()].sort((a, b) => a[0] - b[0]);
    document.getElementById("changeCount").textContent = entries.length;
    for (const [no, color] of entries) {
      const orig = colorByNo.get(no);
      const tr = document.createElement("tr");
      tr.innerHTML =
        `<td>#${no}</td>` +
        `<td><span class="swatch" style="background:${orig}"></span>${orig}</td>` +
        `<td><span class="swatch" style="background:${color}"></span>${color}</td>` +
        `<td><button class="secondary" data-no="${no}" type="button">撤销</button></td>`;
      tr.querySelector("button").addEventListener("click", () => {
        working.delete(no);
        draw();
      });
      tbody.appendChild(tr);
    }
  }

  // ----------------------------- 模式切换 ------------------------------ //
  function setMode(next) {
    mode = next;
    document.querySelectorAll(".mode-tab").forEach((btn) => {
      const active = btn.dataset.mode === next;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    editPanel.hidden = next !== "cell";
    regionPanel.hidden = next !== "region";
    if (next !== "cell") {
      selected = null;
      editPanel.hidden = true;
    }
    if (next === "region" && !region) {
      regionPicker.value = regionPicker.value || DEFAULT_REGION_COLOR;
      document.getElementById("regionHex").textContent =
        regionPicker.value.toUpperCase();
    }
    draw();
  }

  document.getElementById("modeCellBtn").addEventListener("click", () =>
    setMode("cell")
  );
  document.getElementById("modeRegionBtn").addEventListener("click", () =>
    setMode("region")
  );

  // --------------------------- 逐格模式交互 ----------------------------- //
  picker.addEventListener("input", () => {
    document.getElementById("editHex").textContent = picker.value.toUpperCase();
  });

  document.getElementById("applyColor").addEventListener("click", () => {
    if (selected == null) return;
    const color = picker.value.toUpperCase();
    const orig = colorByNo.get(selected);
    if (color === orig) working.delete(selected);
    else working.set(selected, color);
    draw();
    toast(`格 #${selected} 已改为 ${color}，发布后生效`);
  });

  document.getElementById("resetBtn").addEventListener("click", () => {
    working.clear();
    selected = null;
    editPanel.hidden = true;
    draw();
    toast("已放弃全部逐格未发布改动");
  });

  document.getElementById("publishBtn").addEventListener("click", async () => {
    if (working.size === 0) return toast("没有待发布的逐格改动");
    const changes = [...working.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([cell_no, color]) => ({ cell_no, color }));
    const btn = document.getElementById("publishBtn");
    btn.disabled = true;
    try {
      const res = await api("/api/draft/publish", {
        method: "POST",
        body: JSON.stringify({ changes }),
      });
      toast(`已发布 v${res.version}，改动 ${res.changed_cells.length} 格`);
      await load();
      editPanel.hidden = true;
    } catch (e) {
      toast("发布失败：" + e.message);
    } finally {
      btn.disabled = false;
    }
  });

  // --------------------------- 连片模式交互 ----------------------------- //
  function onTileClick(no, tile) {
    if (mode === "cell") {
      selected = no;
      document.querySelectorAll(".tile.selected").forEach((t) =>
        t.classList.remove("selected")
      );
      tile.classList.add("selected");
      editPanel.hidden = false;
      document.getElementById("editCellNo").textContent = "#" + no;
      picker.value = currentColorOf(no);
      document.getElementById("editHex").textContent = picker.value.toUpperCase();
      return;
    }
    // region 模式
    if (!region || !region.preview.includes(no)) {
      startRegion(no);
    } else {
      toggleKeep(no);
    }
  }

  function startRegion(no) {
    const origin = colorByNo.get(no);
    if (!origin) return toast("稿色未加载完成，请稍候");
    const newColor = (regionPicker.value || DEFAULT_REGION_COLOR).toUpperCase();
    const preview = floodSameColor(no, origin);
    region = { start: no, origin, newColor, preview, keep: new Set() };
    regionPicker.value = newColor;
    document.getElementById("regionHex").textContent = newColor;
    regionResult.innerHTML = "";
    regionResult.className = "region-result";
    draw();
    toast(
      `起点 #${no}：预览到 ${preview.length} 格同色 ${origin}；点预览格可标记保留`,
      3400
    );
  }

  function toggleKeep(no) {
    if (!region) return;
    if (region.keep.has(no)) region.keep.delete(no);
    else region.keep.add(no);
    draw();
  }

  function onRegionColorInput() {
    const v = regionPicker.value.toUpperCase();
    document.getElementById("regionHex").textContent = v;
    if (region) {
      region.newColor = v;
      draw();
    }
  }
  regionPicker.addEventListener("input", onRegionColorInput);
  regionPicker.addEventListener("change", onRegionColorInput);

  document.getElementById("regionClear").addEventListener("click", () => {
    region = null;
    regionResult.innerHTML = "";
    regionResult.className = "region-result";
    draw();
    toast("已清空连片预览，请重新点选起点");
  });

  function updateRegionPanel() {
    const info = document.getElementById("regionStartInfo");
    const previewInfo = document.getElementById("regionPreviewInfo");
    const keepList = document.getElementById("regionKeepList");
    const btn = document.getElementById("regionPublish");

    if (!region) {
      info.textContent = "第一步：点击墙面上任意一格作为起点";
      previewInfo.innerHTML = "";
      keepList.innerHTML =
        '<span class="muted">尚未选择起点；预览出现后，可点其中格子标记「保留原色」。</span>';
      btn.disabled = true;
      btn.textContent = "发布连片换色";
      return;
    }

    const targets = region.preview.filter((n) => !region.keep.has(n));
    info.innerHTML =
      `起点 <b>#${region.start}</b> · 原色 ` +
      `<span class="swatch" style="background:${region.origin}"></span>${region.origin}` +
      ` · 预览范围 <b>${region.preview.length}</b> 格（上下左右四连通）` +
      ` · 待换 <b>${targets.length}</b> · 保留 <b>${region.keep.size}</b>`;

    previewInfo.innerHTML = "";
    const chips = document.createElement("span");
    chips.className = "rp-chip-row";
    for (const no of region.preview) {
      const chip = document.createElement("span");
      chip.className = "rp-chip" + (region.keep.has(no) ? " is-keep" : "");
      chip.innerHTML =
        `<span class="swatch" style="background:${region.keep.has(no) ? region.origin : region.newColor}"></span>` +
        `#${no}${region.keep.has(no) ? "·保" : ""}`;
      chip.title = region.keep.has(no)
        ? "该格标记保留原色，点击墙面格子可取消"
        : "该格将换为新色，点击墙面格子可改为保留";
      chips.appendChild(chip);
    }
    previewInfo.appendChild(chips);

    keepList.innerHTML = "";
    if (region.keep.size === 0) {
      keepList.innerHTML =
        '<span class="muted">未点选保留格：预览范围内的格子都将参与换色。</span>';
    } else {
      for (const no of [...region.keep].sort((a, b) => a - b)) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "keep-chip";
        b.innerHTML =
          `<span class="swatch" style="background:${region.origin}"></span>` +
          `保留 #${no} <span class="keep-x">✕</span>`;
        b.addEventListener("click", () => toggleKeep(no));
        keepList.appendChild(b);
      }
    }

    btn.disabled = regionBusy || targets.length === 0;
    btn.textContent = regionBusy
      ? "发布中…"
      : targets.length === 0
        ? "全部保留，无格可换"
        : `发布连片换色（${targets.length} 格）`;
  }

  function buildSkippedTable(skipped) {
    const wrap = document.createElement("div");
    wrap.className = "rp-skip-wrap";
    const title = document.createElement("div");
    title.className = "rp-skip-title";
    title.textContent = `被跳过的原定待换格（${skipped.length}）`;
    wrap.appendChild(title);

    const table = document.createElement("table");
    table.className = "rp-skip-table";
    table.innerHTML =
      "<thead><tr><th>格号</th><th>跳过原因</th><th>原色 / 最新稿颜色</th></tr></thead>";
    const tbody = document.createElement("tbody");
    for (const s of skipped) {
      const tr = document.createElement("tr");
      const reason = REASON_TEXT[s.reason] || s.reason;
      const colorCell = document.createElement("td");
      colorCell.innerHTML =
        `<span class="swatch" style="background:${s.origin_color}"></span>${s.origin_color}` +
        (s.current_color && s.current_color !== s.origin_color
          ? ` → <span class="swatch" style="background:${s.current_color}"></span>${s.current_color}`
          : "");
      tr.innerHTML =
        `<td><b>#${s.cell_no}</b></td>` +
        `<td><span class="rp-reason rp-reason-${s.reason}">${reason}</span></td>`;
      tr.appendChild(colorCell);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    return wrap;
  }

  function renderRegionResult(res) {
    regionResult.innerHTML = "";
    if (res.published) {
      regionResult.className = "region-result ok";
      const head = document.createElement("div");
      head.className = "rp-result-head";
      head.textContent =
        `✅ 已发布 v${res.version}：实际换色 ${res.recolored.length} 格` +
        `（新色 ${res.new_color}），跳过 ${res.skipped.length} 格。施工员刷新 / 重新领稿即可领到新版。`;
      regionResult.appendChild(head);

      const rec = document.createElement("div");
      rec.className = "rp-rec-row";
      for (const no of res.recolored) {
        const chip = document.createElement("span");
        chip.className = "rp-done-chip";
        chip.innerHTML =
          `<span class="swatch" style="background:${res.new_color}"></span>#${no}`;
        rec.appendChild(chip);
      }
      regionResult.appendChild(rec);

      if (res.skipped.length) {
        regionResult.appendChild(buildSkippedTable(res.skipped));
      }
    } else {
      regionResult.className = "region-result warn";
      const head = document.createElement("div");
      head.className = "rp-result-head";
      const reason = REASON_TEXT[res.reason] || res.reason || "未发布";
      let detail = res.message || reason;
      if (res.reason === "start_color_changed") {
        detail =
          `起点 #${res.start_cell} 预览时为 ${res.origin_color}，` +
          `最新稿中已是 ${res.start_current_color || "?"}；` +
          `按最新稿判断，本次不发新版，请重新点选起点。`;
      }
      head.textContent = `⚠️ 未发布新版（${reason}）：${detail}`;
      regionResult.appendChild(head);
      if (res.skipped && res.skipped.length) {
        regionResult.appendChild(buildSkippedTable(res.skipped));
      }
    }
  }

  document.getElementById("regionPublish").addEventListener("click", async () => {
    if (!region || regionBusy) return;
    const targets = region.preview.filter((n) => !region.keep.has(n));
    if (targets.length === 0) {
      toast("预览格已全部标记保留，无格可换，不发新版");
      return;
    }
    regionBusy = true;
    updateRegionPanel();
    try {
      const res = await api("/api/draft/recolor-region", {
        method: "POST",
        body: JSON.stringify({
          start_cell: region.start,
          color: region.newColor,
          origin_color: region.origin,
          preview_cells: region.preview.slice().sort((a, b) => a - b),
          keep_cells: [...region.keep].sort((a, b) => a - b),
          base_version: currentVersion,
        }),
      });
      renderRegionResult(res);
      if (res.published) {
        toast(
          `连片换色已发布 v${res.version}：换 ${res.recolored.length} 格，` +
            `跳过 ${res.skipped.length} 格`,
          3800
        );
        region = null;
        // 刷新最新稿；保留逐格模式里尚未提交的攒批改动（颜色是绝对值，仍可继续发布）。
        await load({ clearWorking: false });
      } else {
        toast("本次按最新稿复核未发新版，详见下方结果", 4200);
        region = null;
        await load({ clearWorking: false });
      }
    } catch (e) {
      toast("连片发布失败：" + e.message);
    } finally {
      regionBusy = false;
      updateRegionPanel();
    }
  });

  // ------------------------------- 启动 -------------------------------- //
  setMode("cell");
  load()
    .then(() => {
      // 初次加载后按当前模式补一次面板状态
      updateRegionPanel();
    })
    .catch((e) => toast("加载失败：" + e.message));
})();

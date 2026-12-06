// 设计师改稿页
(function () {
  const { api, toast, renderWall } = window.Mosaic;
  let baseCells = [];          // 服务器当前稿
  let working = new Map();     // cell_no -> 新色（未发布）
  let selected = null;

  const wallEl = document.getElementById("wall");
  const editPanel = document.getElementById("editPanel");
  const picker = document.getElementById("colorPicker");

  async function load() {
    const data = await api("/api/draft");
    baseCells = data.cells;
    working.clear();
    document.getElementById("curVersion").textContent =
      "v" + data.versions[data.versions.length - 1].version;
    document.getElementById("versionMeta").textContent =
      "共 " + data.versions.length + " 版 · 最近发布 " +
      data.versions[data.versions.length - 1].created_at;
    draw();
  }

  function currentColorOf(cellNo) {
    return working.has(cellNo)
      ? working.get(cellNo)
      : baseCells.find((c) => c.cell_no === cellNo).color;
  }

  function draw() {
    renderWall(wallEl, baseCells, {
      extra: (c) => {
        if (working.has(c.cell_no)) return '<span class="mark">✏️</span>';
        return "";
      },
      onClick: (c, tile) => {
        selected = c.cell_no;
        document.querySelectorAll(".tile.selected").forEach((t) =>
          t.classList.remove("selected")
        );
        tile.classList.add("selected");
        editPanel.hidden = false;
        document.getElementById("editCellNo").textContent = "#" + c.cell_no;
        picker.value = currentColorOf(c.cell_no);
        document.getElementById("editHex").textContent = picker.value.toUpperCase();
      },
    });
    // 还原工作区颜色
    for (const [no, color] of working) {
      const tile = wallEl.querySelector(`[data-cell-no="${no}"]`);
      if (tile) {
        tile.style.background = color;
        tile.style.color = window.Mosaic.shadeText(color);
        tile.querySelector(".hex").textContent = color;
      }
    }
    renderChangeTable();
  }

  function renderChangeTable() {
    const tbody = document.querySelector("#changeTable tbody");
    tbody.innerHTML = "";
    const entries = [...working.entries()].sort((a, b) => a[0] - b[0]);
    document.getElementById("changeCount").textContent = entries.length;
    for (const [no, color] of entries) {
      const orig = baseCells.find((c) => c.cell_no === no).color;
      const tr = document.createElement("tr");
      tr.innerHTML =
        `<td>#${no}</td>` +
        `<td><span class="swatch" style="background:${orig}"></span>${orig}</td>` +
        `<td><span class="swatch" style="background:${color}"></span>${color}</td>` +
        `<td><button class="secondary" data-no="${no}">撤销</button></td>`;
      tr.querySelector("button").addEventListener("click", () => {
        working.delete(no);
        draw();
      });
      tbody.appendChild(tr);
    }
  }

  picker.addEventListener("input", () => {
    document.getElementById("editHex").textContent = picker.value.toUpperCase();
  });

  document.getElementById("applyColor").addEventListener("click", () => {
    if (selected == null) return;
    const color = picker.value.toUpperCase();
    const orig = baseCells.find((c) => c.cell_no === selected).color;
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
    toast("已放弃全部未发布改动");
  });

  document.getElementById("publishBtn").addEventListener("click", async () => {
    if (working.size === 0) return toast("没有待发布的改动");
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

  load().catch((e) => toast("加载失败：" + e.message));
})();

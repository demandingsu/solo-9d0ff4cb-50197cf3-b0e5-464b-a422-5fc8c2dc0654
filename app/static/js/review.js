// 核对页：换砖清单
(function () {
  const { api, toast } = window.Mosaic;
  let items = [];

  async function load() {
    const data = await api("/api/review");
    items = data.items;
    const nChange = items.filter((i) => i.category === "改稿").length;
    const nWrong = items.filter((i) => i.category === "贴错").length;
    document.getElementById("summary").textContent =
      `共 ${items.length} 格待换 · 改稿 ${nChange} · 贴错 ${nWrong}`;
    render();
  }

  function render() {
    const filter = document.getElementById("filter").value;
    const tbody = document.getElementById("tbody");
    tbody.innerHTML = "";
    const shown = items.filter((i) => !filter || i.category === filter);
    document.getElementById("empty").hidden = shown.length > 0;
    for (const it of shown) {
      const tr = document.createElement("tr");
      tr.innerHTML =
        `<td><b>#${it.cell_no}</b></td>` +
        `<td><span class="badge ${it.category === "改稿" ? "change" : "wrong"}">${
          it.category}</span></td>` +
        `<td><span class="swatch" style="background:${it.actual_color}"></span>${
          it.actual_color}</td>` +
        `<td><span class="swatch" style="background:${it.target_color}"></span>${
          it.target_color}</td>` +
        `<td>v${it.issued_version}</td>` +
        `<td>${it.issued_color
          ? `<span class="swatch" style="background:${it.issued_color}"></span>${it.issued_color}`
          : '<span class="muted">无快照</span>'}</td>` +
        `<td>#${it.client_seq} / #${it.record_seq}</td>` +
        `<td class="muted">${it.received_at}</td>`;
      tbody.appendChild(tr);
    }
  }

  document.getElementById("refresh").addEventListener("click", () =>
    load().catch((e) => toast("刷新失败：" + e.message))
  );
  document.getElementById("filter").addEventListener("change", render);
  load().catch((e) => toast("加载失败：" + e.message));
})();

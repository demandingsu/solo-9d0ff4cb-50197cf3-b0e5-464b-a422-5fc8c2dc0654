// 通用工具
window.Mosaic = (function () {
  async function api(path, options = {}) {
    const res = await fetch(path, {
      headers: { "Content-Type": "application/json" },
      ...options,
    });
    let data = null;
    try {
      data = await res.json();
    } catch (_) {
      /* 非 JSON 响应 */
    }
    if (!res.ok) {
      const err = new Error((data && data.error) || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function toast(msg, ms = 2600) {
    let el = document.querySelector(".toast");
    if (!el) {
      el = document.createElement("div");
      el.className = "toast";
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove("show"), ms);
  }

  function shadeText(hex) {
    const n = parseInt(hex.slice(1), 16);
    const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? "#1a202c" : "#fff";
  }

  function renderWall(container, cells, opts = {}) {
    container.innerHTML = "";
    for (const c of cells) {
      const tile = document.createElement("div");
      tile.className = "tile";
      tile.style.background = c.color;
      tile.style.color = shadeText(c.color);
      tile.dataset.cellNo = c.cell_no;
      tile.innerHTML =
        `<span class="no">${c.cell_no}</span>` +
        `<span class="hex">${c.color}</span>` +
        (opts.extra ? opts.extra(c) : "");
      if (opts.onClick) tile.addEventListener("click", () => opts.onClick(c, tile));
      container.appendChild(tile);
    }
  }

  function uuidv4() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
      const v = (Math.random() * 16) | 0;
      return (ch === "x" ? v : (v & 0x3) | 0x8).toString(16);
    });
  }

  return { api, toast, renderWall, uuidv4, shadeText };
})();

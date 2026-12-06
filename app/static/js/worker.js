// 施工员页：领稿 + 离线登记 + 断线队列补交
(function () {
  const { api, toast, renderWall, uuidv4, shadeText } = window.Mosaic;

  const LS_DRAFT = "mosaic.draft";        // 最近一次领到的稿（离线可看）
  const LS_QUEUE = "mosaic.queue";        // 待补交登记
  const LS_SEQ = "mosaic.clientSeq";      // 本机登记次序
  const LS_LOG = "mosaic.log";            // 本机流水（含已同步）

  let draft = null;           // {version, cells:[...], server_time}
  let queue = readJson(LS_QUEUE, []);
  let log = readJson(LS_LOG, []);
  let syncing = false;
  let selected = null;

  const wallEl = document.getElementById("wall");

  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) {
      return fallback;
    }
  }
  function writeJson(key, val) {
    localStorage.setItem(key, JSON.stringify(val));
  }
  function nextClientSeq() {
    const n = (parseInt(localStorage.getItem(LS_SEQ) || "0", 10) || 0) + 1;
    localStorage.setItem(LS_SEQ, String(n));
    return n;
  }

  // --------------------------- Service Worker --------------------------- //
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch((e) =>
      console.warn("SW 注册失败", e)
    );
  }

  // ----------------------------- 网络状态 ----------------------------- //
  function updateNetBadge() {
    const badge = document.getElementById("netBadge");
    const online = navigator.onLine;
    badge.textContent = online ? "在线" : "离线（本机登记）";
    badge.className = "badge " + (online ? "ok" : "off");
    document.getElementById("syncNow").disabled = !online || syncing || queue.length === 0;
  }
  window.addEventListener("online", () => {
    updateNetBadge();
    toast("网络恢复，开始补交…");
    syncQueue();
  });
  window.addEventListener("offline", updateNetBadge);

  // ------------------------------- 领稿 ------------------------------- //
  async function fetchDraft(manual = false) {
    try {
      const data = await api("/api/state");
      draft = data;
      writeJson(LS_DRAFT, draft);
      updateNetBadge();
      draw();
      if (manual) toast(`已领取 v${data.version} 色稿`);
      syncQueue(); // 领稿成功顺带补交
    } catch (e) {
      // 离线：用本机缓存的稿
      draft = readJson(LS_DRAFT, null);
      updateNetBadge();
      draw();
      if (manual) {
        toast(draft ? "离线状态，使用本机缓存的色稿" : "离线且无缓存色稿，等待联网");
      }
    }
  }

  // ------------------------------- 画墙 ------------------------------- //
  function cellDraft(cellNo) {
    return draft.cells.find((c) => c.cell_no === cellNo);
  }
  function queuedOf(cellNo) {
    return queue.filter((r) => r.cell_no === cellNo);
  }
  function syncedOf(cellNo) {
    const latest = draft && draft.latest_records && draft.latest_records[cellNo];
    return latest || null;
  }
  // 该格在本机视角的“最后一笔”（优先待发队列，否则服务器最新）
  function localLast(cellNo) {
    const q = queuedOf(cellNo);
    if (q.length) return q[q.length - 1];
    const s = syncedOf(cellNo);
    return s ? { actual_color: s.actual_color, pending: false } : null;
  }

  function draw() {
    if (!draft) {
      wallEl.innerHTML = '<p class="muted">尚无色稿，请联网后点“重新领稿”。</p>';
      return;
    }
    document.getElementById("draftVersion").textContent = "v" + draft.version;
    renderWall(wallEl, draft.cells, {
      extra: (c) => {
        const last = localLast(c.cell_no);
        if (!last) return "";
        const match = last.actual_color.toLowerCase() === c.color.toLowerCase();
        const icon = last.pending === false ? "✓" : "⏳";
        return (
          `<span class="mark">${icon}</span>` +
          `<span style="position:absolute;left:3px;top:3px;width:12px;height:12px;` +
          `border-radius:50%;background:${last.actual_color};` +
          `border:1.5px solid ${match ? "#2f855a" : "#c53030"}"></span>`
        );
      },
      onClick: (c, tile) => {
        selected = c.cell_no;
        document.querySelectorAll(".tile.selected").forEach((t) =>
          t.classList.remove("selected")
        );
        tile.classList.add("selected");
        const panel = document.getElementById("regPanel");
        panel.hidden = false;
        document.getElementById("regCellNo").textContent = "#" + c.cell_no;
        document.getElementById("regDraftColor").textContent = c.color;
        const last = localLast(c.cell_no);
        document.getElementById("regPicker").value = last ? last.actual_color : c.color;
        document.getElementById("regHex").textContent =
          document.getElementById("regPicker").value.toUpperCase();
      },
    });
    updateQueueBadge();
    renderLog();
  }

  document.getElementById("regPicker").addEventListener("input", (e) => {
    document.getElementById("regHex").textContent = e.target.value.toUpperCase();
  });

  // ----------------------------- 登记一笔 ----------------------------- //
  document.getElementById("regSubmit").addEventListener("click", () => {
    if (selected == null) return toast("请先点选要登记的格子");
    if (!draft) return toast("尚无色稿，无法登记");
    const record = {
      record_uid: uuidv4(),
      cell_no: selected,
      actual_color: document.getElementById("regPicker").value.toUpperCase(),
      draft_version: draft.version,          // 领稿版：登记时锁定
      client_seq: nextClientSeq(),
      client_ts: new Date().toISOString(),
      pending: true,
    };
    queue.push(record);
    log.unshift({ ...record });
    writeJson(LS_QUEUE, queue);
    writeJson(LS_LOG, log.slice(0, 200));
    draw();
    toast(`格 #${selected} 已登记 ${record.actual_color}（领稿 v${draft.version}）`);
    if (navigator.onLine) syncQueue();
  });

  // ----------------------------- 队列补交 ----------------------------- //
  function updateQueueBadge() {
    const b = document.getElementById("queueBadge");
    if (queue.length) {
      b.hidden = false;
      b.textContent = `待补交 ${queue.length} 笔`;
    } else {
      b.hidden = true;
    }
    updateNetBadge();
  }

  async function syncQueue() {
    if (syncing || queue.length === 0) return;
    if (!navigator.onLine) return;
    syncing = true;
    updateNetBadge();
    const batch = queue.slice();
    try {
      const res = await api("/api/records/sync", {
        method: "POST",
        body: JSON.stringify({ records: batch.map(stripPending) }),
      });
      // 成功：服务器已收（含幂等重复），全部出队
      const known = new Set([
        ...res.accepted.map((r) => r.record_uid),
        ...res.duplicates.map((r) => r.record_uid),
      ]);
      queue = queue.filter((r) => !known.has(r.record_uid));
      writeJson(LS_QUEUE, queue);
      // 标记本机流水已同步
      for (const entry of log) {
        if (known.has(entry.record_uid)) entry.pending = false;
      }
      writeJson(LS_LOG, log.slice(0, 200));
      // 用服务器返回的最新登记刷新墙面
      if (draft && res.latest_records) {
        draft.latest_records = res.latest_records;
        writeJson(LS_DRAFT, draft);
      }
      toast(`补交成功 ${known.size} 笔`);
    } catch (e) {
      // 失败留队，等下一次 online / 手动 / 定时再交
      toast(`补交失败（${e.message}），${queue.length} 笔留待再交`);
    } finally {
      syncing = false;
      updateQueueBadge();
      draw();
    }
  }

  function stripPending(r) {
    const { pending, ...rest } = r;
    return rest;
  }

  document.getElementById("syncNow").addEventListener("click", syncQueue);
  document.getElementById("refreshDraft").addEventListener("click", () => fetchDraft(true));

  // 定时兜底：页面一直开着时周期性尝试补交与刷新
  setInterval(() => {
    if (navigator.onLine) {
      syncQueue();
    }
  }, 15000);

  function renderLog() {
    const body = document.getElementById("logBody");
    body.innerHTML = "";
    document.getElementById("logCount").textContent = log.length;
    for (const r of log.slice(0, 50)) {
      const tr = document.createElement("tr");
      const t = new Date(r.client_ts);
      tr.innerHTML =
        `<td>${t.toLocaleString("zh-CN", { hour12: false })}</td>` +
        `<td>#${r.cell_no}</td>` +
        `<td><span class="swatch" style="background:${r.actual_color}"></span>${r.actual_color}</td>` +
        `<td>v${r.draft_version}</td>` +
        `<td>${r.pending === false
          ? '<span class="badge ok">已同步</span>'
          : '<span class="badge wait">待补交</span>'}</td>`;
      body.appendChild(tr);
    }
  }

  // 启动
  updateNetBadge();
  fetchDraft(false);
  draw();
})();

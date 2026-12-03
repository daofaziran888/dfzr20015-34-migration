import { $, list, action, notify } from "./client.js";
import {
  openNotebook,
  listObservations,
  saveObservation,
  verifyObservationSource,
  getMigrationState,
  exportLegacyLog,
  buildSourceHandoff,
  SOURCE_OPTIONS,
  SOURCE_STATUS,
} from "./notebook-db.js";

let db = null;
let currentRows = [];

async function boot() {
  // 另一个窗口（旧版或上一轮升级）仍占着连接时，版本升级会被阻塞。
  db = await openNotebook({
    onBlocked: () =>
      notify("升级等待中：请先关闭另一个田间巡检窗口后重试", true),
  });
  await refresh();
  const state = await getMigrationState(db);
  renderMigration(state);
}

function renderMigration(state) {
  const el = $("migration");
  if (state.availableCount === 0 && state.state === "done") {
    el.textContent = "";
    return;
  }
  const batch = state.migrationId ? `批次 ${state.migrationId}` : "无存量批次";
  if (state.state === "migrating" || state.legacyCount > 0) {
    el.textContent = `升级中断后可继续：已可用 ${state.availableCount} 条，待续迁 ${state.legacyCount} 条 · ${batch}`;
  } else {
    el.textContent = `存量 ${state.availableCount} 条已全部可核对（已迁移 ${state.done}/${state.total}）· ${batch}`;
  }
}

const draftKey = "field-notebook-draft";
let draft = { id: crypto.randomUUID(), point: null };
try {
  Object.assign(draft, JSON.parse(localStorage.getItem(draftKey) || "{}"));
} catch {
  notify("未能恢复上次草稿", true);
}
$("site").value = draft.site || "";
$("note").value = draft.note || "";
function coordinates(point) {
  return point
    ? `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}（±${Math.round(point.accuracy)} 米）`
    : "尚未定位";
}
$("location").textContent = coordinates(draft.point);
function saveDraft() {
  draft.site = $("site").value;
  draft.note = $("note").value;
  try {
    localStorage.setItem(draftKey, JSON.stringify(draft));
  } catch {
    notify("草稿写入失败，请检查本机可用空间", true);
  }
}
$("form").addEventListener("input", saveDraft);
window.addEventListener("pagehide", saveDraft);
action($("locate"), "click", async () => {
  if (!navigator.geolocation)
    throw new Error("此设备无法定位，可以手工填写点位");
  const activeDraft = draft;
  const pos = await new Promise((resolve, reject) =>
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      timeout: 10000,
      enableHighAccuracy: true,
    }),
  );
  if (activeDraft !== draft) return;
  draft.point = {
    lat: pos.coords.latitude,
    lon: pos.coords.longitude,
    accuracy: pos.coords.accuracy,
  };
  $("location").textContent = coordinates(draft.point);
  saveDraft();
  notify("定位已加入草稿");
});

function download(filename, text) {
  const url = URL.createObjectURL(
    new Blob([text], { type: "application/json" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function sourceBadge(row) {
  const badge = document.createElement("span");
  badge.className =
    "badge " +
    (row.sourceStatus === SOURCE_STATUS.VERIFIED ? "verified" : "unknown");
  badge.textContent =
    row.sourceStatus === SOURCE_STATUS.VERIFIED
      ? `来源已核认：${row.source}`
      : `来源待复核：${row.source || "旧版"}`;
  return badge;
}

async function refresh() {
  currentRows = await listObservations(db);
  list(
    currentRows,
    (el, row) => {
      const title = document.createElement("strong");
      const text = document.createElement("p");
      const meta = document.createElement("small");
      const tools = document.createElement("div");
      tools.className = "row-tools";
      title.textContent = row.site;
      text.textContent = row.note;
      meta.textContent = `${new Date(row.created).toLocaleString()} · ${coordinates(row.point)}`;

      if (row.schemaVersion === 1)
        meta.append(` · 原始 id ${row.id}（旧版记录，待续迁）`);
      else meta.append(` · 原始 id ${row.id}`);
      if (row.conflict?.count)
        meta.append(` · 重复保存已合并 ${row.conflict.count} 次`);

      const check = document.createElement("input");
      check.type = "checkbox";
      check.className = "pick";
      check.value = row.id;
      check.setAttribute("aria-label", `纳入交接：${row.site}`);

      const selectWrap = document.createElement("label");
      selectWrap.className = "verify";
      const select = document.createElement("select");
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.textContent = "核认采集来源…";
      select.append(placeholder);
      for (const source of SOURCE_OPTIONS) {
        const option = document.createElement("option");
        option.value = source;
        option.textContent = source;
        select.append(option);
      }
      if (row.sourceStatus === SOURCE_STATUS.VERIFIED) {
        select.disabled = true;
        select.value = row.source;
      }
      action(select, "change", async () => {
        if (!select.value) return;
        await verifyObservationSource(db, row.id, select.value);
        notify(`已核认 ${row.site} 的采集来源：${select.value}`);
        await refresh();
      });
      selectWrap.append(select);

      // 补采：把原观察（含中断期间尚未续迁的旧形状）载入表单，
      // 沿用原 id 保存，数据层负责合并，原 id/时间/坐标不动。
      const reCollect = document.createElement("button");
      reCollect.type = "button";
      reCollect.className = "secondary";
      reCollect.textContent = "补采这条";
      action(reCollect, "click", async () => {
        draft = { id: row.id, point: row.point ?? null };
        $("site").value = row.site || "";
        $("note").value = row.note || "";
        $("location").textContent = coordinates(draft.point);
        saveDraft();
        $("form").scrollIntoView({ behavior: "smooth" });
        notify("已载入原记录，可补采后保存（原 id、时间、坐标保持不变）");
      });

      tools.append(check, sourceBadge(row), selectWrap, reCollect);
      el.append(title, text, meta, tools);
    },
    "本机尚无观察记录。",
  );
}

function pickedIds() {
  return [...document.querySelectorAll("#items .pick:checked")].map(
    (el) => el.value,
  );
}

action($("form"), "submit", async () => {
  saveDraft();
  if (!draft.site.trim() || !draft.note.trim())
    throw new Error("请填写点位和笔记");
  // 提交后才分配新 id：同一草稿若被新旧版各存一次，id 相同，
  // 数据层按 id 合并，绝不出现重复记录。
  await saveObservation(db, {
    ...draft,
    created: new Date().toISOString(),
  });
  draft = { id: crypto.randomUUID(), point: null };
  $("form").reset();
  $("location").textContent = coordinates(null);
  saveDraft();
  await refresh();
  notify("已保存在这台设备");
});

// 旧接收者可读的原始日志：仅旧版字段，新旧记录都参与。
action($("export"), "click", async () => {
  const rows = await exportLegacyLog(db);
  download("field-notebook.json", JSON.stringify(rows, null, 2));
  notify(`已导出 ${rows.length} 条原始日志（旧格式）`);
});

// 接班导出：按勾选范围出具来源核认交接文件；未知来源单列待复核。
action($("handoff"), "click", async () => {
  const ids = pickedIds();
  const handoff = await buildSourceHandoff(db, {
    ids: ids.length ? ids : null,
  });
  const suffix = ids.length ? "selected" : "all";
  download(
    `field-notebook-handoff-${suffix}.json`,
    JSON.stringify(handoff, null, 2),
  );
  notify(
    `交接文件：已核认 ${handoff.summary.verified} 条，待复核 ${handoff.summary.unknown} 条`,
    handoff.summary.unknown > 0,
  );
});

boot().catch((e) => notify(e.message, true));
if ("serviceWorker" in navigator)
  navigator.serviceWorker
    .register("./sw.js")
    .catch(() => notify("离线启动未就绪，请联网重开一次", true));

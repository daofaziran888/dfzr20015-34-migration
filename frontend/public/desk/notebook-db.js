// 田间现场观察本机数据库：field-notebook v1 → v2
//
// 设计约定：
// 1. 数据库名与 observations 仓库名保持不变。旧版运行环境以无版本号方式打开时，
//    仍能读写它认识的旧形状记录（id/site/note/created/point），升级不破坏旧版。
// 2. v2 只新增仓库、不删改旧字段。旧观察的原 id、点位(site)、时间(created)、
//    坐标(point) 原样保留，缺失来源的旧记录统一标成「旧版」、状态待复核。
// 3. 升级按小批次、多事务提交，每批先写来源台账再升级观察。手机中途被关时，
//    已提交批次不会消失也不会重复；重开后扫描剩余旧形状记录幂等续迁。
// 4. 已核认来源以 source_ledger 为准，观察仓库里的状态只是台账的投影；
//    续迁或重复升级时已核认记录不得回到未知。
// 5. 同一条观察被旧版与新版重复保存时按 id 去重合并，原 id/时间/坐标不动，
//    只更新补采内容并记录冲突次数。

export const DB_NAME = "field-notebook-v1";
export const DB_VERSION = 2;
export const OBSERVATIONS = "observations";
export const LEDGER = "source_ledger";
export const META = "migration_meta";
export const META_KEY = "v2-migration";

export const LEGACY_SOURCE = "旧版";
export const NEW_SOURCE = "现场登记";
export const SOURCE_STATUS = Object.freeze({
  UNKNOWN: "unknown",
  VERIFIED: "verified",
});
// 接班核认时可选的采集来源（旧记录缺来源时默认仍是「旧版」）。
export const SOURCE_OPTIONS = [
  "旧版补采",
  "农户口述",
  "工作站台账",
  "现场定位登记",
  "其他佐证",
];

const DEFAULT_BATCH_SIZE = 25;

const now = () => new Date().toISOString();
const makeMigrationId = () =>
  `batch-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;

function openRequest(version, { onUpgrade, onBlocked } = {}) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, version);
    request.onupgradeneeded = (event) => onUpgrade?.(request, event);
    request.onblocked = () => onBlocked?.();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function asPromise(executor) {
  return new Promise(executor);
}

async function getMeta(db) {
  return asPromise((resolve, reject) => {
    const tx = db.transaction(META, "readonly");
    const req = tx.objectStore(META).get(META_KEY);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
}

async function putMeta(db, meta) {
  return asPromise((resolve, reject) => {
    const tx = db.transaction(META, "readwrite");
    tx.objectStore(META).put(meta, META_KEY);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error("升级状态写入失败"));
    tx.onerror = () => reject(tx.error);
  });
}

async function getAllRows(db) {
  return asPromise((resolve, reject) => {
    const tx = db.transaction(OBSERVATIONS, "readonly");
    const req = tx.objectStore(OBSERVATIONS).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function countLegacyRows(db) {
  const rows = await getAllRows(db);
  return rows.filter((row) => row.schemaVersion !== 2).length;
}

/**
 * 打开 v2 数据库并保证存量迁移完成。
 * options:
 *  - onBlocked: 另一个窗口（常见为旧版）仍占着连接、版本升级被阻塞时回调
 *  - batchSize / onBatch: 仅供中断演练与测试使用
 * 返回可用的 IDBDatabase；旧形状记录在迁移期间也能通过 listObservations 读出。
 */
export async function openNotebook(options = {}) {
  const db = await openRequest(DB_VERSION, {
    onBlocked: () => options.onBlocked?.(),
    onUpgrade: (request, event) => {
      const upgradeDb = request.result;
      // 旧版只有 observations；全新安装三个仓库一起建。
      if (!upgradeDb.objectStoreNames.contains(OBSERVATIONS))
        upgradeDb.createObjectStore(OBSERVATIONS, { keyPath: "id" });
      if (!upgradeDb.objectStoreNames.contains(LEDGER))
        upgradeDb.createObjectStore(LEDGER, { keyPath: "id" });
      if (!upgradeDb.objectStoreNames.contains(META))
        upgradeDb.createObjectStore(META); // 无 keyPath，写入时显式给键

      const metaStore = request.transaction.objectStore(META);
      if (event.oldVersion >= 1) {
        // 数据迁移在版本事务提交后分批进行；这里先落「迁移中」批次状态。
        metaStore.put(
          {
            state: "migrating",
            migrationId: makeMigrationId(),
            startedAt: now(),
            done: 0,
            total: 0,
          },
          META_KEY,
        );
      } else {
        metaStore.put(
          {
            state: "done",
            migrationId: null,
            startedAt: now(),
            finishedAt: now(),
            done: 0,
            total: 0,
          },
          META_KEY,
        );
      }
    },
  });
  // 其他窗口要升级时主动让位，避免自己长期阻塞别人。
  db.onversionchange = () => db.close();
  await migrateObservations(db, options);
  return db;
}

/**
 * 分批迁移旧观察。可安全重复执行：
 *  - 已提交的批次不会重做（观察已是 v2 形状，扫描时跳过）
 *  - 未提交的批次重开后接着迁
 *  - 台账先于观察写入，已核认来源在续迁后保持不变
 */
export async function migrateObservations(db, options = {}) {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  let meta = await getMeta(db);
  let remaining = await countLegacyRows(db);

  if (remaining === 0 && (meta === null || meta.state === "done")) {
    return meta ?? { state: "done", done: 0, total: 0 };
  }
  if (meta === null || meta.state !== "migrating") {
    // 兜底：旧版窗口在 v2 落地后又写入了旧形状记录。
    meta = {
      ...(meta ?? {}),
      state: "migrating",
      migrationId: meta?.migrationId ?? makeMigrationId(),
      startedAt: meta?.startedAt ?? now(),
      done: meta?.done ?? 0,
      total: remaining,
    };
    await putMeta(db, meta);
  } else {
    meta.total = (meta.done || 0) + remaining;
    await putMeta(db, meta);
  }

  for (;;) {
    const processed = await migrateBatch(db, batchSize, meta);
    // onBatch 抛错模拟升级中途被系统关掉：已提交批次保留，状态停在 migrating。
    if (options.onBatch) await options.onBatch({ ...meta }, db);
    if (processed === 0) {
      meta.state = "done";
      meta.finishedAt = now();
      meta.total = meta.done || 0;
      await putMeta(db, meta);
      return meta;
    }
    remaining = await countLegacyRows(db);
    meta.total = (meta.done || 0) + remaining;
  }
}

function migrateBatch(db, limit, meta) {
  return asPromise((resolve, reject) => {
    const tx = db.transaction([OBSERVATIONS, LEDGER, META], "readwrite");
    const obsStore = tx.objectStore(OBSERVATIONS);
    const ledgerStore = tx.objectStore(LEDGER);
    const metaStore = tx.objectStore(META);
    const allReq = obsStore.getAll();

    allReq.onsuccess = () => {
      const legacy = allReq.result
        .filter((row) => row.schemaVersion !== 2)
        .slice(0, limit);
      if (legacy.length === 0) {
        tx.oncomplete = () => resolve(0);
        return;
      }
      let pending = legacy.length;
      const finishOne = () => {
        pending -= 1;
        if (pending > 0) return;
        meta.done = (meta.done || 0) + legacy.length;
        meta.lastMigratedId = legacy[legacy.length - 1].id;
        metaStore.put(meta, META_KEY);
      };

      for (const row of legacy) {
        const ledgerReq = ledgerStore.get(row.id);
        ledgerReq.onsuccess = () => {
          const stampedAt = now();
          const entry =
            ledgerReq.result ?? {
              id: row.id,
              firstSource: LEGACY_SOURCE,
              source: LEGACY_SOURCE, // 旧记录来源缺失，明确标成旧版
              sourceStatus: SOURCE_STATUS.UNKNOWN,
              migrationId: meta.migrationId,
              migratedAt: stampedAt,
              conflictCount: 0,
              history: [
                { at: stampedAt, action: "migrated", source: LEGACY_SOURCE },
              ],
            };
          if (!ledgerReq.result) ledgerStore.put(entry);

          // 原 id / site / created / point 原样带出，只追加 v2 溯源字段。
          obsStore.put({
            ...row,
            schemaVersion: 2,
            migratedFrom: 1,
            migrationId: entry.migrationId ?? meta.migrationId,
            migratedAt: entry.migratedAt ?? stampedAt,
            source: entry.source,
            sourceStatus: entry.sourceStatus,
            verifiedAt: entry.verifiedAt,
            updatedAt: stampedAt,
          });
          finishOne();
        };
        ledgerReq.onerror = () => tx.abort();
      }

      tx.oncomplete = () => resolve(legacy.length);
      tx.onabort = () => reject(tx.error || new Error("升级批次被中断"));
      tx.onerror = () => reject(tx.error);
    };
    allReq.onerror = () => reject(allReq.error);
  });
}

/** 把任意形状（含升级窗口里尚未迁完的旧形状）记录规范成列表视图。 */
export function normalizeObservation(row) {
  if (row.schemaVersion === 2) return row;
  return {
    ...row,
    schemaVersion: 1,
    migratedFrom: 1,
    source: LEGACY_SOURCE,
    sourceStatus: SOURCE_STATUS.UNKNOWN,
  };
}

export async function listObservations(db) {
  const rows = await getAllRows(db);
  return rows
    .map(normalizeObservation)
    .sort((a, b) => b.created.localeCompare(a.created));
}

export async function getObservation(db, id) {
  return asPromise((resolve, reject) => {
    const tx = db.transaction(OBSERVATIONS, "readonly");
    const req = tx.objectStore(OBSERVATIONS).get(id);
    req.onsuccess = () =>
      resolve(req.result ? normalizeObservation(req.result) : null);
    req.onerror = () => reject(req.error);
  });
}

export async function getLedger(db, id) {
  return asPromise((resolve, reject) => {
    const tx = db.transaction(LEDGER, "readonly");
    const req = tx.objectStore(LEDGER).get(id);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
}

export async function getMigrationState(db) {
  const meta = await getMeta(db);
  const rows = await getAllRows(db);
  const legacyCount = rows.filter((row) => row.schemaVersion !== 2).length;
  return {
    state: meta?.state ?? "done",
    migrationId: meta?.migrationId ?? null,
    startedAt: meta?.startedAt ?? null,
    finishedAt: meta?.finishedAt ?? null,
    done: meta?.done ?? 0,
    total: meta?.total ?? rows.length,
    availableCount: rows.length,
    legacyCount,
  };
}

function blankLedger(id, source, at, action) {
  return {
    id,
    firstSource: source,
    source,
    sourceStatus: SOURCE_STATUS.UNKNOWN,
    conflictCount: 0,
    history: [{ at, action, source }],
  };
}

/**
 * 保存一条观察。旧版与新版可能用同一个草稿 id 各存一次：
 * 以 id 去重，绝不产生第二条；原 id/created/point 原样保留，
 * 仅更新补采的 site/note，并在台账里累计冲突。
 */
export async function saveObservation(db, input) {
  if (!input || !input.id) throw new Error("观察缺少标识");
  const timestamp = now();
  return asPromise((resolve, reject) => {
    const tx = db.transaction([OBSERVATIONS, LEDGER], "readwrite");
    const obsStore = tx.objectStore(OBSERVATIONS);
    const ledgerStore = tx.objectStore(LEDGER);
    const obsReq = obsStore.get(input.id);

    obsReq.onsuccess = () => {
      const existing = obsReq.result;
      const ledgerReq = ledgerStore.get(input.id);
      ledgerReq.onsuccess = () => {
        const ledger = ledgerReq.result;
        let row;

        if (existing) {
          const isLegacy = existing.schemaVersion !== 2;
          const source =
            ledger?.source ??
            existing.source ??
            (isLegacy ? LEGACY_SOURCE : NEW_SOURCE);
          const sourceStatus =
            ledger?.sourceStatus ??
            existing.sourceStatus ??
            SOURCE_STATUS.UNKNOWN;

          row = {
            ...existing,
            // 原始凭据冻结，补采只允许改文字内容。
            id: existing.id,
            created: existing.created,
            point: existing.point,
            site: input.site ?? existing.site,
            note: input.note ?? existing.note,
            schemaVersion: 2,
            migratedFrom: isLegacy ? 1 : existing.migratedFrom ?? 2,
            migrationId: existing.migrationId ?? null,
            source,
            sourceStatus,
            verifiedAt: ledger?.verifiedAt ?? existing.verifiedAt,
            conflict: {
              count: (existing.conflict?.count || 0) + 1,
              lastAt: timestamp,
              writer: isLegacy ? "旧版与新版重复保存" : "重复保存",
              preserved: ["id", "created", "point"],
            },
            updatedAt: timestamp,
          };

          const entry =
            ledger ?? blankLedger(input.id, source, timestamp, "conflict-merged");
          entry.conflictCount = (entry.conflictCount || 0) + 1;
          entry.history.push({
            at: timestamp,
            action: "conflict-merged",
            writer: row.conflict.writer,
          });
          ledgerStore.put(entry);
        } else {
          row = {
            id: input.id,
            site: input.site,
            note: input.note,
            created: input.created || timestamp,
            point: input.point ?? null,
            schemaVersion: 2,
            migratedFrom: 2,
            source: NEW_SOURCE,
            sourceStatus: SOURCE_STATUS.UNKNOWN,
            updatedAt: timestamp,
          };
          if (!ledger)
            ledgerStore.put(
              blankLedger(input.id, NEW_SOURCE, timestamp, "created"),
            );
        }

        obsStore.put(row);
        tx.oncomplete = () => resolve(row);
        tx.onabort = () => reject(tx.error || new Error("本机存储不可用"));
        tx.onerror = () => reject(tx.error);
      };
      ledgerReq.onerror = () => tx.abort();
    };
    obsReq.onerror = () => tx.abort();
  });
}

/**
 * 对单条记录核认采集来源。已核认的记录再次调用直接返回原台账，
 * 状态不回退、来源不被覆盖（迁移重开后同样生效）。
 * 观察暂时不在仓库里时也先落台账，后续迁移按台账投影。
 */
export async function verifyObservationSource(db, id, source, by = "") {
  if (!source || !String(source).trim())
    throw new Error("请选择采集来源");
  const at = now();
  return asPromise((resolve, reject) => {
    const tx = db.transaction([OBSERVATIONS, LEDGER], "readwrite");
    const obsStore = tx.objectStore(OBSERVATIONS);
    const ledgerStore = tx.objectStore(LEDGER);
    const ledgerReq = ledgerStore.get(id);

    ledgerReq.onsuccess = () => {
      const existing = ledgerReq.result;
      if (existing?.sourceStatus === SOURCE_STATUS.VERIFIED) {
        resolve(existing); // 已核认，幂等 no-op
        return;
      }
      const entry =
        existing ?? {
          id,
          firstSource: LEGACY_SOURCE,
          source: LEGACY_SOURCE,
          sourceStatus: SOURCE_STATUS.UNKNOWN,
          conflictCount: 0,
          history: [],
        };
      const from = entry.source;
      entry.source = String(source).trim();
      entry.sourceStatus = SOURCE_STATUS.VERIFIED;
      entry.verifiedAt = at;
      if (by) entry.verifiedBy = by;
      entry.history.push({
        at,
        action: "verified",
        from,
        to: entry.source,
      });
      ledgerStore.put(entry);

      const obsReq = obsStore.get(id);
      obsReq.onsuccess = () => {
        const observation = obsReq.result;
        if (observation) {
          observation.source = entry.source;
          observation.sourceStatus = SOURCE_STATUS.VERIFIED;
          observation.verifiedAt = at;
          observation.updatedAt = at;
          obsStore.put(observation);
        }
        tx.oncomplete = () => resolve(entry);
        tx.onabort = () =>
          reject(tx.error || new Error("来源核认未能保存"));
        tx.onerror = () => reject(tx.error);
      };
      obsReq.onerror = () => tx.abort();
    };
    ledgerReq.onerror = () => tx.abort();
  });
}

/** 旧接收者兼容导出：只保留旧版五个字段，新旧记录都参与。 */
export function toLegacyLogRow(row) {
  return {
    id: row.id,
    site: row.site,
    note: row.note,
    created: row.created,
    point: row.point ?? null,
  };
}

export async function exportLegacyLog(db) {
  const rows = await listObservations(db);
  return rows.map(toLegacyLogRow);
}

/**
 * 按选中范围出具来源核认交接文件。
 * 未知来源的记录不进 verified，单独列入 reviewPending 待复核。
 */
export async function buildSourceHandoff(db, { ids = null } = {}) {
  const rows = await listObservations(db);
  const selected = ids ? rows.filter((row) => ids.includes(row.id)) : rows;
  const verified = [];
  const reviewPending = [];

  for (const row of selected) {
    const base = {
      id: row.id,
      site: row.site,
      created: row.created,
      point: row.point ?? null,
      migrationId: row.migrationId ?? null,
    };
    if (row.sourceStatus === SOURCE_STATUS.VERIFIED) {
      verified.push({
        ...base,
        source: row.source,
        verifiedAt: row.verifiedAt,
      });
    } else {
      reviewPending.push({
        ...base,
        source: row.source ?? LEGACY_SOURCE,
        reason: "未知来源",
      });
    }
  }

  const meta = await getMeta(db);
  return {
    document: "field-notebook-source-handoff",
    schemaVersion: DB_VERSION,
    generatedAt: now(),
    migrationId: meta?.migrationId ?? null,
    range: {
      count: selected.length,
      ids: selected.map((row) => row.id),
    },
    summary: {
      total: selected.length,
      verified: verified.length,
      unknown: reviewPending.length,
    },
    verified,
    reviewPending,
  };
}

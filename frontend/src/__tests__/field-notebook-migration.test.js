/**
 * 田间现场观察 field-notebook v1 → v2 迁移测试
 * 覆盖：存量迁移、中断续迁、来源台账、两次写入冲突、旧版共存、导出兼容、接班交接
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import {
  DB_NAME,
  DB_VERSION,
  OBSERVATIONS,
  LEDGER,
  LEGACY_SOURCE,
  NEW_SOURCE,
  SOURCE_STATUS,
  openNotebook,
  migrateObservations,
  listObservations,
  getObservation,
  getLedger,
  getMigrationState,
  saveObservation,
  verifyObservationSource,
  exportLegacyLog,
  buildSourceHandoff,
} from "../../public/desk/notebook-db.js";

const point = (lat, lon) => ({ lat, lon, accuracy: 12 });

function legacyRow(overrides = {}) {
  return {
    id: overrides.id || crypto.randomUUID(),
    site: overrides.site || "南坡样点",
    note: overrides.note || "长势正常",
    created: overrides.created || new Date().toISOString(),
    point: overrides.point === undefined ? point(30.1, 120.2) : overrides.point,
  };
}

// 模拟旧版运行环境：版本 1，只有 observations 仓库。
function seedV1(rows) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () =>
      req.result.createObjectStore(OBSERVATIONS, { keyPath: "id" });
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(OBSERVATIONS, "readwrite");
      for (const row of rows) tx.objectStore(OBSERVATIONS).put(row);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
}

// 模拟旧版窗口：不带版本号打开当前数据库，只按旧形状读写 observations。
function legacyTabWrite(row) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(OBSERVATIONS, "readwrite");
      tx.objectStore(OBSERVATIONS).put(row);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
}

function dropDatabase() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("数据库删除被阻塞"));
  });
}

beforeEach(async () => {
  await dropDatabase();
});

describe("全新安装与旧版共存", () => {
  it("全新设备直接建立 v2 三仓库，无存量时状态为 done", async () => {
    const db = await openNotebook();
    expect(db.version).toBe(DB_VERSION);
    expect([...db.objectStoreNames].sort()).toEqual(
      [OBSERVATIONS, LEDGER, "migration_meta"].sort(),
    );
    const state = await getMigrationState(db);
    expect(state.state).toBe("done");
    expect(state.availableCount).toBe(0);
    expect(await listObservations(db)).toEqual([]);
    db.close();
  });

  it("升级后旧版窗口仍可无版本号打开并写入旧形状记录，新版续迁后可读", async () => {
    const row = legacyRow({ site: "东垄", note: "旧版先保存" });
    await seedV1([row]);
    const db = await openNotebook();
    expect((await listObservations(db)).length).toBe(1);

    await legacyTabWrite(
      legacyRow({ id: crypto.randomUUID(), site: "西垄", note: "旧版补写" }),
    );
    await migrateObservations(db);

    const rows = await listObservations(db);
    expect(rows.length).toBe(2);
    const west = rows.find((r) => r.site === "西垄");
    expect(west.schemaVersion).toBe(2);
    expect(west.source).toBe(LEGACY_SOURCE);
    expect(west.sourceStatus).toBe(SOURCE_STATUS.UNKNOWN);
    const state = await getMigrationState(db);
    expect(state.state).toBe("done");
    expect(state.legacyCount).toBe(0);
    db.close();
  });
});

describe("存量迁移保留原始凭据", () => {
  it("旧观察的原 id、点位、时间、坐标原样可查，来源缺失标成旧版", async () => {
    const east = legacyRow({
      id: "obs-donglong-001",
      site: "东垄",
      note: "稻飞虱零星发生",
      created: "2026-11-20T08:30:00.000Z",
      point: point(30.12345, 120.98765),
    });
    await seedV1([east]);

    const db = await openNotebook();
    const row = await getObservation(db, east.id);
    expect(row.id).toBe("obs-donglong-001");
    expect(row.site).toBe("东垄");
    expect(row.created).toBe("2026-11-20T08:30:00.000Z");
    expect(row.point).toEqual(point(30.12345, 120.98765));
    expect(row.note).toBe("稻飞虱零星发生");
    expect(row.schemaVersion).toBe(2);
    expect(row.migratedFrom).toBe(1);
    expect(row.source).toBe(LEGACY_SOURCE);
    expect(row.sourceStatus).toBe(SOURCE_STATUS.UNKNOWN);

    const ledger = await getLedger(db, east.id);
    expect(ledger.firstSource).toBe(LEGACY_SOURCE);
    expect(ledger.sourceStatus).toBe(SOURCE_STATUS.UNKNOWN);
    expect(ledger.migrationId).toBeTruthy();

    const state = await getMigrationState(db);
    expect(state).toMatchObject({ state: "done", done: 1, total: 1 });
    db.close();
  });

  it("升级中途被系统关掉，已提交批次不消失不重复，重开幂等续迁", async () => {
    const rows = Array.from({ length: 55 }, (_, i) =>
      legacyRow({ id: `obs-${i}`, site: `样点${i}` }),
    );
    await seedV1(rows);

    // 第一批（20 条）提交后模拟系统杀掉页面。
    await expect(
      openNotebook({
        batchSize: 20,
        onBatch: () => {
          throw new Error("模拟手机在升级中途断电");
        },
      }),
    ).rejects.toThrow(/断电/);

    // 中断期间记录仍可查，且没有重复。
    const midDb = await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const midRows = await listObservations(midDb);
    expect(midRows.length).toBe(55);
    expect(new Set(midRows.map((r) => r.id)).size).toBe(55);
    let midState = await getMigrationState(midDb);
    expect(midState.state).toBe("migrating");
    expect(midState.legacyCount).toBe(35);
    expect(midState.done).toBe(20);
    midDb.close();

    // 重新打开后两个版本的存量都能查清。
    const db = await openNotebook();
    const finalRows = await listObservations(db);
    expect(finalRows.length).toBe(55);
    expect(new Set(finalRows.map((r) => r.id)).size).toBe(55);
    expect(finalRows.every((r) => r.schemaVersion === 2)).toBe(true);
    for (const seed of rows) {
      const row = await getObservation(db, seed.id);
      expect(row.site).toBe(seed.site);
      expect(row.created).toBe(seed.created);
      expect(row.point).toEqual(seed.point);
    }
    midState = await getMigrationState(db);
    expect(midState.state).toBe("done");
    expect(midState.legacyCount).toBe(0);

    // 再跑一次迁移是幂等 no-op，数量不变。
    await migrateObservations(db);
    expect((await listObservations(db)).length).toBe(55);
    db.close();
  });

  it("台账先于观察写入：未续迁的记录也能先核认，重开后不回未知", async () => {
    const rows = [
      legacyRow({ id: "a", site: "甲" }),
      legacyRow({ id: "b", site: "乙" }),
      legacyRow({ id: "c", site: "丙" }),
    ];
    await seedV1(rows);

    let interruptedDb = null;
    await expect(
      openNotebook({
        batchSize: 1,
        onBatch: async (meta, db) => {
          interruptedDb = db;
          if (meta.done === 1) throw new Error("中断在第一批之后");
        },
      }),
    ).rejects.toThrow(/中断/);

    // 此时 b、c 还是旧形状，先对 b 核认来源。
    await verifyObservationSource(interruptedDb, "b", "农户口述");
    interruptedDb.close();

    const db = await openNotebook();
    const b = await getObservation(db, "b");
    expect(b.source).toBe("农户口述");
    expect(b.sourceStatus).toBe(SOURCE_STATUS.VERIFIED);
    expect(b.verifiedAt).toBeTruthy();

    // 续迁完成后再执行一遍迁移，核认结果依旧不回退。
    await migrateObservations(db);
    const ledgerB = await getLedger(db, "b");
    expect(ledgerB.sourceStatus).toBe(SOURCE_STATUS.VERIFIED);
    expect(ledgerB.source).toBe("农户口述");
    const bAgain = await getObservation(db, "b");
    expect(bAgain.sourceStatus).toBe(SOURCE_STATUS.VERIFIED);

    const a = await getObservation(db, "a");
    expect(a.sourceStatus).toBe(SOURCE_STATUS.UNKNOWN);
    expect(a.source).toBe(LEGACY_SOURCE);
    db.close();
  });
});

describe("来源核认", () => {
  it("核认是幂等的：重复核认不会覆盖已确认来源，历史只记一次", async () => {
    await seedV1([legacyRow({ id: "x", site: "东垄" })]);
    const db = await openNotebook();

    const first = await verifyObservationSource(db, "x", "工作站台账");
    const second = await verifyObservationSource(db, "x", "农户口述");
    expect(second.source).toBe("工作站台账");
    expect(second.sourceStatus).toBe(SOURCE_STATUS.VERIFIED);
    expect(second.history.filter((h) => h.action === "verified")).toHaveLength(1);

    const row = await getObservation(db, "x");
    expect(row.source).toBe("工作站台账");
    expect(row.sourceStatus).toBe(SOURCE_STATUS.VERIFIED);
    db.close();
  });

  it("旧版窗口用旧形状覆盖已核认记录，续迁后核认结果仍保留", async () => {
    const row = legacyRow({ id: "x", site: "东垄", note: "原笔记" });
    await seedV1([row]);
    const db = await openNotebook();
    await verifyObservationSource(db, "x", "旧版补采");

    // 旧窗口不知道 v2 字段，按旧形状整行覆盖。
    await legacyTabWrite({ ...legacyRow({ id: "x", site: "东垄" }), note: "旧版改写" });
    await migrateObservations(db);

    const after = await getObservation(db, "x");
    expect(after.sourceStatus).toBe(SOURCE_STATUS.VERIFIED);
    expect(after.source).toBe("旧版补采");
    expect(after.note).toBe("旧版改写");
    db.close();
  });

  it("拒绝空来源核认", async () => {
    await seedV1([legacyRow({ id: "x" })]);
    const db = await openNotebook();
    await expect(verifyObservationSource(db, "x", "  ")).rejects.toThrow();
    db.close();
  });
});

describe("两次写入冲突按 id 合并", () => {
  it("同一草稿 id 被新旧版各存一次：不重复，原 id/时间/坐标冻结", async () => {
    const original = legacyRow({
      id: "draft-same-id",
      site: "西垄",
      note: "未提交草稿内容",
      created: "2026-12-01T02:03:04.000Z",
      point: point(29.9, 121.1),
    });
    await seedV1([original]);
    const db = await openNotebook();

    // 旧版窗口先按旧形状再存一次（笔记被旧版改动）。
    await legacyTabWrite({ ...original, note: "旧版保存的内容" });
    // 新版升级读取后再保存同一 id。
    const saved = await saveObservation(db, {
      id: "draft-same-id",
      site: "西垄",
      note: "新版补采内容",
      created: "2026-12-02T00:00:00.000Z", // 应被忽略，保留原时间
      point: point(0, 0), // 应被忽略，保留原坐标
    });

    expect(saved.id).toBe("draft-same-id");
    expect(saved.created).toBe("2026-12-01T02:03:04.000Z");
    expect(saved.point).toEqual(point(29.9, 121.1));
    expect(saved.note).toBe("新版补采内容");
    expect(saved.conflict.count).toBeGreaterThanOrEqual(1);

    const rows = await listObservations(db);
    expect(rows.filter((r) => r.id === "draft-same-id")).toHaveLength(1);
    const ledger = await getLedger(db, "draft-same-id");
    expect(ledger.conflictCount).toBeGreaterThanOrEqual(1);
    expect(
      ledger.history.some((h) => h.action === "conflict-merged"),
    ).toBe(true);
    db.close();
  });

  it("新版登记的新观察默认来源为现场登记，状态待复核", async () => {
    const db = await openNotebook();
    const row = await saveObservation(db, {
      id: crypto.randomUUID(),
      site: "北渠",
      note: "新开的观察",
      created: "2026-12-03T01:00:00.000Z",
      point: point(30.5, 120.5),
    });
    expect(row.schemaVersion).toBe(2);
    expect(row.migratedFrom).toBe(2);
    expect(row.source).toBe(NEW_SOURCE);
    expect(row.sourceStatus).toBe(SOURCE_STATUS.UNKNOWN);
    expect((await listObservations(db))).toHaveLength(1);
    db.close();
  });

  it("升级中断后可从原记录接续补录：沿用原 id，原时间坐标不被覆盖", async () => {
    const original = legacyRow({
      id: "resume-1",
      site: "东垄",
      note: "中断前的旧笔记",
      created: "2026-11-30T03:00:00.000Z",
      point: point(31.0, 120.0),
    });
    await seedV1([original]);

    let interruptedDb = null;
    await expect(
      openNotebook({
        batchSize: 1,
        onBatch: (meta, db) => {
          interruptedDb = db;
          throw new Error("首批提交后中断");
        },
      }),
    ).rejects.toThrow();
    // 此时东垄已随首批迁完；再注入一条重开前尚未续迁的旧形状记录。
    await legacyTabWrite(
      legacyRow({ id: "resume-2", site: "西垄", note: "尚未续迁" }),
    );

    // 对仍在库中的原记录接续补录（前端「补采这条」走同一数据路径）。
    const continued = await saveObservation(interruptedDb, {
      id: "resume-1",
      site: "东垄",
      note: "重开后的补采内容",
    });
    expect(continued.id).toBe("resume-1");
    expect(continued.created).toBe("2026-11-30T03:00:00.000Z");
    expect(continued.point).toEqual(point(31.0, 120.0));
    expect(continued.note).toBe("重开后的补采内容");
    interruptedDb.close();

    const db = await openNotebook();
    const all = await listObservations(db);
    expect(all).toHaveLength(2);
    expect(new Set(all.map((r) => r.id))).toEqual(new Set(["resume-1", "resume-2"]));
    const again = await getObservation(db, "resume-1");
    expect(again.note).toBe("重开后的补采内容");
    expect(again.created).toBe("2026-11-30T03:00:00.000Z");
    db.close();
  });
});

describe("导出兼容与接班交接", () => {
  it("原始日志只含旧版五个字段，新旧记录都参与，旧接收者可直接读", async () => {
    await seedV1([legacyRow({ id: "old-1", site: "东垄" })]);
    const db = await openNotebook();
    await saveObservation(db, {
      id: "new-1",
      site: "西垄",
      note: "新版登记",
      created: "2026-12-03T05:00:00.000Z",
      point: null,
    });

    const exported = await exportLegacyLog(db);
    expect(exported).toHaveLength(2);
    for (const row of exported) {
      expect(Object.keys(row).sort()).toEqual(
        ["created", "id", "note", "point", "site"].sort(),
      );
      expect(row).not.toHaveProperty("schemaVersion");
      expect(row).not.toHaveProperty("source");
      expect(row).not.toHaveProperty("sourceStatus");
    }
    const oldOne = exported.find((r) => r.id === "old-1");
    expect(oldOne.site).toBe("东垄");
    db.close();
  });

  it("交接文件按选中范围出具，未知来源单独列为待复核", async () => {
    await seedV1([
      legacyRow({ id: "r1", site: "东垄" }),
      legacyRow({ id: "r2", site: "西垄" }),
      legacyRow({ id: "r3", site: "南坡" }),
    ]);
    const db = await openNotebook();
    await verifyObservationSource(db, "r1", "工作站台账");

    const all = await buildSourceHandoff(db);
    expect(all.summary).toEqual({ total: 3, verified: 1, unknown: 2 });
    expect(all.verified.map((r) => r.id)).toEqual(["r1"]);
    expect(all.verified[0].source).toBe("工作站台账");
    expect(all.reviewPending.map((r) => r.id).sort()).toEqual(["r2", "r3"]);
    expect(all.reviewPending.every((r) => r.reason === "未知来源")).toBe(true);

    const selected = await buildSourceHandoff(db, { ids: ["r2"] });
    expect(selected.range.count).toBe(1);
    expect(selected.verified).toEqual([]);
    expect(selected.reviewPending.map((r) => r.id)).toEqual(["r2"]);
    expect(selected.generatedAt).toBeTruthy();
    expect(selected.document).toBe("field-notebook-source-handoff");
    db.close();
  });

  it("中断升级期间也能导出原始日志，且不产生重复", async () => {
    const rows = Array.from({ length: 10 }, (_, i) =>
      legacyRow({ id: `p-${i}`, site: `点位${i}` }),
    );
    await seedV1(rows);
    await expect(
      openNotebook({
        batchSize: 4,
        onBatch: (meta) => {
          if (meta.done === 4) throw new Error("再次中断");
        },
      }),
    ).rejects.toThrow(/中断/);

    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const exported = await exportLegacyLog(db);
    expect(exported).toHaveLength(10);
    expect(new Set(exported.map((r) => r.id)).size).toBe(10);
    expect(
      exported.every((r) =>
        ["created", "id", "note", "point", "site"].every((k) => k in r),
      ),
    ).toBe(true);
    db.close();
  });
});

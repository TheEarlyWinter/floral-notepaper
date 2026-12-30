/**
 * 便签草稿会话守卫单测（P0-D / P1-B / P1-C 的纯逻辑层）。
 *
 * 组件层（NotePad.tsx）无法在无 DOM 环境做交互测试，故把 epoch/revision
 * 判定抽到 notePadDraftSession 并由组件真实调用；本测试以「延迟 IPC 返回
 * + 期间会话切换」的回调模拟验证同一套函数组合：
 * - P0-D：旧 epoch 的保存返回绝不把新草稿绑回旧笔记 ID；
 * - P1-B：并发两次触发绝不重复 createNote，第二次拿到真实 ID 后走 update；
 * - P1-C：保存请求不含 tags/pinned；干净态且磁盘更新更晚才跨窗口刷新正文。
 */
import { describe, expect, test } from "vitest";

import {
  buildNotePadSaveRequest,
  createNotePadDraftSession,
  isCurrentEpoch,
  recordSaveSuccess,
  resolveSaveTask,
  shouldRefreshCleanDraft,
  startNewDraftSession,
  touchDraftRevision,
} from "./notePadDraftSession";

describe("P0-D: 过期保存返回不绑回旧笔记", () => {
  test("延迟 IPC + 期间 resetDraft：新草稿保持未绑定，旧返回不改状态", () => {
    const session = createNotePadDraftSession();
    // 草稿 A 输入并入队保存（记录入队 epoch）。
    touchDraftRevision(session);
    const requestEpoch = session.epoch;

    // IPC 在途期间用户清空草稿（resetDraft 的会话切换动作）。
    startNewDraftSession(session, null, "empty");

    // 旧 IPC 此刻才返回：结算必须被拒，新草稿保持 null 绑定与目标状态。
    const applied = recordSaveSuccess(session, requestEpoch, 1, "note-old", "2026-01-01T00:00:00Z");
    expect(applied).toBe(false);
    expect(session.editingNoteId).toBeNull();
    expect(session.status).toBe("empty");
    expect(isCurrentEpoch(session, requestEpoch)).toBe(false);
  });

  test("排队任务执行时 epoch 已切换：判定 stale，绝不发 IPC", () => {
    const session = createNotePadDraftSession();
    touchDraftRevision(session);
    const requestEpoch = session.epoch;
    // 切换到另一篇笔记（含其 ID 与已加载时间戳）。
    startNewDraftSession(session, "note-b", "opened", "2026-01-02T00:00:00Z");
    expect(resolveSaveTask(session, requestEpoch).action).toBe("stale");
    expect(session.editingNoteId).toBe("note-b");
  });

  test("同 epoch 返回正常绑定并推进 savedRevision", () => {
    const session = createNotePadDraftSession();
    touchDraftRevision(session);
    const epoch = session.epoch;
    const decision = resolveSaveTask(session, epoch);
    expect(decision.action).toBe("run");
    expect(
      recordSaveSuccess(session, epoch, decision.revisionAtStart, "note-1", "2026-01-01T00:00:00Z"),
    ).toBe(true);
    expect(session.editingNoteId).toBe("note-1");
    expect(session.savedRevision).toBe(1);
    expect(session.loadedUpdatedAt).toBe("2026-01-01T00:00:00Z");
  });
});

describe("P1-B: 并发两次触发不重复 createNote", () => {
  test("首次 create 成功同步绑定 ID 后，排队中的第二次触发被去重跳过", () => {
    const session = createNotePadDraftSession();
    touchDraftRevision(session); // 用户输入一次内容
    const epoch = session.epoch;

    // 失焦与自动保存先后入队两个同 epoch 任务；第一个真正执行并成功。
    const first = resolveSaveTask(session, epoch);
    expect(first.action).toBe("run");
    expect(session.editingNoteId).toBeNull(); // 执行时仍未绑定 -> createNote
    recordSaveSuccess(
      session,
      epoch,
      first.revisionAtStart,
      "note-created",
      "2026-01-01T00:00:00Z",
    );

    // 第二个任务执行时：同一 revision 已落盘且 ID 已同步绑定 -> duplicate，
    // 组件据此直接返回当前笔记快照，不再发第二次 createNote。
    const second = resolveSaveTask(session, epoch);
    expect(second.action).toBe("duplicate");
    expect(session.editingNoteId).toBe("note-created");
  });

  test("保存期间又有新输入：savedRevision 只推进到任务快照，下个任务仍 run 且带真实 ID", () => {
    const session = createNotePadDraftSession();
    touchDraftRevision(session);
    const epoch = session.epoch;
    const first = resolveSaveTask(session, epoch);
    expect(first.action).toBe("run");

    // IPC 在途期间继续输入：revision 领先于本次任务快照。
    touchDraftRevision(session);
    recordSaveSuccess(
      session,
      epoch,
      first.revisionAtStart,
      "note-created",
      "2026-01-01T00:00:00Z",
    );
    expect(session.savedRevision).toBe(1);

    // 下一个排队任务须真发（updateNote）：editingNoteId 已是同步写入的真实 ID。
    const next = resolveSaveTask(session, epoch);
    expect(next.action).toBe("run");
    expect(next.revisionAtStart).toBe(2);
    expect(session.editingNoteId).toBe("note-created");
  });

  test("已有笔记无改动的手动保存被去重；从未输入的新草稿不被误去重", () => {
    const session = createNotePadDraftSession();
    startNewDraftSession(session, "note-opened", "opened", "2026-01-01T00:00:00Z");
    expect(resolveSaveTask(session, session.epoch).action).toBe("duplicate");

    const fresh = createNotePadDraftSession();
    expect(resolveSaveTask(fresh, fresh.epoch).action).toBe("run");
  });
});

describe("P1-C: 省略 tags/pinned + 干净态跨窗口刷新", () => {
  test("保存请求只含 title/content/category，不含 tags/pinned", () => {
    const request = buildNotePadSaveRequest({
      title: "标题",
      content: "正文",
      category: "收件箱",
    });
    expect(request).toEqual({ title: "标题", content: "正文", category: "收件箱" });
    expect(request).not.toHaveProperty("tags");
    expect(request).not.toHaveProperty("pinned");
  });

  test("干净已保存态且磁盘更新更晚、会话未变时才允许刷新正文", () => {
    const session = createNotePadDraftSession();
    startNewDraftSession(session, "note-1", "saved", "2026-01-01T00:00:00Z");
    const epoch = session.epoch;

    expect(shouldRefreshCleanDraft(session, epoch, "note-1", "2026-01-02T00:00:00Z")).toBe(true);
    // 磁盘版本不比已加载版本新。
    expect(shouldRefreshCleanDraft(session, epoch, "note-1", "2026-01-01T00:00:00Z")).toBe(false);
    expect(shouldRefreshCleanDraft(session, epoch, "note-1", "2025-12-31T00:00:00Z")).toBe(false);
    // epoch 已切换（期间打开了别的草稿）。
    expect(shouldRefreshCleanDraft(session, epoch + 1, "note-1", "2026-01-02T00:00:00Z")).toBe(
      false,
    );
    // 当前未绑定该笔记。
    expect(shouldRefreshCleanDraft(session, epoch, "note-other", "2026-01-02T00:00:00Z")).toBe(
      false,
    );
    expect(shouldRefreshCleanDraft(session, epoch, null, "2026-01-02T00:00:00Z")).toBe(false);
  });

  test("草稿未保存时绝不刷新（防覆盖本地编辑）", () => {
    const session = createNotePadDraftSession();
    startNewDraftSession(session, "note-1", "dirty", "2026-01-01T00:00:00Z");
    expect(shouldRefreshCleanDraft(session, session.epoch, "note-1", "2026-01-02T00:00:00Z")).toBe(
      false,
    );
  });
});

/**
 * R3 P0-3/P0-4/P1 回归模拟：以与 NotePad.tsx 相同的序号 + epoch/revision
 * 复核逻辑，用回调模拟延迟 IPC 返回，验证四条竞态场景（Astra 4.5 表）。
 */
describe("R3: opened 刷新 / 刷新乱序 / 延迟打开 / 旧保存失败隔离", () => {
  test("刚打开（opened）干净便签收到 notes-changed → 触发刷新", () => {
    const session = createNotePadDraftSession();
    // applyNote 的会话形态：opened + revision/savedRevision 均为 0（未编辑）。
    startNewDraftSession(session, "note-1", "opened", "2026-01-01T00:00:00Z");
    expect(session.revision).toBe(session.savedRevision);
    expect(shouldRefreshCleanDraft(session, session.epoch, "note-1", "2026-01-02T00:00:00Z")).toBe(
      true,
    );
    // 打开后开始编辑（dirty + revision 领先）则不再刷新。
    touchDraftRevision(session);
    session.status = "dirty";
    expect(shouldRefreshCleanDraft(session, session.epoch, "note-1", "2026-01-03T00:00:00Z")).toBe(
      false,
    );
  });

  test("两次刷新 V3/V4 乱序返回（V4 先返、V3 后返）→ 停留在 V4 不回滚", () => {
    const session = createNotePadDraftSession();
    startNewDraftSession(session, "note-1", "saved", "2026-01-01T00:00:00Z");
    const epochAtEvent = session.epoch;
    // 与 NotePad.tsx 同口径：每次发起刷新 seq+1，应用需 seq 仍最新且干净态复核通过。
    let refreshSeq = 0;
    let appliedText = "V1";
    const seqV3 = ++refreshSeq;
    const seqV4 = ++refreshSeq;
    const tryApply = (seq: number, text: string, updatedAt: string) => {
      if (seq !== refreshSeq) return false;
      if (!shouldRefreshCleanDraft(session, epochAtEvent, "note-1", updatedAt)) return false;
      session.loadedUpdatedAt = updatedAt;
      appliedText = text;
      return true;
    };
    // V4 先返：正常应用到 V4。
    expect(tryApply(seqV4, "V4", "2026-01-04T00:00:00Z")).toBe(true);
    expect(appliedText).toBe("V4");
    // V3 后返：序号已过期（且 updatedAt 不再领先），被拒，正文停留在 V4。
    expect(tryApply(seqV3, "V3", "2026-01-03T00:00:00Z")).toBe(false);
    expect(appliedText).toBe("V4");
    expect(session.loadedUpdatedAt).toBe("2026-01-04T00:00:00Z");
  });

  test("延迟 handleOpenNote(A) 在 resetDraft + 输入 fresh 后返回 → 丢弃，fresh 完好", () => {
    const session = createNotePadDraftSession();
    startNewDraftSession(session, "note-a", "opened", "2026-01-01T00:00:00Z");
    // 与 NotePad.tsx handleOpenNote 同口径：发起前记录三元组。
    let openSeq = 0;
    const reqEpoch = session.epoch;
    const reqRev = session.revision;
    const reqOpenSeq = ++openSeq;
    // IPC 在途期间：resetDraft（会话切换，序号+1）+ 输入 fresh（变脏，序号再+1）。
    startNewDraftSession(session, null, "empty");
    openSeq += 1;
    touchDraftRevision(session);
    session.status = "dirty";
    const freshRevision = session.revision;
    // 延迟返回：三元组复核必须全过才允许 applyNote，这里应被拒。
    const sessionNow = session;
    const stillCurrent =
      reqOpenSeq === openSeq && reqEpoch === sessionNow.epoch && reqRev === sessionNow.revision;
    expect(stillCurrent).toBe(false);
    // 未调用 applyNote：新草稿绑定/状态/revision 完好。
    expect(session.editingNoteId).toBeNull();
    expect(session.status).toBe("dirty");
    expect(session.revision).toBe(freshRevision);
  });

  test("A 保存失败在 resetDraft + 输入 fresh 后返回 → 新草稿仍保持 dirty 而非 saveFailed", () => {
    const session = createNotePadDraftSession();
    startNewDraftSession(session, "note-a", "opened", "2026-01-01T00:00:00Z");
    touchDraftRevision(session);
    session.status = "dirty";
    // A 的保存请求 epoch（handleSave 入口记录）。
    const epochAtSave = session.epoch;
    // IPC 在途期间：resetDraft + 输入 fresh。
    startNewDraftSession(session, null, "empty");
    touchDraftRevision(session);
    session.status = "dirty";
    // 与 NotePad.tsx handleSave catch 同口径：先校验 epoch 才写 saveFailed。
    const onSaveFailed = () => {
      if (!isCurrentEpoch(session, epochAtSave)) return;
      session.status = "saveFailed";
    };
    onSaveFailed();
    expect(session.status).toBe("dirty");
    expect(session.editingNoteId).toBeNull();
  });
});

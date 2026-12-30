/**
 * 便签草稿会话（epoch/revision 守卫）的纯逻辑层。
 *
 * 背景：便签保存经串行队列排队，IPC 往返期间用户可能已清空草稿、切换到
 * 另一篇笔记或回收窗口。若旧保存的 IPC 返回仍把 `editingNoteId` 写回，
 * 新草稿会被绑回旧笔记 ID（P0-D）；失焦保存与 900ms 自动保存双路入队
 * 还会重复 `createNote`（P1-B）。本模块把守卫状态与判定集中在一处，
 * `NotePad.tsx` 只负责把判定结果落到 React state，单测以回调模拟覆盖
 * 「延迟 IPC 返回 + 会话已切换」等竞态，无需 DOM/Tauri 环境。
 */
import type { SaveNoteRequest } from "../features/notes/types";

export type NotePadDraftStatus = "empty" | "opened" | "saved" | "dirty" | "saveFailed" | "copied";

export interface NotePadDraftSession {
  /** 单调递增的会话序号：清空/切换/打开/激活/回收等会话切换时 +1。 */
  epoch: number;
  /** 每次标题/正文改动 +1。 */
  revision: number;
  /** 已成功落盘到的 revision（随 epoch 重置为 0）。 */
  savedRevision: number;
  /** 当前草稿绑定的笔记 ID（createNote 成功后同步写入，不等 React commit）。 */
  editingNoteId: string | null;
  status: NotePadDraftStatus;
  /** 当前草稿已加载版本的时间戳，供干净态跨窗口刷新比对。 */
  loadedUpdatedAt: string | null;
}

export function createNotePadDraftSession(): NotePadDraftSession {
  return {
    epoch: 0,
    revision: 0,
    savedRevision: 0,
    editingNoteId: null,
    status: "empty",
    loadedUpdatedAt: null,
  };
}

/**
 * 开启新草稿会话：epoch +1 并重置 revision 计数，同步写入新会话的
 * 笔记 ID 与状态（调用方随后以相同值 setState，渲染层 ref 同步不回滚）。
 * 此后任何旧 epoch 的在途/排队任务一律不得再改动当前草稿绑定。
 */
export function startNewDraftSession(
  session: NotePadDraftSession,
  nextNoteId: string | null,
  nextStatus: NotePadDraftStatus,
  loadedUpdatedAt: string | null = null,
): number {
  session.epoch += 1;
  session.revision = 0;
  session.savedRevision = 0;
  session.editingNoteId = nextNoteId;
  session.status = nextStatus;
  session.loadedUpdatedAt = loadedUpdatedAt;
  return session.epoch;
}

export function isCurrentEpoch(session: NotePadDraftSession, epoch: number): boolean {
  return epoch === session.epoch;
}

/** 标题/正文产生一次改动时调用，使去重判定能识别「savedRevision 之后又有新输入」。 */
export function touchDraftRevision(session: NotePadDraftSession): void {
  session.revision += 1;
}

export type SaveTaskDecision =
  | { action: "stale"; revisionAtStart: number }
  | { action: "duplicate"; revisionAtStart: number }
  | { action: "run"; revisionAtStart: number };

/**
 * 队列轮到某保存任务执行时的判定（在任务真正执行时调用，而非入队时）：
 * - `stale`：会话已切换（epoch 不符），不发 IPC，绝不把新草稿绑回旧笔记；
 * - `duplicate`：当前 revision 不领先于已落盘 revision 且已有落盘身份
 *   （已绑定笔记或曾保存成功），不重复发 IPC（防失焦+自动保存双路重复 create）；
 * - `run`：正常保存；`revisionAtStart` 为本次落盘的目标 revision。
 */
export function resolveSaveTask(
  session: NotePadDraftSession,
  requestEpoch: number,
): SaveTaskDecision {
  const revisionAtStart = session.revision;
  if (requestEpoch !== session.epoch) return { action: "stale", revisionAtStart };
  if (
    revisionAtStart <= session.savedRevision &&
    (session.editingNoteId !== null || session.savedRevision > 0)
  ) {
    return { action: "duplicate", revisionAtStart };
  }
  return { action: "run", revisionAtStart };
}

/**
 * IPC 成功返回后的会话结算：仅当请求 epoch 仍是当前会话时才生效——
 * 立刻同步绑定返回的笔记 ID（不等 React commit，保证队列中下一个任务
 * 拿到真实 ID 走 updateNote 而不是再次 createNote），并把已保存
 * revision 推进到本次任务的 revisionAtStart。返回 false 表示过期返回
 * 已被丢弃（调用方不得据此改动当前草稿的绑定/状态；列表元数据更新不受限）。
 */
export function recordSaveSuccess(
  session: NotePadDraftSession,
  requestEpoch: number,
  revisionAtStart: number,
  noteId: string,
  noteUpdatedAt: string,
): boolean {
  if (requestEpoch !== session.epoch) return false;
  session.editingNoteId = noteId;
  session.savedRevision = Math.max(session.savedRevision, revisionAtStart);
  session.loadedUpdatedAt = noteUpdatedAt;
  return true;
}

/**
 * 干净便签跨窗口刷新判定（P1-C / R3 P0-3）：当前会话未变、无未落盘改动
 * （revision === savedRevision）、状态为已保存或刚打开未编辑（"opened"）、
 * 仍打开着同一笔记，且列表里该笔记的 updatedAt 晚于当前已加载版本时，
 * 才同步正文。刚打开的干净便签同样必须接收主窗口的跨窗口更新，
 * 否则用户在便签打开态继续编辑的是旧正文。
 */
export function shouldRefreshCleanDraft(
  session: NotePadDraftSession,
  epochAtEvent: number,
  currentNoteId: string | null,
  freshUpdatedAt: string,
): boolean {
  if (epochAtEvent !== session.epoch) return false;
  if (session.revision !== session.savedRevision) return false;
  if (session.status !== "saved" && session.status !== "opened") return false;
  if (!currentNoteId || currentNoteId !== session.editingNoteId) return false;
  if (!freshUpdatedAt) return false;
  return session.loadedUpdatedAt === null || freshUpdatedAt > session.loadedUpdatedAt;
}

/**
 * 便签保存请求构造：彻底省略 `tags` / `pinned`，只传标题/正文/分类，
 * 由后端以 `Option::None` 保留磁盘上最新标签与置顶状态，
 * 绝不用便签旧缓存覆写主窗口刚改过的标签/置顶。
 */
export function buildNotePadSaveRequest(input: {
  title: string;
  content: string;
  category: string;
}): SaveNoteRequest {
  return { title: input.title, content: input.content, category: input.category };
}

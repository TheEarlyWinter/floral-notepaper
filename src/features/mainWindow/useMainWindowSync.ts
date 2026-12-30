import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from "react";
import type { TFunction } from "i18next";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { showToast } from "../../components/Toast";
import { saveImageFromPath } from "../images/api";
import { insertTextAtCursor } from "../images/useImagePaste";
import {
  ackReminder,
  getErrorMessage,
  getFileModifiedTime,
  getNote,
  listCategories,
  listNotes,
  listReminders,
  readExternalFile,
} from "../notes/api";
import type { ExternalFile, Note, NoteMetadata, Reminder } from "../notes/types";
import { useExternalSync } from "../notes/useExternalSync";
import { getConfig, normalizeViewMode } from "../settings/api";
import type { AppConfig, ViewMode } from "../settings/types";
import { isCurrentWindowMaximized } from "../windows/controls";
import {
  TILE_WINDOW_CLOSED_EVENT,
  TILE_WINDOW_UNPINNED_EVENT,
  syncPinnedTileIds,
} from "../windows/tileWindowEvents";
import type { SaveState } from "./types";
import type { LoadEpoch } from "./useLoadEpoch";
import { flushActiveNoteSave, isSaveBusyForRefresh } from "./useNoteSaveQueue";

/**
 * `config-changed` 到达时是否应该切换当前视图模式：
 * 只有 `defaultViewMode` 相对上次应用值真的发生变化（或首次初始化 previous=null）时
 * 才返回归一化后的新模式；否则返回 null（调用方不得调用 setViewMode）。
 * 这样在源码/其它模式下改字号、主题等其它设置不会被强行弹回默认视图。
 */
export function resolveConfigChangedViewMode(
  previousApplied: ViewMode | null,
  nextDefaultViewMode: string | null | undefined,
): ViewMode | null {
  if (nextDefaultViewMode == null) return null;
  const normalized = normalizeViewMode(nextDefaultViewMode);
  if (previousApplied === null) return normalized;
  return previousApplied === normalized ? null : normalized;
}

export interface DroppedImageInsertionOptions {
  originNoteId: string;
  saveImages: (noteId: string) => Promise<string[]>;
  /** 异步保存完成后复核：仍停留在发起笔记且不是外部文件 */
  isStillTarget: (noteId: string) => boolean;
  /**
   * 可选：WYSIWYG 等模式接管插入；返回 true 表示已处理。
   * 第 3 参数 relativePaths 为干净的相对路径数组（与 markdownImage 同一批文件，顺序一致），
   * 供接管方逐张构造 image 节点，避免把多行 Markdown 整串当成单个 src；
   * 保留前两参数向后兼容旧回调实现。
   */
  onInsertDroppedImage?: (
    markdownImage: string,
    targetNoteId: string,
    relativePaths?: string[],
  ) => boolean;
  /** 沿用原有 textarea 插入；返回 false 表示当前没有可插入的编辑面 */
  insertIntoTextarea: (markdownImage: string) => boolean;
  markDirty: () => void;
  onError?: (error: unknown) => void;
}

export type DroppedImageOutcome = "inserted" | "handled" | "discarded" | "no-target" | "error";

/**
 * 原生拖图落盘后插入正文的完整流程：
 * 先把图片复制进笔记资源目录（异步），返回后再次核对仍停留在发起笔记且不是外部文件，
 * 绝不把图片插进期间切换到的另一篇笔记。
 *
 * 脏标纪律：
 * - WYSIWYG 接管（onInsertDroppedImage 返回 true）时，插入节点触发编辑器 onUpdate 已精准标脏一次，
 *   这里绝不再额外调 markDirty（否则一次拖图记两次 dirty）；
 * - textarea 路径插入成功才标脏（调用方传入走 markDirty 的实现，保证 editRevision 递增，
 *   自动保存防抖与保存队列能正确结算）。
 */
export async function insertDroppedImages(
  options: DroppedImageInsertionOptions,
): Promise<DroppedImageOutcome> {
  try {
    const rels = await options.saveImages(options.originNoteId);
    if (!options.isStillTarget(options.originNoteId)) return "discarded";
    const markdown = rels.map((rel) => `![](${rel})`).join("\n");
    if (options.onInsertDroppedImage?.(markdown, options.originNoteId, [...rels])) {
      // 编辑器接管插入：onUpdate 链已标脏，不再重复 markDirty。
      return "handled";
    }
    if (!options.insertIntoTextarea(markdown)) return "no-target";
    options.markDirty();
    return "inserted";
  } catch (error) {
    options.onError?.(error);
    return "error";
  }
}

export interface ExternalFileRefreshGuard {
  targetId: string;
  selectedId: string | null;
  editRevisionAtReadStart: number;
  editRevisionNow: number;
  saveState: SaveState;
}

/**
 * 外部文件轮询读完磁盘内容后、写回编辑器前的复核：
 * 目标未切换、读取期间没有新编辑，且处于已保存状态（非脏 / 保存中 / 错误）才允许应用。
 */
export function shouldApplyExternalFileRefresh(guard: ExternalFileRefreshGuard): boolean {
  return (
    guard.selectedId === guard.targetId &&
    guard.editRevisionNow === guard.editRevisionAtReadStart &&
    guard.saveState === "saved"
  );
}

export interface ExternalFilePollOptions {
  target: { id: string; filePath: string };
  getSelectedId: () => string | null;
  getSaveState: () => SaveState;
  getEditRevision: () => number;
  getContent: () => string;
  getKnownMtime: () => number;
  setKnownMtime: (mtime: number) => void;
  getFileModifiedTime: (path: string) => Promise<number>;
  readExternalFile: (path: string) => Promise<string>;
  applyExternalContent: (content: string) => void;
}

export type ExternalFilePollOutcome =
  | "ignored"
  | "unchanged"
  | "stale"
  | "same-content"
  | "applied";

/**
 * 外部文件轮询单轮：
 * - 读前记录目标路径与当前 revision；
 * - 只有读文件成功后才推进已见 mtime（读失败时同一 mtime 下一轮仍会重试）；
 * - 读完复核路径未变、未处于脏/保存中/错误、期间无新编辑才写回编辑器；
 * - 磁盘内容与编辑器一致时只补记 mtime，不重设正文（避免重置光标/选区）。
 */
export async function pollExternalFileChange(
  options: ExternalFilePollOptions,
): Promise<ExternalFilePollOutcome> {
  if (options.getSelectedId() !== options.target.id) return "ignored";
  if (options.getSaveState() !== "saved") return "ignored";

  let mtime: number;
  try {
    mtime = await options.getFileModifiedTime(options.target.filePath);
  } catch {
    return "ignored";
  }
  if (options.getSelectedId() !== options.target.id) return "ignored";
  if (options.getSaveState() !== "saved") return "ignored";
  if (mtime === options.getKnownMtime()) return "unchanged";

  const revisionAtReadStart = options.getEditRevision();
  let fileContent: string;
  try {
    fileContent = await options.readExternalFile(options.target.filePath);
  } catch {
    // 读失败：不推进 mtime，同一 mtime 下轮轮询继续重试
    return "ignored";
  }
  if (options.getSelectedId() !== options.target.id) return "ignored";
  // 读取成功后才推进已见 mtime
  options.setKnownMtime(mtime);

  if (
    !shouldApplyExternalFileRefresh({
      targetId: options.target.id,
      selectedId: options.getSelectedId(),
      editRevisionAtReadStart: revisionAtReadStart,
      editRevisionNow: options.getEditRevision(),
      saveState: options.getSaveState(),
    })
  ) {
    return "stale";
  }
  if (fileContent === options.getContent()) return "same-content";
  options.applyExternalContent(fileContent);
  return "applied";
}

export type ExternalLoadFlushResult = "ready" | "save-failed" | "unsaved";

export interface FlushBeforeExternalLoadOptions {
  /** 显式传入的保存回调（接线后优先使用） */
  saveCurrentNote?: (force?: boolean) => Promise<boolean>;
  /** 未显式传入时使用的保存队列登记入口 */
  flushRegistered?: (force?: boolean) => Promise<boolean>;
  waitForQueue: () => Promise<unknown>;
  getSaveState: () => SaveState;
}

/**
 * 打开外部文件 / 原生拖入文本之前冲刷当前脏笔记：
 * 复用串行保存队列（等待在途保存 + 把 dirty 落盘），保存失败或仍有未落盘修改时
 * 不允许继续加载外部文件，避免当前未保存内容被静默覆盖。
 */
export async function flushBeforeExternalFileLoad(
  options: FlushBeforeExternalLoadOptions,
): Promise<ExternalLoadFlushResult> {
  let saved = true;
  if (options.saveCurrentNote) {
    saved = await options.saveCurrentNote();
  } else if (options.flushRegistered) {
    saved = await options.flushRegistered();
  }
  if (!saved) return "save-failed";
  try {
    await options.waitForQueue();
  } catch {
    // 队列里的旧错误已在保存流程内提示过，这里只关心最终保存状态
  }
  if (isSaveBusyForRefresh(options.getSaveState())) return "unsaved";
  return "ready";
}

interface UseMainWindowSyncOptions {
  t: TFunction;
  loadEpoch: LoadEpoch;
  saveQueueRef: MutableRefObject<Promise<unknown>>;
  saveStateRef: MutableRefObject<SaveState>;
  selectedIdRef: MutableRefObject<string | null>;
  selectedNoteRef: MutableRefObject<NoteMetadata | null>;
  isExternalRef: MutableRefObject<boolean>;
  contentValueRef: MutableRefObject<string>;
  editRevisionRef: MutableRefObject<number>;
  externalFileMtimeRef: MutableRefObject<number>;
  lastExternalSaveRef: MutableRefObject<number>;
  windowLabelRef: MutableRefObject<string>;
  contentRef: RefObject<HTMLTextAreaElement | null>;
  handleSelectNoteRef: MutableRefObject<(id: string) => Promise<boolean>>;
  selectedExternalFile: ExternalFile | null;
  setIsLoading: (loading: boolean) => void;
  setSettingsConfig: Dispatch<SetStateAction<AppConfig | null>>;
  /**
   * 可选：设置管理侧的最新配置镜像引用。config-changed 合并时同步写回同一镜像，
   * 使主窗口 300ms 防抖持久化到期时能以最新配置为底叠加补丁（R3 P1 防回滚）。
   */
  latestSettingsConfigRef?: MutableRefObject<AppConfig | null>;
  setSavedDataDir: (dir: string | null) => void;
  setViewMode: (mode: ViewMode) => void;
  setNotes: Dispatch<SetStateAction<NoteMetadata[]>>;
  setCategories: Dispatch<SetStateAction<string[]>>;
  setCollapsedCategories: Dispatch<SetStateAction<Set<string>>>;
  setContent: (content: string) => void;
  setSaveState: (state: SaveState) => void;
  setSettingsOverlay: (overlay: boolean) => void;
  setPinnedTileIds: Dispatch<SetStateAction<Set<string>>>;
  setRemindersRefreshKey: Dispatch<SetStateAction<number>>;
  setIsMaximized: (maximized: boolean) => void;
  applyNote: (note: Note) => void;
  replaceNoteMetadata: (note: Note) => void;
  loadNote: (id: string) => Promise<boolean>;
  refreshNotes: () => Promise<NoteMetadata[]>;
  clearCurrentNote: () => void;
  loadExternalFile: (filePath: string) => Promise<void>;
  openAboutPanel: () => void;
  navPush: (noteId: string, title: string) => void;
  navReplaceCurrent: (noteId: string, title: string) => void;
  takeStartupFile: () => Promise<string | null>;
  /** 可选：打开外部文件 / 拖入文本前冲刷当前笔记（未传时复用保存队列登记的 saveCurrentNote） */
  saveCurrentNote?: (force?: boolean) => Promise<boolean>;
  /** 可选：拖图插入正文后标脏；未传时内联递增 editRevision 并置 dirty */
  markDirty?: () => void;
  /** 可选：原生拖入图片由 WYSIWYG 等模式接管插入；返回 true 表示已处理（第 3 参数为干净相对路径数组） */
  onInsertDroppedImage?: (
    markdownImage: string,
    targetNoteId: string,
    relativePaths?: string[],
  ) => boolean;
}

export function useMainWindowSync({
  t,
  loadEpoch,
  saveQueueRef,
  saveStateRef,
  selectedIdRef,
  selectedNoteRef,
  isExternalRef,
  contentValueRef,
  editRevisionRef,
  externalFileMtimeRef,
  lastExternalSaveRef,
  windowLabelRef,
  contentRef,
  handleSelectNoteRef,
  selectedExternalFile,
  setIsLoading,
  setSettingsConfig,
  latestSettingsConfigRef,
  setSavedDataDir,
  setViewMode,
  setNotes,
  setCategories,
  setCollapsedCategories,
  setContent,
  setSaveState,
  setSettingsOverlay,
  setPinnedTileIds,
  setRemindersRefreshKey,
  setIsMaximized,
  applyNote,
  replaceNoteMetadata,
  loadNote,
  refreshNotes,
  clearCurrentNote,
  loadExternalFile,
  openAboutPanel,
  navPush,
  navReplaceCurrent,
  takeStartupFile,
  saveCurrentNote,
  markDirty,
  onInsertDroppedImage,
}: UseMainWindowSyncOptions) {
  // 上一次已应用到当前视图的 defaultViewMode（参与 config-changed 比较，防止其它设置改动弹回默认视图）
  const appliedDefaultViewModeRef = useRef<ViewMode | null>(null);

  useEffect(() => {
    try {
      windowLabelRef.current = getCurrentWindow().label;
    } catch {
      windowLabelRef.current = "main";
    }
  }, [windowLabelRef]);

  useEffect(() => {
    let cancelled = false;

    async function bootstrap() {
      setIsLoading(true);
      try {
        const [loadedConfig, loadedNotes, loadedCategories] = await Promise.all([
          getConfig(),
          listNotes(),
          listCategories(),
        ]);
        if (cancelled) return;
        if (latestSettingsConfigRef) latestSettingsConfigRef.current = loadedConfig;
        setSettingsConfig(loadedConfig);
        setSavedDataDir(loadedConfig.dataDir);
        const initialViewMode = normalizeViewMode(loadedConfig.defaultViewMode);
        appliedDefaultViewModeRef.current = initialViewMode;
        setViewMode(initialViewMode);
        setNotes(loadedNotes);
        setCategories(loadedCategories);
        setCollapsedCategories(new Set(loadedCategories));
        if (loadedNotes[0]) {
          const note = await getNote(loadedNotes[0].id);
          if (!cancelled) {
            applyNote(note);
            navPush(note.id, note.title || "无标题笔记");
          }
        } else {
          clearCurrentNote();
        }

        if (!cancelled) {
          const startupFile = await takeStartupFile();
          if (!cancelled && startupFile) {
            await loadExternalFile(startupFile);
          }
        }
      } catch (error) {
        if (!cancelled) showToast(getErrorMessage(error));
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    }

    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [
    applyNote,
    clearCurrentNote,
    latestSettingsConfigRef,
    loadExternalFile,
    navPush,
    setCategories,
    setCollapsedCategories,
    setIsLoading,
    setNotes,
    setSavedDataDir,
    setSettingsConfig,
    setViewMode,
    takeStartupFile,
  ]);

  // config-changed：先把 payload（过滤 undefined）合并进主窗口 settingsConfig，
  // 再按需切换视图。合并不可省略——否则便签改的 surfaceFontSize 等字段主窗口
  // 不知道，之后主窗口再改主题/字体时整份回写会把旧字号写回覆盖。
  // 视图切换仍只有在 defaultViewMode 相对上次应用值真的变化（或首次初始化）时发生，
  // 防止在源码等模式下修改字号、主题等其它设置时被强行弹回默认视图。
  useEffect(() => {
    const unlisten = listen<AppConfig>("config-changed", (event) => {
      const payload = (event.payload ?? {}) as Partial<AppConfig>;
      const definedFields = Object.fromEntries(
        Object.entries(payload).filter(([, value]) => value !== undefined),
      ) as Partial<AppConfig>;
      if (latestSettingsConfigRef?.current) {
        // 同步写回设置管理侧的最新配置镜像：防抖定时器到期时以此为底合并，
        // 刚广播到的便签字号不会被主窗口旧快照写回（R3 P1）。
        const merged = { ...latestSettingsConfigRef.current, ...definedFields };
        latestSettingsConfigRef.current = merged;
        setSettingsConfig(merged);
      } else {
        setSettingsConfig((prev) =>
          prev ? { ...prev, ...definedFields } : (event.payload as AppConfig),
        );
        if (latestSettingsConfigRef && event.payload) {
          latestSettingsConfigRef.current = event.payload as AppConfig;
        }
      }
      const nextViewMode = resolveConfigChangedViewMode(
        appliedDefaultViewModeRef.current,
        event.payload?.defaultViewMode,
      );
      if (!nextViewMode) return;
      appliedDefaultViewModeRef.current = nextViewMode;
      setViewMode(nextViewMode);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [latestSettingsConfigRef, setSettingsConfig, setViewMode]);

  useEffect(() => {
    const unlisten = listen("notes-changed", () => {
      // 记录事件到达时的 epoch；其间用户一旦切换/加载了笔记，本次同步即过期，
      // 不再用过期的列表快照去改选中或回填内容，避免把选中"拉回"刚保存的旧笔记
      const epochAtEvent = loadEpoch.peek();
      const isStale = () => !loadEpoch.isCurrent(epochAtEvent);
      void refreshNotes()
        .then((loaded) => {
          if (isStale()) return;
          const currentId = selectedIdRef.current;
          if (!currentId) return;
          const stillExists = loaded.some((n) => n.id === currentId);
          if (stillExists) {
            void saveQueueRef.current.then(() => {
              if (isStale()) return;
              if (selectedIdRef.current !== currentId) return;
              if (!isSaveBusyForRefresh(saveStateRef.current)) {
                void getNote(currentId)
                  .then((note) => {
                    if (isStale()) return;
                    if (selectedIdRef.current !== currentId) return;
                    // dirty / saving / error 任一未落盘状态都不用磁盘旧正文覆盖编辑区
                    if (isSaveBusyForRefresh(saveStateRef.current)) {
                      return;
                    }
                    applyNote(note);
                    replaceNoteMetadata(note);
                    navReplaceCurrent(note.id, note.title || "无标题笔记");
                  })
                  .catch(() => undefined);
              }
            });
          } else if (selectedNoteRef.current) {
            if (loaded[0]) {
              void loadNote(loaded[0].id);
            } else {
              clearCurrentNote();
            }
          }
        })
        .catch(() => undefined);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [
    applyNote,
    clearCurrentNote,
    loadEpoch,
    loadNote,
    navReplaceCurrent,
    refreshNotes,
    replaceNoteMetadata,
    saveQueueRef,
    saveStateRef,
    selectedIdRef,
    selectedNoteRef,
  ]);

  useExternalSync({
    refreshNotes,
    getActiveNoteId: () => (!isExternalRef.current ? selectedIdRef.current : null),
    isDirty: () => isSaveBusyForRefresh(saveStateRef.current),
    getSyncEpoch: () => loadEpoch.peek(),
    onApplyNote: (note) => {
      applyNote(note);
      replaceNoteMetadata(note);
      navReplaceCurrent(
        note.id,
        note.title || t("common.untitledNote", { defaultValue: "无标题笔记" }),
      );
    },
    onActiveNoteDeleted: (loaded) => {
      if (!selectedNoteRef.current) return;
      if (loaded[0]) {
        void loadNote(loaded[0].id);
      } else {
        clearCurrentNote();
      }
    },
    onDirtyConflict: () => {
      showToast(
        t("main.externalSync.dirtyConflict", {
          defaultValue: "检测到外部笔记更改，已保留当前未保存的本地编辑",
        }),
        "warning",
      );
    },
    onRefreshReminders: async () => {
      setRemindersRefreshKey((key) => key + 1);
      await listReminders();
    },
  });

  useEffect(() => {
    function handleFocus() {
      void refreshNotes();
    }
    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, [refreshNotes]);

  useEffect(() => {
    const onResize = () => setSettingsOverlay(window.innerWidth < 1080);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [setSettingsOverlay]);

  // 打开外部文件 / 拖入文本前的保存屏障：复用串行保存队列冲刷当前脏笔记，
  // 保存失败或仍有未落盘修改时返回 false（调用方不得继续加载外部文件）
  const flushBeforeExternalLoad = useCallback(async (): Promise<boolean> => {
    const result = await flushBeforeExternalFileLoad({
      saveCurrentNote,
      flushRegistered: flushActiveNoteSave,
      waitForQueue: () => saveQueueRef.current,
      getSaveState: () => saveStateRef.current,
    });
    if (result === "ready") return true;
    if (result === "unsaved") {
      showToast(
        t("main.externalFile.openBlockedUnsaved", {
          defaultValue: "当前笔记仍有未保存的修改，已取消打开外部文件以防内容丢失",
        }),
        "warning",
      );
    }
    return false;
  }, [saveCurrentNote, saveQueueRef, saveStateRef, t]);

  useEffect(() => {
    const unlisten = listen<string>("open-external-file", (event) => {
      const filePath = event.payload;
      void (async () => {
        if (!(await flushBeforeExternalLoad())) return;
        await loadExternalFile(filePath);
      })();
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [flushBeforeExternalLoad, loadExternalFile]);

  useEffect(() => {
    const TEXT_RE = /\.(md|markdown|txt)$/i;
    const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;

    const markDroppedImageDirty = () => {
      if (markDirty) {
        markDirty();
        return;
      }
      // 未接线 markDirty 时的内联等价实现：与保存队列的 markDirty 一样递增 editRevision，
      // 这样自动保存防抖与保存中/失败结算都能感知到这次拖图插入
      if (!selectedIdRef.current) return;
      editRevisionRef.current += 1;
      saveStateRef.current = "dirty";
      setSaveState("dirty");
    };

    const unlisten = getCurrentWindow().onDragDropEvent((event) => {
      if (event.payload.type !== "drop") return;
      const textPaths: string[] = [];
      const imagePaths: string[] = [];

      for (const p of event.payload.paths) {
        if (TEXT_RE.test(p)) textPaths.push(p);
        else if (IMAGE_RE.test(p)) imagePaths.push(p);
      }

      for (const p of textPaths) {
        void (async () => {
          // 原生拖入文本同样先冲刷当前脏笔记，避免未保存修改被静默覆盖
          if (!(await flushBeforeExternalLoad())) return;
          await loadExternalFile(p);
        })();
      }

      if (imagePaths.length > 0 && selectedIdRef.current && !isExternalRef.current) {
        const originNoteId = selectedIdRef.current;
        void insertDroppedImages({
          originNoteId,
          saveImages: (targetNoteId) =>
            Promise.all(imagePaths.map((p) => saveImageFromPath(targetNoteId, p))),
          // 异步复制图片期间可能已经切换笔记或变成外部文件：绝不再插入
          isStillTarget: (targetNoteId) =>
            selectedIdRef.current === targetNoteId && !isExternalRef.current,
          onInsertDroppedImage,
          insertIntoTextarea: (markdown) => {
            const textarea = contentRef.current;
            if (!textarea) return false;
            insertTextAtCursor(textarea, setContent, markdown);
            return true;
          },
          markDirty: markDroppedImageDirty,
          onError: (error) => showToast(getErrorMessage(error)),
        });
      }
    });

    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [
    contentRef,
    editRevisionRef,
    flushBeforeExternalLoad,
    isExternalRef,
    loadExternalFile,
    markDirty,
    onInsertDroppedImage,
    saveStateRef,
    selectedIdRef,
    setContent,
    setSaveState,
  ]);

  useEffect(() => {
    const unlisten = listen<string>("open-note", (event) => {
      // 从便签/图谱等窗口打开笔记同样必须经过保存队列；直接 loadNote 会
      // 覆盖主窗口当前未落盘的内容。
      void handleSelectNoteRef.current(event.payload);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [handleSelectNoteRef]);

  useEffect(() => {
    const unlisten = listen("open-about-panel", () => {
      openAboutPanel();
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [openAboutPanel]);

  useEffect(() => {
    const unlisten = listen<string>("shortcut-register-failed", (event) => {
      showToast(event.payload, "warning");
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    const unlisten = listen<string>("app://quit-save-failed", (event) => {
      showToast(event.payload);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    const unlisten = listen<string>(TILE_WINDOW_CLOSED_EVENT, (event) => {
      setPinnedTileIds((previous) => syncPinnedTileIds(previous, event.payload, false));
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [setPinnedTileIds]);

  useEffect(() => {
    const unlisten = listen<string>(TILE_WINDOW_UNPINNED_EVENT, (event) => {
      setPinnedTileIds((previous) => syncPinnedTileIds(previous, event.payload, false));
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [setPinnedTileIds]);

  useEffect(() => {
    if (!selectedExternalFile) return;
    const target = { id: selectedExternalFile.id, filePath: selectedExternalFile.filePath };

    const interval = window.setInterval(() => {
      // 窗口隐藏（托盘/最小化）时跳过探测，恢复可见后 1s 内自动追上
      if (document.visibilityState === "hidden") return;
      if (Date.now() - lastExternalSaveRef.current < 2000) return;
      void pollExternalFileChange({
        target,
        getSelectedId: () => selectedIdRef.current,
        getSaveState: () => saveStateRef.current,
        getEditRevision: () => editRevisionRef.current,
        getContent: () => contentValueRef.current,
        getKnownMtime: () => externalFileMtimeRef.current,
        setKnownMtime: (mtime) => {
          externalFileMtimeRef.current = mtime;
        },
        getFileModifiedTime,
        readExternalFile,
        applyExternalContent: (fileContent) => {
          editRevisionRef.current += 1;
          contentValueRef.current = fileContent;
          saveStateRef.current = "saved";
          setContent(fileContent);
          setSaveState("saved");
        },
      }).catch(() => undefined);
    }, 1000);

    return () => window.clearInterval(interval);
  }, [
    contentValueRef,
    editRevisionRef,
    externalFileMtimeRef,
    lastExternalSaveRef,
    saveStateRef,
    selectedExternalFile,
    selectedIdRef,
    setContent,
    setSaveState,
  ]);

  useEffect(() => {
    // 送达确认制：收到事件 → 展示并打开笔记 → ack 后才算送达。
    // ack 失败或窗口/页面未就绪时错过的事件，由调度器下轮重投 +
    // 下方补偿拉取兜底，提醒不会被静默丢弃。
    const ackedIds = new Set<string>();
    const handleDue = async (reminder: Reminder) => {
      if (ackedIds.has(reminder.id)) return;
      ackedIds.add(reminder.id);
      showToast(`提醒：${reminder.message}`, "warning");
      const opened = reminder.noteId ? await handleSelectNoteRef.current(reminder.noteId) : true;
      if (!opened) {
        // 当前笔记保存失败或目标笔记无法打开时，不确认送达；下轮会重投。
        ackedIds.delete(reminder.id);
        return;
      }
      try {
        await ackReminder(reminder.id);
      } catch {
        // ack 失败保持未确认，调度器下轮会重新投递
        ackedIds.delete(reminder.id);
      }
    };
    const unlisten = listen<Reminder>("reminder://due", (event) => {
      void handleDue(event.payload);
    });
    // 补偿拉取：页面挂载后补齐窗口/页面未就绪时错过的事件
    void (async () => {
      try {
        const now = Date.now();
        const due = (await listReminders()).filter(
          (reminder) => !reminder.notified && new Date(reminder.remindAt).getTime() <= now,
        );
        for (const reminder of due) {
          await handleDue(reminder);
        }
      } catch {
        // 拉取失败静默：调度器仍会持续投递，不阻塞启动
      }
    })();
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [handleSelectNoteRef]);

  useEffect(() => {
    void isCurrentWindowMaximized().then(setIsMaximized);
    const unlisten = getCurrentWindow().onResized(() => {
      void isCurrentWindowMaximized().then(setIsMaximized);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [setIsMaximized]);
}

import { useCallback, useEffect, useRef, useState } from "react";
import type { FocusEvent, MouseEvent } from "react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { createNote, getErrorMessage, getNote, listNotes, updateNote } from "../features/notes/api";
import { useExternalSync } from "../features/notes/useExternalSync";
import { handleListEnterKeyDown } from "../features/mainWindow/listContinuation";
import { useImagePaste } from "../features/images/useImagePaste";
import { useImageBaseDir } from "../features/images/useImageBaseDir";
import { reportInstallPreparation } from "../features/update/api";
import type { UpdateInstallPrepareRequest } from "../features/update/types";
import { showToast } from "./Toast";
import type { Note, NoteMetadata } from "../features/notes/types";
import { countNoteChars, metadataFromNote } from "../features/notes/noteUtils";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  animateCurrentWindowBounds,
  destroyCurrentWindow,
  getCurrentWindowBounds,
  getCurrentWindowScaleFactor,
  recycleCurrentNotepad,
  setCurrentWindowAlwaysOnBottom,
  setCurrentWindowAlwaysOnTop,
  setCurrentWindowMinimumSize,
  showCurrentWindow,
  startCurrentWindowDrag,
  startCurrentWindowDragWithOffset,
  startCurrentWindowResize,
} from "../features/windows/controls";
import type { ResizeDirection } from "../features/windows/controls";
import { getConfig, updateSurfaceFontSize } from "../features/settings/api";
import {
  isEquivalentAfterSaveNormalization,
  normalizeContentForSave,
  resolveContentSaveOptions,
} from "../features/mainWindow/contentNormalization";
import { clampEditorFontSize, useCtrlWheelZoom } from "../features/mainWindow/editorZoom";
import {
  DEFAULT_TILE_COLOR,
  normalizeTileColor,
  resolveTileColor,
} from "../features/settings/tileColor";
import type { AppConfig, TileColorMode } from "../features/settings/types";
import {
  shouldEnterPadFromTileOnDoubleClick,
  shouldReturnToTileAfterManualSave,
  shouldSaveBeforeSwitchingToTile,
} from "../features/windows/noteSurfaceSavePolicy";
import {
  NOTE_SURFACE_ACTION_EVENT,
  surfaceActionFromEvent,
} from "../features/windows/surfaceActions";
import {
  NOTE_SURFACE_MODE_EVENT,
  SURFACE_WINDOW_MIN_SIZES,
  getSurfaceTargetBounds,
  getSurfaceWindowLayer,
  surfaceModeFromEvent,
} from "../features/windows/surfaceMode";
import type { NoteSurfaceMode } from "../features/windows/surfaceMode";
import {
  emitTileWindowUnpinned,
  tileSurfaceModeUnpinNoteId,
} from "../features/windows/tileWindowEvents";
import {
  isTileControlTarget,
  resolveTileCopyText,
  shouldStartTileWindowDrag,
} from "../features/windows/tileInteraction";
import {
  buildNotePadSaveRequest,
  createNotePadDraftSession,
  isCurrentEpoch,
  recordSaveSuccess,
  resolveSaveTask,
  shouldRefreshCleanDraft,
  startNewDraftSession as startDraftSessionState,
  touchDraftRevision,
  type NotePadDraftSession,
  type NotePadDraftStatus,
} from "./notePadDraftSession";
import { NotepadOpenPanel } from "./NotepadOpenPanel";
import { Tile } from "./Tile";
import { WikiLinkAutocomplete, useWikiLinkAutocomplete } from "./WikiLinkAutocomplete";

type OpenMode = "new" | "open";
type NotePadStatus = NotePadDraftStatus;

interface NotePadProps {
  initialNoteId?: string;
  initialSurfaceMode?: NoteSurfaceMode;
  initialAutoSave?: boolean;
  initialTileColor?: string;
}

const surfaceResizeHandles: Array<{
  direction: ResizeDirection;
  className: string;
  size: string;
}> = [
  {
    direction: "NorthWest",
    size: "w-8 h-8",
    className: "top-0 left-0 cursor-nwse-resize",
  },
  {
    direction: "NorthEast",
    size: "w-5 h-5",
    className: "top-0 right-0 cursor-nesw-resize",
  },
  {
    direction: "SouthWest",
    size: "w-8 h-8",
    className: "bottom-0 left-0 cursor-nesw-resize",
  },
  {
    direction: "SouthEast",
    size: "w-5 h-5",
    className: "bottom-0 right-0 cursor-nwse-resize",
  },
];

const TILE_DRAG_START_THRESHOLD_PX = 5;

async function applySurfaceWindowLayer(
  surfaceMode: NoteSurfaceMode,
  tileDesktopOnly: boolean,
): Promise<void> {
  if (getSurfaceWindowLayer(surfaceMode, tileDesktopOnly) === "desktop") {
    await setCurrentWindowAlwaysOnTop(false);
    await setCurrentWindowAlwaysOnBottom(true);
    return;
  }

  await setCurrentWindowAlwaysOnBottom(false);
  await setCurrentWindowAlwaysOnTop(true);
}

function SurfaceResizeHandles() {
  return (
    <>
      {surfaceResizeHandles.map((handle) => (
        <div
          key={handle.direction}
          aria-hidden="true"
          data-surface-resize-handle="true"
          data-resize-direction={handle.direction}
          onMouseDown={(event) => {
            event.stopPropagation();
            void startCurrentWindowResize(handle.direction).catch(() => undefined);
          }}
          className={`absolute ${handle.size} opacity-0 ${handle.className}`}
        />
      ))}
    </>
  );
}

export function NotePad({
  initialNoteId,
  initialSurfaceMode = "pad",
  initialAutoSave = true,
  initialTileColor = DEFAULT_TILE_COLOR,
}: NotePadProps) {
  const { t } = useTranslation();
  const [surfaceMode, setSurfaceMode] = useState<NoteSurfaceMode>(initialSurfaceMode);
  const [mode, setMode] = useState<OpenMode>("new");
  const [notes, setNotes] = useState<NoteMetadata[]>([]);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [status, setStatus] = useState<NotePadStatus>("empty");
  const [noteSurfaceAutoSave, setNoteSurfaceAutoSave] = useState(initialAutoSave);
  const [tileColorRaw, setTileColorRaw] = useState(normalizeTileColor(initialTileColor));
  const [tileColorMode, setTileColorMode] = useState<TileColorMode>("system");
  const [surfaceFontSize, setSurfaceFontSize] = useState(14);
  const [ctrlWheelZoom, setCtrlWheelZoom] = useState(true);
  const [tileRenderMarkdown, setTileRenderMarkdown] = useState(false);
  const [preserveBlankLines, setPreserveBlankLines] = useState(false);
  const [tileDesktopOnly, setTileDesktopOnly] = useState<boolean | null>(null);
  const [tileDoubleClickToEdit, setTileDoubleClickToEdit] = useState(false);
  const [tileSaveReturnsToPin, setTileSaveReturnsToPin] = useState(false);
  const [imageCompressWebp, setImageCompressWebp] = useState(true);
  const [imageCompressQuality, setImageCompressQuality] = useState(0.85);
  const [tileColor, setTileColor] = useState(() =>
    resolveTileColor("system", normalizeTileColor(initialTileColor)),
  );
  const [isExiting, setIsExiting] = useState(false);
  const pendingCloseRef = useRef(false);
  const configRef = useRef<AppConfig | null>(null);
  const configSaveTimerRef = useRef<number | undefined>(undefined);
  // 900ms 自动保存定时器与失焦零延时定时器的句柄：blur/手动保存触发与会话切换时一并取消，
  // 防止旧定时器在切换后的新草稿上重复入队保存（P1-B）。
  const autoSaveTimerRef = useRef<number | undefined>(undefined);
  const blurSaveTimerRef = useRef<number | undefined>(undefined);
  // Ctrl+滚轮字号：防抖中待提交字号 + 单调请求序号（P1-D 双向同步防回写）。
  const pendingSurfaceFontSizeRef = useRef<number | null>(null);
  const fontSaveSeqRef = useRef(0);
  // 草稿会话守卫（epoch/revision/已保存 revision/已加载版本时间戳，见 notePadDraftSession）。
  const draftSessionRef = useRef<NotePadDraftSession | null>(null);
  if (draftSessionRef.current === null) {
    draftSessionRef.current = createNotePadDraftSession();
  }
  const draftSession = draftSessionRef.current;
  const surfaceFontSizeRef = useRef(surfaceFontSize);
  surfaceFontSizeRef.current = surfaceFontSize;
  const titleRef = useRef<HTMLInputElement>(null);
  const contentRef = useRef<HTMLTextAreaElement>(null);
  const tileDragIntentRef = useRef<{ x: number; y: number } | null>(null);
  const windowLabelRef = useRef("");
  const contentValueRef = useRef(content);
  contentValueRef.current = content;
  const titleValueRef = useRef(title);
  titleValueRef.current = title;
  // 会话绑定/状态与渲染 state 同步（store 写法沿用既有 ref 同步模式）；
  // IPC 返回等同步写入由 notePadDraftSession 函数直接改 session 字段，
  // 并紧跟同值 setState，保证 commit 前队列任务已能读到真实 ID。
  draftSession.editingNoteId = editingNoteId;
  draftSession.status = status;
  const surfaceModeRef = useRef(surfaceMode);
  surfaceModeRef.current = surfaceMode;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const notesRef = useRef(notes);
  notesRef.current = notes;
  // 串行保存队列：自动保存与关闭/退出保存并发时，后发请求排队等待前一个
  // 完成，避免旧快照后写覆盖新快照（与主窗口 saveQueueRef 同一设计）。
  const saveQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const tileColorModeRef = useRef(tileColorMode);
  tileColorModeRef.current = tileColorMode;
  const tileColorRawRef = useRef(tileColorRaw);
  tileColorRawRef.current = tileColorRaw;
  const tileDesktopOnlyRef = useRef(false);
  const isStandby = useRef(
    typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("standby") === "1",
  );
  // 窗口位于池中（standby 预热或已回收隐藏）时为 true：
  // 休眠期间跳过笔记列表拉取，激活时统一刷新
  const dormantRef = useRef(isStandby.current);
  const hasEnteredOnce = useRef(false);
  // 跨窗口刷新单调序号：每次发起刷新、会话切换、输入变脏时 +1。V4 先返、V3 后返时
  // V3 的序号已过期，绝不把正文回滚成 V3（R3 P0-3）。
  const refreshSeqRef = useRef(0);
  // 打开笔记单调序号：延迟 handleOpenNote / 初始化加载返回时与 epoch+revision
  // 一起复核，期间会话切换或开始输入新草稿即丢弃旧加载（R3 P0-4）。
  const openSeqRef = useRef(0);

  // 取消待执行的自动/失焦保存定时器（会话切换、blur、手动保存与卸载时调用）。
  const clearDraftSaveTimers = useCallback(() => {
    if (autoSaveTimerRef.current !== undefined) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = undefined;
    }
    if (blurSaveTimerRef.current !== undefined) {
      window.clearTimeout(blurSaveTimerRef.current);
      blurSaveTimerRef.current = undefined;
    }
  }, []);

  /**
   * 会话切换的统一入口（清空草稿/切换或打开笔记/激活窗口/回收/外部同步应用）：
   * 先递增 epoch 并同步会话绑定与状态、清掉待执行定时器，再由调用方以同值
   * setState 落渲染（渲染层 ref 同步不会回滚刚写入的会话字段）。
   */
  const startNewDraftSession = useCallback(
    (
      nextNoteId: string | null,
      nextStatus: NotePadStatus,
      snapshot?: { title: string; content: string },
      loadedUpdatedAt: string | null = null,
    ) => {
      // 会话切换统一作废在途刷新/打开序号：旧异步返回不得覆盖新草稿（R3 P0-3/P0-4）。
      refreshSeqRef.current += 1;
      openSeqRef.current += 1;
      startDraftSessionState(draftSessionRef.current!, nextNoteId, nextStatus, loadedUpdatedAt);
      if (snapshot) {
        titleValueRef.current = snapshot.title;
        contentValueRef.current = snapshot.content;
      }
      clearDraftSaveTimers();
    },
    [clearDraftSaveTimers],
  );

  // 标题/正文改动的统一标脏入口：revision +1 并同步会话状态，防保存去重误判。
  // 输入变脏同时作废在途刷新/打开序号（R3 P0-3/P0-4）：旧异步返回绝不覆盖新输入。
  const markDraftDirty = useCallback(() => {
    refreshSeqRef.current += 1;
    openSeqRef.current += 1;
    touchDraftRevision(draftSessionRef.current!);
    draftSessionRef.current!.status = "dirty";
    setStatus("dirty");
  }, []);

  const statusLabel = useMemo<Record<NotePadStatus, string>>(
    () => ({
      empty: t("notepad.status.empty", { defaultValue: "空" }),
      opened: t("notepad.status.opened", { defaultValue: "已打开" }),
      saved: t("notepad.status.saved", { defaultValue: "已保存" }),
      dirty: t("notepad.status.unsaved", { defaultValue: "未保存" }),
      saveFailed: t("notepad.status.saveFailed", { defaultValue: "保存失败" }),
      copied: t("notepad.status.copied", { defaultValue: "已复制" }),
    }),
    [t],
  );
  const tabLabels = useMemo(
    () => ({
      new: t("notepad.tab.new", { defaultValue: "新建" }),
      edit: t("notepad.tab.edit", { defaultValue: "编辑" }),
      open: t("notepad.tab.open", { defaultValue: "打开" }),
    }),
    [t],
  );

  const refreshNotes = useCallback(async () => {
    // 池中休眠的窗口不拉取笔记列表，激活时会统一刷新
    if (dormantRef.current) return [] as NoteMetadata[];
    const loadedNotes = await listNotes();
    setNotes(loadedNotes);
    return loadedNotes;
  }, []);

  const applyNote = useCallback(
    (note: Note) => {
      // 打开指定笔记属会话切换：先递增 epoch 并同步绑定，旧保存返回不得再绑回。
      startNewDraftSession(
        note.id,
        "opened",
        { title: note.title, content: note.content },
        note.updatedAt,
      );
      setEditingNoteId(note.id);
      setTitle(note.title);
      setContent(note.content);
      setMode("new");
      setStatus("opened");
    },
    [startNewDraftSession],
  );

  useEffect(() => {
    let cancelled = false;

    async function bootstrap() {
      try {
        const [loadedConfig] = await Promise.all([getConfig(), refreshNotes()]);
        if (!cancelled) {
          configRef.current = loadedConfig;
          setNoteSurfaceAutoSave(loadedConfig.noteSurfaceAutoSave);
          setSurfaceFontSize(loadedConfig.surfaceFontSize ?? 14);
          setCtrlWheelZoom(loadedConfig.ctrlWheelZoom ?? true);
          setTileRenderMarkdown(loadedConfig.tileRenderMarkdown ?? false);
          setPreserveBlankLines(loadedConfig.preserveBlankLines ?? false);
          const desktopOnly = loadedConfig.tileDesktopOnly ?? false;
          tileDesktopOnlyRef.current = desktopOnly;
          setTileDesktopOnly(desktopOnly);
          setTileDoubleClickToEdit(loadedConfig.tileDoubleClickToEdit ?? false);
          setTileSaveReturnsToPin(loadedConfig.tileSaveReturnsToPin ?? false);
          setImageCompressWebp(loadedConfig.imageCompressWebp ?? true);
          setImageCompressQuality(loadedConfig.imageCompressQuality ?? 0.85);
          setTileColorRaw(normalizeTileColor(loadedConfig.tileColor));
          setTileColorMode(loadedConfig.tileColorMode ?? "system");
          setTileColor(
            resolveTileColor(loadedConfig.tileColorMode ?? "system", loadedConfig.tileColor),
          );
        }
        if (initialNoteId) {
          // 初始化加载守卫（R3 P0-4）：记录发起时的 epoch/revision/打开序号，
          // IPC 返回前若用户已重置草稿或开始输入新草稿，旧加载绝不覆盖。
          const sessionAtLoad = draftSessionRef.current!;
          const reqEpoch = sessionAtLoad.epoch;
          const reqRev = sessionAtLoad.revision;
          const reqOpenSeq = openSeqRef.current;
          const note = await getNote(initialNoteId);
          const session = draftSessionRef.current!;
          if (
            !cancelled &&
            reqOpenSeq === openSeqRef.current &&
            reqEpoch === session.epoch &&
            reqRev === session.revision
          ) {
            applyNote(note);
          }
        }
      } catch (error) {
        if (!cancelled) showToast(getErrorMessage(error));
      }
    }

    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [applyNote, initialNoteId, refreshNotes]);

  useEffect(() => {
    const unlisten = listen("notes-changed", () => {
      // 记录事件到达时的会话 epoch 与刷新序号；列表刷新/正文拉取期间会话一旦
      // 切换、输入变脏或有更新的刷新发起，本次同步即过期（R3 P0-3 防乱序回滚）。
      const epochAtEvent = draftSessionRef.current!.epoch;
      const seq = ++refreshSeqRef.current;
      void refreshNotes()
        .then((loaded) => {
          const session = draftSessionRef.current!;
          const currentId = session.editingNoteId;
          const fresh = currentId ? loaded.find((n) => n.id === currentId) : undefined;
          if (!fresh) return;
          // 干净态（已保存/刚打开未编辑）才同步主窗口刚改的正文/标题，避免继续在旧正文上编辑（P1-C）。
          if (!shouldRefreshCleanDraft(session, epochAtEvent, currentId, fresh.updatedAt)) return;
          void getNote(currentId!)
            .then((note) => {
              const latest = draftSessionRef.current!;
              // 双重守卫：序号仍是最新，且再次复核干净态（防 V4 先返、V3 后返回滚正文）。
              if (seq !== refreshSeqRef.current) return;
              if (!shouldRefreshCleanDraft(latest, epochAtEvent, currentId, note.updatedAt)) {
                return;
              }
              latest.loadedUpdatedAt = note.updatedAt;
              if (
                note.title === titleValueRef.current &&
                isEquivalentAfterSaveNormalization(
                  contentValueRef.current,
                  note.content,
                  resolveContentSaveOptions(configRef.current),
                )
              ) {
                return;
              }
              applyNote(note);
            })
            .catch(() => undefined);
        })
        .catch(() => undefined);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [applyNote, refreshNotes]);

  useExternalSync({
    refreshNotes,
    getActiveNoteId: () =>
      !dormantRef.current && (surfaceModeRef.current === "tile" || modeRef.current === "new")
        ? draftSessionRef.current!.editingNoteId
        : null,
    isDirty: () =>
      draftSessionRef.current!.status === "dirty" ||
      draftSessionRef.current!.status === "saveFailed",
    onApplyNote: (note) => {
      if (
        note.title === titleValueRef.current &&
        isEquivalentAfterSaveNormalization(
          contentValueRef.current,
          note.content,
          resolveContentSaveOptions(configRef.current),
        )
      ) {
        return;
      }
      // 外部同步应用属会话切换：递增 epoch 并重置 revision 计数，
      // 过期保存返回不得把刚应用的外部版本绑回旧草稿状态。
      startNewDraftSession(
        note.id,
        "opened",
        { title: note.title, content: note.content },
        note.updatedAt,
      );
      setEditingNoteId(note.id);
      setTitle(note.title);
      setContent(note.content);
      setStatus("opened");
    },
    onDirtyConflict: () => {
      showToast(
        t("main.externalSync.dirtyConflict", {
          defaultValue: "检测到外部笔记更改，已保留当前未保存的本地编辑",
        }),
        "warning",
      );
    },
  });

  useEffect(() => {
    if (isStandby.current) return;
    let cancelled = false;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (!cancelled) {
          hasEnteredOnce.current = true;
          void showCurrentWindow()
            .then(() => contentRef.current?.focus())
            .catch(() => undefined);
        }
      });
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const unlisten = listen<Partial<AppConfig>>("config-changed", (event) => {
      // 正有未落盘的本地字号缩放防抖时，本窗口视角的 surfaceFontSize 以 pending 为准：
      // 外部旧事件不得冲掉正在连续滚动的新字号（P1-D）。
      const hasPendingFontSize = pendingSurfaceFontSizeRef.current !== null;
      if (configRef.current) {
        // 将 payload 全部非 undefined 字段完整合并进 configRef，避免只同步少数字段
        // 时 tileColor/tileRenderMarkdown 等字段在后续整份回写时被旧值覆盖。
        const definedFields = Object.fromEntries(
          Object.entries(event.payload).filter(([, value]) => value !== undefined),
        ) as Partial<AppConfig>;
        if (hasPendingFontSize) delete definedFields.surfaceFontSize;
        configRef.current = { ...configRef.current, ...definedFields };
      }
      const mode = event.payload.tileColorMode ?? tileColorModeRef.current;
      const raw = event.payload.tileColor ?? tileColorRawRef.current;
      setTileColorMode(mode);
      setTileColorRaw(normalizeTileColor(raw));
      setTileColor(resolveTileColor(mode, raw));
      if (!hasPendingFontSize && event.payload.surfaceFontSize != null)
        setSurfaceFontSize(event.payload.surfaceFontSize);
      if (event.payload.tileRenderMarkdown != null)
        setTileRenderMarkdown(event.payload.tileRenderMarkdown);
      if (event.payload.preserveBlankLines != null)
        setPreserveBlankLines(event.payload.preserveBlankLines);
      if (event.payload.tileDesktopOnly != null) {
        tileDesktopOnlyRef.current = event.payload.tileDesktopOnly;
        setTileDesktopOnly(event.payload.tileDesktopOnly);
      }
      if (event.payload.tileDoubleClickToEdit != null)
        setTileDoubleClickToEdit(event.payload.tileDoubleClickToEdit);
      if (event.payload.tileSaveReturnsToPin != null)
        setTileSaveReturnsToPin(event.payload.tileSaveReturnsToPin);
      if (event.payload.noteSurfaceAutoSave != null)
        setNoteSurfaceAutoSave(event.payload.noteSurfaceAutoSave);
      if (event.payload.imageCompressWebp != null)
        setImageCompressWebp(event.payload.imageCompressWebp);
      if (event.payload.imageCompressQuality != null)
        setImageCompressQuality(event.payload.imageCompressQuality);
      if (event.payload.ctrlWheelZoom != null) setCtrlWheelZoom(event.payload.ctrlWheelZoom);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    if (tileColorMode !== "system") return;
    const observer = new MutationObserver(() => {
      setTileColor(resolveTileColor("system", tileColorRaw));
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, [tileColorMode, tileColorRaw]);

  useEffect(() => {
    let myLabel = "";
    try {
      myLabel = getCurrentWindow().label;
      windowLabelRef.current = myLabel;
    } catch {
      // not in Tauri environment (tests)
    }

    const unlisten = listen<string>("notepad:activate", (event) => {
      if (event.payload !== myLabel) return;

      isStandby.current = false;
      dormantRef.current = false;
      hasEnteredOnce.current = true;
      // 窗口激活属会话切换：递增 epoch 并同步清理绑定/状态，
      // 激活前在途的旧保存返回不得把新草稿绑回旧笔记。
      startNewDraftSession(null, "empty", { title: "", content: "" }, null);
      setEditingNoteId(null);
      setTitle("");
      setContent("");
      setMode("new");
      setStatus("empty");
      setIsExiting(false);
      setSurfaceMode("pad");
      void refreshNotes().catch(() => undefined);
      void showCurrentWindow()
        .then(() => contentRef.current?.focus())
        .catch(() => undefined);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [refreshNotes, startNewDraftSession]);

  // 当前会话草稿的笔记快照：过期/去重任务不发 IPC 时，调用方仍需要
  // 一个与当前草稿绑定的返回值（如手动保存后的回图判定需真实 ID）。
  const currentDraftNoteSnapshot = useCallback((): Note => {
    const session = draftSessionRef.current!;
    const meta = session.editingNoteId
      ? notesRef.current.find((n) => n.id === session.editingNoteId)
      : undefined;
    return {
      id: session.editingNoteId ?? "",
      title: titleValueRef.current,
      content: contentValueRef.current,
      fileName: meta?.fileName ?? "",
      category: meta?.category ?? "收件箱",
      createdAt: meta?.createdAt ?? "",
      updatedAt: session.loadedUpdatedAt ?? meta?.updatedAt ?? "",
      wordCount: meta?.wordCount ?? 0,
      tags: meta?.tags ?? [],
      pinned: meta?.pinned ?? false,
    };
  }, []);

  const saveNote = useCallback(async () => {
    // 入队时先记录会话 epoch：任务执行与 IPC 返回都要与当前 epoch 核对（P0-D）。
    const requestEpoch = draftSessionRef.current!.epoch;
    // 手动/失焦保存触发即取消待执行的 900ms 自动保存，避免双路重复入队（P1-B）。
    if (autoSaveTimerRef.current !== undefined) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = undefined;
    }
    const run = async (): Promise<Note> => {
      const session = draftSessionRef.current!;
      // 任务真正执行时判定：会话已切换（stale）不发 IPC；
      // revision 未领先已落盘版本（duplicate）不重复发 IPC。
      const decision = resolveSaveTask(session, requestEpoch);
      if (decision.action !== "run") {
        return currentDraftNoteSnapshot();
      }
      const revisionAtStart = decision.revisionAtStart;
      const currentNoteId = session.editingNoteId;
      const existingNote = notesRef.current.find((n) => n.id === currentNoteId);
      const existingCategory = existingNote?.category ?? "收件箱";
      // 任务真正执行时读取最新内容，避免排队期间旧闭包覆盖新输入
      const savedContent = contentValueRef.current;
      const savedTitle = titleValueRef.current;
      // 保存规范化只作用于落盘副本，编辑缓冲保持原样（不扰动光标）；
      // 回环等价判定见上方 onApplyNote。
      const contentToSave = normalizeContentForSave(
        savedContent,
        resolveContentSaveOptions(configRef.current),
      );
      // 省略 tags/pinned：后端 Option::None 保留磁盘最新标签/置顶，
      // 绝不用便签旧缓存覆写主窗口刚改过的值（P1-C）。
      const request = buildNotePadSaveRequest({
        title: savedTitle,
        content: contentToSave,
        category: existingCategory,
      });
      const note = currentNoteId
        ? await updateNote(currentNoteId, request)
        : await createNote(request);

      // IPC 返回结算：仅当仍是当前会话（epoch 未变）才允许改动草稿绑定与状态；
      // 过期返回绝不能把新草稿绑回旧笔记 ID（P0-D）。首次 create 成功时
      // 同步写入真实 ID（recordSaveSuccess），排队的下一个任务因此走 update。
      const appliedToCurrentDraft = recordSaveSuccess(
        session,
        requestEpoch,
        revisionAtStart,
        note.id,
        note.updatedAt,
      );

      // 左侧/内部笔记列表元数据总是安全更新（过期笔记也应出现在列表中）。
      setNotes((current) => {
        const metadata = metadataFromNote(note);
        const exists = current.some((item) => item.id === note.id);
        const next = exists
          ? current.map((item) => (item.id === note.id ? metadata : item))
          : [metadata, ...current];
        return [...next].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
      });

      if (appliedToCurrentDraft) {
        setEditingNoteId(note.id);
        // 保存期间是否有新输入（任务执行时的快照 vs 当前最新值）
        const contentChanged =
          contentValueRef.current !== savedContent || titleValueRef.current !== savedTitle;
        const nextStatus: NotePadStatus = contentChanged ? "dirty" : "saved";
        session.status = nextStatus;
        setStatus(nextStatus);
      }
      return note;
    };
    const enqueued = saveQueueRef.current.then(run, run);
    saveQueueRef.current = enqueued.catch(() => undefined);
    return enqueued;
  }, [currentDraftNoteSnapshot]);

  // 通过 ref 持有最新的 saveNote，让下方的 Tauri 监听只注册一次，
  // 避免每次输入（content 变化）都注销再重注册事件监听
  const saveNoteRef = useRef(saveNote);
  saveNoteRef.current = saveNote;

  useEffect(() => {
    const unlisten = listen<UpdateInstallPrepareRequest>("update://prepare-install", (event) => {
      const respond = async () => {
        const windowLabel = windowLabelRef.current || "notepad";
        if (
          draftSessionRef.current!.status !== "dirty" &&
          draftSessionRef.current!.status !== "saveFailed"
        ) {
          await reportInstallPreparation(event.payload.requestId, windowLabel, "ready");
          return;
        }

        const epochAtSave = draftSessionRef.current!.epoch;
        try {
          await saveNoteRef.current();
          if (draftSessionRef.current!.status === "dirty") {
            await reportInstallPreparation(
              event.payload.requestId,
              windowLabel,
              "failed",
              "保存期间仍有新的编辑内容，请完成保存后重试",
            );
            return;
          }
          await reportInstallPreparation(event.payload.requestId, windowLabel, "ready");
        } catch (error) {
          // 旧会话保存失败只上报安装准备失败，不得把当前新草稿改成 saveFailed（R3 P1）。
          if (isCurrentEpoch(draftSessionRef.current!, epochAtSave)) {
            draftSessionRef.current!.status = "saveFailed";
            setStatus("saveFailed");
          }
          showToast(getErrorMessage(error));
          await reportInstallPreparation(
            event.payload.requestId,
            windowLabel,
            "failed",
            getErrorMessage(error),
          );
        }
      };

      void respond().catch(async (error) => {
        await reportInstallPreparation(
          event.payload.requestId,
          windowLabelRef.current || "notepad",
          "failed",
          getErrorMessage(error),
        ).catch(() => undefined);
      });
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  const hasDraftContent = useCallback(
    () => Boolean(editingNoteId || title.trim() || content.trim()),
    [content, editingNoteId, title],
  );
  // window.blur 监听只注册一次，经 ref 读最新 hasDraftContent，避免随每次输入重绑/读过期闭包。
  const hasDraftContentRef = useRef(hasDraftContent);
  hasDraftContentRef.current = hasDraftContent;

  const { dir: imageBaseDir } = useImageBaseDir();

  const ensureNoteSaved = useCallback(async (): Promise<string | null> => {
    // 读会话同步绑定而非渲染 state：create 成功后的同一时刻即可拿到真实 ID。
    const boundId = draftSessionRef.current!.editingNoteId;
    if (boundId) return boundId;
    try {
      const note = await saveNote();
      return note.id;
    } catch {
      return null;
    }
  }, [saveNote]);

  // 图片粘贴/拖放与 WikiLink 自动补全的标脏入口：与标题/正文输入共用
  // markDraftDirty，保证 revision 同步递增（图片插入也算一次内容改动）。
  const markPadDirty = markDraftDirty;

  const {
    handlePaste: imagePasteHandler,
    handleDrop: imageDropHandler,
    handleDragOver: imageDragOverHandler,
  } = useImagePaste({
    noteId: editingNoteId,
    textareaRef: contentRef,
    setContent,
    markDirty: markPadDirty,
    onEnsureNoteSaved: ensureNoteSaved,
    compressWebp: imageCompressWebp,
    compressQuality: imageCompressQuality,
    onError: showToast,
    t,
  });

  const wikiCompletion = useWikiLinkAutocomplete({
    content,
    notes,
    activeNoteId: editingNoteId,
    textareaRef: contentRef,
    setContent,
    markDirty: markPadDirty,
    disabled: surfaceMode === "tile" || mode !== "new",
    t,
  });

  const tileNoteId = editingNoteId ?? initialNoteId ?? "";

  const switchSurfaceMode = useCallback(
    async (nextMode: NoteSurfaceMode) => {
      const unpinnedNoteId = tileSurfaceModeUnpinNoteId(surfaceMode, nextMode, tileNoteId);
      setSurfaceMode(nextMode);
      if (unpinnedNoteId) {
        void emitTileWindowUnpinned(unpinnedNoteId).catch(() => undefined);
      }

      try {
        await setCurrentWindowMinimumSize(SURFACE_WINDOW_MIN_SIZES[nextMode]);
        const [currentBounds, scaleFactor] = await Promise.all([
          getCurrentWindowBounds(),
          getCurrentWindowScaleFactor(),
        ]);
        const targetBounds = getSurfaceTargetBounds(nextMode, currentBounds, scaleFactor);

        await applySurfaceWindowLayer(nextMode, tileDesktopOnlyRef.current);
        await animateCurrentWindowBounds(targetBounds);
      } catch (error) {
        showToast(getErrorMessage(error));
      }
    },
    [surfaceMode, tileNoteId],
  );

  useEffect(() => {
    function handleSurfaceModeRequest(event: Event) {
      const nextMode = surfaceModeFromEvent(event);
      if (!nextMode) return;
      void switchSurfaceMode(nextMode);
    }

    window.addEventListener(NOTE_SURFACE_MODE_EVENT, handleSurfaceModeRequest);
    return () => {
      window.removeEventListener(NOTE_SURFACE_MODE_EVENT, handleSurfaceModeRequest);
    };
  }, [switchSurfaceMode]);

  useEffect(() => {
    // 未读取配置前不改动后端创建窗口时已设好的层级，避免桌面模式闪到顶层。
    if (tileDesktopOnly === null) return;
    void applySurfaceWindowLayer(surfaceMode, tileDesktopOnly).catch(() => undefined);
  }, [surfaceMode, tileDesktopOnly]);

  const handleSave = useCallback(
    async ({ isAutoSave = false }: { isAutoSave?: boolean } = {}) => {
      const epochAtSave = draftSessionRef.current!.epoch;
      try {
        const savedNote = await saveNote();
        // 保存期间已切换会话（清空/打开其它笔记）：旧保存的回图判定不再生效，
        // 绝不能把刚切换的新草稿切成磁贴。
        if (!isCurrentEpoch(draftSessionRef.current!, epochAtSave)) return;
        if (
          shouldReturnToTileAfterManualSave({
            enabled: tileSaveReturnsToPin,
            noteId: savedNote.id,
            currentMode: surfaceMode,
            isAutoSave,
          })
        ) {
          await switchSurfaceMode("tile");
        }
      } catch (error) {
        // 旧会话保存失败绝不污染新草稿（R3 P1）：epoch 已切换时静默丢弃，
        // 新草稿保持 dirty 并继续走自己的自动保存。
        if (!isCurrentEpoch(draftSessionRef.current!, epochAtSave)) return;
        draftSessionRef.current!.status = "saveFailed";
        setStatus("saveFailed");
        showToast(getErrorMessage(error));
      }
    },
    [saveNote, surfaceMode, switchSurfaceMode, tileSaveReturnsToPin],
  );

  // 全局监听（Ctrl+S、表面动作）只注册一次，通过 ref 取最新回调，
  // 避免回调依赖 content 导致每次输入都重绑监听
  const handleSaveRef = useRef(handleSave);
  handleSaveRef.current = handleSave;

  // Ctrl+滚轮缩放便签字号：立即更新本地字号（同步 ref 防连滚丢步），
  // 防抖到期后只走局部字号保存接口，避免整份配置回写覆盖其它窗口的并发改动。
  const editorActive = mode === "new" && surfaceMode === "pad";
  const handleSurfaceFontZoom = useCallback((direction: 1 | -1) => {
    const currentSize = configRef.current?.surfaceFontSize ?? surfaceFontSizeRef.current;
    const nextSize = clampEditorFontSize(currentSize + direction);
    if (nextSize === currentSize) return;
    surfaceFontSizeRef.current = nextSize;
    setSurfaceFontSize(nextSize);
    if (!configRef.current) return;
    configRef.current = { ...configRef.current, surfaceFontSize: nextSize };
    // 登记待提交字号与新请求序号：防抖期间 config-changed 不得用旧字号冲掉它，
    // 在途旧请求的返回也会因序号过期被丢弃（P1-D）。
    pendingSurfaceFontSizeRef.current = nextSize;
    const requestSeq = ++fontSaveSeqRef.current;
    if (configSaveTimerRef.current !== undefined) {
      window.clearTimeout(configSaveTimerRef.current);
    }
    configSaveTimerRef.current = window.setTimeout(() => {
      configSaveTimerRef.current = undefined;
      const sizeAtFire = surfaceFontSizeRef.current;
      pendingSurfaceFontSizeRef.current = sizeAtFire;
      void updateSurfaceFontSize(sizeAtFire)
        .then((saved) => {
          if (requestSeq !== fontSaveSeqRef.current) return;
          if (pendingSurfaceFontSizeRef.current === sizeAtFire) {
            pendingSurfaceFontSizeRef.current = null;
          }
          // 只把字号合并进当前 configRef，不拿旧整份覆盖期间收到的其它设置变更。
          if (configRef.current) {
            configRef.current = { ...configRef.current, surfaceFontSize: saved.surfaceFontSize };
          }
        })
        .catch((error) => {
          if (requestSeq !== fontSaveSeqRef.current) return;
          if (pendingSurfaceFontSizeRef.current === sizeAtFire) {
            pendingSurfaceFontSizeRef.current = null;
          }
          showToast(getErrorMessage(error));
        });
    }, 250);
  }, []);

  useEffect(
    () => () => {
      if (configSaveTimerRef.current !== undefined) {
        window.clearTimeout(configSaveTimerRef.current);
      }
      // 卸载时一并取消待执行的自动/失焦保存（句柄在 autoSaveTimerRef/blurSaveTimerRef）。
      if (autoSaveTimerRef.current !== undefined) {
        window.clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = undefined;
      }
      if (blurSaveTimerRef.current !== undefined) {
        window.clearTimeout(blurSaveTimerRef.current);
        blurSaveTimerRef.current = undefined;
      }
      pendingSurfaceFontSizeRef.current = null;
    },
    [],
  );

  useCtrlWheelZoom(
    contentRef,
    editorActive,
    ctrlWheelZoom,
    handleSurfaceFontZoom,
    `${surfaceMode}:${mode}`,
  );

  // 编辑区失焦自动保存：焦点在标题与正文间移动不触发；事件循环结束后以
  // document.hasFocus() 区分窗口失焦（由窗口 blur/既有守卫处理），避免重复入队。
  const handleEditorBlur = useCallback((event: FocusEvent<HTMLElement>) => {
    const nextFocus = event.relatedTarget as Node | null;
    if (nextFocus && (nextFocus === contentRef.current || nextFocus === titleRef.current)) {
      return;
    }
    // 零延时定时器句柄存入 blurSaveTimerRef：重复失焦先清旧的，
    // window.blur / 会话切换 / 卸载时统一取消，防止与窗口失焦保存双路入队。
    if (blurSaveTimerRef.current !== undefined) {
      window.clearTimeout(blurSaveTimerRef.current);
    }
    blurSaveTimerRef.current = window.setTimeout(() => {
      blurSaveTimerRef.current = undefined;
      if (!document.hasFocus() || document.visibilityState === "hidden") return;
      if (!configRef.current?.autoSaveOnFocusChange) return;
      if (draftSessionRef.current!.status !== "dirty") return;
      void handleSaveRef.current({ isAutoSave: true });
    }, 0);
  }, []);

  // 窗口整体失焦（Alt+Tab 等）时编辑区 blur 不会以 document.hasFocus() 为真到达
  // handleEditorBlur，故单独监听 window.blur：条件齐备时经既有串行保存队列落盘。
  // handleEditorBlur 的 !document.hasFocus() 守卫仍保留，防止与本监听双触发。
  useEffect(() => {
    const handleWindowBlur = () => {
      // 窗口失焦接管保存：先取消编辑区失焦排队的零延时定时器，避免双路入队。
      if (blurSaveTimerRef.current !== undefined) {
        window.clearTimeout(blurSaveTimerRef.current);
        blurSaveTimerRef.current = undefined;
      }
      if (!configRef.current?.autoSaveOnFocusChange) return;
      if (modeRef.current !== "new") return;
      if (surfaceModeRef.current !== "pad") return;
      if (draftSessionRef.current!.status !== "dirty") return;
      if (!hasDraftContentRef.current()) return;
      void handleSaveRef.current({ isAutoSave: true });
    };

    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, []);

  const clearPendingTileDrag = useCallback(() => {
    tileDragIntentRef.current = null;
  }, []);

  useEffect(() => clearPendingTileDrag, [clearPendingTileDrag]);

  useEffect(() => {
    if (surfaceMode !== "tile" || !tileDoubleClickToEdit) {
      clearPendingTileDrag();
      return undefined;
    }

    const handleMouseMove = (event: globalThis.MouseEvent) => {
      const intent = tileDragIntentRef.current;
      if (!intent) return;
      // Pointer left the window during a missed mouseup, etc. — drop the stale intent.
      if ((event.buttons & 1) === 0) {
        clearPendingTileDrag();
        return;
      }

      const distanceX = event.screenX - intent.x;
      const distanceY = event.screenY - intent.y;
      const distance = Math.hypot(distanceX, distanceY);
      if (distance < TILE_DRAG_START_THRESHOLD_PX) return;

      tileDragIntentRef.current = null;
      // Compensate for the deadzone drift before handing off to the OS drag.
      void startCurrentWindowDragWithOffset(distanceX, distanceY).catch(() => undefined);
    };

    const handleMouseUp = () => clearPendingTileDrag();

    window.addEventListener("mousemove", handleMouseMove);
    window.addEventListener("mouseup", handleMouseUp);
    return () => {
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mouseup", handleMouseUp);
    };
  }, [clearPendingTileDrag, surfaceMode, tileDoubleClickToEdit]);

  const handleTileDoubleClick = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      if (
        !shouldEnterPadFromTileOnDoubleClick(
          tileDoubleClickToEdit,
          isTileControlTarget(event.target),
        )
      ) {
        return;
      }

      clearPendingTileDrag();
      event.preventDefault();
      event.stopPropagation();
      void switchSurfaceMode("pad");
    },
    [clearPendingTileDrag, switchSurfaceMode, tileDoubleClickToEdit],
  );

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key === "s") {
        event.preventDefault();
        void handleSaveRef.current();
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, []);

  const handleOpenNote = async (noteId: string) => {
    // 打开守卫（R3 P0-4）：发起前记录 epoch/revision/打开序号，返回时三者必须
    // 全部仍匹配当前会话，否则延迟加载已过期，绝不覆盖期间重置/输入的新草稿。
    const sessionAtOpen = draftSessionRef.current!;
    const reqEpoch = sessionAtOpen.epoch;
    const reqRev = sessionAtOpen.revision;
    const reqOpenSeq = ++openSeqRef.current;
    try {
      const note = await getNote(noteId);
      const session = draftSessionRef.current!;
      if (
        reqOpenSeq !== openSeqRef.current ||
        reqEpoch !== session.epoch ||
        reqRev !== session.revision
      ) {
        return;
      }
      applyNote(note);
      await switchSurfaceMode("pad");
    } catch (error) {
      showToast(getErrorMessage(error));
    }
  };

  const handlePin = async () => {
    const epochAtPin = draftSessionRef.current!.epoch;
    try {
      if (shouldSaveBeforeSwitchingToTile(noteSurfaceAutoSave) || !editingNoteId) {
        await saveNote();
      }
      // 保存期间会话已切换时不再按旧草稿钉屏（钉的是新草稿的空内容会误导）。
      if (!isCurrentEpoch(draftSessionRef.current!, epochAtPin)) return;
      await switchSurfaceMode("tile");
    } catch (error) {
      showToast(getErrorMessage(error));
    }
  };

  const handleClose = useCallback(async () => {
    setIsExiting(true);
    // 关闭/回收前先落盘未保存草稿：防抖窗口内的输入不能静默丢弃
    if (
      draftSessionRef.current!.status === "dirty" ||
      draftSessionRef.current!.status === "saveFailed"
    ) {
      try {
        await saveNote();
        if (draftSessionRef.current!.status === "dirty") {
          setIsExiting(false);
          return;
        }
      } catch (error) {
        setIsExiting(false);
        showToast(getErrorMessage(error));
        return;
      }
    }
    if (surfaceMode === "tile") {
      // Save has completed above. Force-destroy instead of calling close() again:
      // close() emits CloseRequested and can be swallowed as a re-entrant request,
      // leaving the tile registered and making the next pin click a no-op.
      try {
        await destroyCurrentWindow();
        await emitTileWindowUnpinned(tileNoteId).catch(() => undefined);
      } catch (error) {
        setIsExiting(false);
        showToast(getErrorMessage(error));
      }
      return;
    }

    // 回收进窗口池：窗口只是被隐藏，立刻清空编辑器状态并进入休眠，
    // 避免上一篇笔记全文和笔记列表驻留在隐藏窗口的内存里
    dormantRef.current = true;
    try {
      await recycleCurrentNotepad();
      // 回收属会话切换：递增 epoch 并同步清理绑定/状态与待执行定时器，
      // 回收后窗口休眠期间任何旧保存返回都不得再绑回已回收的草稿。
      startNewDraftSession(null, "empty", { title: "", content: "" }, null);
      setEditingNoteId(null);
      setTitle("");
      setContent("");
      setNotes([]);
      setMode("new");
      setStatus("empty");
      setIsExiting(false);
    } catch (error) {
      dormantRef.current = false;
      setIsExiting(false);
      showToast(getErrorMessage(error));
    }
  }, [surfaceMode, saveNote, tileNoteId, startNewDraftSession]);

  const copyTileContent = useCallback(async () => {
    try {
      const clipboard = navigator.clipboard;
      if (!clipboard?.writeText) {
        throw new Error(t("notepad.error.copyUnsupported", { defaultValue: "当前环境不支持复制" }));
      }
      const selectedText = typeof window !== "undefined" ? window.getSelection()?.toString() : "";
      await clipboard.writeText(resolveTileCopyText(content, selectedText));
      // 复制不能清除磁贴勾选产生的未保存状态，否则自动保存会被取消。
      setStatus((current) =>
        current === "dirty" || current === "saveFailed" ? current : "copied",
      );
    } catch (error) {
      showToast(getErrorMessage(error));
    }
  }, [content, t]);

  const handleCloseRef = useRef(handleClose);
  handleCloseRef.current = handleClose;

  useEffect(() => {
    const unlisten = listen<string>("app://quit-save-failed", (event) => {
      showToast(event.payload);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void getCurrentWindow()
      .onCloseRequested(async (event) => {
        if (pendingCloseRef.current) return;
        // Tauri automatically prevents native close while this JS listener exists.
        // Always take over the request so a clean tile is destroyed as well; simply
        // returning here leaves the window registered and makes the next pin click
        // appear to do nothing.
        event.preventDefault();
        pendingCloseRef.current = true;
        try {
          await handleCloseRef.current();
        } finally {
          pendingCloseRef.current = false;
        }
      })
      .then((fn) => {
        unlisten = fn;
      });
    return () => {
      unlisten?.();
    };
  }, []);
  const copyTileContentRef = useRef(copyTileContent);
  copyTileContentRef.current = copyTileContent;
  const switchSurfaceModeRef = useRef(switchSurfaceMode);
  switchSurfaceModeRef.current = switchSurfaceMode;

  useEffect(() => {
    function handleSurfaceActionRequest(event: Event) {
      const action = surfaceActionFromEvent(event);
      if (!action) return;

      if (action === "copy") {
        void copyTileContentRef.current();
        return;
      }

      if (action === "save") {
        void handleSaveRef.current();
        return;
      }

      if (action === "close") {
        void handleCloseRef.current();
        return;
      }

      void switchSurfaceModeRef.current("pad");
    }

    window.addEventListener(NOTE_SURFACE_ACTION_EVENT, handleSurfaceActionRequest);
    return () => {
      window.removeEventListener(NOTE_SURFACE_ACTION_EVENT, handleSurfaceActionRequest);
    };
  }, []);

  useEffect(() => {
    if (!noteSurfaceAutoSave || mode !== "new" || status !== "dirty") {
      return undefined;
    }
    if (!hasDraftContent()) return undefined;

    // 定时器句柄存入 autoSaveTimerRef：blur/手动保存（saveNote 入口）与会话切换
    // 会主动取消它，避免待执行的自动保存与刚入队的保存重复落盘（P1-B）。
    let timer = 0;
    timer = window.setTimeout(() => {
      if (autoSaveTimerRef.current === timer) autoSaveTimerRef.current = undefined;
      void handleSave({ isAutoSave: true });
    }, 900);
    autoSaveTimerRef.current = timer;

    return () => {
      window.clearTimeout(timer);
      if (autoSaveTimerRef.current === timer) autoSaveTimerRef.current = undefined;
    };
  }, [handleSave, hasDraftContent, mode, noteSurfaceAutoSave, status]);

  const handleDrag = (event: MouseEvent<HTMLElement>) => {
    if (surfaceMode === "tile") {
      if (!shouldStartTileWindowDrag(event.target, event.button)) return;

      if (tileDoubleClickToEdit) {
        if (event.detail > 1) return;
        clearPendingTileDrag();
        tileDragIntentRef.current = {
          x: event.screenX,
          y: event.screenY,
        };
        return;
      }

      void startCurrentWindowDrag().catch(() => undefined);
      return;
    }

    if (event.button !== 0) return;
    const target = event.target as HTMLElement;
    if (target.closest("button,input,textarea")) return;

    void startCurrentWindowDrag().catch(() => undefined);
  };

  const resetDraft = () => {
    // 清空草稿属会话切换：立刻递增 epoch 并同步清理绑定/状态与待执行定时器，
    // 在途旧保存的 IPC 返回不得把刚清空的新草稿绑回旧笔记 ID（P0-D）。
    startNewDraftSession(null, "empty", { title: "", content: "" }, null);
    setEditingNoteId(null);
    setTitle("");
    setContent("");
    setMode("new");
    setStatus("empty");
  };

  const isTile = surfaceMode === "tile";
  const tileTitle = title.trim();
  const enterClass = hasEnteredOnce.current ? "" : "animate-window-enter";
  const surfaceWrapperClassName = `w-full h-screen flex flex-col bg-transparent p-0 ${isExiting ? "animate-window-exit" : enterClass}`;
  const padSurfaceClassName =
    "app-surface-frame relative noise-bg w-full h-full min-h-0 bg-cloud overflow-hidden flex flex-col flex-1 border border-paper-deep/70 shadow-[0_1px_10px_rgba(26,26,24,0.06)] transition-all duration-200 ease-out";

  return (
    <div className={surfaceWrapperClassName}>
      {isTile ? (
        <Tile
          title={tileTitle || undefined}
          content={content}
          onContentChange={(nextContent) => {
            contentValueRef.current = nextContent;
            setContent(nextContent);
            markDraftDirty();
          }}
          color={tileColor}
          fontSize={surfaceFontSize}
          renderMarkdown={tileRenderMarkdown}
          preserveBlankLines={preserveBlankLines}
          imageBaseDir={imageBaseDir ?? undefined}
          width="100%"
          className="h-full cursor-default"
          data-surface-mode={surfaceMode}
          data-context-menu="tile"
          data-note-id={tileNoteId}
          onMouseDown={handleDrag}
          onDoubleClick={handleTileDoubleClick}
        >
          <button
            type="button"
            aria-label="取消钉屏"
            title="取消钉屏"
            onMouseDown={(event) => event.stopPropagation()}
            onClick={() => void handleClose()}
            className="absolute top-2 right-2 z-10 w-6 h-6 flex items-center justify-center rounded-full text-ink-ghost/70 hover:text-red-400 hover:bg-danger-bg/80 transition-colors cursor-pointer"
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
            >
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
          <SurfaceResizeHandles />
        </Tile>
      ) : (
        <div className={padSurfaceClassName} data-surface-mode={surfaceMode}>
          <>
            <div
              className="flex items-center justify-between px-4 pt-3 pb-0 cursor-default"
              onMouseDown={handleDrag}
            >
              <div className="flex items-center gap-0.5">
                <button
                  onClick={resetDraft}
                  className={`relative px-3.5 py-1.5 text-[13px] rounded-t-lg transition-all duration-200 cursor-pointer ${
                    mode === "new"
                      ? "text-bamboo font-medium"
                      : "text-ink-ghost hover:text-ink-faint"
                  }`}
                >
                  {editingNoteId ? tabLabels.edit : tabLabels.new}
                  {mode === "new" && (
                    <div className="absolute bottom-0 left-3 right-3 h-[2px] bg-bamboo rounded-full" />
                  )}
                </button>
                <button
                  onClick={() => setMode("open")}
                  className={`relative px-3.5 py-1.5 text-[13px] rounded-t-lg transition-all duration-200 cursor-pointer ${
                    mode === "open"
                      ? "text-bamboo font-medium"
                      : "text-ink-ghost hover:text-ink-faint"
                  }`}
                >
                  {tabLabels.open}
                  {mode === "open" && (
                    <div className="absolute bottom-0 left-3 right-3 h-[2px] bg-bamboo rounded-full" />
                  )}
                </button>
              </div>

              <div className="ml-auto flex items-center gap-1.5">
                <button
                  onClick={() => void handlePin()}
                  className="group w-7 h-7 flex items-center justify-center rounded-lg transition-all duration-200 cursor-pointer text-ink-ghost hover:text-ink-faint hover:bg-paper-warm"
                  title={t("notepad.tooltip.pinToTile", { defaultValue: "转为磁贴" })}
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M12 17v5" />
                    <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 1 1 0 0 0 1-1V4a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v1a1 1 0 0 0 1 1 1 1 0 0 1 1 1z" />
                  </svg>
                </button>

                <button
                  onClick={() => void handleClose()}
                  className="group w-7 h-7 flex items-center justify-center rounded-lg text-ink-ghost hover:bg-danger-bg hover:text-red-400 transition-all duration-200 cursor-pointer"
                  title={t("notepad.tooltip.close", { defaultValue: "关闭" })}
                >
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                  >
                    <path d="M18 6L6 18M6 6l12 12" />
                  </svg>
                </button>
              </div>
            </div>

            <div className="mx-4 mt-1 h-px bg-paper-deep/50" />

            {mode === "new" ? (
              <div
                data-pad-editor-body="true"
                className="px-4 pt-3 pb-2 flex flex-col flex-1 min-h-0"
              >
                <input
                  ref={titleRef}
                  type="text"
                  value={title}
                  onChange={(event) => {
                    setTitle(event.target.value);
                    markDraftDirty();
                  }}
                  onBlur={(event) => handleEditorBlur(event)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === "ArrowDown") {
                      event.preventDefault();
                      contentRef.current?.focus();
                    }
                  }}
                  placeholder={t("notepad.placeholder.title", { defaultValue: "标题（可选）" })}
                  className="w-full font-display font-medium text-ink placeholder:text-ink-ghost/60 mb-2 tracking-wide shrink-0"
                  style={{ fontSize: `${surfaceFontSize}px` }}
                />

                <textarea
                  ref={contentRef}
                  data-tab-indent={wikiCompletion.isOpen ? "false" : "true"}
                  value={content}
                  onChange={(event) => {
                    setContent(event.target.value);
                    markDraftDirty();
                    wikiCompletion.syncCursorFromElement(event.target);
                  }}
                  onPaste={imagePasteHandler}
                  onDrop={imageDropHandler}
                  onDragOver={imageDragOverHandler}
                  onKeyDown={(event) => {
                    if (wikiCompletion.handleKeyDown(event)) {
                      return;
                    }
                    if (
                      handleListEnterKeyDown(event, contentRef.current, (next) => {
                        setContent(next);
                        markDraftDirty();
                      })
                    ) {
                      return;
                    }
                    if (event.key === "ArrowUp") {
                      const ta = contentRef.current;
                      if (ta && ta.selectionStart === ta.selectionEnd) {
                        const textBeforeCursor = content.slice(0, ta.selectionStart);
                        if (!textBeforeCursor.includes("\n")) {
                          event.preventDefault();
                          titleRef.current?.focus();
                        }
                      }
                    }
                  }}
                  onKeyUp={(event) => wikiCompletion.syncCursorFromElement(event.currentTarget)}
                  onClick={(event) => wikiCompletion.syncCursorFromElement(event.currentTarget)}
                  onSelect={(event) => wikiCompletion.syncCursorFromElement(event.currentTarget)}
                  onCompositionStart={wikiCompletion.handleCompositionStart}
                  onCompositionEnd={(event) =>
                    wikiCompletion.handleCompositionEnd(event.currentTarget)
                  }
                  onBlur={(event) => {
                    wikiCompletion.handleBlur();
                    handleEditorBlur(event);
                  }}
                  placeholder={t("notepad.placeholder.content", { defaultValue: "写点什么……" })}
                  className="w-full flex-1 min-h-0 pb-2 leading-relaxed text-ink-soft font-body placeholder:text-ink-ghost/50"
                  style={{ fontSize: `${surfaceFontSize}px`, tabSize: `var(--tab-indent-size, 2)` }}
                />

                <WikiLinkAutocomplete
                  open={wikiCompletion.isOpen}
                  trigger={wikiCompletion.trigger}
                  candidates={wikiCompletion.candidates}
                  activeIndex={wikiCompletion.activeIndex}
                  textareaRef={contentRef}
                  onHoverIndex={wikiCompletion.setActiveIndex}
                  onSelect={wikiCompletion.selectCandidate}
                  t={t}
                />

                <div className="flex items-center justify-between mt-auto pt-2 border-t border-paper-deep/30 shrink-0">
                  <span className="text-[11px] text-ink-ghost font-mono tabular-nums truncate max-w-[170px]">
                    {`${countNoteChars(content)} ${t("common.wordCountUnit", { defaultValue: "字" })} · ${statusLabel[status]}`}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={resetDraft}
                      className="px-4 py-1.5 text-[12px] text-ink-faint hover:text-ink-soft rounded-lg hover:bg-paper-warm transition-all duration-200 cursor-pointer"
                    >
                      {t("notepad.button.clear", { defaultValue: "清空" })}
                    </button>
                    <button
                      onClick={() => void handleSave()}
                      className="px-4 py-1.5 text-[12px] text-cloud bg-bamboo hover:bg-bamboo-light rounded-lg transition-all duration-200 font-medium cursor-pointer"
                    >
                      {t("common.save", { defaultValue: "保存" })}
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <NotepadOpenPanel
                notes={notes}
                onOpenNote={(noteId) => void handleOpenNote(noteId)}
              />
            )}
          </>
          <SurfaceResizeHandles />
        </div>
      )}
    </div>
  );
}

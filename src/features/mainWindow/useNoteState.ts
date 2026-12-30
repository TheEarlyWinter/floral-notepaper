import { useCallback, useMemo, useRef, useState } from "react";
import { showToast } from "../../components/Toast";
import {
  getErrorMessage,
  getFileModifiedTime,
  getNote,
  listCategories,
  listNotes,
  prepareExternalFileImages,
  readExternalFile,
} from "../notes/api";
import { metadataFromNote } from "../notes/noteUtils";
import type { ExternalFile, Note, NoteMetadata } from "../notes/types";
import { canRenderRawHtml } from "../markdown/renderPolicy";
import type { AppConfig } from "../settings/types";
import {
  isEquivalentAfterSaveNormalization,
  resolveContentSaveOptions,
} from "./contentNormalization";
import type { SaveState } from "./types";
import { useLoadEpoch } from "./useLoadEpoch";
import { isSaveBusyForRefresh } from "./useNoteSaveQueue";

interface UseNoteStateOptions {
  settingsConfig: AppConfig | null;
  setCategories: (categories: string[]) => void;
  navPush: (noteId: string, title: string) => void;
}

export type NoteLoadApplyDecision = "apply" | "stale" | "edited";

/**
 * 切笔记 / 切外部文件异步读盘返回后，是否可以把读到的内容应用到编辑器：
 * - 读盘期间发生了新一轮加载（epoch 已过期）→ "stale"：放弃本次结果；
 * - 用户仍停留在原笔记（originNoteId）且读盘期间又产生了新输入（editRevision 变化）
 *   → "edited"：绝不覆盖丢字，放弃此次切换、保留用户新输入与 dirty 状态；
 * - 否则 → "apply"。
 */
export function resolveNoteLoadApplyDecision(options: {
  originNoteId: string | null;
  selectedId: string | null;
  epochCurrent: boolean;
  editRevisionAtLoadStart: number;
  editRevisionNow: number;
}): NoteLoadApplyDecision {
  if (!options.epochCurrent) return "stale";
  if (
    options.originNoteId !== null &&
    options.selectedId === options.originNoteId &&
    options.editRevisionNow !== options.editRevisionAtLoadStart
  ) {
    return "edited";
  }
  return "apply";
}

export function useNoteState({ settingsConfig, setCategories, navPush }: UseNoteStateOptions) {
  const [notes, setNotes] = useState<NoteMetadata[]>([]);
  const [externalFiles, setExternalFiles] = useState<ExternalFile[]>([]);
  const [externalImageBaseDir, setExternalImageBaseDir] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [noteTags, setNoteTags] = useState<string[]>([]);
  const [isPinned, setIsPinned] = useState(false);
  const [content, setContent] = useState("");
  const [title, setTitle] = useState("");
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [isLoading, setIsLoading] = useState(true);
  const [noteTransitionKey, setNoteTransitionKey] = useState(0);

  const loadEpoch = useLoadEpoch();
  const externalFileMtimeRef = useRef<number>(0);
  const lastExternalSaveRef = useRef<number>(0);
  // 每次用户编辑都会递增；保存完成时用它判断保存期间是否又产生了新修改，
  // 避免标签/置顶等不在正文里的修改被旧保存结果误标为“已保存”。
  const editRevisionRef = useRef(0);

  const saveStateRef = useRef(saveState);
  saveStateRef.current = saveState;
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const contentValueRef = useRef(content);
  contentValueRef.current = content;
  const titleValueRef = useRef(title);
  titleValueRef.current = title;
  const tagsValueRef = useRef(noteTags);
  tagsValueRef.current = noteTags;
  const pinnedValueRef = useRef(isPinned);
  pinnedValueRef.current = isPinned;
  const notesRef = useRef(notes);
  notesRef.current = notes;
  const saveNormalizationRef = useRef(resolveContentSaveOptions(settingsConfig));
  saveNormalizationRef.current = resolveContentSaveOptions(settingsConfig);
  const externalFilesRef = useRef(externalFiles);
  externalFilesRef.current = externalFiles;

  const selectedNote = useMemo(
    () => notes.find((note) => note.id === selectedId) ?? null,
    [notes, selectedId],
  );
  const selectedNoteRef = useRef(selectedNote);
  selectedNoteRef.current = selectedNote;

  const selectedExternalFile = useMemo(
    () => externalFiles.find((f) => f.id === selectedId) ?? null,
    [externalFiles, selectedId],
  );
  const isExternal = selectedExternalFile !== null;
  const allowRawHtml = canRenderRawHtml(isExternal, settingsConfig?.renderHtmlMarkdown ?? false);
  const isExternalRef = useRef(isExternal);
  isExternalRef.current = isExternal;

  const applyNote = useCallback(
    (note: Note) => {
      loadEpoch.bump();
      const isSameNote =
        selectedIdRef.current === note.id &&
        titleValueRef.current === note.title &&
        contentValueRef.current === note.content;
      // 保存规范化回环：落盘版本与编辑缓冲仅差行尾空白/末尾换行时同样视为同一份，
      // 保留编辑缓冲、光标与 undo 历史栈，不整篇重置（WYSIWYG 外部变更会清 history）。
      const isSameNoteAfterSaveNormalization =
        selectedIdRef.current === note.id &&
        titleValueRef.current === note.title &&
        isEquivalentAfterSaveNormalization(
          contentValueRef.current,
          note.content,
          saveNormalizationRef.current,
        );
      if (isSameNote || isSameNoteAfterSaveNormalization) {
        // 内容未变化的回环（如保存完成后的 notes-changed 事件）：
        // 不重置编辑器，保留光标位置与 undo 历史栈，只同步元数据
        const nextTags = note.tags || [];
        const nextPinned = note.pinned || false;
        tagsValueRef.current = nextTags;
        pinnedValueRef.current = nextPinned;
        setNoteTags(nextTags);
        setIsPinned(nextPinned);
        setExternalImageBaseDir(null);
        return;
      }
      editRevisionRef.current += 1;
      selectedIdRef.current = note.id;
      titleValueRef.current = note.title;
      contentValueRef.current = note.content;
      saveStateRef.current = "saved";
      setSelectedId(note.id);
      setTitle(note.title);
      setContent(note.content);
      setSaveState("saved");
      setNoteTransitionKey((k) => k + 1);
      const nextTags = note.tags || [];
      const nextPinned = note.pinned || false;
      tagsValueRef.current = nextTags;
      pinnedValueRef.current = nextPinned;
      setNoteTags(nextTags);
      setIsPinned(nextPinned);
      setExternalImageBaseDir(null);
    },
    [loadEpoch],
  );

  const replaceNoteMetadata = useCallback((note: Note) => {
    const metadata = metadataFromNote(note);
    setNotes((current) => {
      const exists = current.some((item) => item.id === metadata.id);
      const next = exists
        ? current.map((item) => (item.id === metadata.id ? metadata : item))
        : [metadata, ...current];
      return [...next].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    });
  }, []);

  const loadNote = useCallback(
    async (id: string): Promise<boolean> => {
      const epoch = loadEpoch.bump();
      // 读盘前记录原笔记与编辑代次：读盘期间用户可能仍在旧笔记继续输入。
      const originNoteId = selectedIdRef.current;
      const editRevisionAtLoadStart = editRevisionRef.current;
      const note = await getNote(id);
      const decision = resolveNoteLoadApplyDecision({
        originNoteId,
        selectedId: selectedIdRef.current,
        epochCurrent: loadEpoch.isCurrent(epoch),
        editRevisionAtLoadStart,
        editRevisionNow: editRevisionRef.current,
      });
      // 加载期间用户又切换/加载了别的笔记，丢弃本次结果
      if (decision === "stale") return false;
      if (decision === "edited") {
        // 读盘期间用户仍在原笔记里输入了新内容：绝不覆盖丢字，放弃本次切换，
        // 保留用户新输入与 dirty 状态，由自动保存把新输入落盘。
        showToast("加载笔记期间当前笔记有新编辑，已保留当前输入", "warning");
        return false;
      }
      applyNote(note);
      replaceNoteMetadata(note);
      return true;
    },
    [applyNote, replaceNoteMetadata, loadEpoch],
  );

  const refreshNotes = useCallback(async () => {
    const [loadedNotes, loadedCategories] = await Promise.all([listNotes(), listCategories()]);
    setNotes(loadedNotes);
    setCategories(loadedCategories);
    return loadedNotes;
  }, [setCategories]);

  const clearCurrentNote = useCallback(() => {
    loadEpoch.bump();
    editRevisionRef.current += 1;
    selectedIdRef.current = null;
    titleValueRef.current = "";
    contentValueRef.current = "";
    tagsValueRef.current = [];
    pinnedValueRef.current = false;
    saveStateRef.current = "idle";
    setSelectedId(null);
    setTitle("");
    setContent("");
    setNoteTags([]);
    setIsPinned(false);
    setExternalImageBaseDir(null);
    setSaveState("idle");
  }, [loadEpoch]);

  const loadExternalFile = useCallback(
    async (filePath: string) => {
      const epoch = loadEpoch.bump();
      const revisionAtLoadStart = editRevisionRef.current;
      try {
        const [fileContent, mtime, externalImageDir] = await Promise.all([
          readExternalFile(filePath),
          getFileModifiedTime(filePath),
          prepareExternalFileImages(filePath).catch(() => null),
        ]);
        const fileName = filePath.split(/[\\/]/).pop() ?? filePath;
        const displayTitle = fileName.replace(/\.(md|markdown|txt)$/i, "");

        setExternalFiles((current) => {
          if (current.some((f) => f.id === filePath)) {
            return current;
          }
          return [...current, { id: filePath, title: displayTitle, filePath }];
        });

        if (!loadEpoch.isCurrent(epoch)) return;
        // 等待读取期间用户可能又在当前笔记里输入（编辑器此时仍可编辑），
        // 或保存尚未完成：这时不能用外部文件内容覆盖未落盘的修改
        if (
          editRevisionRef.current !== revisionAtLoadStart ||
          isSaveBusyForRefresh(saveStateRef.current)
        ) {
          showToast("读取外部文件期间当前笔记有新编辑，已保留当前内容", "warning");
          return;
        }
        editRevisionRef.current += 1;
        selectedIdRef.current = filePath;
        titleValueRef.current = displayTitle;
        contentValueRef.current = fileContent;
        saveStateRef.current = "saved";
        setSelectedId(filePath);
        setTitle(displayTitle);
        setContent(fileContent);
        setNoteTags([]);
        setIsPinned(false);
        setExternalImageBaseDir(externalImageDir);
        tagsValueRef.current = [];
        pinnedValueRef.current = false;
        setSaveState("saved");
        setNoteTransitionKey((k) => k + 1);
        externalFileMtimeRef.current = mtime;
        navPush(filePath, displayTitle || "无标题文件");
      } catch (error) {
        showToast(getErrorMessage(error));
      }
    },
    [loadEpoch, navPush],
  );

  return {
    notes,
    setNotes,
    externalFiles,
    setExternalFiles,
    externalImageBaseDir,
    setExternalImageBaseDir,
    selectedId,
    setSelectedId,
    noteTags,
    setNoteTags,
    isPinned,
    setIsPinned,
    content,
    setContent,
    title,
    setTitle,
    saveState,
    setSaveState,
    isLoading,
    setIsLoading,
    noteTransitionKey,
    setNoteTransitionKey,
    loadEpoch,
    externalFileMtimeRef,
    lastExternalSaveRef,
    editRevisionRef,
    saveStateRef,
    selectedIdRef,
    contentValueRef,
    titleValueRef,
    tagsValueRef,
    pinnedValueRef,
    notesRef,
    externalFilesRef,
    selectedNote,
    selectedNoteRef,
    selectedExternalFile,
    isExternal,
    allowRawHtml,
    isExternalRef,
    applyNote,
    replaceNoteMetadata,
    loadNote,
    refreshNotes,
    clearCurrentNote,
    loadExternalFile,
  };
}

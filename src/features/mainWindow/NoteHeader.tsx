import type { FocusEvent, RefObject } from "react";
import type { TFunction } from "i18next";
import { formatShortDate, formatTime } from "../notes/noteUtils";
import type { ExternalFile, NoteMetadata } from "../notes/types";
import { TagEditor } from "./TagEditor";
import type { SaveState } from "./types";

interface NoteHeaderProps {
  t: TFunction;
  noteTransitionKey: number;
  focusMode: boolean;
  title: string;
  selectedId: string | null;
  isExternal: boolean;
  noteTags: string[];
  selectedExternalFile: ExternalFile | null;
  selectedNote: NoteMetadata | null;
  charCount: number;
  saveState: SaveState;
  saveStateLabel: Record<SaveState, string>;
  contentRef: RefObject<HTMLTextAreaElement | null>;
  /**
   * 可选：标题按 Enter 时聚焦正文的回调。WYSIWYG 模式下 contentRef 为 null，
   * 由编辑器聚焦当前编辑面；不传时保持原有 textarea 聚焦行为。
   */
  onFocusBody?: () => void;
  /** 标题框失焦回调（失焦自动保存接线；缺省不接）。 */
  onTitleBlur?: (event: FocusEvent<HTMLElement>) => void;
  onTitleChange: (title: string) => void;
  onTagsChange: (tags: string[]) => void;
}

export function NoteHeader({
  t,
  noteTransitionKey,
  focusMode,
  title,
  selectedId,
  isExternal,
  noteTags,
  selectedExternalFile,
  selectedNote,
  charCount,
  saveState,
  saveStateLabel,
  contentRef,
  onFocusBody,
  onTitleBlur,
  onTitleChange,
  onTagsChange,
}: NoteHeaderProps) {
  return (
    <div
      key={noteTransitionKey}
      className={`animate-note-enter px-6 pt-4 pb-2 shrink-0 border-b border-paper-deep/15 ${focusMode ? "hidden" : ""}`}
    >
      <input
        type="text"
        value={title}
        onChange={(event) => onTitleChange(event.target.value)}
        onBlur={onTitleBlur}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            // WYSIWYG 下 contentRef 为 null，优先走 onFocusBody 回编辑器；
            // textarea 模式仍走原 contentRef 聚焦（零行为变化）。
            if (onFocusBody) {
              onFocusBody();
            } else {
              contentRef.current?.focus();
            }
          }
        }}
        placeholder={t("common.untitledNote", { defaultValue: "无标题笔记" })}
        disabled={!selectedId}
        className="w-full text-[20px] font-display font-bold text-ink placeholder:text-ink-ghost/50 tracking-wide disabled:opacity-60"
      />
      {/* 标签编辑 */}
      {!isExternal && selectedId && <TagEditor tags={noteTags} onChange={onTagsChange} />}
      <div className="flex items-center gap-3 mt-1.5">
        <span className="text-[10px] text-ink-ghost font-mono tabular-nums truncate max-w-[200px]">
          {selectedExternalFile
            ? t("main.externalFile.label", {
                path: selectedExternalFile.filePath,
                defaultValue: "外部文件 · {{path}}",
              })
            : selectedNote
              ? `${formatShortDate(selectedNote.updatedAt)} ${formatTime(selectedNote.updatedAt)}`
              : "--"}
        </span>
        <span className="text-[10px] text-ink-ghost/40">·</span>
        <span className="text-[10px] text-ink-ghost font-mono tabular-nums">
          {t("common.wordCount", { count: charCount, defaultValue: "{{count}} 字" })}
        </span>
        <span className="text-[10px] text-ink-ghost/40">·</span>
        <span
          key={saveState}
          className={`text-[10px] font-mono tabular-nums animate-status-fade ${
            saveState === "error"
              ? "text-red-400"
              : saveState === "dirty"
                ? "text-amber-500/70"
                : "text-bamboo/60"
          }`}
        >
          {saveStateLabel[saveState]}
        </span>
      </div>
    </div>
  );
}

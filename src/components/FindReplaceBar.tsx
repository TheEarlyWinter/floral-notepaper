import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import {
  applyTextareaEditWithUndo,
  findInitialMatchIndex,
  findMatches,
  replaceAllMatches,
  replaceMatchAt,
  selectAndScrollTextareaMatch,
  stepMatchIndex,
  type FindHighlightState,
} from "../features/notes/findReplace";

export interface FindReplaceBarProps {
  open: boolean;
  showReplace: boolean;
  content: string;
  contentRef: RefObject<HTMLTextAreaElement | null>;
  focusSignal: number;
  initialQuery?: string;
  onToggleShowReplace: () => void;
  onContentChange: (nextContent: string) => void;
  onHighlightChange?: (state: FindHighlightState | null) => void;
  onClose: () => void;
  /**
   * 编辑器模式。默认 "textarea"（edit/split 的原生行为不变）；
   * "wysiwyg" 时导航/替换/全部替换走下方回调（由 Tiptap 事务执行以支持一次撤销），
   * 且打开时用 getSelectedText() 预填搜索词；textarea 为 null 时不静默改动正文。
   */
  mode?: "textarea" | "wysiwyg";
  /** wysiwyg 模式：导航到匹配偏移（start/end 为 Markdown UTF-16 偏移）。 */
  onNavigateMatch?: (match: { start: number; end: number }, index: number) => void;
  /** wysiwyg 模式：替换单个匹配（走编辑器事务，支持一次撤销）。 */
  onReplaceMatch?: (match: { start: number; end: number }, replacement: string) => void;
  /** wysiwyg 模式：全部替换（编辑器侧批量重写并保持一次撤销）。 */
  onReplaceAll?: (replacement: string) => void;
  /** wysiwyg 模式：取当前选区文本，打开查找时优先预填。 */
  getSelectedText?: () => string;
}

/** wysiwyg 模式打开时从当前选区预填搜索词：优先回调，其次走 textarea 选区（与 textarea 路径一致的过滤）。 */
export function resolveInitialFindQuery(selectedText: string | null | undefined): string | null {
  if (!selectedText) return null;
  if (selectedText.includes("\n") || selectedText.length > 200) return null;
  return selectedText;
}

export interface FindInputKeyEvent {
  key: string;
  shiftKey: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean };
  preventDefault: () => void;
  stopPropagation?: () => void;
}

export function handleFindInputKeyDown(
  event: FindInputKeyEvent,
  handlers: {
    isComposing: boolean;
    onNext: () => void;
    onPrev: () => void;
    onClose: () => void;
  },
): boolean {
  const composing = Boolean(
    handlers.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229,
  );
  if (composing) return false;

  if (event.key === "Enter") {
    event.preventDefault();
    if (event.shiftKey) {
      handlers.onPrev();
    } else {
      handlers.onNext();
    }
    return true;
  }

  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation?.();
    handlers.onClose();
    return true;
  }

  return false;
}

export function handleReplaceInputKeyDown(
  event: FindInputKeyEvent,
  handlers: {
    isComposing: boolean;
    onReplaceCurrent: () => void;
    onClose: () => void;
  },
): boolean {
  const composing = Boolean(
    handlers.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229,
  );
  if (composing) return false;

  if (event.key === "Enter") {
    event.preventDefault();
    handlers.onReplaceCurrent();
    return true;
  }

  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation?.();
    handlers.onClose();
    return true;
  }

  return false;
}

export function FindReplaceBar({
  open,
  showReplace,
  content,
  contentRef,
  focusSignal,
  initialQuery = "",
  onToggleShowReplace,
  onContentChange,
  onHighlightChange,
  onClose,
  mode = "textarea",
  onNavigateMatch,
  onReplaceMatch,
  onReplaceAll,
  getSelectedText,
}: FindReplaceBarProps) {
  const isWysiwyg = mode === "wysiwyg";
  const { t } = useTranslation();
  const [query, setQuery] = useState(initialQuery);
  const [replacement, setReplacement] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  const findInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const isComposingRef = useRef(false);
  const latestContentRef = useRef(content);
  latestContentRef.current = content;
  const pendingPostReplaceSelectRef = useRef<{
    start: number;
    end: number;
    text: string;
  } | null>(null);

  const findResult = useMemo(
    () => findMatches(content, query, { caseSensitive, regex }),
    [caseSensitive, content, query, regex],
  );
  const matches = findResult.matches;
  const regexError = findResult.error;

  const displayIndex = matches.length > 0 && activeIndex >= 0 ? activeIndex + 1 : 0;

  // Focus input and optionally seed query from editor selection when opened or re-triggered.
  useEffect(() => {
    if (!open) return;
    // wysiwyg 模式优先取编辑器选区文本（contentRef 为 null 时 textarea 路径拿不到选区）。
    if (isWysiwyg && getSelectedText) {
      const seeded = resolveInitialFindQuery(getSelectedText());
      if (seeded) setQuery(seeded);
    }
    const textarea = contentRef.current;
    if (textarea && typeof document !== "undefined" && document.activeElement === textarea) {
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      if (end > start) {
        const selected = textarea.value.slice(start, end);
        if (!selected.includes("\n") && selected.length <= 200) {
          setQuery(selected);
        }
      }
    }

    requestAnimationFrame(() => {
      if (showReplace && query && document.activeElement === findInputRef.current) {
        replaceInputRef.current?.focus();
        replaceInputRef.current?.select();
      } else {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, focusSignal]);

  // Re-evaluate initial match and highlight it in the textarea when search query/flags change.
  useEffect(() => {
    if (!open) return;
    const currentContent = latestContentRef.current;
    const result = findMatches(currentContent, query, { caseSensitive, regex });
    if (result.error || result.matches.length === 0) {
      setActiveIndex(-1);
      return;
    }
    const cursorOffset = contentRef.current?.selectionStart ?? 0;
    const nextIdx = findInitialMatchIndex(result.matches, cursorOffset);
    setActiveIndex(nextIdx);
    // wysiwyg 下 textarea 为 null，走回调把 Markdown 偏移交给编辑器定位（映射在编辑器侧）。
    if (isWysiwyg && onNavigateMatch) {
      const match = result.matches[nextIdx];
      onNavigateMatch({ start: match.start, end: match.end }, nextIdx);
    } else {
      selectAndScrollTextareaMatch(contentRef.current, result.matches[nextIdx]);
    }
  }, [caseSensitive, contentRef, isWysiwyg, onNavigateMatch, open, query, regex]);

  // Keep activeIndex in bounds if note content changes while the bar is open.
  useEffect(() => {
    if (!open) return;
    if (matches.length === 0) {
      if (activeIndex !== -1) setActiveIndex(-1);
      return;
    }
    if (activeIndex < 0 || activeIndex >= matches.length) {
      setActiveIndex(0);
    }
  }, [activeIndex, matches.length, open]);

  // Apply deferred textarea selection after React commits replaced content.
  useEffect(() => {
    const pending = pendingPostReplaceSelectRef.current;
    if (!pending) return;
    pendingPostReplaceSelectRef.current = null;
    requestAnimationFrame(() => {
      selectAndScrollTextareaMatch(contentRef.current, pending);
    });
  }, [content, contentRef]);

  useEffect(() => {
    if (!onHighlightChange) return;
    if (open && !regexError && query.length > 0 && matches.length > 0) {
      onHighlightChange({
        query,
        caseSensitive,
        regex,
        matches,
        activeIndex,
      });
    } else {
      onHighlightChange(null);
    }
  }, [activeIndex, caseSensitive, matches, onHighlightChange, open, query, regex, regexError]);

  useEffect(() => {
    return () => {
      onHighlightChange?.(null);
    };
  }, [onHighlightChange]);

  const navigateMatch = useCallback(
    (direction: 1 | -1) => {
      if (regexError || matches.length === 0) return;
      const nextIdx = stepMatchIndex(activeIndex, matches.length, direction);
      setActiveIndex(nextIdx);
      if (isWysiwyg && onNavigateMatch) {
        const match = matches[nextIdx];
        onNavigateMatch({ start: match.start, end: match.end }, nextIdx);
      } else {
        selectAndScrollTextareaMatch(contentRef.current, matches[nextIdx]);
      }
    },
    [activeIndex, contentRef, isWysiwyg, matches, onNavigateMatch, regexError],
  );

  const handleReplaceCurrent = useCallback(() => {
    if (regexError || matches.length === 0) return;
    const idx = activeIndex >= 0 && activeIndex < matches.length ? activeIndex : 0;
    const replaced = replaceMatchAt(content, matches, idx, query, replacement, {
      caseSensitive,
      regex,
    });
    if (!replaced.replaced) return;

    // wysiwyg 模式：走编辑器回调执行替换（一次事务可撤销），不写 onContentChange 字符串，
    // 避免正文变了却无可见选区/撤销步（回调内部经 onUpdate 同步 content + markDirty）。
    if (isWysiwyg && onReplaceMatch) {
      onReplaceMatch({ start: replaced.start, end: replaced.end }, replaced.substitute);
      const afterResult = findMatches(replaced.nextContent, query, { caseSensitive, regex });
      if (!afterResult.error && afterResult.matches.length > 0) {
        const nextIdx = findInitialMatchIndex(afterResult.matches, replaced.replacedEndOffset);
        setActiveIndex(nextIdx);
        const next = afterResult.matches[nextIdx];
        onNavigateMatch?.({ start: next.start, end: next.end }, nextIdx);
      } else {
        setActiveIndex(-1);
      }
      return;
    }

    applyTextareaEditWithUndo(
      contentRef.current,
      replaced.start,
      replaced.end,
      replaced.substitute,
      replaced.nextContent,
    );

    const afterResult = findMatches(replaced.nextContent, query, { caseSensitive, regex });
    if (!afterResult.error && afterResult.matches.length > 0) {
      const nextIdx = findInitialMatchIndex(afterResult.matches, replaced.replacedEndOffset);
      setActiveIndex(nextIdx);
      pendingPostReplaceSelectRef.current = afterResult.matches[nextIdx];
    } else {
      setActiveIndex(-1);
    }
    onContentChange(replaced.nextContent);
  }, [
    activeIndex,
    caseSensitive,
    content,
    contentRef,
    isWysiwyg,
    matches,
    onContentChange,
    onNavigateMatch,
    onReplaceMatch,
    query,
    regex,
    regexError,
    replacement,
  ]);

  const handleReplaceAll = useCallback(() => {
    if (regexError || matches.length === 0) return;
    const result = replaceAllMatches(content, query, replacement, {
      caseSensitive,
      regex,
    });
    if (result.error || result.count === 0) return;

    // wysiwyg 模式：把全部替换交给编辑器侧一次事务完成（保留一次撤销），
    // 不再手动 onContentChange，否则会与编辑器 onUpdate 的序列化结果打架。
    if (isWysiwyg && onReplaceAll) {
      onReplaceAll(replacement);
      setActiveIndex(-1);
      return;
    }

    const firstMatch = matches[0];
    const lastMatch = matches[matches.length - 1];
    const tailLen = content.length - lastMatch.end;
    const innerReplacement = result.nextContent.slice(
      firstMatch.start,
      result.nextContent.length - tailLen,
    );
    applyTextareaEditWithUndo(
      contentRef.current,
      firstMatch.start,
      lastMatch.end,
      innerReplacement,
      result.nextContent,
    );

    setActiveIndex(-1);
    onContentChange(result.nextContent);
  }, [
    caseSensitive,
    content,
    contentRef,
    isWysiwyg,
    matches,
    onContentChange,
    onReplaceAll,
    query,
    regex,
    regexError,
    replacement,
  ]);

  if (!open) return null;

  return (
    <div
      data-testid="find-replace-bar"
      role="region"
      aria-label={t("findReplace.regionLabel", { defaultValue: "查找与替换" })}
      className="px-4 py-2 border-b border-paper-deep/25 bg-paper/65 backdrop-blur-sm shrink-0 flex flex-col gap-1.5"
    >
      <div className="flex items-center gap-1.5 flex-wrap">
        <button
          type="button"
          onClick={onToggleShowReplace}
          aria-expanded={showReplace}
          aria-label={t("findReplace.toggleReplace", { defaultValue: "展开或收起替换" })}
          title={t("findReplace.toggleReplace", { defaultValue: "展开或收起替换" })}
          className="w-6 h-6 flex items-center justify-center rounded-md text-ink-ghost hover:text-ink-soft hover:bg-paper-warm transition-colors cursor-pointer shrink-0"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={`transition-transform duration-150 ${showReplace ? "rotate-90" : ""}`}
          >
            <polyline points="9 18 15 12 9 6" />
          </svg>
        </button>

        <div
          className={`flex items-center flex-1 min-w-[180px] max-w-[340px] h-7 px-2 rounded-lg bg-cloud/90 border transition-colors ${
            regexError
              ? "border-red-400/70 focus-within:border-red-400"
              : "border-paper-deep/45 focus-within:border-bamboo/50"
          }`}
        >
          <input
            ref={findInputRef}
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false;
            }}
            onKeyDown={(event) => {
              handleFindInputKeyDown(event, {
                isComposing: isComposingRef.current,
                onNext: () => navigateMatch(1),
                onPrev: () => navigateMatch(-1),
                onClose,
              });
            }}
            placeholder={t("findReplace.findPlaceholder", { defaultValue: "查找…" })}
            aria-label={t("findReplace.findPlaceholder", { defaultValue: "查找…" })}
            spellCheck={false}
            className="flex-1 min-w-0 text-[12px] font-body text-ink placeholder:text-ink-ghost/60 bg-transparent"
          />
          {query && (
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setQuery("");
                findInputRef.current?.focus();
              }}
              aria-label={t("findReplace.clearFind", { defaultValue: "清空查找" })}
              title={t("findReplace.clearFind", { defaultValue: "清空查找" })}
              className="w-4 h-4 flex items-center justify-center rounded text-ink-ghost hover:text-ink-soft cursor-pointer shrink-0"
            >
              <svg
                width="10"
                height="10"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
              >
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          )}
        </div>

        <button
          type="button"
          aria-pressed={caseSensitive}
          onClick={() => setCaseSensitive((prev) => !prev)}
          title={t("findReplace.caseSensitive", { defaultValue: "区分大小写" })}
          aria-label={t("findReplace.caseSensitive", { defaultValue: "区分大小写" })}
          className={`h-7 px-2 rounded-md text-[11px] font-mono border transition-colors cursor-pointer shrink-0 ${
            caseSensitive
              ? "bg-bamboo-mist text-bamboo border-bamboo/40 font-semibold"
              : "bg-paper-warm/70 text-ink-faint border-paper-deep/40 hover:text-ink-soft"
          }`}
        >
          Aa
        </button>

        <button
          type="button"
          aria-pressed={regex}
          onClick={() => setRegex((prev) => !prev)}
          title={t("findReplace.regex", { defaultValue: "正则表达式" })}
          aria-label={t("findReplace.regex", { defaultValue: "正则表达式" })}
          className={`h-7 px-2 rounded-md text-[11px] font-mono border transition-colors cursor-pointer shrink-0 ${
            regex
              ? "bg-bamboo-mist text-bamboo border-bamboo/40 font-semibold"
              : "bg-paper-warm/70 text-ink-faint border-paper-deep/40 hover:text-ink-soft"
          }`}
        >
          .*
        </button>

        <span
          data-testid="find-match-counter"
          className={`min-w-[46px] text-center text-[11px] font-mono tabular-nums px-1 ${
            regexError || (query && matches.length === 0) ? "text-red-400" : "text-ink-faint"
          }`}
        >
          {`${displayIndex} / ${matches.length}`}
        </span>

        <button
          type="button"
          onClick={() => navigateMatch(-1)}
          disabled={matches.length === 0 || Boolean(regexError)}
          title={t("findReplace.previous", { defaultValue: "上一个 (Shift+Enter)" })}
          aria-label={t("findReplace.previous", { defaultValue: "上一个 (Shift+Enter)" })}
          className="w-7 h-7 flex items-center justify-center rounded-md text-ink-faint hover:text-ink-soft hover:bg-paper-warm transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed shrink-0"
        >
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <polyline points="18 15 12 9 6 15" />
          </svg>
        </button>

        <button
          type="button"
          onClick={() => navigateMatch(1)}
          disabled={matches.length === 0 || Boolean(regexError)}
          title={t("findReplace.next", { defaultValue: "下一个 (Enter)" })}
          aria-label={t("findReplace.next", { defaultValue: "下一个 (Enter)" })}
          className="w-7 h-7 flex items-center justify-center rounded-md text-ink-faint hover:text-ink-soft hover:bg-paper-warm transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed shrink-0"
        >
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </button>

        <button
          type="button"
          onClick={onClose}
          title={t("findReplace.close", { defaultValue: "关闭 (Esc)" })}
          aria-label={t("findReplace.close", { defaultValue: "关闭 (Esc)" })}
          className="ml-auto w-7 h-7 flex items-center justify-center rounded-md text-ink-ghost hover:text-ink-soft hover:bg-paper-warm transition-colors cursor-pointer shrink-0"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
          >
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      </div>

      {regexError && (
        <div role="alert" className="pl-7 text-[11px] text-red-400 font-body">
          {t("findReplace.invalidRegex", { defaultValue: "正则表达式无效" })}: {regexError}
        </div>
      )}

      {showReplace && (
        <div className="flex items-center gap-1.5 pl-7 flex-wrap">
          <div className="flex items-center flex-1 min-w-[180px] max-w-[340px] h-7 px-2 rounded-lg bg-cloud/90 border border-paper-deep/45 focus-within:border-bamboo/50 transition-colors">
            <input
              ref={replaceInputRef}
              type="text"
              value={replacement}
              onChange={(event) => setReplacement(event.target.value)}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                isComposingRef.current = false;
              }}
              onKeyDown={(event) => {
                handleReplaceInputKeyDown(event, {
                  isComposing: isComposingRef.current,
                  onReplaceCurrent: handleReplaceCurrent,
                  onClose,
                });
              }}
              placeholder={t("findReplace.replacePlaceholder", { defaultValue: "替换为…" })}
              aria-label={t("findReplace.replacePlaceholder", { defaultValue: "替换为…" })}
              spellCheck={false}
              className="flex-1 min-w-0 text-[12px] font-body text-ink placeholder:text-ink-ghost/60 bg-transparent"
            />
          </div>

          <button
            type="button"
            onClick={handleReplaceCurrent}
            disabled={matches.length === 0 || Boolean(regexError)}
            className="h-7 px-2.5 rounded-md border border-paper-deep/45 bg-paper-warm/70 text-[11px] text-ink-soft hover:text-bamboo hover:border-bamboo/40 hover:bg-bamboo-mist/50 transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed shrink-0"
          >
            {t("findReplace.replace", { defaultValue: "替换" })}
          </button>

          <button
            type="button"
            onClick={handleReplaceAll}
            disabled={matches.length === 0 || Boolean(regexError)}
            className="h-7 px-2.5 rounded-md border border-paper-deep/45 bg-paper-warm/70 text-[11px] text-ink-soft hover:text-bamboo hover:border-bamboo/40 hover:bg-bamboo-mist/50 transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed shrink-0"
          >
            {t("findReplace.replaceAll", { defaultValue: "全部替换" })}
          </button>
        </div>
      )}
    </div>
  );
}

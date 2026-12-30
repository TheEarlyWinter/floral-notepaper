/**
 * Word 式顶部排版工具栏（WYSIWYG 模式专属，主窗口）。
 *
 * 结构：撤销/重做 ｜ 块级样式（正文 / H1-H4）｜ 文本格式（B I S 行内代码）｜
 *       列表与待办（无序 / 有序 / 待办）｜ 块级（引用 / Callout 5 类 / 代码块 / 分割线）｜
 *       插入（链接弹层 / 图片 / 行内公式 / 块级公式 / 双链）｜ 清除格式。
 *
 * 约定：
 * - 激活态由 `useEditorState` 订阅编辑器事务/选区，实时读取 `buildWysiwygToolbarState`。
 * - 所有按钮 `onMouseDown preventDefault`，点击不丢编辑区选区。
 * - 文案 / title / aria-label 全部来自 `main.wysiwyg.*` 翻译键（zh-CN / zh-HK / en-US 同叶键）。
 * - 可能缺席的扩展命令（taskList / callout / 自定义节点）先查 schema 再执行，绝不抛错。
 */
import type { Editor } from "@tiptap/core";
import type { TFunction } from "i18next";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useEditorState } from "@tiptap/react";

import {
  buildWysiwygToolbarState,
  clearFormatInEditor,
  createEmptyWysiwygToolbarState,
  isUsableEditor,
  runEditorCommands,
} from "./toolbarState";
import {
  MATH_PLACEHOLDER_LATEX,
  buildBlockRaw,
  buildInlineRaw,
  findInsertedMathPos,
  mathLatexFromSelectionText,
  requestMathAutoEdit,
} from "./extensions/math";

export interface WysiwygToolbarProps {
  editor: Editor | null;
  t: TFunction;
  /** 焦点模式 / 设置面板打开时隐藏（沿用 EditorPane 现有隐藏条件）。 */
  hidden?: boolean;
  /** 插入图片：由上层打开文件选择 → processImageFile → 插入 image 节点。 */
  onInsertImageClick?: () => void;
  /** 触发双链 `[[` 补全（由上层决定走 suggestion 或插链弹层）。 */
  onTriggerWikiLink?: () => void;
  /** 撤销：缺省走编辑器 history（上层可接管做 markDirty 统计）。 */
  onUndo?: () => void;
  /** 重做：缺省走编辑器 history。 */
  onRedo?: () => void;
}

export type CalloutType = "note" | "tip" | "important" | "warning" | "caution";

const CALLOUT_TYPES: readonly CalloutType[] = ["note", "tip", "important", "warning", "caution"];

/** 新插入公式的占位 LaTeX（`\Box` 渲染成可见方框）单一真源在 extensions/math.tsx。 */

const GROUP_DIVIDER_CLASS = "h-4 w-px bg-paper-deep/30 mx-0.5 shrink-0";

const LINK_SMALL_BUTTON_CLASS =
  "h-7 shrink-0 inline-flex items-center justify-center rounded-md px-2 text-[11px] leading-none transition-colors cursor-pointer outline-none text-ink-faint hover:text-ink-soft hover:bg-paper-warm disabled:opacity-30 disabled:cursor-not-allowed";

/* ------------------------------------------------------------------ */
/* 共享小组件（WysiwygBubbleMenu 复用）                                  */
/* ------------------------------------------------------------------ */

export interface WysiwygToolButtonProps {
  /** 测试/自动化定位用的稳定动作名（`data-wysiwyg-action`）。 */
  action: string;
  label: ReactNode;
  title: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  className?: string;
}

/** 工具栏 / 悬浮条通用图标按钮：激活态 `text-bamboo bg-bamboo-mist/50` + `aria-pressed`。 */
export function WysiwygToolButton({
  action,
  label,
  title,
  active = false,
  disabled = false,
  onClick,
  className = "",
}: WysiwygToolButtonProps) {
  return (
    <button
      type="button"
      data-wysiwyg-action={action}
      title={title}
      aria-label={title}
      aria-pressed={active}
      disabled={disabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      className={`h-7 min-w-7 shrink-0 inline-flex items-center justify-center rounded-lg px-1.5 text-[11px] leading-none transition-all cursor-pointer outline-none disabled:opacity-30 disabled:cursor-not-allowed ${
        active
          ? "text-bamboo bg-bamboo-mist/50"
          : "text-ink-ghost hover:text-bamboo hover:bg-bamboo-mist/50"
      } ${className}`}
    >
      {label}
    </button>
  );
}

export interface WysiwygLinkEditorProps {
  t: TFunction;
  value: string;
  /** 选区当前是否已有链接（决定是否显示「移除链接」）。 */
  showRemove: boolean;
  onChange: (next: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
  onRemove: () => void;
}

/** 链接小弹层：输入 / 修改 / 移除 URL。Enter 确认，Esc 取消。 */
export function WysiwygLinkEditor({
  t,
  value,
  showRemove,
  onChange,
  onConfirm,
  onCancel,
  onRemove,
}: WysiwygLinkEditorProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, []);

  return (
    <form
      className="flex items-center gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        onConfirm();
      }}
    >
      <input
        ref={inputRef}
        type="text"
        value={value}
        data-wysiwyg-action="link-input"
        placeholder={t("main.wysiwyg.toolbar.linkPlaceholder")}
        aria-label={t("main.wysiwyg.toolbar.linkPlaceholder")}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onCancel();
          }
        }}
        className="h-7 w-48 min-w-0 rounded-md border border-paper-deep bg-paper px-2 text-[11px] text-ink outline-none focus:border-bamboo"
      />
      <button
        type="submit"
        data-wysiwyg-action="link-confirm"
        title={t("main.wysiwyg.toolbar.confirm")}
        aria-label={t("main.wysiwyg.toolbar.confirm")}
        className="h-7 shrink-0 inline-flex items-center justify-center rounded-md px-2 text-[11px] leading-none transition-colors cursor-pointer outline-none text-bamboo bg-bamboo-mist/50 hover:bg-bamboo-glow/60"
      >
        {t("main.wysiwyg.toolbar.confirm")}
      </button>
      {showRemove && (
        <button
          type="button"
          data-wysiwyg-action="link-remove"
          title={t("main.wysiwyg.toolbar.removeLink")}
          aria-label={t("main.wysiwyg.toolbar.removeLink")}
          onMouseDown={(event) => event.preventDefault()}
          onClick={onRemove}
          className={LINK_SMALL_BUTTON_CLASS}
        >
          {t("main.wysiwyg.toolbar.removeLink")}
        </button>
      )}
      <button
        type="button"
        data-wysiwyg-action="link-cancel"
        title={t("main.wysiwyg.toolbar.cancel")}
        aria-label={t("main.wysiwyg.toolbar.cancel")}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onCancel}
        className={LINK_SMALL_BUTTON_CLASS}
      >
        {t("main.wysiwyg.toolbar.cancel")}
      </button>
    </form>
  );
}

/* ------------------------------------------------------------------ */
/* 内部工具                                                             */
/* ------------------------------------------------------------------ */

/** schema 里是否注册了该节点（判断扩展是否已装载）。 */
function schemaHasNode(editor: Editor | null, nodeName: string): boolean {
  if (!isUsableEditor(editor)) return false;
  return Boolean(editor.schema.nodes[nodeName]);
}

type PopoverState = { kind: "link" } | { kind: "callout" } | null;

/* ------------------------------------------------------------------ */
/* 顶部工具栏                                                           */
/* ------------------------------------------------------------------ */

export function WysiwygToolbar({
  editor,
  t,
  hidden = false,
  onInsertImageClick,
  onTriggerWikiLink,
  onUndo,
  onRedo,
}: WysiwygToolbarProps) {
  const state =
    useEditorState({
      editor,
      selector: ({ editor: current }) => buildWysiwygToolbarState(current),
    }) ?? createEmptyWysiwygToolbarState();

  const [popover, setPopover] = useState<PopoverState>(null);
  const [linkValue, setLinkValue] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);

  // 链接弹层取消 / Escape 关闭后必须把焦点还给编辑器（否则焦点掉到 body，
  // 后续快捷键失效、IME 状态混乱）。
  const refocusEditor = useCallback(() => {
    if (isUsableEditor(editor)) {
      try {
        editor.commands.focus();
      } catch {
        /* 编辑器已销毁时忽略 */
      }
    }
  }, [editor]);

  const closePopover = useCallback(
    (refocus = false) => {
      setPopover(null);
      if (refocus) refocusEditor();
    },
    [refocusEditor],
  );

  // 弹层打开时：点外部 / Esc 关闭。
  useEffect(() => {
    if (!popover) return;
    const onPointerDown = (event: MouseEvent) => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && root.contains(event.target)) return;
      setPopover(null);
      refocusEditor();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPopover(null);
        refocusEditor();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [popover, refocusEditor]);

  // 编辑器卸载 / 切换笔记时关掉弹层。
  useEffect(() => {
    setPopover(null);
  }, [editor]);

  if (hidden) return null;

  const editable = isUsableEditor(editor) && Boolean(editor.isEditable);
  const disabled = !editable;

  const hasTaskList = schemaHasNode(editor, "taskList");
  const hasCallout = schemaHasNode(editor, "callout");
  const hasMathInline = schemaHasNode(editor, "mathInline");
  const hasMathBlock = schemaHasNode(editor, "mathBlock");
  const canInsertWikiLinkNode = schemaHasNode(editor, "wikiLink");

  const runChain = (run: (ed: Editor) => boolean) => {
    if (!isUsableEditor(editor)) return;
    run(editor);
  };

  const handleUndo = () => {
    if (onUndo) {
      onUndo();
      return;
    }
    runChain((ed) => ed.chain().focus().undo().run());
  };

  const handleRedo = () => {
    if (onRedo) {
      onRedo();
      return;
    }
    runChain((ed) => ed.chain().focus().redo().run());
  };

  const setHeading = (level: 1 | 2 | 3 | 4) => {
    runChain((ed) => ed.chain().focus().toggleHeading({ level }).run());
  };

  const applyCallout = (type: CalloutType) => {
    setPopover(null);
    if (!isUsableEditor(editor)) return;
    // 统一走 toggleCallout：同类型取消包裹、异类型直接切换 calloutType，绝不套娃。
    const applied = runEditorCommands(editor, [["toggleCallout", type]]);
    if (!applied && hasCallout) {
      editor.chain().focus().wrapIn("callout", { calloutType: type, title: null }).run();
    }
  };

  const insertInlineMath = () => {
    if (!isUsableEditor(editor) || !hasMathInline) return;
    // 选中有文本 → 一键转公式：选中文本（去首尾空白）即 latex 直接替换并渲染，
    // 无需再弹输入框；空选区则插入占位并登记自动编辑标记，落地即可输。
    const { from, to } = editor.state.selection;
    const selectedText = from === to ? "" : editor.state.doc.textBetween(from, to, "\n");
    const latex = mathLatexFromSelectionText(selectedText);
    if (latex) {
      editor
        .chain()
        .focus()
        .insertContent({
          type: "mathInline",
          attrs: { latex, raw: buildInlineRaw(latex), display: false },
        })
        .run();
      return;
    }
    editor
      .chain()
      .focus()
      .insertContent({
        type: "mathInline",
        attrs: {
          latex: MATH_PLACEHOLDER_LATEX,
          raw: buildInlineRaw(MATH_PLACEHOLDER_LATEX),
          display: false,
        },
      })
      .run();
    const pos = findInsertedMathPos(editor, "inline");
    if (typeof pos === "number") requestMathAutoEdit(editor, "inline", pos);
  };

  const insertBlockMath = () => {
    if (!isUsableEditor(editor) || !hasMathBlock) return;
    const { from, to } = editor.state.selection;
    const selectedText = from === to ? "" : editor.state.doc.textBetween(from, to, "\n");
    const latex = mathLatexFromSelectionText(selectedText);
    if (latex) {
      const ok = editor
        .chain()
        .focus()
        .insertContent({
          type: "mathBlock",
          attrs: { latex, raw: buildBlockRaw(latex) },
        })
        .run();
      if (!ok) {
        editor
          .chain()
          .focus()
          .insertContent({
            type: "mathInline",
            attrs: { latex, raw: buildInlineRaw(latex), display: true },
          })
          .run();
      }
      return;
    }
    // MathBlock 已补 group:"block"——段落中/空行直接 insertContent 成功（Tiptap 自动 split）。
    // 不再静默 try/catch 吞错：插入失败时明确走失败分支（不谎报成功、不崩编辑器）。
    const ok = editor
      .chain()
      .focus()
      .insertContent({
        type: "mathBlock",
        attrs: {
          latex: MATH_PLACEHOLDER_LATEX,
          raw: buildBlockRaw(MATH_PLACEHOLDER_LATEX),
        },
      })
      .run();
    if (!ok) {
      // 极端兜底：光标在不可插入块的位置（如表格单元格内）时，退回行内公式占位，
      // 让用户至少看到公式节点，而不是点了没反应。
      editor
        .chain()
        .focus()
        .insertContent({
          type: "mathInline",
          attrs: {
            latex: MATH_PLACEHOLDER_LATEX,
            raw: buildInlineRaw(MATH_PLACEHOLDER_LATEX),
            display: true,
          },
        })
        .run();
      const inlinePos = findInsertedMathPos(editor, "inline");
      if (typeof inlinePos === "number") requestMathAutoEdit(editor, "inline", inlinePos);
      return;
    }
    const pos = findInsertedMathPos(editor, "block");
    if (typeof pos === "number") requestMathAutoEdit(editor, "block", pos);
  };

  const handleWikiLink = () => {
    if (onTriggerWikiLink) {
      onTriggerWikiLink();
      return;
    }
    // 未注入上层回调时：有 wikiLink 节点且允许 [[ 输入规则时，插入 `[[` 触发建议。
    if (!canInsertWikiLinkNode) return;
    runChain((ed) => ed.chain().focus().insertContent("[[").run());
  };

  const handleImage = () => {
    if (onInsertImageClick) {
      onInsertImageClick();
      return;
    }
    // 无上层回调时兜底：在光标处插入空图片节点（attrs.raw 空，由 image NodeView 显示占位）。
    if (!schemaHasNode(editor, "image")) return;
    runChain((ed) =>
      ed
        .chain()
        .focus()
        .insertContent({ type: "image", attrs: { src: "", alt: "", title: null, raw: "" } })
        .run(),
    );
  };

  const cancelLinkPopover = () => closePopover(true);

  const toggleLinkPopover = () => {
    if (popover?.kind === "link") {
      closePopover(true);
      return;
    }
    setLinkValue(state.linkHref ?? "");
    setPopover({ kind: "link" });
  };

  const confirmLink = () => {
    if (!isUsableEditor(editor)) {
      setPopover(null);
      return;
    }
    const href = linkValue.trim();
    if (!href) {
      editor.chain().focus().extendMarkRange("link").unsetLink().run();
      setPopover(null);
      return;
    }
    editor.chain().focus().extendMarkRange("link").setLink({ href }).run();
    setPopover(null);
  };

  const removeLink = () => {
    if (isUsableEditor(editor)) {
      editor.chain().focus().extendMarkRange("link").unsetLink().run();
    }
    setPopover(null);
  };

  const linkLabel = t(
    state.linkHref ? "main.wysiwyg.toolbar.editLink" : "main.wysiwyg.toolbar.link",
  );

  return (
    <div ref={rootRef} className="relative shrink-0">
      <div
        role="toolbar"
        data-wysiwyg-toolbar="true"
        aria-label={t("main.wysiwyg.viewMode.wysiwyg")}
        className="flex flex-wrap items-center gap-0.5 px-4 pt-2 pb-1"
      >
        {/* 1. 撤销 / 重做 */}
        <WysiwygToolButton
          action="undo"
          label="↶"
          title={t("main.wysiwyg.toolbar.undo")}
          disabled={disabled || !state.canUndo}
          onClick={handleUndo}
          className="text-sm"
        />
        <WysiwygToolButton
          action="redo"
          label="↷"
          title={t("main.wysiwyg.toolbar.redo")}
          disabled={disabled || !state.canRedo}
          onClick={handleRedo}
          className="text-sm"
        />

        <span className={GROUP_DIVIDER_CLASS} aria-hidden="true" />

        {/* 2. 块级样式：正文 / H1-H4 */}
        <WysiwygToolButton
          action="paragraph"
          label="¶"
          title={t("main.wysiwyg.toolbar.paragraph")}
          active={state.headingLevel === 0}
          disabled={disabled}
          onClick={() => runChain((ed) => ed.chain().focus().setParagraph().run())}
          className="text-xs"
        />
        {([1, 2, 3, 4] as const).map((level) => (
          <WysiwygToolButton
            key={level}
            action={`heading-${level}`}
            label={`H${level}`}
            title={t(`main.wysiwyg.toolbar.h${level}`)}
            active={state.headingLevel === level}
            disabled={disabled}
            onClick={() => setHeading(level)}
            className="font-semibold"
          />
        ))}

        <span className={GROUP_DIVIDER_CLASS} aria-hidden="true" />

        {/* 3. 文本格式 */}
        <WysiwygToolButton
          action="bold"
          label="B"
          title={t("main.wysiwyg.toolbar.bold")}
          active={state.bold}
          disabled={disabled}
          onClick={() => runChain((ed) => ed.chain().focus().toggleBold().run())}
          className="font-bold"
        />
        <WysiwygToolButton
          action="italic"
          label="I"
          title={t("main.wysiwyg.toolbar.italic")}
          active={state.italic}
          disabled={disabled}
          onClick={() => runChain((ed) => ed.chain().focus().toggleItalic().run())}
          className="italic font-serif"
        />
        <WysiwygToolButton
          action="strike"
          label="S"
          title={t("main.wysiwyg.toolbar.strike")}
          active={state.strike}
          disabled={disabled}
          onClick={() => runChain((ed) => ed.chain().focus().toggleStrike().run())}
          className="line-through"
        />
        <WysiwygToolButton
          action="code"
          label="</>"
          title={t("main.wysiwyg.toolbar.code")}
          active={state.code}
          disabled={disabled}
          onClick={() => runChain((ed) => ed.chain().focus().toggleCode().run())}
          className="font-mono text-[10px]"
        />

        <span className={GROUP_DIVIDER_CLASS} aria-hidden="true" />

        {/* 4. 列表与待办 */}
        <WysiwygToolButton
          action="bulletList"
          label="•"
          title={t("main.wysiwyg.toolbar.ul")}
          active={state.bulletList}
          disabled={disabled}
          onClick={() => runChain((ed) => ed.chain().focus().toggleBulletList().run())}
          className="text-sm"
        />
        <WysiwygToolButton
          action="orderedList"
          label="1."
          title={t("main.wysiwyg.toolbar.ol")}
          active={state.orderedList}
          disabled={disabled}
          onClick={() => runChain((ed) => ed.chain().focus().toggleOrderedList().run())}
          className="font-mono text-[10px]"
        />
        <WysiwygToolButton
          action="taskList"
          label="☑"
          title={t("main.wysiwyg.toolbar.task")}
          active={state.taskList}
          disabled={disabled || !hasTaskList}
          onClick={() => runEditorCommands(editor, [["toggleTaskList"]])}
        />

        <span className={GROUP_DIVIDER_CLASS} aria-hidden="true" />

        {/* 5. 块级元素 */}
        <WysiwygToolButton
          action="blockquote"
          label="❝"
          title={t("main.wysiwyg.toolbar.quote")}
          active={state.blockquote}
          disabled={disabled}
          onClick={() => runChain((ed) => ed.chain().focus().toggleBlockquote().run())}
        />
        <div className="relative">
          <WysiwygToolButton
            action="callout"
            label="◈"
            title={t("main.wysiwyg.toolbar.callout")}
            active={state.inCallout || popover?.kind === "callout"}
            disabled={disabled || !hasCallout}
            onClick={() => setPopover(popover?.kind === "callout" ? null : { kind: "callout" })}
          />
          {popover?.kind === "callout" && (
            <div
              role="menu"
              aria-label={t("main.wysiwyg.toolbar.callout")}
              className="absolute right-0 top-full z-50 mt-1 flex flex-col gap-0.5 rounded-lg border border-paper-deep bg-cloud p-1 shadow-lg max-w-[calc(100vw-16px)]"
            >
              {CALLOUT_TYPES.map((type) => (
                <button
                  key={type}
                  type="button"
                  role="menuitem"
                  data-wysiwyg-action={`callout-${type}`}
                  title={t(`main.wysiwyg.callout.${type}`)}
                  aria-label={t(`main.wysiwyg.callout.${type}`)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => applyCallout(type)}
                  className="h-7 shrink-0 whitespace-nowrap rounded-md px-2 text-left text-[11px] text-ink-faint hover:bg-bamboo-mist/50 hover:text-bamboo transition-colors cursor-pointer outline-none"
                >
                  {t(`main.wysiwyg.callout.${type}`)}
                </button>
              ))}
            </div>
          )}
        </div>
        <WysiwygToolButton
          action="codeBlock"
          label="{ }"
          title={t("main.wysiwyg.toolbar.codeBlock")}
          active={state.codeBlock}
          disabled={disabled}
          onClick={() => runChain((ed) => ed.chain().focus().toggleCodeBlock().run())}
          className="font-mono text-[10px]"
        />
        <WysiwygToolButton
          action="horizontalRule"
          label="—"
          title={t("main.wysiwyg.toolbar.hr")}
          disabled={disabled}
          onClick={() => runChain((ed) => ed.chain().focus().setHorizontalRule().run())}
        />

        <span className={GROUP_DIVIDER_CLASS} aria-hidden="true" />

        {/* 6. 插入 */}
        <div className="relative">
          <WysiwygToolButton
            action="link"
            label="⇱"
            title={linkLabel}
            active={Boolean(state.linkHref) || popover?.kind === "link"}
            disabled={disabled}
            onClick={toggleLinkPopover}
          />
          {popover?.kind === "link" && (
            <div className="absolute right-0 top-full z-50 mt-1 max-w-[calc(100vw-16px)] rounded-lg border border-paper-deep bg-cloud p-1.5 shadow-lg">
              <WysiwygLinkEditor
                t={t}
                value={linkValue}
                showRemove={Boolean(state.linkHref)}
                onChange={setLinkValue}
                onConfirm={confirmLink}
                onCancel={cancelLinkPopover}
                onRemove={removeLink}
              />
            </div>
          )}
        </div>
        <WysiwygToolButton
          action="image"
          label="▣"
          title={t("main.wysiwyg.toolbar.image")}
          disabled={disabled || (!onInsertImageClick && !schemaHasNode(editor, "image"))}
          onClick={handleImage}
        />
        <WysiwygToolButton
          action="mathInline"
          label="∑"
          title={t("main.wysiwyg.toolbar.inlineMath")}
          disabled={disabled || !hasMathInline}
          onClick={insertInlineMath}
          className="font-serif"
        />
        <WysiwygToolButton
          action="mathBlock"
          label="∫"
          title={t("main.wysiwyg.toolbar.blockMath")}
          disabled={disabled || !hasMathBlock}
          onClick={insertBlockMath}
          className="font-serif"
        />
        <WysiwygToolButton
          action="wikiLink"
          label="[[ ]]"
          title={t("main.wysiwyg.toolbar.wikiLink")}
          disabled={disabled || (!onTriggerWikiLink && !canInsertWikiLinkNode)}
          onClick={handleWikiLink}
          className="font-mono text-[10px]"
        />

        <span className={GROUP_DIVIDER_CLASS} aria-hidden="true" />

        {/* 7. 清除格式 */}
        <WysiwygToolButton
          action="clearFormat"
          label="⌫"
          title={t("main.wysiwyg.toolbar.clearFormat")}
          disabled={disabled}
          onClick={() => clearFormatInEditor(editor)}
          className="text-sm"
        />
      </div>
    </div>
  );
}

export default WysiwygToolbar;

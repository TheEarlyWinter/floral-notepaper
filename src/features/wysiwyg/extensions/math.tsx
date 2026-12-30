/**
 * mathInline / mathBlock 节点。
 *
 * - KaTeX 用已装的 `katex` `renderToString`，非法公式友好降级（红色原文 span，
 *   throwOnError:false + try/catch 双保险，绝不崩）。
 * - 点击公式切入 LaTeX 源码小输入框编辑；失焦/Enter 更新 `latex` 和 `raw`。
 * - 序列化：未改走 raw；改了按 `$latex$` / `$$\nlatex\n$$` 重拼。
 * - 输入规则遵守 remark-math 边界（见 parse.ts 的 scanMath）：
 *   - `$$ ... $$` + Enter → mathBlock；短行内 `$...$` → mathInline。
 *   - 单 $ 两侧紧贴（开后非空白、闭前非空白），货币 `$5 和 $10` 不成公式。
 */

import { useEffect, useRef, useState } from "react";
import { InputRule, Node, mergeAttributes } from "@tiptap/core";
import type { Editor, NodeViewProps } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer } from "@tiptap/react";
import { useTranslation } from "react-i18next";
import katex from "katex";

// KaTeX 样式必须随 WYSIWYG 编辑器首屏加载（不再依赖懒加载的 MarkdownPreview
// 才带入 katex.min.css，否则纯编辑模式下公式裸渲染、无字距/无斜体）。
import "katex/dist/katex.min.css";

import type { MathBlockAttrs, MathInlineAttrs } from "../types";

export interface MathExtensionOptions {
  // 预留：未来可注入 katex 选项；当前不改变默认值。
  katexOptions?: { throwOnError?: boolean; strict?: boolean | "error" | "warn" | "ignore" };
}

function renderMathHtml(latex: string, display: boolean): string | null {
  try {
    return katex.renderToString(latex, {
      throwOnError: false,
      strict: false,
      displayMode: display,
      // KaTeX 0.18 错误节点自带内联 style="color:#cc0000"，普通 CSS 压不住；
      // 从源头把 errorColor 设为主题危险色（CSS 侧另有 !important 双保险）。
      errorColor: "var(--color-danger, #c45c4a)",
    });
  } catch {
    return null;
  }
}

/**
 * 单 `$` 输入规则前置守卫（打 `$$...$$` / `[[a|$x$]]` 时防止被单 `$` 抢先拆碎）：
 * - 匹配前一个字符是 `$`：逐字打 `$$a$$` 时收尾 `$` 到来前，单 $ 规则会在
 *   第二个 `$` 处抢先吃成 `$` + mathInline(a) + `$`；
 * - 匹配前一个字符是 `\`：`\$x$` 的开定界被转义，不应成公式；
 * - 当前位置到行首处于未闭合的 `[[` 内：`[[a|$x$]]` 的内层 `$x$` 不应触发。
 * 返回阻挡原因（null = 放行），供规则 handler 与单测共用同一口径。
 */
export type SingleDollarMathInputBlockReason =
  | "after-dollar"
  | "after-backslash"
  | "inside-wiki-link";

export function getSingleDollarMathInputBlockReason(
  textBeforeMatch: string,
): SingleDollarMathInputBlockReason | null {
  const prevChar = textBeforeMatch[textBeforeMatch.length - 1];
  if (prevChar === "$") return "after-dollar";
  if (prevChar === "\\") return "after-backslash";
  const lineStart = textBeforeMatch.lastIndexOf("\n") + 1;
  const lineBefore = textBeforeMatch.slice(lineStart);
  if (lineBefore.lastIndexOf("[[") > lineBefore.lastIndexOf("]]")) return "inside-wiki-link";
  return null;
}

export function shouldApplySingleDollarMathInputRule(textBeforeMatch: string): boolean {
  return getSingleDollarMathInputBlockReason(textBeforeMatch) === null;
}

/**
 * 双美元（`$$...$$`）输入规则边界守卫（与 parse 层 floral_math 同口径）：
 * - 定界被奇数个反斜杠转义：假闭合 `$$a\$$` 的收尾 `$$` 前是奇数个 `\`，
 *   绝不能生成 mathBlock（latex 尾部反斜杠计数）；开定界同理看匹配前文本尾部；
 * - 正文含有效反引号代码跨度：`$$x \`a\` x$$` 不吞代码（逐字输入时代码
 *   输入规则已把 `` `a` `` 变为 code mark，纯文本侧还需配合 doc 范围检查，
 *   见 `getDoubleDollarRangeBlockReason`）；
 * - 正文含 WikiLink（`[[`）或匹配本身处于未闭合 `[[` 内：`$$[[a|$x$]]$$`
 *   不吞 WikiLink。
 * 返回阻挡原因（null = 放行），供两条 `$$` 规则与单测共用同一口径。
 */
export type DoubleDollarMathInputBlockReason = "escaped-delimiter" | "code-span" | "wiki-link";

function countTrailingBackslashes(text: string): number {
  let count = 0;
  for (let i = text.length - 1; i >= 0 && text[i] === "\\"; i--) count++;
  return count;
}

/** 文本里是否存在未转义的成对反引号代码跨度（同长度反引号串开闭）。 */
function hasValidBacktickCodeSpan(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "`") {
      i++;
      continue;
    }
    let runEnd = i;
    while (runEnd < text.length && text[runEnd] === "`") runEnd++;
    const runLength = runEnd - i;
    // 前导奇数个反斜杠的反引号串是转义字面量，不算代码跨度起点。
    let backslashes = 0;
    for (let j = i - 1; j >= 0 && text[j] === "\\"; j--) backslashes++;
    if (backslashes % 2 === 0) {
      let j = runEnd;
      while (j < text.length) {
        if (text[j] === "`") {
          let closeEnd = j;
          while (closeEnd < text.length && text[closeEnd] === "`") closeEnd++;
          if (closeEnd - j === runLength && closeEnd > j) return true;
          j = closeEnd;
        } else {
          j++;
        }
      }
      return false;
    }
    i = runEnd;
  }
  return false;
}

export function getDoubleDollarMathInputBlockReason(
  latex: string,
  textBeforeMatch = "",
): DoubleDollarMathInputBlockReason | null {
  if (countTrailingBackslashes(latex) % 2 === 1) return "escaped-delimiter";
  if (countTrailingBackslashes(textBeforeMatch) % 2 === 1) return "escaped-delimiter";
  if (hasValidBacktickCodeSpan(latex)) return "code-span";
  if (latex.includes("[[")) return "wiki-link";
  const lineStart = textBeforeMatch.lastIndexOf("\n") + 1;
  const lineBefore = textBeforeMatch.slice(lineStart);
  if (lineBefore.lastIndexOf("[[") > lineBefore.lastIndexOf("]]")) return "wiki-link";
  return null;
}

export function shouldApplyDoubleDollarMathInputRule(latex: string, textBeforeMatch = ""): boolean {
  return getDoubleDollarMathInputBlockReason(latex, textBeforeMatch) === null;
}

/**
 * doc 范围侧守卫：逐字输入时 `` `a` `` 可能已被代码输入规则变成 code mark
 * （定界反引号已从纯文本消失）、`[[..]]` 可能已建成 wikiLink 原子节点，
 * 纯文本判断会漏检。命中 code mark 或 wikiLink 节点即阻挡 `$$` 规则。
 */
export function getDoubleDollarRangeBlockReason(
  state: Editor["state"],
  range: { from: number; to: number },
): DoubleDollarMathInputBlockReason | null {
  let reason: DoubleDollarMathInputBlockReason | null = null;
  state.doc.nodesBetween(range.from, range.to, (node) => {
    if (reason) return false;
    if (node.type.name === "wikiLink") {
      reason = "wiki-link";
      return false;
    }
    if (node.isText && node.marks.some((mark) => mark.type.name === "code")) {
      reason = "code-span";
      return false;
    }
    return true;
  });
  return reason;
}

function buildInlineRaw(latex: string): string {
  return `$${latex}$`;
}

function buildBlockRaw(latex: string): string {
  return `$$\n${latex}\n$$`;
}

/** 工具栏空选区插入的占位公式（与 WysiwygToolbar 的 MATH_PLACEHOLDER_LATEX 同源）。 */
export const MATH_PLACEHOLDER_LATEX = "\\Box";

/* ------------------------------------------------------------------ */
/* 工具栏「插入即编辑」协作标记（WeakMap，不进文档/不进 attrs）          */
/* ------------------------------------------------------------------ */

export type MathKind = "inline" | "block";

interface MathAutoEditMark {
  kind: MathKind;
  pos: number;
  ts: number;
}

/**
 * 以编辑器实例为键的轻量协作通道：工具栏插入空占位公式后登记标记，
 * 对应 NodeView 挂载时命中标记自动进入编辑态。标记只活在内存，
 * **绝不写入节点 attrs / Markdown**，编辑器销毁即随 WeakMap 回收。
 *
 * StrictMode 双挂载下标记仍在：`shouldAutoEditMath` 只读不消费，
 * 只有真正进入编辑态拿到键盘焦点（MathEditorInput.onFocus）或提交/取消
 * 时才 `clearMathAutoEdit`——首次 mount→unmount→remount 不会把标记吃掉。
 */
const mathAutoEditMarks = new WeakMap<object, MathAutoEditMark>();

/**
 * 同步挂载竞态兜底：工具栏在 `insertContent(...).run()` 之后才调
 * `requestMathAutoEdit`，而 ReactNodeViewRenderer 可能在 `.run()` 里同步
 * （flushSync）挂载 NodeView——其 mount 时 `useEffect` 检查会先跑完、错过
 * 稍后的登记。故 NodeView 挂载时除了立即检查一次标记，还要订阅本通道：
 * `requestMathAutoEdit` 写完标记后同步广播给该 editor 的全部 listener。
 * 两种挂载顺序（先登记后挂载 / 先挂载后登记）都能命中进编辑态。
 */
const mathAutoEditListeners = new WeakMap<object, Set<() => void>>();

export function subscribeMathAutoEdit(editor: Editor | object, listener: () => void): () => void {
  if (!editor || typeof listener !== "function") return () => {};
  let listeners = mathAutoEditListeners.get(editor);
  if (!listeners) {
    listeners = new Set();
    mathAutoEditListeners.set(editor, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function requestMathAutoEdit(editor: Editor | object, kind: MathKind, pos: number): void {
  if (!editor || typeof pos !== "number" || !Number.isFinite(pos)) return;
  mathAutoEditMarks.set(editor, { kind, pos, ts: Date.now() });
  const listeners = mathAutoEditListeners.get(editor);
  if (listeners) {
    // 快照后遍历（故意）：listener 里 setEditing/退订不应影响本次广播抵达其余订阅者。
    // oxlint-disable-next-line unicorn/no-useless-spread
    for (const listener of [...listeners]) listener();
  }
}

export function shouldAutoEditMath(editor: Editor | object, kind: MathKind, pos: number): boolean {
  if (!editor || typeof pos !== "number") return false;
  const mark = mathAutoEditMarks.get(editor);
  return Boolean(mark && mark.kind === kind && mark.pos === pos);
}

export function clearMathAutoEdit(editor: Editor | object): void {
  if (!editor) return;
  mathAutoEditMarks.delete(editor);
}

/**
 * 删除 pos 处的同类型节点（工具栏空占位取消时的清理，纯逻辑可单测）。
 *
 * 仅当节点确实是期望类型才删——pos 是 NodeView getPos() 的实时值，
 * 删除前仍核对 type.name 防 stale pos 误删相邻节点。删除成功返回 true。
 * 不负责还焦点（调用方按取消来源决定：键盘触发还焦点，blur 不抢焦点）。
 */
export function deleteMathNodeAt(
  editor: Editor,
  pos: number,
  expectedTypeName: "mathInline" | "mathBlock",
): boolean {
  if (!editor || typeof pos !== "number" || !Number.isFinite(pos)) return false;
  try {
    let deleted = false;
    editor
      .chain()
      .command(({ tr }) => {
        const current = tr.doc.nodeAt(pos);
        if (!current || current.type.name !== expectedTypeName) return false;
        tr.delete(pos, pos + current.nodeSize);
        deleted = true;
        return true;
      })
      .run();
    return deleted;
  } catch {
    return false;
  }
}

/** 选区文本 → 公式 latex（去首尾空白；全空白返回 null 表示走空选区占位路径）。 */
export function mathLatexFromSelectionText(text: string): string | null {
  const trimmed = text.trim();
  return trimmed ? trimmed : null;
}

/**
 * 从当前选区推断刚插入公式节点的位置（工具栏插入完成后取光标处）。
 * - 行内：原子节点插入后光标在其后方，节点 pos = selection.from - 1。
 * - 块级：insertContent 把光标留在新块之后（或块内首个可达点），
 *   向前回溯找到最近的 mathBlock 节点起始点；回溯深度钳制在文档开头。
 * 找不到同类型节点返回 null（调用方据此跳过登记自动编辑标记）。
 */
export function findInsertedMathPos(editor: Editor, kind: MathKind): number | null {
  const { doc, selection } = editor.state;
  const nodeName = kind === "inline" ? "mathInline" : "mathBlock";
  let pos: number | null = null;
  if (kind === "inline") {
    const candidate = selection.from - 1;
    const nodeAt = candidate >= 0 ? doc.nodeAt(candidate) : null;
    if (nodeAt && nodeAt.type.name === nodeName) pos = candidate;
  }
  if (pos === null) {
    // 块级（及行内兜底）：自选区向前回溯最近同类型节点。
    const from = Math.max(0, selection.from);
    for (let candidate = from; candidate >= 0; candidate -= 1) {
      const nodeAt = doc.nodeAt(candidate);
      if (nodeAt && nodeAt.type.name === nodeName) {
        pos = candidate;
        break;
      }
      // 继续向前找直到文档开头；从选区位置逐个往回试即可覆盖块级情形。
    }
  }
  return pos;
}

/**
 * 编辑态小输入框组件。
 *
 * - 初始值：刚插入的 `\Box` 占位给空串（敲 `E=mc^2` 不用先删占位符）；
 *   已有公式显示已有 latex 并全选（点击改公式的原行为不变）。
 * - 焦点：父 NodeView 是 `contentEditable={false}`，HTML `autoFocus` 在
 *   ProseMirror 托管 DOM 下不可靠——用 ref + useEffect（同步 focus +
 *   requestAnimationFrame 兜底）稳定抢键；onMouseDown 只 stopPropagation
 *   不 preventDefault（否则点不进框内定位/拖选文本，见下）；onFocus 清标记。
 * - 全事件 `stopPropagation()`，防止 ProseMirror 拦截按键/抢焦点。
 */
function MathEditorInput({
  initial,
  isPlaceholder,
  onCommit,
  onCancel,
  onFocus,
}: {
  initial: string;
  /** 当前 latex 是否为工具栏占位 `\\Box`（空选区刚插入、尚未输入过） */
  isPlaceholder: boolean;
  /**
   * restoreFocus=true（Enter）：提交后把焦点放回编辑器节点紧后方；
   * restoreFocus=false（blur）：只提交、不抢焦点（用户点了「源码」或
   * 切到其它笔记时焦点不能被拽回来）。防重入由 settledRef 统一把关。
   */
  onCommit: (value: string, restoreFocus: boolean) => void;
  onCancel: () => void;
  onFocus?: () => void;
}) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement | null>(null);
  // 防重入：按 Enter 提交后 <input> 被卸载，浏览器顺带触发 onBlur，
  // 不加这把锁 onCommit 会连跑两次（二次还会重复 setNodeMarkup/抢焦点）。
  const settledRef = useRef(false);
  const settleCommit = (value: string, restoreFocus: boolean) => {
    if (settledRef.current) return;
    settledRef.current = true;
    onCommit(value, restoreFocus);
  };
  const settleCancel = () => {
    if (settledRef.current) return;
    settledRef.current = true;
    onCancel();
  };
  const startValue = isPlaceholder ? "" : initial;

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    if (!isPlaceholder) input.select();
    let rafId = 0;
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el || document.activeElement === el) return;
        el.focus();
        if (!isPlaceholder) el.select();
      });
    }
    return () => {
      if (rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
    };
    // 仅挂载时抢焦一次；initial/isPlaceholder 由上层在本轮编辑周期内保持稳定。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

  return (
    <input
      ref={inputRef}
      type="text"
      defaultValue={startValue}
      data-math-edit-input="true"
      className="math-edit-input"
      placeholder={t("main.wysiwyg.math.placeholder")}
      aria-label={t("main.wysiwyg.math.placeholder")}
      onFocus={(e) => {
        stop(e);
        if (!isPlaceholder) e.currentTarget.select();
        onFocus?.();
      }}
      onBlur={(e) => {
        stop(e);
        settleCommit(e.currentTarget.value, false);
      }}
      onKeyDown={(e) => {
        stop(e);
        if (e.key === "Enter") {
          e.preventDefault();
          settleCommit(e.currentTarget.value, true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          settleCancel();
        }
      }}
      onKeyUp={stop}
      // 只挡 ProseMirror 接管选区，绝不 preventDefault——否则鼠标点不进
      // 输入框内部定位光标、拖不选公式文本（真机雷区）。
      onMouseDown={stop}
      onClick={stop}
    />
  );
}

function MathInlineView(props: NodeViewProps) {
  const { node, editor, getPos } = props;
  const attrs = node.attrs as unknown as MathInlineAttrs;
  const [editing, setEditing] = useState(false);
  const html = renderMathHtml(attrs.latex, Boolean(attrs.display));
  const isSelected = Boolean((props as { selected?: boolean }).selected);
  const isPlaceholder = attrs.latex === MATH_PLACEHOLDER_LATEX;

  // 工具栏空选区刚插入的占位公式：命中自动编辑标记直接进编辑态。
  // 两条路径都要：挂载时先查一次（先登记后挂载）+ 订阅后续广播
  // （先同步挂载、后登记的竞态）。shouldAutoEditMath 只读不消费，
  // StrictMode 双挂载也不会把标记提前吃掉；清标记只发生在
  // 输入框真正拿到焦点那一刻（onFocus 回调里）。
  useEffect(() => {
    const check = () => {
      const pos = typeof getPos === "function" ? getPos() : null;
      if (typeof pos === "number" && shouldAutoEditMath(editor, "inline", pos)) {
        setEditing(true);
      }
    };
    check();
    return subscribeMathAutoEdit(editor, check);
    // 仅挂载时订阅：getPos 在本节点生命周期内不变。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const cancelEditing = () => {
    clearMathAutoEdit(editor);
    setEditing(false);
    const pos = typeof getPos === "function" ? getPos() : null;
    if (typeof pos !== "number") return;
    // 占位公式（工具栏空选区刚插入、从未提交过）按 Esc 后悔：节点直接删掉，
    // 不留 `$\Box$` 垃圾；焦点还回原位置（现已是插入点）继续写正文。
    // 已有公式点进来按 Esc：绝不删节点，只还焦点到节点紧后方。
    if (isPlaceholder) {
      deleteMathNodeAt(editor, pos, "mathInline");
      try {
        editor.commands.focus(pos);
      } catch {
        /* 编辑器已销毁时忽略 */
      }
      return;
    }
    try {
      editor.commands.focus(pos + node.nodeSize);
    } catch {
      /* 编辑器已销毁时忽略 */
    }
  };

  const commit = (value: string, restoreFocus: boolean) => {
    clearMathAutoEdit(editor);
    setEditing(false);
    const latex = value.trim();
    const pos = typeof getPos === "function" ? getPos() : null;
    const restoreEditorFocus = (targetPos?: number) => {
      if (!restoreFocus || typeof pos !== "number") return;
      try {
        editor.commands.focus(targetPos ?? pos + node.nodeSize);
      } catch {
        /* 编辑器已销毁时忽略 */
      }
    };
    if (!latex) {
      // 空提交（含在 \\Box 占位上什么都没打就失焦/按 Enter）：
      // - 占位节点：删掉，不留 `$\Box$`；Enter(restoreFocus) 时焦点落回删除点，
      //   blur 只删不抢；
      // - 已有公式被清空提交：绝不删节点，原样保留，Enter 仍还焦点。
      if (isPlaceholder && typeof pos === "number") {
        deleteMathNodeAt(editor, pos, "mathInline");
        restoreEditorFocus(pos);
      } else {
        restoreEditorFocus();
      }
      return;
    }
    if (latex === attrs.latex) {
      restoreEditorFocus();
      return;
    }
    if (typeof pos !== "number" || !editor.isEditable) return;
    editor
      .chain()
      .command(({ tr }) => {
        tr.setNodeMarkup(pos, undefined, {
          ...attrs,
          latex,
          raw: attrs.display ? `$$${latex}$$` : buildInlineRaw(latex),
        });
        return true;
      })
      .run();
    restoreEditorFocus();
  };

  if (editing) {
    return (
      <NodeViewWrapper as="span" className="math-node math-inline editing" contentEditable={false}>
        <MathEditorInput
          initial={attrs.latex}
          isPlaceholder={isPlaceholder}
          onCommit={commit}
          onCancel={cancelEditing}
          onFocus={() => clearMathAutoEdit(editor)}
        />
      </NodeViewWrapper>
    );
  }

  return (
    <NodeViewWrapper
      as="span"
      className={`math-node math-inline${isSelected ? " selected" : ""}`}
      data-math-latex={attrs.latex}
      contentEditable={false}
      onClick={(e: React.MouseEvent) => {
        if (!editor.isEditable) return;
        e.preventDefault();
        e.stopPropagation();
        setEditing(true);
      }}
      title={attrs.latex}
    >
      {html ? (
        <span dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <span className="math-fallback" style={{ color: "#c0392b" }}>
          {attrs.raw || `$${attrs.latex}$`}
        </span>
      )}
    </NodeViewWrapper>
  );
}

function MathBlockView(props: NodeViewProps) {
  const { node, editor, getPos } = props;
  const attrs = node.attrs as unknown as MathBlockAttrs;
  const [editing, setEditing] = useState(false);
  const html = renderMathHtml(attrs.latex, true);
  const isSelected = Boolean((props as { selected?: boolean }).selected);
  const isPlaceholder = attrs.latex === MATH_PLACEHOLDER_LATEX;

  // 同 MathInlineView：挂载先查一次 + 订阅后续广播，两条顺序都直进编辑态；
  // 标记在输入框真拿到焦点（onFocus）或提交/取消时才清，StrictMode 安全。
  useEffect(() => {
    const check = () => {
      const pos = typeof getPos === "function" ? getPos() : null;
      if (typeof pos === "number" && shouldAutoEditMath(editor, "block", pos)) {
        setEditing(true);
      }
    };
    check();
    return subscribeMathAutoEdit(editor, check);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const cancelEditing = () => {
    clearMathAutoEdit(editor);
    setEditing(false);
    const pos = typeof getPos === "function" ? getPos() : null;
    if (typeof pos !== "number") return;
    // 同 MathInlineView：占位按 Esc 删节点并还焦点到删除点；已有公式绝不删。
    if (isPlaceholder) {
      deleteMathNodeAt(editor, pos, "mathBlock");
      try {
        editor.commands.focus(pos);
      } catch {
        /* 编辑器已销毁时忽略 */
      }
      return;
    }
    try {
      editor.commands.focus(pos + node.nodeSize);
    } catch {
      /* 编辑器已销毁时忽略 */
    }
  };

  const commit = (value: string, restoreFocus: boolean) => {
    clearMathAutoEdit(editor);
    setEditing(false);
    const latex = value.trim();
    const pos = typeof getPos === "function" ? getPos() : null;
    const restoreEditorFocus = (targetPos?: number) => {
      if (!restoreFocus || typeof pos !== "number") return;
      try {
        editor.commands.focus(targetPos ?? pos + node.nodeSize);
      } catch {
        /* 编辑器已销毁时忽略 */
      }
    };
    if (!latex) {
      // 同 MathInlineView：占位空提交删节点（Enter 还焦点到删除点、blur 不抢），
      // 已有公式空提交原样保留。
      if (isPlaceholder && typeof pos === "number") {
        deleteMathNodeAt(editor, pos, "mathBlock");
        restoreEditorFocus(pos);
      } else {
        restoreEditorFocus();
      }
      return;
    }
    if (latex === attrs.latex) {
      restoreEditorFocus();
      return;
    }
    if (typeof pos !== "number" || !editor.isEditable) return;
    editor
      .chain()
      .command(({ tr }) => {
        tr.setNodeMarkup(pos, undefined, {
          ...attrs,
          latex,
          raw: buildBlockRaw(latex),
        });
        return true;
      })
      .run();
    restoreEditorFocus();
  };

  if (editing) {
    return (
      <NodeViewWrapper as="div" className="math-node math-block editing" contentEditable={false}>
        <MathEditorInput
          initial={attrs.latex}
          isPlaceholder={isPlaceholder}
          onCommit={commit}
          onCancel={cancelEditing}
          onFocus={() => clearMathAutoEdit(editor)}
        />
      </NodeViewWrapper>
    );
  }

  return (
    <NodeViewWrapper
      as="div"
      className={`math-node math-block${isSelected ? " selected" : ""}`}
      data-math-latex={attrs.latex}
      contentEditable={false}
      onClick={(e: React.MouseEvent) => {
        if (!editor.isEditable) return;
        e.preventDefault();
        e.stopPropagation();
        setEditing(true);
      }}
      title={attrs.latex}
    >
      {html ? (
        <span dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <span className="math-fallback" style={{ color: "#c0392b" }}>
          {attrs.raw || `$$${attrs.latex}$$`}
        </span>
      )}
    </NodeViewWrapper>
  );
}

export const MathInline = Node.create<MathExtensionOptions>({
  name: "mathInline",

  group: "inline",
  inline: true,
  atom: true,
  selectable: true,

  addOptions() {
    return {};
  },

  addAttributes() {
    return {
      latex: { default: "" },
      raw: {
        default: "",
        parseHTML: () => null,
        renderHTML: () => ({}),
      },
      display: { default: false },
    };
  },

  parseHTML() {
    return [
      {
        tag: "span[data-math-inline]",
        getAttrs: (element) => {
          const el = element as HTMLElement;
          const latex = el.getAttribute("data-math-latex") ?? el.textContent ?? "";
          return { latex, raw: buildInlineRaw(latex), display: false };
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const attrs = node.attrs as unknown as MathInlineAttrs;
    return [
      "span",
      mergeAttributes(HTMLAttributes, {
        "data-math-inline": "true",
        "data-math-latex": attrs.latex,
        class: "math-node math-inline",
      }),
      attrs.raw || buildInlineRaw(attrs.latex),
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(MathInlineView);
  },

  addInputRules() {
    return [
      // $$...$$ 必须排在单 $ 规则之前：逐字打 $$a$$ 时在收尾的第二 `$` 到来点，
      // display 规则优先命中整段，单 $ 规则不会抢先在第二个 `$` 处拆碎。
      // $$...$$ 行内形态 → 同样建成 mathInline(display)，与 parse.ts 的处理对齐；
      // 独占段落的 $$...$$ 由 parse 层建成 mathBlock，这里只兜底行内插入。
      new InputRule({
        find: /\$\$([^\n]+?)\$\$/,
        handler: ({ range, match, state, chain }) => {
          const latex = match[1] ?? "";
          if (!latex) return;
          // 与 MathBlock 规则同口径的双美元边界守卫：假闭合/代码跨度/WikiLink 不吞。
          const textBeforeMatch = state.doc.textBetween(0, range.from, "\n", "\n");
          if (!shouldApplyDoubleDollarMathInputRule(latex, textBeforeMatch)) return;
          if (getDoubleDollarRangeBlockReason(state, range)) return;
          chain()
            .deleteRange(range)
            .insertContent({
              type: "mathInline",
              attrs: { latex, raw: `$$${latex}$$`, display: true },
            })
            .run();
        },
      }),
      // $...$ 紧贴边界（与 remark-math / parse.ts scanMath 同口径）。
      // 开 $ 后紧跟非空白非 $；闭 $ 前为非空白；中间不跨行；含空格+数字的价格场景排除。
      // 前置守卫见 shouldApplySingleDollarMathInputRule（前字符 $/\、未闭合 [[ 内均不触发）。
      new InputRule({
        find: /\$([^\s$][^$\n]*?[^\s$])\$|\$([^\s$])\$/,
        handler: ({ range, match, state, chain }) => {
          const latex = match[1] ?? match[2] ?? "";
          if (!latex) return;
          const textBeforeMatch = state.doc.textBetween(0, range.from, "\n", "\n");
          if (!shouldApplySingleDollarMathInputRule(textBeforeMatch)) return;
          chain()
            .deleteRange(range)
            .insertContent({
              type: "mathInline",
              attrs: { latex, raw: buildInlineRaw(latex), display: false },
            })
            .run();
        },
      }),
    ];
  },
});

export const MathBlock = Node.create<MathExtensionOptions>({
  name: "mathBlock",

  // group: "block" 必填——缺失时 schema 不把 mathBlock 当块节点，
  // `insertContent({ type: "mathBlock" })` 在段落/空行里直接被拒（旧版靠 try/catch 静默吞）。
  group: "block",
  atom: true,
  selectable: true,
  defining: true,

  addOptions() {
    return {};
  },

  addAttributes() {
    return {
      latex: { default: "" },
      raw: {
        default: "",
        parseHTML: () => null,
        renderHTML: () => ({}),
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: "div[data-math-block]",
        getAttrs: (element) => {
          const el = element as HTMLElement;
          const latex = el.getAttribute("data-math-latex") ?? el.textContent ?? "";
          return { latex, raw: buildBlockRaw(latex) };
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const attrs = node.attrs as unknown as MathBlockAttrs;
    return [
      "div",
      mergeAttributes(HTMLAttributes, {
        "data-math-block": "true",
        "data-math-latex": attrs.latex,
        class: "math-node math-block",
      }),
      attrs.raw || buildBlockRaw(attrs.latex),
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(MathBlockView);
  },

  addInputRules() {
    return [
      // 整行 $$...$$ + Enter → mathBlock（find 锚到行首）。
      // 顺序铁律：先校验 latex 非空 + schema 里 mathBlock 节点真的注册，再删 range 插入；
      // 绝不能先 deleteRange 把用户刚打的字删掉、insertContent 又因节点缺失/类型不合被拒。
      new InputRule({
        find: /^\$\$([^\n]+)\$\$$/,
        handler: ({ range, match, state, chain }) => {
          const latex = match[1] ?? "";
          if (!latex.trim()) return;
          if (!state.schema.nodes.mathBlock) return;
          // 双美元边界守卫：`$$a\$$` 假闭合、含代码跨度、含/重叠 WikiLink 一律拒绝。
          const textBeforeMatch = state.doc.textBetween(0, range.from, "\n", "\n");
          if (!shouldApplyDoubleDollarMathInputRule(latex, textBeforeMatch)) return;
          if (getDoubleDollarRangeBlockReason(state, range)) return;
          chain()
            .deleteRange(range)
            .insertContent({
              type: "mathBlock",
              attrs: { latex, raw: buildBlockRaw(latex) },
            })
            .run();
        },
      }),
    ];
  },
});

export { renderMathHtml, buildInlineRaw, buildBlockRaw };

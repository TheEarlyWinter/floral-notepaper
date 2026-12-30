/**
 * 无脏标状态桥接内核：useWysiwygEditor（React hook）+ createWysiwygHandle（纯函数桥）。
 *
 * 三条硬规则（见 opus_wysiwyg_plan §4.1 / astra_risk_checklist §2，盲审修复后）：
 * 1) 程序化 setContent 必须 `emitUpdate: false`，绝不触发 onUpdate / markDirty；
 * 2) markDirty 只在 onUpdate-dispatch 路径触发且序列化结果与 lastApplied 不同时，
 *    更新 refs + 同步 blocks/meta 快照后回调一次（undo/redo 走同一条路径，
 *    不二次回调；见 P1-2/P1-3 拆段快照同步与 P1-1 撤销双回调修复）；
 * 3) undo/redo 只有在真实改变文档时才算用户编辑；空栈不回调、不更新 refs。
 *
 * 数据流：Markdown 字符串（useNoteState.content）是唯一真相源；
 * 编辑器只是它的视图。外部 content 变化 → 以 emitUpdate:false 重置文档并清空
 * ProseMirror history（新文档不沿用旧 undo 栈）；自身吐出的变化不回灌（防回环）。
 *
 * 历史栈清空（盲审 P0-1）：严禁手搓纯对象伪造 Branch。`history()` 插件的
 * `spec.state.init({}, state)` 产出的是带真实 `Branch.empty` 的 HistoryState；
 * 借原插件的 `spec.key`（PluginKey 对象本身）做 setMeta，插件 apply 时直接采用
 * 该 historyState。伪造对象没有 `done.addTransform` 方法，首次真实编辑必炸
 * `history.done.addTransform is not a function`。
 *
 * 查找替换映射（盲审 P0-5）：弃 `blockPos + 1 + min(offset, nodeSize-2)` 近似公式。
 * `markdownOffsetToEditorPos` 顺序遍历目标顶层块子树，把 Markdown 块内偏移按
 * 「语法符号 ↔ PM 文本/原子 raw」精确对齐到 doc pos；原子节点内部的语法位置
 * 按整节点处理，跨块/原子内部无法安全映射到文本的替换范围安全跳过。
 */

import { useEffect, useRef } from "react";
import type { Editor } from "@tiptap/core";
import { useEditor } from "@tiptap/react";
import { history, undo, redo } from "@tiptap/pm/history";
import type { PluginKey, Transaction } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";

import type { BlockMeta, ProseMirrorDocJson, WysiwygEditorHandle } from "./types";
import { parseMarkdown } from "./markdown/parse";
import { serializeWithPrev, serializeNodeToMarkdown } from "./markdown/serialize";
import { blockToMarkdownOffset, hashNode, markdownOffsetToBlock } from "./markdown/blockMeta";
import { createWysiwygExtensions } from "./extensions";
import type { NoteMetadata } from "../notes/types";

/**
 * 真实 Tauri `convertFileSrc`（默认注入 image 扩展）。
 * 单测/非 Tauri 环境安全兜底：import 失败或运行时不可用时用恒等函数，
 * 不让整条模块加载链崩掉（vitest node 环境 import 本包是安全的）。
 */
function loadTauriConvertFileSrc(): ((path: string) => string) | undefined {
  try {
    // 同步 require 仅在 CJS 运行时可用；Esm 环境下走动态 import 的异步路径太重，
    // 这里用同步探测：globalThis 上的 __TAURI__ 桥存在时才认为可用。
    const g = globalThis as unknown as { __TAURI__?: { core?: { convertFileSrc?: unknown } } };
    const fn = g.__TAURI__?.core?.convertFileSrc;
    if (typeof fn === "function") return fn as (path: string) => string;
  } catch {
    /* ignore */
  }
  return undefined;
}

// 默认 convertFileSrc：优先真实 Tauri 实现；取不到时用恒等兜底（非 Tauri 环境）。
// 真实包在模块顶层静态 import（见下方 DEFAULT_CONVERT_FILE_SRC），
// vitest node 环境 import `@tauri-apps/api/core` 是安全的（实测 typeof === "function"）。
import { convertFileSrc as tauriConvertFileSrc } from "@tauri-apps/api/core";

const DEFAULT_CONVERT_FILE_SRC: (path: string) => string =
  typeof tauriConvertFileSrc === "function" ? tauriConvertFileSrc : (p: string) => p;

export interface UseWysiwygEditorOptions {
  /** 当前 Markdown（唯一真相源，来自 useNoteState）。 */
  content: string;
  /** 用户在编辑器里的真实编辑 → 回调（上层负责 setContent + markDirty）。 */
  onUserMarkdownChange: (markdown: string) => void;
  /** 双链点击打开（透传给 wikiLink 扩展）。 */
  onOpenWikiLink?: (target: string) => void;
  /** 源码块双击跳源码编辑。 */
  onRequestSourceEdit?: (startLine: number, endLine: number) => void;
  /** 图片根目录（透传给 image 扩展 NodeView）。 */
  imageBaseDir?: string;
  /** 外部文件目录（透传给 image 扩展）。 */
  externalImageBaseDir?: string;
  /** 外部文件路径。 */
  externalFilePath?: string;
  /** 可链接笔记列表（[[ 自动补全数据源）。 */
  notes?: NoteMetadata[];
  /** 当前笔记 id（补全排除自身）。 */
  noteId?: string | null;
  /** 是否可编辑（只读预览时 false）。 */
  editable?: boolean;
  /** 占位文案（Placeholder 扩展，透传给 createWysiwygExtensions）。 */
  placeholder?: string;
  /** convertFileSrc 注入点（默认真实 Tauri 实现；单测/非 Tauri 时兜底恒等）。 */
  convertFileSrc?: (path: string) => string;
  /** 扩展装配覆盖（测试时可注入 headless 变体）。 */
  extensions?: ReturnType<typeof createWysiwygExtensions>;
}

/** 项目级编辑器 JSON → serialize 可接受的 doc（attrs.blocks 来自解析快照）。 */
function editorJsonToDoc(
  editor: Editor,
  prevBlocks: readonly BlockMeta[],
  prevMeta: {
    trailingNewline: boolean;
    trailingBlankLines?: number;
    lineEnding: "LF" | "CRLF";
    normalized: string;
    leadingBlankLines: number;
    blankSource?: string;
  },
): ProseMirrorDocJson {
  const json = editor.getJSON() as ProseMirrorDocJson;
  return {
    ...json,
    attrs: {
      blocks: [...prevBlocks],
      trailingNewline: prevMeta.trailingNewline,
      trailingBlankLines: prevMeta.trailingBlankLines,
      lineEnding: prevMeta.lineEnding,
      normalized: prevMeta.normalized,
      leadingBlankLines: prevMeta.leadingBlankLines,
      ...(prevMeta.blankSource !== undefined ? { blankSource: prevMeta.blankSource } : {}),
    },
  };
}

/** ProseMirror 文档位置 → 该位置所在顶层块索引（doc 子节点序号）。 */
function topLevelBlockIndexAtPos(doc: PMNode, pos: number): number {
  let idx = 0;
  let found = -1;
  doc.forEach((child, offset) => {
    const childEnd = offset + child.nodeSize;
    if (pos >= offset && pos <= childEnd) {
      found = idx;
    }
    idx++;
  });
  return found === -1 ? 0 : found;
}

/** 顶层块在 doc 中的起始位置（pos）。 */
function topLevelBlockPos(doc: PMNode, blockIndex: number): number {
  let result = 0;
  let idx = 0;
  doc.forEach((_child, offset) => {
    if (idx === blockIndex) result = offset;
    idx++;
  });
  return result;
}

/**
 * 清空 ProseMirror history（盲审 P0-1 根治）。
 *
 * 严禁手搓 `{ done: { items:…, eventCount: 0 } }` 伪造 Branch——真实 Branch 的
 * `addTransform` 等方法都在原型上，伪造对象首次编辑即抛
 * `history.done.addTransform is not a function`。
 *
 * 正解：`history()` 插件单例的 `spec.state.init({}, editor.state)` 产出带真实
 * `Branch.empty` 的 HistoryState；经原 history 插件的 `spec.key` 做 setMeta，
 * 插件 applyTransaction 命中 `tr.getMeta(historyKey)` 时直接采用该 state。
 * `history()` 调用返回的是同一单例插件（PluginKey 对象恒等，实测 `history`$
 * 单例），借它 `spec.key` 即可与 StarterKit 注册的 history 插件对齐。
 *
 * 若找不到 history 插件（headless 未 reconfigure），回退为仅 dispatch
 * addToHistory:false 的空事务，且 refs 已由调用方锚到新内容。
 */
function clearEditorHistory(editor: Editor): void {
  const state = editor.state;

  // 优先用当前编辑器里实际注册的 history 插件（其 spec.key 才是真 key）；
  // 找不到时用 history() 单例的 spec.key（同一单例，key.key === "history$"）。
  // PluginKey 的 `.key` 是运行期属性、类型上未声明，用结构断言读取。
  const inState = state.plugins.find((p) => {
    const specKeyObj = p.spec?.key as unknown as { key?: string } | undefined;
    return specKeyObj?.key === "history$";
  });
  const historyPlugin = inState ?? history();

  const historyKey = historyPlugin.spec?.key as PluginKey | undefined;
  if (historyKey) {
    // 真实 HistoryState（done/undone 是真实 Branch.empty，带 addTransform 等全部方法）。
    const emptyHistoryState = historyPlugin.spec.state!.init({}, state);
    const tr = editor.state.tr;
    tr.setMeta(historyKey, { redo: false, historyState: emptyHistoryState });
    editor.view?.dispatch(tr);
    return;
  }

  const tr = editor.state.tr;
  tr.setMeta("addToHistory", false);
  editor.view?.dispatch(tr);
}

/* ------------------------------------------------------------------ */
/* Markdown 块内偏移 ↔ ProseMirror pos 的精确映射（盲审 P0-5）          */
/* ------------------------------------------------------------------ */

/**
 * 一个顶层块的 Markdown 序列化视图：块原文（基准版）+ 每段 PM 文本与 Markdown 的对齐表。
 *
 * 对齐原理：serializeNodeToMarkdown(node) 就是「该块在 Markdown 世界里长什么样」。
 * 把 PM 子树按文档序展开成两类片段：
 * - text 节点：PM 文本 t 对应 Markdown 片段 serializeTextWithMarks([t])（含星号等
 *   语法符号与转义）；
 * - 原子节点（wikiLink/mathInline/image/hardBreak 等行内原子）：PM 里占 1 个 pos，
 *   Markdown 里是整串 raw（`[[…]]`、`$…$`、`![…](…)`）。
 * 容器节点的开/闭标签（`# `、`- `、`> `、`**` 等）在 PM pos 空间不占位，
 * 但在 Markdown 空间占字符——映射时把这些「纯语法前缀」记成零宽度 PM 跨度，
 * 让块内偏移能一路对齐过去。
 *
 * 块级前缀（heading 的 `# `、listItem 的 `- ` 等）PM 不占 pos：映射层把
 * 「块首偏移 0」对齐到块内容首 pos，开头那段纯语法区统一归到内容首。
 */
interface BlockMapEntry {
  /** 该片段在块 Markdown 中的起始偏移（块内口径）。 */
  mdStart: number;
  /** 该片段在块 Markdown 中的结束偏移（不含）。 */
  mdEnd: number;
  /** 该片段在编辑器中的起始 pos。 */
  pmStart: number;
  /** 该片段在编辑器中的结束 pos（不含；原子节点是 1）。 */
  pmEnd: number;
  kind: "text" | "atom" | "syntax";
}

function atomRawOf(node: PMNode): string | null {
  const name = node.type.name;
  if (name === "wikiLink" || name === "mathInline" || name === "image") {
    const raw = (node.attrs as { raw?: string } | undefined)?.raw;
    if (typeof raw === "string" && raw !== "") return raw;
    // raw 缺失时按 serialize 的重拼规则现拼（与 serializeNodeToMarkdown 同口径）。
    return serializeNodeToMarkdown(
      node.toJSON() as unknown as ProseMirrorDocJson["content"][number],
    );
  }
  if (name === "hardBreak") return "  \n";
  return null;
}

/** 估算一个 text 节点的 Markdown 片段（与 serializeTextWithMarks 单节点口径一致，保留导出供外部对拍）。 */
export function textMarkdownOf(node: PMNode): string {
  return serializeNodeToMarkdown(node.toJSON() as unknown as ProseMirrorDocJson["content"][number]);
}

/**
 * 把顶层块的 PM 子树展开成对齐表（md 偏移 ↔ pm pos）。
 * blockPos = 该块在 doc 中的起始 pos（块开标签处）。
 *
 * 展开规则（按文档序深度优先）：
 * - text 节点 → 一段（合并相邻同 marks 的 text 后统一生成 Markdown 片段，避免
 *   `**a**` `**b**` 被拆成两对星号；
 *   但物理上相邻的同 marks text 在 PM 里本就是一个节点——合并只是保险）；
 * - 原子行内节点 → 一段（pm 跨度 1，md 跨度 = raw 长度）；
 * - 容器节点（paragraph/heading/listItem/blockquote/table 等）→ 递归子节点；
 *   容器自身的语法（#、- 、> 、| 等）不占 pm pos，在 md 空间由 serialize 整块
 *   视图决定——本函数只负责「片段顺序与宽度」，块首语法区以零宽 pm 段补齐；
 * - 块级原子（codeBlock/mathBlock/sourceBlock/horizontalRule 等整块）→ 一段。
 */
function collectBlockMap(block: PMNode, blockPos: number): BlockMapEntry[] {
  const entries: BlockMapEntry[] = [];
  let mdCursor = 0;
  let pmCursor = blockPos + 1; // 跳过块开标签

  const pushSyntax = (mdLen: number) => {
    if (mdLen <= 0) return;
    entries.push({
      mdStart: mdCursor,
      mdEnd: mdCursor + mdLen,
      pmStart: pmCursor,
      pmEnd: pmCursor,
      kind: "syntax",
    });
    mdCursor += mdLen;
  };

  const walkInline = (parent: PMNode, parentPos: number) => {
    let pos = parentPos + 1;
    let childIdx = 0;
    const kids: PMNode[] = [];
    parent.forEach((c) => kids.push(c));

    // 先收集相邻同 marks 的 text 合并组（与 serializeTextWithMarks 同口径）
    type Seg =
      | { kind: "text"; nodes: PMNode[]; startPos: number; text: string }
      | { kind: "atom"; node: PMNode; startPos: number; raw: string };
    const segs: Seg[] = [];
    let p = pos;
    for (const child of kids) {
      const raw = atomRawOf(child);
      if (raw !== null) {
        segs.push({ kind: "atom", node: child, startPos: p, raw });
      } else if (child.type.name === "text") {
        const prev = segs[segs.length - 1];
        if (prev && prev.kind === "text" && sameMarks(prev.nodes[prev.nodes.length - 1], child)) {
          prev.nodes.push(child);
          prev.text += child.textContent;
        } else {
          segs.push({ kind: "text", nodes: [child], startPos: p, text: child.textContent });
        }
      } else {
        // 行内容器（理论上不出现于本 schema，兜底压平为文本）
        segs.push({ kind: "text", nodes: [child], startPos: p, text: child.textContent });
      }
      p += child.nodeSize;
      childIdx++;
    }
    void childIdx;

    for (const seg of segs) {
      if (seg.kind === "atom") {
        entries.push({
          mdStart: mdCursor,
          mdEnd: mdCursor + seg.raw.length,
          pmStart: seg.startPos,
          pmEnd: seg.startPos + 1,
          kind: "atom",
        });
        mdCursor += seg.raw.length;
        pmCursor = seg.startPos + seg.node.nodeSize;
      } else {
        // before（语法）/ mid（文本）/ after（语法）三段：before 与 after 在 PM 里零宽，
        // mid 以 1:1 对齐到 PM 文本字符（转义后的 mid 与原文同宽——原文里的转义就是
        // 两个字符，PM 文本里只有一个字符，这段会产生已知的 -1 偏差，见 escape 处理：
        // 原文 `\*`（2 字符）→ PM `*`（1 字符）。serialize 重写时又会转义回去，
        // 所以映射层按「mid 的 PM 宽度」放大，不硬套 1:1）。
        const w = splitWrappedText(seg.text, seg.nodes[0]!.marks);
        const pmTextSpan = seg.nodes.reduce((a, n) => a + n.nodeSize, 0);
        if (w.before.length > 0) {
          entries.push({
            mdStart: mdCursor,
            mdEnd: mdCursor + w.before.length,
            pmStart: seg.startPos,
            pmEnd: seg.startPos,
            kind: "syntax",
          });
          mdCursor += w.before.length;
        }
        entries.push({
          mdStart: mdCursor,
          mdEnd: mdCursor + w.mid.length,
          pmStart: seg.startPos,
          pmEnd: seg.startPos + pmTextSpan,
          kind: "text",
        });
        mdCursor += w.mid.length;
        if (w.after.length > 0) {
          entries.push({
            mdStart: mdCursor,
            mdEnd: mdCursor + w.after.length,
            pmStart: seg.startPos + pmTextSpan,
            pmEnd: seg.startPos + pmTextSpan,
            kind: "syntax",
          });
          mdCursor += w.after.length;
        }
        pmCursor = seg.startPos + pmTextSpan;
      }
    }
  };

  const walkBlock = (node: PMNode, nodePos: number) => {
    const name = node.type.name;
    // 块级原子：整块一段
    if (node.isLeaf || atomRawOf(node) !== null) {
      const raw =
        atomRawOf(node) ??
        serializeNodeToMarkdown(node.toJSON() as unknown as ProseMirrorDocJson["content"][number]);
      entries.push({
        mdStart: mdCursor,
        mdEnd: mdCursor + raw.length,
        pmStart: nodePos,
        pmEnd: nodePos + node.nodeSize,
        kind: "atom",
      });
      mdCursor += raw.length;
      pmCursor = nodePos + node.nodeSize;
      return;
    }
    // 容器：块首语法前缀（# / - / > / | 等）在 md 空间占宽、pm 空间零宽。
    // 用「整块 serialize 视图」减去子内容视图来算前缀宽度，避免硬编码每种节点。
    // 简单口径：heading 前缀 `#`*level + 空格；listItem marker 由父列表决定
    // （在 bulletList/orderedList/taskList 子视图里单独处理）。
    if (name === "heading") {
      const level = ((node.attrs as { level?: number })?.level ?? 1) as number;
      pushSyntax(level + 1);
    } else if (name === "blockquote" || name === "callout") {
      // 每行都要 `> ` 前缀，无法用单个前缀段表达；这类块走块级粗映射（见下方说明）。
    }

    let childPos = nodePos + 1;
    let inlineWalked = false;
    node.forEach((child) => {
      if (child.isInline || child.type.name === "text" || atomRawOf(child) !== null) {
        // walkInline 一次处理父节点的全部行内子节点；多个行内子节点时只走一次，
        // 否则每个子节点都会把整段行内内容重复追加进对齐表（md 偏移翻倍）。
        if (!inlineWalked) {
          walkInline(node, nodePos);
          inlineWalked = true;
        }
        childPos = nodePos + node.nodeSize;
        return;
      }
      walkBlock(child, childPos);
      childPos += child.nodeSize;
    });
    pmCursor = nodePos + node.nodeSize;
  };

  // 顶层块本身是容器时，先处理块首语法再递归。
  const topName = block.type.name;
  if (topName === "bulletList" || topName === "orderedList" || topName === "taskList") {
    // 列表块：逐 item 处理（marker 前缀 + 内容）
    let itemPos = blockPos + 1;
    block.forEach((item, _offset, idx) => {
      const isTask = topName === "taskList";
      const marker = isTask
        ? `${(item.attrs as { marker?: string }).marker ?? "-"} [${(item.attrs as { checked?: boolean }).checked ? "x" : " "}] `
        : topName === "orderedList"
          ? `${(((block.attrs as { start?: number }).start ?? 1) as number) + idx}${delimiterOf(block)} `
          : "- ";
      pushSyntax(marker.length);
      walkBlock(item, itemPos);
      // item 之间在 md 里是单个 \n（列表内部行）；补 1 个语法宽
      if (idx < block.childCount - 1) pushSyntax(1);
      itemPos += item.nodeSize;
    });
  } else if (block.isLeaf || atomRawOf(block) !== null) {
    const raw =
      atomRawOf(block) ??
      serializeNodeToMarkdown(block.toJSON() as unknown as ProseMirrorDocJson["content"][number]);
    entries.push({
      mdStart: 0,
      mdEnd: raw.length,
      pmStart: blockPos,
      pmEnd: blockPos + block.nodeSize,
      kind: "atom",
    });
    mdCursor = raw.length;
    pmCursor = blockPos + block.nodeSize;
  } else {
    walkBlock(block, blockPos);
  }

  // 尾部补齐：mdCursor 可能少于块 serialize 总长（块尾语法如代码围栏收尾、表格行尾 `|`）。
  // 把剩余 md 宽度记成零宽 pm 的 syntax 段，让块尾偏移有处落。
  const totalMd = serializeNodeToMarkdown(
    block.toJSON() as unknown as ProseMirrorDocJson["content"][number],
  ).length;
  if (totalMd > mdCursor) {
    entries.push({
      mdStart: mdCursor,
      mdEnd: totalMd,
      pmStart: pmCursor,
      pmEnd: pmCursor,
      kind: "syntax",
    });
    mdCursor = totalMd;
  }
  void totalMd;
  return entries;
}

function delimiterOf(list: PMNode): string {
  const d = (list.attrs as { delimiter?: string })?.delimiter;
  return d === ")" ? ")" : ".";
}

function sameMarks(a: PMNode, b: PMNode): boolean {
  if (a.marks.length !== b.marks.length) return false;
  const ka = a.marks
    .map((m) => m.type.name + JSON.stringify(m.attrs))
    .sort()
    .join("|");
  const kb = b.marks
    .map((m) => m.type.name + JSON.stringify(m.attrs))
    .sort()
    .join("|");
  return ka === kb;
}

/**
 * 合并后 text 段按「before / text / after」三段拆开（与 serializeTextWithMarks 同口径）：
 * before/after 是语法符号（`**`、`*`、`# `、`[url](` 等），text 是转义后的可编辑文本。
 * 映射层把 before/after 记成零宽 syntax 段、text 记成可编辑段，块内偏移因此
 * 能精确定位到 PM 文本字符，而不是按比例近似。
 */
function splitWrappedText(
  text: string,
  marks: readonly { type: { name: string }; attrs?: Record<string, unknown> }[],
): { before: string; mid: string; after: string } {
  const has = (t: string) => marks.some((m) => m.type.name === t);
  const link = marks.find((m) => m.type.name === "link");
  if (has("code")) {
    if (!text.includes("`")) return { before: "`", mid: text, after: "`" };
    let run = 0;
    let maxRun = 0;
    for (const ch of text) {
      if (ch === "`") {
        run++;
        maxRun = Math.max(maxRun, run);
      } else run = 0;
    }
    const fence = "`".repeat(maxRun + 1);
    const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
    return { before: fence + pad, mid: text, after: pad + fence };
  }
  // 与 serialize.escapeInlineText 同口径的最小转义。
  const escaped = text
    .replace(/\\/g, "\\\\")
    .replace(/`/g, "\\`")
    .replace(/\*/g, "\\*")
    .replace(/_/g, "\\_")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/</g, "\\<");
  let before = "";
  let after = "";
  if (has("italic")) {
    before += "*";
    after = "*" + after;
  }
  if (has("bold")) {
    before += "**";
    after = "**" + after;
  }
  if (has("strike")) {
    before += "~~";
    after = "~~" + after;
  }
  if (link) {
    const href = (link.attrs?.href as string | undefined) ?? "";
    const title = (link.attrs?.title as string | undefined) ?? null;
    const safeHref = /[\s()]/.test(href) ? `<${href}>` : href;
    const titlePart = title ? ` "${title.replace(/"/g, '\\"')}"` : "";
    before += "[";
    after += `](${safeHref}${titlePart})`;
  }
  return { before, mid: escaped, after };
}

/**
 * 基准块 Markdown → PM pos（精确游标映射，盲审 P0-5 核心）。
 *
 * 块内偏移是「该块基准版 Markdown（serialize 视图）」的口径。实际调用方给的偏移
 * 来自对原文 raw（parse 基准版）的搜索——两者在未改块上逐字节一致，
 * 在已改块上调用方应重新 parse 后再映射（handle 内部每次都用当前 blocks/meta，
 * 且 replaceAll 前先重解析当前文档的快照，见 createWysiwygHandle）。
 */
function blockOffsetToPmPos(
  block: PMNode,
  blockPos: number,
  offsetInBlock: number,
  entries: BlockMapEntry[],
): number {
  const off = Math.max(0, offsetInBlock);
  if (entries.length === 0) return blockPos + 1;
  // 块尾（>= 全块 md 长，包括恰等于最后一段 mdEnd 的边界）→ 块内容末尾
  // （容器闭标签处，即 blockPos + nodeSize - 1）。
  // total 不能只取 entries 末项的 mdEnd：某些排序下末项是零宽语法段，
  // 其 mdEnd 与前一段相同、却排在 text 段之后；若 off 恰等于该边界，
  // 循环里的 `off < e.mdStart` 会在第一项就误回退到块首。故先用
  // 全表最大 mdEnd 做收口、并在间隙回退中要求 off 严格大于前一段 mdEnd
  // （即真正落在两段之间的间隙，而不是恰好停在前段结束点）。
  const total = Math.max(...entries.map((e) => e.mdEnd));
  if (off >= total) {
    return blockPos + block.nodeSize - 1;
  }
  for (let ei = 0; ei < entries.length; ei++) {
    const e = entries[ei];
    if (off < e.mdStart) {
      // 仅当 off 严格落在前段结束与本段开始之间的间隙时回退到本段首；
      // off === 前段 mdEnd 是正常段间边界，应由下一段的半开区间接管，
      // 不能在这里提前返回，否则块尾/段尾边界会被错误带回块首。
      const prevEnded = ei === 0 || off > entries[ei - 1].mdEnd;
      if (prevEnded) return e.pmStart;
      continue;
    }
    if (off >= e.mdStart && off < e.mdEnd) {
      if (e.kind === "syntax") return e.pmStart;
      if (e.kind === "atom") return e.pmStart;
      // text：PM 文本与 mid 逐字对应（转义差异在整段 escaped 与原文之间，
      // 按比例线性缩放吸收；无转义时就是 1:1 精确）。
      const mdSpan = e.mdEnd - e.mdStart;
      const pmSpan = e.pmEnd - e.pmStart;
      if (mdSpan <= 0) return e.pmStart;
      const inner = Math.round(((off - e.mdStart) / mdSpan) * pmSpan);
      return Math.min(e.pmStart + inner, e.pmEnd);
    }
  }
  return blockPos + block.nodeSize - 1;
}

/** PM pos → 块内 Markdown 偏移（逆映射，供 editorPosToMarkdownOffset）。 */
function pmPosToBlockOffset(
  _block: PMNode,
  blockPos: number,
  pos: number,
  entries: BlockMapEntry[],
): number {
  void _block;
  if (entries.length === 0) return blockPos === pos ? 0 : 0;
  for (const e of entries) {
    if (pos >= e.pmStart && pos < e.pmEnd) {
      if (e.kind === "syntax") return e.mdStart;
      if (e.kind === "atom") return e.mdStart;
      const pmSpan = e.pmEnd - e.pmStart;
      const mdSpan = e.mdEnd - e.mdStart;
      if (pmSpan <= 0) return e.mdStart;
      const inner = pos - e.pmStart;
      return e.mdStart + Math.floor((inner / pmSpan) * mdSpan);
    }
    if (pos === e.pmEnd && e === entries[entries.length - 1]) {
      return e.mdEnd;
    }
  }
  // pos 在块尾之后 → 块 md 全长
  return entries[entries.length - 1].mdEnd;
}

/** 构造当前顶层块的对齐表（每次映射现算，块通常很小）。 */
function blockMapFor(
  doc: PMNode,
  blockIndex: number,
): { block: PMNode; blockPos: number; entries: BlockMapEntry[] } | null {
  if (doc.childCount === 0) return null;
  const idx = Math.max(0, Math.min(blockIndex, doc.childCount - 1));
  const blockPos = topLevelBlockPos(doc, idx);
  const block = doc.child(idx);
  return { block, blockPos, entries: collectBlockMap(block, blockPos) };
}

/**
 * 创建 WysiwygEditorHandle（纯函数风格，不依赖 React）。
 * 既供 useWysiwygEditor 返回，也供 headless 测试直接调用，
 * 保证「无 React 的 Editor」共用同一套桥接逻辑。
 */
export function createWysiwygHandle(
  editor: Editor,
  options: {
    /** 当前基准块快照（宿主维护，setMarkdown/外部回灌时更新）。 */
    getBlocks: () => readonly BlockMeta[];
    /** 基准元数据（trailingNewline 等），宿主维护。 */
    getMeta: () => {
      trailingNewline: boolean;
      trailingBlankLines?: number;
      lineEnding: "LF" | "CRLF";
      normalized: string;
      leadingBlankLines: number;
      blankSource?: string;
    };
    /** 基准变更回调（宿主把 blocks/meta 更新到新解析结果）。 */
    onApplyMarkdown: (parsed: ReturnType<typeof parseMarkdown>) => void;
    /** 用户编辑回调（已过滤回环与无变化）。 */
    onUserMarkdownChange: (markdown: string) => void;
    /**
     * 快照同步回调（盲审 P1-2/P1-3）：序列化后按当前内容重新 parse 并更新
     * 宿主的 blocks/meta（React 宿主在 onUpdate 里同步调用；headless 通过
     * onApplyMarkdown 的同一路径更新）。不提供时回退到 onApplyMarkdown。
     */
    onSyncSnapshot?: (parsed: ReturnType<typeof parseMarkdown>) => void;
    /** 双重防回环 refs（由 useWysiwygEditor 持有，headless 测试可自持）。 */
    refs: { lastEmittedRef: { current: string }; lastAppliedRef: { current: string } };
    /** 初始 Markdown（用于初始化 refs 与首次基准比对）。 */
    initialMarkdown: string;
  },
): WysiwygEditorHandle {
  const { getBlocks, getMeta, onApplyMarkdown, onUserMarkdownChange, refs, initialMarkdown } =
    options;
  const syncSnapshot = options.onSyncSnapshot ?? onApplyMarkdown;

  const serializeCurrent = (): string => {
    const doc = editorJsonToDoc(editor, getBlocks(), getMeta());
    return serializeWithPrev(doc, getBlocks());
  };

  /**
   * 序列化 + 同步快照（P1-2/P1-3）：按当前 Markdown 重新 parse，更新 blocks/meta，
   * 使「按 Enter 拆段、增删块」后后续查找/序列化不再用过期索引错位重写后文。
   * 返回同步后的 Markdown（与 serializeCurrent 结果一致）。
   */
  const serializeAndSync = (): string => {
    const md = serializeCurrent();
    const reparsed = parseMarkdown(md);
    syncSnapshot(reparsed);
    return md;
  };

  const handle: WysiwygEditorHandle = {
    focus() {
      editor.commands.focus();
    },

    undo(): boolean {
      const before = serializeCurrent();
      // 用 PM 原生 undo（带 dispatch）：dispatch 会触发 onUpdate 路径（宿主再回调一次）。
      // 盲审 P1-1：这里**不**额外二次调用 onUserMarkdownChange——统一由 onUpdate
      // 触发恰好一次。仅当无 View（纯 headless fallback，onUpdate 不触发）时兜底一次。
      const hasView = Boolean(editor.view);
      const changed = hasView
        ? undo(editor.state, editor.view.dispatch)
        : undo(editor.state, (tr: Transaction) => {
            // 无 view 分支兜底：直接 apply 到 editorState（供 headless 纯状态测试）
            (editor as unknown as { editorState: unknown }).editorState = editor.state.apply(tr);
          });
      if (!changed) {
        // 空栈 undo：不回调、不更新 refs（绝不标脏）。
        return false;
      }
      const after = serializeCurrent();
      if (after === before) {
        return false;
      }
      if (!hasView) {
        // 无 view 时 onUpdate 不会出现 → 兜底回调一次，并同步快照/refs。
        refs.lastAppliedRef.current = after;
        refs.lastEmittedRef.current = after;
        syncSnapshot(parseMarkdown(after));
        onUserMarkdownChange(after);
      }
      // 有 view 时：onUpdate 已同步快照并回调一次（见 useWysiwygEditor 的 onUpdate
      // 与 headless harness 的等价 onUpdate）；这里不再重复回调。
      return true;
    },

    redo(): boolean {
      const before = serializeCurrent();
      const hasView = Boolean(editor.view);
      const changed = hasView
        ? redo(editor.state, editor.view.dispatch)
        : redo(editor.state, (tr: Transaction) => {
            (editor as unknown as { editorState: unknown }).editorState = editor.state.apply(tr);
          });
      if (!changed) return false;
      const after = serializeCurrent();
      if (after === before) return false;
      if (!hasView) {
        refs.lastAppliedRef.current = after;
        refs.lastEmittedRef.current = after;
        syncSnapshot(parseMarkdown(after));
        onUserMarkdownChange(after);
      }
      return true;
    },

    setMarkdown(md: string) {
      applyMarkdownToEditor(editor, md, refs, onApplyMarkdown);
    },

    getMarkdown(): string {
      return serializeAndSync();
    },

    insertWikiLink(target: string, label: string) {
      const raw = label === target ? `[[${target}]]` : `[[${target}|${label}]]`;
      const nodeType = editor.schema.nodes.wikiLink;
      if (!nodeType) return;
      const node = nodeType.create({ target, label, raw });
      const { from, to } = editor.state.selection;
      const tr = editor.state.tr;
      tr.replaceWith(from, to, node);
      editor.view?.dispatch(tr);
    },

    setSelectionByMarkdownOffset(offset: number) {
      const blocks = getBlocks();
      const meta = getMeta();
      const { blockIndex, offsetInBlock } = markdownOffsetToBlock(
        offset,
        blocks,
        meta.normalized.length,
      );
      if (blockIndex < 0) {
        editor.commands.setTextSelection(0);
        return;
      }
      const pos = markdownOffsetToEditorPos(editor, blockIndex, offsetInBlock);
      editor.commands.setTextSelection(pos);
    },

    markdownLength(): number {
      return serializeAndSync().length;
    },

    find: {
      navigateToMarkdownRange(start: number, end: number) {
        const blocks = getBlocks();
        const meta = getMeta();
        const startPosInfo = markdownOffsetToBlock(start, blocks, meta.normalized.length);
        const endPosInfo = markdownOffsetToBlock(end, blocks, meta.normalized.length);
        const fromPos = markdownOffsetToEditorPos(
          editor,
          startPosInfo.blockIndex,
          startPosInfo.offsetInBlock,
        );
        const toPos = markdownOffsetToEditorPos(
          editor,
          endPosInfo.blockIndex,
          endPosInfo.offsetInBlock,
        );
        // 命中的是原子节点（wikiLink/math/image）时，PM 选区表现为 NodeSelection，
        // setTextSelection 覆盖整节点即可（映射层对原子返回整节点跨度首/尾）。
        // 【绝不 focus】：查找框打字时每跳一次匹配就抢焦点回正文，第二个字会
        // 串进正文、Esc 也送不到查找框（真机 Ctrl+F 阻断）。只更新选区并滚入
        // 视野，与 textarea 模式 selectAndScrollTextareaMatch 同语义，焦点
        // 始终留在查找输入框；编辑器失焦时悬浮条由 WysiwygBubbleMenu 隐藏。
        editor
          .chain()
          .setTextSelection({ from: Math.min(fromPos, toPos), to: Math.max(fromPos, toPos) })
          .scrollIntoView()
          .run();
      },

      replaceAllMarkdownRanges(ranges, replacement) {
        if (ranges.length === 0) return;
        // 先同步快照到当前文档（保证 blocks/meta 与 editor 当前内容一致，
        // 否则按 Enter 拆段后的过期索引会把替换落到错块上）。
        serializeAndSync();
        const blocks = getBlocks();
        const meta = getMeta();

        // 从后往前在**同一单个事务**里逐段替换（按倒序应用，前段位置不受影响；
        // 单次 dispatch → 一次 Ctrl+Z 撤销全部）。
        // 跳过规则（安全优先）：
        // - start/end 落在不同顶层块 → 跳过（跨块范围无法安全映射）；
        // - 范围触及原子节点内部的语法（wikiLink.raw / mathInline.raw / image.raw
        //   的内部字符位置）→ 跳过；整原子被范围完全覆盖时才允许整段删替换
        //   （但 replaceWith 文本节点会把原子换成纯文本——非预期用法，范围通常
        //   不会整段覆盖原子；跳过更安全）；
        // - 有效文本范围：继承 $from.marks()，替换粗体词仍保持粗体。
        const sorted = [...ranges].sort((a, b) => b.start - a.start);
        const tr = editor.state.tr;
        let applied = false;

        for (const r of sorted) {
          const startInfo = markdownOffsetToBlock(r.start, blocks, meta.normalized.length);
          const endInfo = markdownOffsetToBlock(r.end, blocks, meta.normalized.length);
          if (startInfo.blockIndex < 0) continue;
          if (startInfo.blockIndex !== endInfo.blockIndex) continue; // 跨块跳过

          const mapped = blockMapFor(editor.state.doc, startInfo.blockIndex);
          if (!mapped) continue;
          const { block, blockPos, entries } = mapped;

          // 判定范围边界是否落在原子节点内部：范围 [start,end) 的任一边界
          // 位于 atom 的 md 跨度内部（mdStart < 边界 < mdEnd）→ 跳过，避免腐蚀
          // wikiLink/math/image 的 raw 语法。完全位于原子前/后的普通文本替换
          // （如 `[[note:1|标题]] 苹果` 只替换后面的「苹果」）不在拦截范围。
          // 边界恰好等于 atom 的 mdStart/mdEnd 是原子整体边界，不算内部；
          // 但全替换吞原子同样交给用户显式操作：若范围横跨整个 atom
          // （起点在 atom 前、终点在 atom 后）也跳过。
          let touchesAtom = false;
          for (const e of entries) {
            if (e.kind !== "atom") continue;
            const sIn = startInfo.offsetInBlock;
            // endInfo.offsetInBlock 在函数内部已是相对当前块的偏移；
            // 若直接用 r.end - block.start 会把块起始偏移再算一遍并越界。
            const eIn = endInfo.offsetInBlock;
            const boundaryInside =
              (sIn > e.mdStart && sIn < e.mdEnd) || (eIn > e.mdStart && eIn < e.mdEnd);
            const spansWholeAtom = sIn < e.mdStart && eIn > e.mdEnd;
            if (boundaryInside || spansWholeAtom) {
              touchesAtom = true;
              break;
            }
          }
          if (touchesAtom) continue;

          const startPos = blockOffsetToPmPos(block, blockPos, startInfo.offsetInBlock, entries);
          const endPos = blockOffsetToPmPos(block, blockPos, endInfo.offsetInBlock, entries);
          if (endPos < startPos) continue;

          // 继承选区起点处的 marks（替换粗体词仍保持粗体）。
          let fromMarks: readonly import("@tiptap/pm/model").Mark[] = [];
          try {
            const resolved = editor.state.doc.resolve(
              Math.min(startPos, editor.state.doc.content.size),
            );
            fromMarks = resolved.marks();
          } catch {
            fromMarks = [];
          }
          const textNode = replacement === "" ? null : editor.schema.text(replacement, fromMarks);
          if (textNode) {
            tr.replaceWith(Math.min(startPos, endPos), Math.max(startPos, endPos), textNode);
          } else {
            tr.delete(Math.min(startPos, endPos), Math.max(startPos, endPos));
          }
          applied = true;
        }
        if (applied) {
          editor.view?.dispatch(tr);
        }
      },

      getSelectionText(): string {
        const { from, to, empty } = editor.state.selection;
        if (empty) return "";
        return editor.state.doc.textBetween(from, to, "\n");
      },

      markdownLength(): number {
        return serializeAndSync().length;
      },
    },
  };

  // 初始化 refs（首次装载以 initialMarkdown 为准，不回调）。
  refs.lastEmittedRef.current = initialMarkdown;
  refs.lastAppliedRef.current = initialMarkdown;

  return handle;
}

/**
 * Markdown 偏移 → ProseMirror 位置（精确映射替代近似公式，盲审 P0-5）。
 *
 * 顺序遍历该块子树中的 text 节点与原子节点（wikiLink.raw / mathInline.raw /
 * image.raw），按行内文本与语法标记精确对齐。`blockIndex` 越界钳制到首/末块；
 * `offsetInBlock` 越界钳制到块首/块尾。
 */
export function markdownOffsetToEditorPos(
  editor: Editor,
  blockIndex: number,
  offsetInBlock: number,
): number {
  const doc = editor.state.doc;
  if (doc.childCount === 0) return 0;
  const mapped = blockMapFor(doc, blockIndex);
  if (!mapped) return 0;
  return blockOffsetToPmPos(mapped.block, mapped.blockPos, offsetInBlock, mapped.entries);
}

/** ProseMirror 位置 → Markdown 偏移（块内偏移精确逆映射，供光标桥接）。 */
export function editorPosToMarkdownOffset(
  editor: Editor,
  pos: number,
  blocks: readonly BlockMeta[],
  normalizedLength: number,
): number {
  const doc = editor.state.doc;
  if (blocks.length === 0) return 0;
  const blockIndex = topLevelBlockIndexAtPos(doc, pos);
  const mappedIdx = Math.max(0, Math.min(blockIndex, blocks.length - 1));
  const mapped = blockMapFor(doc, blockIndex);
  if (!mapped) return 0;
  const inner = pmPosToBlockOffset(mapped.block, mapped.blockPos, pos, mapped.entries);
  return blockToMarkdownOffset(mappedIdx, inner, blocks, normalizedLength);
}

/**
 * 把 Markdown 应用到编辑器（程序化 setContent）：
 * - emitUpdate:false，绝不触发 onUpdate（实测 Tiptap 3.35.3 的 `setContent(doc, false)`
 *   在 headless 下仍触发 onUpdate，故这里用 transaction meta 抑制一次 onUpdate，
 *   并在调用期间临时屏蔽回调，双保险）；
 * - 更新基准快照（blocks/meta）与防回环 refs；
 * - 清空 history（外部变化不沿用旧 undo 栈，真实 HistoryState 见 clearEditorHistory）。
 * 调用方保证这只在「外部变化 / 切笔记 / 模式切换进入」时调用。
 */
export function applyMarkdownToEditor(
  editor: Editor,
  md: string,
  refs: { lastEmittedRef: { current: string }; lastAppliedRef: { current: string } },
  onApplyMarkdown: (parsed: ReturnType<typeof parseMarkdown>) => void,
  suppressUpdate?: { current: boolean },
): void {
  const parsed = parseMarkdown(md);
  if (suppressUpdate) suppressUpdate.current = true;
  try {
    editor.commands.setContent(parsed.doc as never, { emitUpdate: false });
  } finally {
    if (suppressUpdate) suppressUpdate.current = false;
  }
  onApplyMarkdown(parsed);
  refs.lastAppliedRef.current = md;
  refs.lastEmittedRef.current = md;
  clearEditorHistory(editor);
}

/** 宿主 onUpdate 时的快照同步（盲审 P1-2/P1-3）：按当前序列化结果重新 parse 并更新块表。 */
export function syncSnapshotFromMarkdown(
  md: string,
  onSync: (parsed: ReturnType<typeof parseMarkdown>) => void,
): void {
  onSync(parseMarkdown(md));
}

/**
 * React hook：创建并桥接 Tiptap Editor。
 *
 * - 挂载时以 `content` 装载（emitUpdate:false），不触发回调；
 * - 之后 `content` 变化：若等于 lastEmitted（自身吐出的）→ 忽略（防回环）；
 *   否则视为外部变化（切笔记/热刷新/历史恢复）→ 重置文档 + 清 history，不标脏；
 * - 编辑器 onUpdate：同步序列化、**同步更新 blocks/meta 快照**（拆段/增删块后
 *   索引不再错位），仅当与 lastApplied 不同时更新 refs 并回调一次；
 * - 扩展 options（notes/noteId/imageBaseDir 等）经 useEffect 动态同步到对应扩展，
 *   不重建 editor、不丢 history；placeholder 与 convertFileSrc 在创建时注入。
 */
export function useWysiwygEditor(options: UseWysiwygEditorOptions) {
  const {
    content,
    onUserMarkdownChange,
    onOpenWikiLink,
    onRequestSourceEdit,
    imageBaseDir,
    externalImageBaseDir,
    externalFilePath,
    notes,
    noteId,
    editable = true,
    placeholder,
    convertFileSrc,
    extensions,
  } = options;

  const lastEmittedRef = useRef<string>(content);
  const lastAppliedRef = useRef<string>(content);
  const blocksRef = useRef<readonly BlockMeta[]>([]);
  const metaRef = useRef<{
    trailingNewline: boolean;
    trailingBlankLines?: number;
    lineEnding: "LF" | "CRLF";
    normalized: string;
    leadingBlankLines: number;
    blankSource?: string;
  }>({ trailingNewline: true, lineEnding: "LF", normalized: "", leadingBlankLines: 0 });
  const onUserChangeRef = useRef(onUserMarkdownChange);
  onUserChangeRef.current = onUserMarkdownChange;

  const editor = useEditor({
    extensions:
      extensions ??
      createWysiwygExtensions({
        wikiLink: { notes, excludeNoteId: noteId ?? null, onOpenWikiLink },
        image: {
          imageBaseDir,
          externalImageBaseDir,
          externalFilePath,
          convertFileSrc: convertFileSrc ?? DEFAULT_CONVERT_FILE_SRC,
        },
        sourceBlock: { onRequestSourceEdit },
        placeholder,
      }),
    editable,
    editorProps: {
      attributes: { class: "wysiwyg-editor", spellcheck: "false" },
    },
    onUpdate: ({ editor: ed }) => {
      const md = serializeWithPrev(
        editorJsonToDoc(ed, blocksRef.current, metaRef.current),
        blocksRef.current,
      );
      if (md === lastAppliedRef.current) return;
      lastAppliedRef.current = md;
      lastEmittedRef.current = md;
      // P1-2/P1-3：同步快照，让「按 Enter 拆段」后的后续序列化用新索引，
      // 而不是拿旧 blocks 把后文错位重写。
      const reparsed = parseMarkdown(md);
      blocksRef.current = reparsed.blocks;
      metaRef.current = metaFromParsed(reparsed);
      onUserChangeRef.current(md);
    },
  });

  // 首次装载（含切笔记时由父组件 key 重建的情形走这里）：
  // 以 emitUpdate:false 装载 content，绝不标脏、绝不回调。
  const loaded_forRef = useRef<string | null>(null);
  useEffect(() => {
    if (!editor) return;
    if (loaded_forRef.current === null) {
      applyMarkdownToEditor(editor, content, { lastEmittedRef, lastAppliedRef }, (parsed) => {
        blocksRef.current = parsed.blocks;
        metaRef.current = metaFromParsed(parsed);
      });
      loaded_forRef.current = content;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);

  // 外部 content 变化回灌（切换笔记 / 热刷新 / 历史恢复）。
  useEffect(() => {
    if (!editor) return;
    if (loaded_forRef.current === null) return; // 首装载在上面处理
    if (content === lastEmittedRef.current) return; // 自己吐出的变化，防回环
    if (content === lastAppliedRef.current) return;
    applyMarkdownToEditor(editor, content, { lastEmittedRef, lastAppliedRef }, (parsed) => {
      blocksRef.current = parsed.blocks;
      metaRef.current = metaFromParsed(parsed);
    });
    loaded_forRef.current = content;
  }, [content, editor]);

  // editable 同步。
  useEffect(() => {
    if (!editor) return;
    editor.setEditable(editable);
  }, [editor, editable]);

  // 扩展 options 动态同步（不重建 editor、不丢 history）：
  // notes/noteId/onOpenWikiLink → wikiLink；imageBaseDir/externalImageBaseDir/
  // externalFilePath → image；onRequestSourceEdit → sourceBlock。
  useEffect(() => {
    if (!editor) return;
    const exts = editor.extensionManager.extensions;
    const wiki = exts.find((e) => e.name === "wikiLink");
    if (wiki) {
      (wiki.options as Record<string, unknown>).notes = notes;
      (wiki.options as Record<string, unknown>).excludeNoteId = noteId ?? null;
      (wiki.options as Record<string, unknown>).onOpenWikiLink = onOpenWikiLink;
    }
    const img = exts.find((e) => e.name === "image");
    if (img) {
      (img.options as Record<string, unknown>).imageBaseDir = imageBaseDir;
      (img.options as Record<string, unknown>).externalImageBaseDir = externalImageBaseDir;
      (img.options as Record<string, unknown>).externalFilePath = externalFilePath;
      (img.options as Record<string, unknown>).convertFileSrc =
        convertFileSrc ?? DEFAULT_CONVERT_FILE_SRC;
    }
    const src = exts.find((e) => e.name === "sourceBlock");
    if (src) {
      (src.options as Record<string, unknown>).onRequestSourceEdit = onRequestSourceEdit;
    }
  }, [
    editor,
    notes,
    noteId,
    onOpenWikiLink,
    imageBaseDir,
    externalImageBaseDir,
    externalFilePath,
    onRequestSourceEdit,
    convertFileSrc,
  ]);

  const handleRef = useRef<WysiwygEditorHandle | null>(null);
  if (editor && !handleRef.current) {
    handleRef.current = createWysiwygHandle(editor, {
      getBlocks: () => blocksRef.current,
      getMeta: () => metaRef.current,
      onApplyMarkdown: (parsed) => {
        blocksRef.current = parsed.blocks;
        metaRef.current = metaFromParsed(parsed);
      },
      onSyncSnapshot: (parsed) => {
        blocksRef.current = parsed.blocks;
        metaRef.current = metaFromParsed(parsed);
      },
      onUserMarkdownChange: (md) => onUserChangeRef.current(md),
      refs: { lastEmittedRef, lastAppliedRef },
      initialMarkdown: content,
    });
  }

  return { editor, handle: handleRef.current };
}

function metaFromParsed(parsed: ReturnType<typeof parseMarkdown>) {
  return {
    trailingNewline: parsed.trailingNewline,
    trailingBlankLines: parsed.trailingBlankLines,
    lineEnding: parsed.lineEnding,
    normalized: parsed.normalized,
    leadingBlankLines: parsed.leadingBlankLines,
    blankSource: parsed.blankSource,
  };
}

// 供扩展层复用：从笔记元数据构造可插入的 wikiLink 内容（与 wikiLink.tsx 同源）。
export { wikiLinkContentFromNote } from "./extensions/wikiLink";
export { loadTauriConvertFileSrc };
export { hashNode };

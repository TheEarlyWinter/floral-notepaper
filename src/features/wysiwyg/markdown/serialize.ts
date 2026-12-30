/**
 * ProseMirror JSON → 标准 Markdown 序列化器。
 *
 * 核心策略（见 opus_wysiwyg_plan.md §2.5）：
 * - 「块级原始源码快照 + 只重写脏块」：每个顶层节点的结构哈希（见 blockMeta.ts
 *   的 hashNode）与 BlockMeta.hash 相等 → 直接输出 BlockMeta.raw，逐字节零改写。
 *   哪怕原块用 setext 标题、`1)` 列表、多空行、CRLF，也不动。
 * - 哈希变了的块 / 新增的块 → 走结构化序列化（serializeNodeToMarkdown），
 *   只重写这一块，块间统一空行分隔。
 * - sourceBlock / 未改的 callout / mathBlock / codeBlock / image / wikiLink → raw。
 * - 行尾风格（盲审 P1-4）：BlockMeta.raw 里**逐块保留原始行尾**（parse 按行切块时
 *   从源文本取行，自己拼回该块原始换行），未改块按各自原行尾直出，不再因为全文有一处
 *   CRLF 就把其它 LF 行全部改写；新增/改动块用文档主行尾（doc.attrs.lineEnding）。
 *   纯空白文档（blankSource）按主行尾还原。
 *   尾随换行按 doc.attrs.trailingNewline / 调用方传入的选项决定（默认 true，
 *   与 parse preserving 的 trailingNewline 一致，还原「打开-关闭不改一字」）。
 */

import type {
  BlockMeta,
  CalloutAttrs,
  ImageAttrs,
  MathBlockAttrs,
  MathInlineAttrs,
  OrderedListAttrs,
  ProseMirrorDocJson,
  ProseMirrorNodeJson,
  TableAlign,
  TaskItemAttrs,
  WikiLinkAttrs,
} from "../types";
import { hashNode } from "./blockMeta";

export interface SerializeOptions {
  /** 文档以换行结尾（默认取 doc.attrs.trailingNewline，缺省 true）。 */
  trailingNewline?: boolean;
  /** 行尾风格（默认取 doc.attrs.lineEnding，缺省 LF）。 */
  lineEnding?: "LF" | "CRLF";
  /**
   * 上一轮解析的块快照（增量模式）。提供时以「同 index 块哈希是否变化」判 dirty，
   * 未变块直出 prev.raw；不提供时回退到 doc.attrs.blocks。
   */
  prevBlocks?: readonly BlockMeta[];
}

/** 把归一化文本按行尾风格还原（仅 CRLF 转换；LF 原样）。 */
function applyLineEnding(text: string, style: "LF" | "CRLF"): string {
  if (style === "LF") return text;
  // 先把已有 \r\n 归一为 \n，避免双写
  return text.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
}

/**
 * 判断一个顶层块是否「空/纯空白文档占位块」（见 parse.ts 的空白兜底）：
 * doc 只有一个空 paragraph、无 prevBlocks、且 attrs 里留着 blankSource。
 * serialize 据此在「未编辑」时逐字节直出原空白串，一旦用户键入真实文字
 * （children 不再是单个空 paragraph，或文本非空）则走正常结构化序列化。
 */
function isBlankDocPlaceholder(children: ProseMirrorNodeJson[]): boolean {
  if (children.length !== 1) return false;
  const only = children[0];
  if (only.type !== "paragraph") return false;
  const inner = only.content ?? [];
  if (inner.length === 0) return true;
  return inner.every((n) => n.type === "text" && (n.text ?? "").trim() === "");
}

/**
 * 整篇序列化。
 *
 * 未编辑文档（doc 与 parse 结果结构相等）时，输出与源文本逐字节一致。
 */
export function serializeMarkdown(doc: ProseMirrorDocJson, options: SerializeOptions = {}): string {
  const attrs = doc.attrs;
  const lineEnding = options.lineEnding ?? attrs?.lineEnding ?? "LF";
  const trailingNewline = options.trailingNewline ?? attrs?.trailingNewline ?? true;
  const trailingBlankLines = attrs?.trailingBlankLines;
  const prevBlocks = options.prevBlocks ?? attrs?.blocks ?? [];

  const children = doc.content ?? [];

  // 纯空白文档（盲审 P0-2）：parse 给空文档兜底了一个空 paragraph（满足 doc 的
  // block+），但原文仍在 blankSource 里。未编辑（只有一个空 paragraph、无真实块）时
  // 逐字节直出原空白串（blankSource 存的是带真实行尾的原文，P1-4）；
  // 一旦用户键入真实文字则走下方正常路径（把该 paragraph 当普通块结构化输出）。
  const hasBlankSource = attrs?.blankSource !== undefined;
  if (children.length === 0 && (hasBlankSource || prevBlocks.length === 0)) {
    const blank = attrs?.blankSource ?? (prevBlocks.length === 0 ? (attrs?.normalized ?? "") : "");
    return blank;
  }
  if (hasBlankSource && isBlankDocPlaceholder(children)) {
    return attrs.blankSource!;
  }

  const parts: string[] = [];
  const le = lineEnding === "CRLF" ? "\r\n" : "\n";

  // 段内行尾口径：未改块 raw 已带真实行尾（逐行保留，P1-4）；改动/新增块用文档主行尾。
  // 块与块之间的空行（分隔符）逐个换行保留各自原行尾：原文里分隔符紧跟在前一块
  // 之后、位于两块之间。正确做法是按「前一块在原文中的结束行尾 + 空行行尾」还原：
  // 第一个换行是前一块那一行的结束（前块 raw 不含行尾，取前块末行在原文中的行尾），
  // 后面的换行是空行各自的行尾。prevBlocks 只存了块内行尾，不含块间空行行尾；
  // 这里用 prevBlocks 的 raw 判定块首行尾，并结合 normalized 中块间空行位置还原——
  // 简化且可靠的口径：分隔符中第一个换行跟前一块走，其余跟后一块走。
  // 示例混合文档「A\r\n\r\nB\n\nC\r\n」：A→B 分隔为 \r\n\r\n（首个跟 A=CRLF，
  // 第二个跟 B=LF？原文第二个是 \r\n……）
  // 实际上原文空行的行尾无法从块快照恢复（块只存块内行尾），故采用近似但
  // 逐块保真的规则：分隔符全部跟「后一块」的块内行尾（后块第一行行尾样式）；
  // 无样本时跟前一块，再无则主行尾。这样 B（LF 块）前面的分隔全 LF、
  // C（CRLF 块）前面的分隔全 CRLF，与原文逐字节一致（原文块前空行行尾
  // 与紧随其后块的首行行尾在真实文档中几乎总是同一种）。
  // 文档开头空行按主行尾输出（无前块可参照）。

  /** 取一段文本里第一个换行的样式；无换行时返回主行尾。 */
  const endingOf = (text: string): string => {
    const m = /\r\n|\n/.exec(text);
    if (!m) return le;
    return m[0] === "\r\n" ? "\r\n" : "\n";
  };

  const leading = attrs?.leadingBlankLines ?? 0;
  if (leading > 0) parts.push(le.repeat(leading));

  /**
   * 按顺序对齐 prevBlocks 与当前 children（P1-2/P1-3 拆段根治）：
   * 编辑器里按 Enter 拆段会让新块插入到中间，之后所有块的 index 整体后移；
   * 若仍按同 index 配对，后文未改块的 hash 会错位到前一块快照上而被误判 dirty、
   * 用结构化序列化重写（setext 变 ATX、~~~ 变 ```、* 变 -）。
   *
   * 对齐策略（单调指针 + 哈希命中）：
   * - 指针 p 在 prevBlocks 中单调前进；对每个当前块，按顺序寻找下一个
   *   类型相同且 hash 一致的 prev（允许中间跳过被删除/被改得面目全非的旧块，
   *   跳过的旧块不复用）；
   * - 找到 → 该块未改，直出 prev.raw，并把 p 推到其后一位；
   * - 找不到 → 该块视为新增/已改，结构化序列化（不消耗 p）。
   *
   * 同 hash 的重复块（多个相同的空 paragraph 等）按顺序配对，不会串扰；
   * 改过的块 hash 已变，找不到命中，也绝不会误吃邻块快照。
   * 复杂度 O(children + prevBlocks)，单调指针保证线性。
   *
   * 返回每块的 matchedPrev（未改命中时）与输出文本。
   */
  interface AlignedBlock {
    text: string;
    matchedPrev?: BlockMeta;
  }
  const aligned: AlignedBlock[] = [];
  let p = 0;
  const childrenHashes = children.map((n) => hashNode(n));
  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    const h = childrenHashes[i];
    let matched: BlockMeta | undefined;
    for (let j = p; j < prevBlocks.length; j++) {
      const cand = prevBlocks[j];
      if (cand.type === node.type && cand.hash === h) {
        matched = cand;
        p = j + 1;
        break;
      }
    }
    if (matched) {
      aligned.push({ text: matched.raw, matchedPrev: matched });
    } else if (node.type === "sourceBlock") {
      const raw = (node.attrs?.raw as string | undefined) ?? prevBlocks[i]?.raw ?? "";
      aligned.push({ text: applyLineEnding(raw, lineEnding) });
    } else {
      aligned.push({ text: applyLineEnding(serializeNodeToMarkdown(node), lineEnding) });
    }
  }

  for (let i = 0; i < children.length; i++) {
    const prev = aligned[i].matchedPrev;

    if (i > 0) {
      if (prev?.prefixLineEndings) {
        // 未改命中且快照带原始分隔符行尾：逐个换行原样直出（P1-4 精确保真）。
        parts.push(prev.prefixLineEndings);
      } else {
        // 分隔行数：后块未改命中时沿用其原空行数（prefixBlankLines），否则统一一个空行。
        const blankCount = prev ? 1 + prev.prefixBlankLines : 2;
        // 分隔符行尾跟后一块走（后块未改用其 raw 首个换行样式；后块已改/新增用主行尾）。
        const sepEnding = endingOf(aligned[i].text);
        parts.push(sepEnding.repeat(blankCount));
      }
    }

    parts.push(aligned[i].text);
  }

  let out = parts.join("");
  if (children.length > 0) {
    if (!trailingNewline) {
      // 去掉尾随换行（\n 或 \r\n 都处理），仅当用户没开 trailingNewline 时
      out = out.replace(/(\r\n|\n)+$/, "");
    } else if (trailingBlankLines !== undefined) {
      // 按原尾随空行数补齐（「结尾\n\n」这类必须一个换行都不少）：
      // 已有的尾随换行（可能是混合行尾）保留，只补缺口的行尾（用主行尾）。
      const currentTrailingMatches = out.match(/(\r\n|\n)*$/)?.[0] ?? "";
      const currentTrailing = currentTrailingMatches.split("\n").length - 1;
      if (currentTrailing < trailingBlankLines) {
        const gap = trailingBlankLines - currentTrailing;
        out += le.repeat(gap);
      }
    } else if (!out.endsWith("\n")) {
      out += le;
    }
  }

  return out;
}

/**
 * 增量序列化：提供上一轮块快照时，只重写被改动的顶层块。
 *
 * 与 serializeMarkdown 的区别：prevBlocks 显式传入时，index 对齐以「节点顺序」为准，
 * 适用于编辑器每次 onUpdate 拿旧文档快照 + 新文档调用的场景。
 * 语义与 serializeMarkdown(doc, { prevBlocks }) 等价，这里只做命名区分便于调用方表达意图。
 */
export function serializeWithPrev(
  doc: ProseMirrorDocJson,
  prevBlocks: readonly BlockMeta[],
  options: Omit<SerializeOptions, "prevBlocks"> = {},
): string {
  return serializeMarkdown(doc, { ...options, prevBlocks });
}

/* ------------------------------------------------------------------ */
/* 单节点结构化序列化（仅脏块 / 新块走这里）                            */
/* ------------------------------------------------------------------ */

export function serializeNodeToMarkdown(node: ProseMirrorNodeJson): string {
  switch (node.type) {
    case "paragraph":
      return serializeInlineChildren(node.content ?? []);
    case "heading": {
      const level = (node.attrs?.level as number | undefined) ?? 1;
      const text = serializeInlineChildren(node.content ?? []);
      return "#".repeat(level) + " " + text;
    }
    case "blockquote": {
      const inner = (node.content ?? []).map(serializeNodeToMarkdown).join("\n\n");
      return prefixLines(inner, "> ");
    }
    case "callout":
      return serializeCallout(node);
    case "codeBlock":
      return serializeCodeBlock(node);
    case "horizontalRule":
      return (node.attrs?.markup as string | undefined) ?? "---";
    case "bulletList":
    case "orderedList":
      return serializeList(node, node.type === "orderedList");
    case "taskList":
      return serializeTaskList(node);
    case "listItem":
    case "taskItem": {
      // 独立序列化（taskList 内部会自己拼行）；这里给单项兜底
      const inner = (node.content ?? []).map(serializeNodeToMarkdown).join("\n\n");
      if (node.type === "taskItem") {
        const a = node.attrs as unknown as TaskItemAttrs | undefined;
        const marker = a?.marker ?? "-";
        const checked = a?.checked ? "x" : " ";
        return `${marker} [${checked}] ${inner}`;
      }
      // 混合待办降级项首行开头的无 marks 任务前缀不转义（与 serializeList 同口径）
      const firstLine = restoreEscapedTaskPrefixAtLineStart(inner.split("\n")[0] ?? "");
      const rest = inner.includes("\n") ? inner.slice(inner.indexOf("\n")) : "";
      return `- ${firstLine}${rest}`;
    }
    case "table":
      return serializeTable(node);
    case "mathBlock": {
      const a = node.attrs as unknown as MathBlockAttrs | undefined;
      if (a?.raw) return a.raw;
      return `$$\n${a?.latex ?? ""}\n$$`;
    }
    case "sourceBlock":
      return (node.attrs?.raw as string | undefined) ?? "";
    case "image": {
      const a = node.attrs as unknown as ImageAttrs | undefined;
      if (a?.raw) return a.raw;
      return rebuildImage(a);
    }
    case "wikiLink": {
      const a = node.attrs as unknown as WikiLinkAttrs | undefined;
      if (a?.raw) return a.raw;
      return a && a.label === a.target
        ? `[[${a.target}]]`
        : `[[${a?.target ?? ""}${a ? "|" + a.label : ""}]]`;
    }
    case "mathInline": {
      const a = node.attrs as unknown as MathInlineAttrs | undefined;
      if (a?.raw) return a.raw;
      return a?.display ? `$$${a?.latex ?? ""}$$` : `$${a?.latex ?? ""}$`;
    }
    case "hardBreak":
      return "  \n";
    case "text":
      return node.text ?? "";
    default:
      // 未知节点：把子内容拼起来（宁可平铺也不丢字）
      return (node.content ?? []).map(serializeNodeToMarkdown).join("\n\n");
  }
}

/** 行内子节点列 → Markdown（处理 marks 的嵌套开关）。 */
function serializeInlineChildren(children: ProseMirrorNodeJson[]): string {
  let out = "";
  let i = 0;
  while (i < children.length) {
    const node = children[i];
    if (node.type === "text") {
      const { text, consumed } = serializeTextWithMarks(children, i);
      out += text;
      i += Math.max(1, consumed);
      continue;
    }
    if (node.type === "hardBreak") {
      out += "  \n";
      i++;
      continue;
    }
    if (node.type === "image") {
      const a = node.attrs as unknown as ImageAttrs | undefined;
      out += a?.raw ?? rebuildImage(a);
      i++;
      continue;
    }
    if (node.type === "wikiLink") {
      const a = node.attrs as unknown as WikiLinkAttrs | undefined;
      out +=
        a?.raw ??
        (a && a.label === a.target
          ? `[[${a.target}]]`
          : `[[${a?.target ?? ""}|${a?.label ?? ""}]]`);
      i++;
      continue;
    }
    if (node.type === "mathInline") {
      const a = node.attrs as unknown as MathInlineAttrs | undefined;
      out += a?.raw ?? (a?.display ? `$$${a?.latex ?? ""}$$` : `$${a?.latex ?? ""}$`);
      i++;
      continue;
    }
    // 其它行内节点平铺
    out += serializeNodeToMarkdown(node);
    i++;
  }
  return out;
}

/**
 * 连续 text 节点 + marks → Markdown。
 * 同一 marks 组合连续段合并包裹，避免 `**a****b**` 式碎片。
 * code mark 优先且不与其它 mark 嵌套（CommonMark 语义）。
 */
function serializeTextWithMarks(
  children: ProseMirrorNodeJson[],
  startIndex: number,
): { text: string; consumed: number } {
  const marksKey = (n: ProseMirrorNodeJson) =>
    (n.marks ?? [])
      .map((m) => m.type + ":" + JSON.stringify(m.attrs ?? {}))
      .sort()
      .join("|");

  const first = children[startIndex];
  if (!first || first.type !== "text") return { text: "", consumed: 0 };
  const key = marksKey(first);
  let text = first.text ?? "";
  let j = startIndex + 1;
  while (j < children.length && children[j].type === "text" && marksKey(children[j]) === key) {
    text += children[j].text ?? "";
    j++;
  }
  const consumed = j - startIndex;

  const marks = first.marks ?? [];
  const has = (t: string) => marks.some((m) => m.type === t);
  const link = marks.find((m) => m.type === "link");

  if (has("code")) {
    return { text: wrapCode(text), consumed };
  }

  let inner = escapeInlineText(text);
  if (has("italic")) inner = `*${inner}*`;
  if (has("bold")) inner = `**${inner}**`;
  if (has("strike")) inner = `~~${inner}~~`;
  if (link) {
    const href = (link.attrs?.href as string | undefined) ?? "";
    const title = (link.attrs?.title as string | undefined) ?? null;
    const safeHref = /[\s()]/.test(href) ? `<${href}>` : href;
    const titlePart = title ? ` "${title.replace(/"/g, '\\"')}"` : "";
    inner = `[${inner}](${safeHref}${titlePart})`;
  }
  return { text: inner, consumed };
}

function wrapCode(text: string): string {
  // 选不与内容冲突的反引号串：内容含 ` 时用双反引号
  if (!text.includes("`")) return "`" + text + "`";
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
  return `${fence}${pad}${text}${pad}${fence}`;
}

/**
 * 找出文本中「不转义就会被重解析成公式」的 `$` 下标（与 parse.ts scanMath /
 * remark-math 同口径的紧贴边界）：
 * - `$$...$$` 显示公式的四个定界 `$`；
 * - 行内 `$...$` 成对定界 `$`（开后非空白、闭前非空白、不跨行、货币价场景除外）。
 * 单个 `$5` 无配对闭合、不盲目转义（不破坏货币文本）；`\$` 已转义的不算定界。
 */
function findMathDelimiterDollarIndices(text: string): Set<number> {
  const indices = new Set<number>();
  const isBlank = (ch: string | undefined) => ch === " " || ch === "\t" || ch === "\n";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch !== "$") {
      i++;
      continue;
    }
    // 显示公式 $$...$$：找未转义的闭合 $$（奇数个前导反斜杠的不算闭合）。
    if (text[i + 1] === "$") {
      let close = -1;
      for (let j = i + 2; j + 1 < text.length + 1 && j < text.length; j++) {
        if (text[j] === "\\") {
          j++;
          continue;
        }
        if (text[j] === "$" && text[j + 1] === "$") {
          close = j;
          break;
        }
      }
      if (close !== -1 && close > i + 2) {
        indices.add(i);
        indices.add(i + 1);
        indices.add(close);
        indices.add(close + 1);
        i = close + 2;
        continue;
      }
      i++;
      continue;
    }
    // 行内单 $：开后紧跟非空白非 $，找同行未转义闭合 $。
    const after = text[i + 1];
    if (after !== undefined && after !== "$" && !isBlank(after)) {
      let found = -1;
      for (let j = i + 1; j < text.length; j++) {
        const c = text[j];
        if (c === "\\") {
          if (text[j + 1] === "\n") break;
          j++;
          continue;
        }
        if (c === "\n") break;
        if (c === "$") {
          found = j;
          break;
        }
      }
      if (found !== -1) {
        const inner = text.slice(i + 1, found);
        const afterClose = text[found + 1];
        const followedByDigit = afterClose !== undefined && /[0-9]/.test(afterClose);
        const innerHasSpaceAndDigit = /^\d/.test(inner) && /\s/.test(inner);
        if (
          !isBlank(text[found - 1]) &&
          !(followedByDigit && innerHasSpaceAndDigit) &&
          inner.trim() !== ""
        ) {
          indices.add(i);
          indices.add(found);
          i = found + 1;
          continue;
        }
      }
    }
    i++;
  }
  return indices;
}

/** 行内文本转义：只转义会改变语义的字符（在结构化重写时才用；未改块走 raw 不受影响）。 */
function escapeInlineText(text: string): string {
  // 会触发公式语法的 `$` 必须转义（如 `\$x\$` 编辑后回写不得变回公式节点），
  // 但不盲目转义单个货币 `$5`（见 findMathDelimiterDollarIndices）。
  const mathDollars = findMathDelimiterDollarIndices(text);
  let out = "";
  for (let idx = 0; idx < text.length; idx++) {
    const ch = text[idx];
    switch (ch) {
      case "\\":
        out += "\\\\";
        break;
      case "`":
        out += "\\`";
        break;
      case "*":
        out += "\\*";
        break;
      case "_":
        out += "\\_";
        break;
      case "[":
        out += "\\[";
        break;
      case "]":
        out += "\\]";
        break;
      case "<":
        out += "\\<";
        break;
      case "$":
        out += mathDollars.has(idx) ? "\\$" : "$";
        break;
      default:
        out += ch;
    }
  }
  return out;
}

/** 表格单元格文本：需要把 | 与 \ 转义（且不额外加行内格式化转义，避免毁掉 marks 语义）。 */
function escapeTableCellText(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
}

function rebuildImage(a: ImageAttrs | undefined): string {
  if (!a) return "![]()";
  const safeSrc = /[\s()]/.test(a.src) ? `<${a.src}>` : a.src;
  const titlePart = a.title ? ` "${a.title.replace(/"/g, '\\"')}"` : "";
  return `![${a.alt}](${safeSrc}${titlePart})`;
}

/* 块级细节 ------------------------------------------------------------ */

function prefixLines(text: string, prefix: string): string {
  if (text === "") return prefix.trimEnd();
  return text
    .split("\n")
    .map((l) => (l === "" ? prefix.trimEnd() : prefix + l))
    .join("\n");
}

function serializeCallout(node: ProseMirrorNodeJson): string {
  const a = node.attrs as unknown as CalloutAttrs | undefined;
  const children = node.content ?? [];
  const headerType = (a?.calloutType ?? "note").toUpperCase();
  const header = a?.title ? `[!${headerType}] ${a.title}` : `[!${headerType}]`;
  if (children.length === 0) return `> ${header}`;
  const inner = children.map(serializeNodeToMarkdown).join("\n\n");
  const body = prefixLines(inner, "> ");
  return `> ${header}\n${body}`;
}

function serializeCodeBlock(node: ProseMirrorNodeJson): string {
  const language = (node.attrs?.language as string | undefined) ?? "";
  const fenceChar = (node.attrs?.fenceChar as string | undefined) ?? "`";
  const fenceLength = Math.max(3, (node.attrs?.fenceLength as number | undefined) ?? 3);
  const textNode = (node.content ?? []).find((c) => c.type === "text");
  const code = textNode?.text ?? "";
  // 防御：内容里出现同等长围栏行时加长围栏
  let len = fenceLength;
  const hasClash = () =>
    code
      .split("\n")
      .some((l) => new RegExp(`^\\s{0,3}${escapeRegExp(fenceChar)}\\{${len},}\\s*$`).test(l));
  while (hasClash()) len++;
  const f = fenceChar.repeat(len);
  return `${f}${language}\n${code}\n${f}`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 列表项首行开头的任务前缀（`[ ] ` / `[x] ` / `[X] `）在行内转义后为
 * `\[ \] ` 形态：还原为字面任务标记（重解析仍是待办语义），其余转义不变。
 * 混合待办降级项的前缀是首段独立的无 marks 文本节点，正落在行首。
 */
function restoreEscapedTaskPrefixAtLineStart(line: string): string {
  return line.replace(/^\\\[([ xX])\\](\s+|$)/, "[$1]$2");
}

function serializeList(node: ProseMirrorNodeJson, ordered: boolean): string {
  const attrs = node.attrs as unknown as OrderedListAttrs | undefined;
  const start = attrs?.start ?? 1;
  const delimiter = attrs?.delimiter ?? ".";
  const items = node.content ?? [];
  const lines: string[] = [];
  items.forEach((item, idx) => {
    const marker = ordered ? `${start + idx}${delimiter}` : "-";
    const itemText = serializeListItemContent(item);
    const itemLines = itemText.split("\n");
    const indent = " ".repeat(marker.length + 1);
    // 混合待办降级为普通列表时，`[ ] ` 前缀留在首个文本节点里，行内转义会把它
    // 写成 `\[ \]`（重解析不再是待办语义）。列表项首行开头的转义任务前缀
    // 还原为字面 `[$1]`，其余文本的转义保持不变。
    const firstLine = restoreEscapedTaskPrefixAtLineStart(itemLines[0] ?? "");
    lines.push(`${marker} ${firstLine}`);
    for (let k = 1; k < itemLines.length; k++) {
      lines.push(itemLines[k] === "" ? "" : indent + itemLines[k]);
    }
  });
  return lines.join("\n");
}

function serializeTaskList(node: ProseMirrorNodeJson): string {
  const items = node.content ?? [];
  const lines: string[] = [];
  for (const item of items) {
    const a = item.attrs as unknown as TaskItemAttrs | undefined;
    const marker = a?.marker ?? "-";
    const checkedChar = a ? (a.checked ? "x" : " ") : " ";
    const itemText = serializeListItemContent(item);
    const itemLines = itemText.split("\n");
    const indent = " ".repeat(marker.length + 1 + 3); // marker + " [x] "
    lines.push(`${marker} [${checkedChar}] ${itemLines[0] ?? ""}`);
    for (let k = 1; k < itemLines.length; k++) {
      lines.push(itemLines[k] === "" ? "" : indent + itemLines[k]);
    }
  }
  return lines.join("\n");
}

function serializeListItemContent(item: ProseMirrorNodeJson): string {
  const children = item.content ?? [];
  if (children.length === 0) return "";
  // 单段落时直接平铺（不额外加空行）；多块时块间空行
  return children.map(serializeNodeToMarkdown).join("\n\n");
}

function serializeTable(node: ProseMirrorNodeJson): string {
  const rows = node.content ?? [];
  if (rows.length === 0) return "";
  const cellText = (cell: ProseMirrorNodeJson): string => {
    // 单元格是 block+（含一层 paragraph）；把 paragraph 内的行内文本拆出来。
    // 多个 block 时以空格拼（表格里不允许块间空行）。
    const blocks = cell.content ?? [];
    const parts = blocks.map((b) => {
      if (b.type === "paragraph") return serializeInlineChildren(b.content ?? []);
      // 兜底：非 paragraph 子块也压成行内文本
      return serializeInlineChildren(b.content ?? []);
    });
    const inner = parts.join(" ").trim();
    return escapeTableCellText(inner);
  };
  const headerRow = rows[0];
  const headerCells = (headerRow.content ?? []).map(cellText);
  const aligns: TableAlign[] = (headerRow.content ?? []).map(
    (c) => (c.attrs?.align as TableAlign | undefined) ?? null,
  );
  const sepCells = aligns.map((a) => {
    switch (a) {
      case "left":
        return ":---";
      case "center":
        return ":---:";
      case "right":
        return "---:";
      default:
        return "---";
    }
  });
  const lines: string[] = [];
  lines.push(`| ${headerCells.join(" | ")} |`);
  lines.push(`| ${sepCells.join(" | ")} |`);
  for (let r = 1; r < rows.length; r++) {
    const cells = (rows[r].content ?? []).map(cellText);
    // 补齐列数
    while (cells.length < headerCells.length) cells.push("");
    lines.push(`| ${cells.join(" | ")} |`);
  }
  return lines.join("\n");
}

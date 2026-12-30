/**
 * 块元数据与偏移映射工具（纯函数，无 DOM 依赖）。
 *
 * 职责：
 * - 把源 Markdown 切成逻辑行数组（保留行尾风格信息），算出归一化文本与行起始偏移表。
 * - 检测文档主行尾风格（LF/CRLF）与尾随换行。
 * - 为每个顶层块生成稳定结构哈希（供 serialize 判断 dirty）。
 * - Markdown UTF-16 偏移 ↔ 块索引/块内偏移 双向映射（查找替换、光标桥接、命中跳转共用）。
 *
 * 重要约定：所有偏移都以「归一化文本（CRLF→LF）」为口径。原始字节的保真由
 * BlockMeta.raw 逐块负责；偏移映射只在归一化轨道上工作，因为哈希与文本搜索都活在那里。
 */

import type { BlockMeta } from "../types";

export type LineEndingStyle = "LF" | "CRLF";

/** 把文本按 \n 切行并保留每行行尾风格。最后一行若以换行结尾，会多出一个空行条目。 */
export interface LineRecord {
  /** 行内容（不含 \r\n / \n）。 */
  text: string;
  /** 该行在归一化文本中的起始偏移。 */
  start: number;
  /** 该行行尾风格。 */
  ending: "\n" | "\r\n" | "";
}

/** 拆解文本：归一化文本 + 行记录 + 行尾/尾随换行判定。 */
export function splitLines(src: string): {
  normalized: string;
  lines: LineRecord[];
  lineEnding: LineEndingStyle;
  trailingNewline: boolean;
} {
  const lineEnding: LineEndingStyle = src.includes("\r\n") ? "CRLF" : "LF";
  const trailingNewline = src.endsWith("\n") || src.endsWith("\r\n");
  const lines: LineRecord[] = [];
  let normalized = "";
  let i = 0;
  while (i < src.length) {
    const nl = src.indexOf("\n", i);
    if (nl === -1) {
      const text = src.slice(i);
      lines.push({ text, start: normalized.length, ending: "" });
      normalized += text;
      break;
    }
    let textEnd = nl;
    let ending: "\n" | "\r\n" = "\n";
    if (nl > i && src[nl - 1] === "\r") {
      textEnd = nl - 1;
      ending = "\r\n";
    }
    const text = src.slice(i, textEnd);
    lines.push({ text, start: normalized.length, ending });
    normalized += text + "\n";
    i = nl + 1;
  }
  // 末尾换行后 indexOf 走完：若 src 以 \n 结尾且 i === src.length，
  // 上层语义上还有一个「幽灵行」。用 trailingNewline 表达即可，不伪造空行条目，
  // 这样 lines.length 与逻辑行数一致（段落块计算不受幽灵行干扰）。
  return { normalized, lines, lineEnding, trailingNewline };
}

/** 检测文档主行尾风格（首个换行决定；无换行时默认 LF）。 */
export function detectLineEnding(src: string): LineEndingStyle {
  const firstNl = src.indexOf("\n");
  if (firstNl > 0 && src[firstNl - 1] === "\r") return "CRLF";
  return "LF";
}

/** 文档是否以换行结尾。 */
export function hasTrailingNewline(src: string): boolean {
  return src.endsWith("\n") || src.endsWith("\r\n");
}

/* ------------------------------------------------------------------ */
/* 稳定哈希（FNV-1a over UTF-16，对节点 JSON 的规范字符串）           */
/* ------------------------------------------------------------------ */

/** 对任意 JSON 值做规范序列化：键排序、忽略 undefined，保证结构相等 ⇒ 串相等。 */
export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return "[" + value.map(stableStringify).join(",") + "]";
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify(obj[k])).join(",") + "}";
  }
  return String(value);
}

/** FNV-1a 32 位，输出 8 位十六进制。 */
export function fnv1aHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  hash >>>= 0;
  return hash.toString(16).padStart(8, "0");
}

/**
 * schema 会「吞掉」的非语义 attr（parse 阶段写进 JSON、进 ProseMirror 后被丢弃或补默认）。
 *
 * 实测（StarterKit 3.35.3 + TableKit，headless Editor 往返）：
 * - codeBlock：`fenceChar`/`fenceLength` 不在 schema → editor JSON 里消失；
 * - horizontalRule：`markup` 不在 schema → 消失；
 * - orderedList：`delimiter` 不在 schema、`type` 被补为 null → parse 侧没有、
 *   editor 侧有 `type`（恰好互补）；
 * - tableCell/tableHeader：TableKit 补 `colspan/rowspan/colwidth`；
 * - link mark：StarterKit 补 `target`/`rel`/`class`（`target:"_blank"`、`rel:"noopener …"`、
 *   `class:null`），parse 侧只有 `href`/`title`。
 *
 * hashNode 必须把这些从两侧 JSON 里都剥掉，否则「编辑第一段时后文的 `~~~py` 代码块、
 * `***` 分隔线、`1)` 有序列表、GFM 表格被当成脏块重写」——盲审 P1-2/P1-3。
 *
 * 注意：`codeBlock` 的 `fenceChar/fenceLength`、`horizontalRule` 的 `markup`、
 * `orderedList` 的 `delimiter` 是「未改块直出 raw」的保真来源；一旦块被编辑，
 * serialize 就用规范形式（``` / --- / `1.`）重写——这是无损优先策略的固有取舍，
 * 靠未改块走 raw 保住原文，而不是靠编辑器 schema 保住 attr。
 *
 * `tableHeader.align`/`tableCell.align` 不在 TableKit schema（实测保留 `{ align }`，
 * 因为扩展 text-align 规则会产出 align），但 `align` 是结构性字段（serialize 生成
 * 对齐分隔行要用），且两侧都有，保留进哈希。
 */
const VOLATILE_ATTRS: Record<string, ReadonlySet<string>> = {
  codeBlock: new Set(["fenceChar", "fenceLength"]),
  horizontalRule: new Set(["markup"]),
  orderedList: new Set(["delimiter", "type"]),
  bulletList: new Set(["type"]),
  tableCell: new Set(["colspan", "rowspan", "colwidth"]),
  tableHeader: new Set(["colspan", "rowspan", "colwidth"]),
  listItem: new Set(["type"]),
  taskList: new Set(["type"]),
};

const VOLATILE_MARK_ATTRS: Record<string, ReadonlySet<string>> = {
  link: new Set(["target", "rel", "class"]),
};

/** 规范化一份节点 JSON（只读，不改原对象）：剥掉 schema 会丢/补的 attr，并排序 marks。 */
function normalizeForHash(value: unknown, nodeType?: string): unknown {
  if (Array.isArray(value)) return value.map((v) => normalizeForHash(v));
  if (value === null || typeof value !== "object") return value;
  const obj = value as Record<string, unknown>;
  const type = typeof obj.type === "string" ? obj.type : nodeType;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    const v = obj[key];
    if (v === undefined) continue;
    if (key === "attrs" && v && typeof v === "object" && !Array.isArray(v)) {
      const drop = type ? VOLATILE_ATTRS[type] : undefined;
      const attrs = v as Record<string, unknown>;
      const kept: Record<string, unknown> = {};
      for (const ak of Object.keys(attrs)) {
        if (drop?.has(ak)) continue;
        const av = attrs[ak];
        // align: null 是 parse 侧的「无对齐」写法；editor 侧 align 为 undefined 时
        // stableStringify 会忽略该 key——统一把 null align 剥掉对齐两侧。
        if (ak === "align" && av === null) continue;
        kept[ak] = av;
      }
      if (Object.keys(kept).length > 0) out.attrs = kept;
      continue;
    }
    if (key === "marks" && Array.isArray(v)) {
      const marks = v
        .map((m) => {
          if (m && typeof m === "object") {
            const mo = m as Record<string, unknown>;
            const mt = typeof mo.type === "string" ? mo.type : "";
            const drop = VOLATILE_MARK_ATTRS[mt];
            const clean: Record<string, unknown> = { ...(mo as object) };
            if (drop && clean.attrs && typeof clean.attrs === "object") {
              const a = { ...(clean.attrs as Record<string, unknown>) };
              for (const dk of drop) delete a[dk];
              if (Object.keys(a).length > 0) clean.attrs = a;
              else delete clean.attrs;
            }
            return clean;
          }
          return m;
        })
        .sort((a, b) =>
          String((a as { type?: unknown }).type ?? "").localeCompare(
            String((b as { type?: unknown }).type ?? ""),
          ),
        );
      out.marks = marks.map((m) => normalizeForHash(m));
      continue;
    }
    out[key] = normalizeForHash(v, key === "content" ? undefined : type);
  }
  return out;
}

/**
 * 节点哈希：只哈希 schema 留得住的结构（type/attrs/content/marks/text 的规范化视图）。
 *
 * parse 侧 JSON（BlockMeta.hash 来源）与 editor JSON（serialize 时拿到的节点）
 * 经过同一规范化后结构相等 ⇔ 串相等；schema 会吞/补的 attr 已剥掉（见上表），
 * 但真正的编辑（改文本/mark/checked/节点增删）必然改变规范化串 → dirty 判定可靠。
 */
export function hashNode(node: unknown): string {
  return fnv1aHash(stableStringify(normalizeForHash(node)));
}

/* ------------------------------------------------------------------ */
/* 偏移映射（归一化文本口径）                                           */
/* ------------------------------------------------------------------ */

export interface MarkdownPosition {
  blockIndex: number;
  /** 块内 UTF-16 偏移（相对 BlockMeta.start）。 */
  offsetInBlock: number;
}

/**
 * Markdown 偏移 → (块索引, 块内偏移)。
 * - 偏移落在块间空行上时，归到下一块的块首（offsetInBlock=0），
 *   保证光标跳转不落进「无节点」的空行区；
 * - 偏移 ≥ 全文长时归到最后一块末尾；
 * - 文档无任何块（空文档）时返回 blockIndex=-1。
 *
 * 盲审 P0-5 修复：`end === block.end` 一律归属「当前块末尾（offsetInBlock = end-start）」，
 * 绝不能只对最后一块成立、对其余块落到下一块 `offset=0`——查找替换时「非末块块尾命中」
 * 会被映射到下一块块首，导致跨块合并（替换块尾词时把下一块首字吃掉/拼错）。
 * 替换语义下「块尾位置」指该块最后一个字符之后、换行符之前。
 */
export function markdownOffsetToBlock(
  offset: number,
  blocks: readonly BlockMeta[],
  normalizedLength: number,
): MarkdownPosition {
  if (blocks.length === 0) return { blockIndex: -1, offsetInBlock: 0 };
  const clamped = Math.max(0, Math.min(offset, normalizedLength));
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (clamped < b.start) {
      // 落在上一块与本块之间的空行上（clamped >= prev.end 且 < b.start）→ 归本块块首
      return { blockIndex: i, offsetInBlock: 0 };
    }
    if (clamped >= b.start && clamped < b.end) {
      return { blockIndex: i, offsetInBlock: clamped - b.start };
    }
    if (clamped === b.end) {
      // P0-5：块尾归当前块（最后一块与非最后一块一致），offsetInBlock 取块长。
      return { blockIndex: i, offsetInBlock: b.end - b.start };
    }
  }
  const last = blocks[blocks.length - 1];
  if (clamped >= last.end)
    return { blockIndex: blocks.length - 1, offsetInBlock: last.end - last.start };
  return { blockIndex: 0, offsetInBlock: 0 };
}

/** (块索引, 块内偏移) → Markdown 偏移。越界自动钳制。 */
export function blockToMarkdownOffset(
  blockIndex: number,
  offsetInBlock: number,
  blocks: readonly BlockMeta[],
  normalizedLength: number,
): number {
  if (blocks.length === 0) return 0;
  const idx = Math.max(0, Math.min(blockIndex, blocks.length - 1));
  const b = blocks[idx];
  const inner = Math.max(0, Math.min(offsetInBlock, b.end - b.start));
  return Math.min(b.start + inner, normalizedLength);
}

/** 块在归一化文本中的原文（raw 的归一化版本）。 */
export function normalizedRawOf(block: BlockMeta, normalized: string): string {
  return normalized.slice(block.start, block.end);
}

/** 校验：blocks 是否严格覆盖 normalized 的非空行区（测试与自检用）。 */
export function verifyBlockCoverage(blocks: readonly BlockMeta[], normalized: string): boolean {
  if (blocks.length === 0) return normalized.trim() === "";
  let prevEnd = -1;
  for (const b of blocks) {
    if (b.start < prevEnd) return false;
    if (b.end < b.start || b.end > normalized.length) return false;
    prevEnd = b.end;
  }
  return true;
}

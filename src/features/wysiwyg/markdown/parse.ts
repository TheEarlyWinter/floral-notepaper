/**
 * Markdown → ProseMirror JSON 解析器（基于 markdown-it@15.3.0）。
 *
 * 策略（见 opus_wysiwyg_plan.md §2.4 / §3 与 astra_risk_checklist.md §1）：
 * 1. 先在行级做「原文切块」：frontmatter、围栏、HTML 块、引用式链接定义、
 *    脚注定义、GFM 表格、以及被 markdown-it 吞噬的定义行，都必须先被切出来，
 *    否则 token 流里根本没有它们（探针实测：`[id]: url` 与 `[^1]: ...` 会被吞掉）。
 * 2. 每块内部再用 markdown-it 求结构，token.map 只用于块内定位，不用于全局切块。
 * 3. 未能结构化的块一律包成 sourceBlock{raw}（不报错、不丢字符）。
 * 4. taskItem 的 marker/缩进/勾选原大小写全部保留；围栏内与 HTML 内的 `[ ]`
 *    永远不会被误判为 taskItem（围栏是独立块、HTML 是 sourceBlock）。
 */

import MarkdownIt from "markdown-it";
import type { Token } from "markdown-it";

import type {
  BlockMeta,
  CalloutAttrs,
  ImageAttrs,
  MathBlockAttrs,
  MathInlineAttrs,
  OrderedListAttrs,
  ParsedMarkdownDoc,
  ProseMirrorDocJson,
  ProseMirrorNodeJson,
  SourceBlockAttrs,
  TableAlign,
  TaskItemAttrs,
  WikiLinkAttrs,
  WysiwygNodeType,
} from "../types";
import {
  detectLineEnding,
  hasTrailingNewline,
  hashNode,
  splitLines,
  type LineRecord,
} from "./blockMeta";

/* ------------------------------------------------------------------ */
/* markdown-it 单例                                                    */
/* ------------------------------------------------------------------ */

const md = new MarkdownIt({
  html: true,
  linkify: false,
  typographer: false,
  breaks: false,
});

/* ------------------------------------------------------------------ */
/* floral_math 边界保护：有效代码跨度 / WikiLink 跨度 / 转义奇偶性       */
/* ------------------------------------------------------------------ */

interface InlineSpanRange {
  start: number;
  end: number;
}

function countPrecedingBackslashes(src: string, pos: number): number {
  let count = 0;
  for (let i = pos - 1; i >= 0 && src[i] === "\\"; i--) count++;
  return count;
}

function isEscapedAt(src: string, pos: number): boolean {
  return countPrecedingBackslashes(src, pos) % 2 === 1;
}

/**
 * 识别有效反引号代码跨度（CommonMark 等长反引号运行配对；被奇数个反斜杠转义的
 * 反引号不算分隔符）。无闭合运行的反引号串只是普通文本，不产生跨度。
 */
function findBacktickCodeSpans(src: string, start: number, end: number): InlineSpanRange[] {
  const spans: InlineSpanRange[] = [];
  let i = start;
  while (i < end) {
    if (src[i] !== "`" || isEscapedAt(src, i)) {
      i++;
      continue;
    }
    let runEnd = i;
    while (runEnd < end && src[runEnd] === "`") runEnd++;
    const runLength = runEnd - i;

    let j = runEnd;
    let closeStart = -1;
    let closeEnd = -1;
    while (j < end) {
      if (src[j] === "`") {
        let k = j;
        while (k < end && src[k] === "`") k++;
        if (k - j === runLength) {
          closeStart = j;
          closeEnd = k;
          break;
        }
        j = k;
      } else {
        j++;
      }
    }

    if (closeStart === -1) {
      i = runEnd;
      continue;
    }
    spans.push({ start: i, end: closeEnd });
    i = closeEnd;
  }
  return spans;
}

/**
 * 识别 `[[...]]` WikiLink 跨度；落在反引号代码跨度内（或与之重叠）的 `[[...]]` 不算。
 * 双指针 O(M+K)：wiki 候选与 codeSpans 都按起点升序，候选右移时同步推进
 * code 指针到首个 `end > spanStart` 的跨度（其后跨度起点更大，不可能重叠）。
 */
function findWikiLinkSpans(
  src: string,
  start: number,
  end: number,
  codeSpans: InlineSpanRange[],
): InlineSpanRange[] {
  const spans: InlineSpanRange[] = [];
  const wikiRe = /\[\[([^\]|\n]+?)(?:\|([^\]\n]*?))?\]\]/g;
  wikiRe.lastIndex = start;
  let codeIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = wikiRe.exec(src)) !== null) {
    const spanStart = m.index;
    const spanEnd = spanStart + m[0].length;
    if (spanStart >= end) break;
    while (codeIndex < codeSpans.length && codeSpans[codeIndex].end <= spanStart) codeIndex++;
    const overlapsCode = codeIndex < codeSpans.length && codeSpans[codeIndex].start < spanEnd;
    if (spanEnd <= end && !overlapsCode) {
      spans.push({ start: spanStart, end: spanEnd });
    }
    if (m[0].length === 0) wikiRe.lastIndex++;
  }
  return spans;
}

/**
 * 有序区间二分查找（spans 须按起点升序且互不重叠，codeSpans/wikiSpans 均满足）。
 * `spanOverlapsAny`：找首个 `end > start` 的跨度再判其起点是否 < end，O(log K)。
 */
function spanOverlapsAny(start: number, end: number, spans: InlineSpanRange[]): boolean {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].end <= start) lo = mid + 1;
    else hi = mid;
  }
  return lo < spans.length && spans[lo].start < end;
}

/** `isInsideAnySpan`：找最后一个 `start <= pos` 的跨度再判 pos 是否 < 其 end，O(log K)。 */
function isInsideAnySpan(pos: number, spans: InlineSpanRange[]): boolean {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].start <= pos) lo = mid + 1;
    else hi = mid;
  }
  const index = lo - 1;
  return index >= 0 && pos < spans[index].end;
}

interface CachedInlineSpans {
  src: string;
  posMax: number;
  codeSpans: InlineSpanRange[];
  wikiSpans: InlineSpanRange[];
}

/**
 * 每段 inline 只扫描一次 code/wiki 跨度并按 state 缓存（WeakMap 键隔离、
 * 随 state 回收；另以 src+posMax 复核防同一 state 对象被复用）。
 * 旧实现在每个 `$` 位置都全段重扫，含大量 `$`/`[[` 的段落退化为 O(N^2)。
 */
const inlineSpansCache = new WeakMap<object, CachedInlineSpans>();

function getInlineSpans(state: { src: string; posMax: number }): CachedInlineSpans {
  const cached = inlineSpansCache.get(state);
  if (cached && cached.src === state.src && cached.posMax === state.posMax) return cached;
  const codeSpans = findBacktickCodeSpans(state.src, 0, state.posMax);
  const wikiSpans = findWikiLinkSpans(state.src, 0, state.posMax, codeSpans);
  const entry: CachedInlineSpans = { src: state.src, posMax: state.posMax, codeSpans, wikiSpans };
  inlineSpansCache.set(state, entry);
  return entry;
}

/**
 * 手写查找真闭合 `$$`：候选前的连续反斜杠为奇数个视为被转义（跳过），偶数个是真闭合。
 * 例：`$$a\$$$` 的闭合在最后一个 `$$`（首个候选的第一个 `$` 被 `\` 转义）；
 * `$$a\\$$` 的 `$$` 前是两个反斜杠，仍是合法闭合。
 */
function findDisplayMathClose(src: string, from: number, end: number): number {
  let idx = src.indexOf("$$", from);
  while (idx !== -1 && idx + 2 <= end) {
    if (!isEscapedAt(src, idx)) return idx;
    idx = src.indexOf("$$", idx + 1);
  }
  return -1;
}

// 在 markdown-it 的 escape 规则之前捕获行内 `$...$` 与段内 `$$...$$`，
// 避免 LaTeX 里的 `\\`（矩阵/多行换行）、`\_`、`\{`、`\*` 被 CommonMark 转义规则吃掉反斜杠。
md.inline.ruler.before("escape", "floral_math", (state, silent) => {
  const pos = state.pos;
  const max = state.posMax;
  const src = state.src;
  if (src.charCodeAt(pos) !== 0x24 /* '$' */) return false;

  // 边界保护：当前 `$` 若落在有效 WikiLink 跨度或反引号代码跨度内部，直接拒绝，
  // 避免 `[[a|$x$]]` 被先切碎、代码段内的 `$` 被误判为公式定界符。
  // 跨度按 state 缓存、每段只扫一次（见 getInlineSpans），不再每个 `$` 全段重扫。
  const { codeSpans, wikiSpans } = getInlineSpans(state);
  if (isInsideAnySpan(pos, wikiSpans) || isInsideAnySpan(pos, codeSpans)) return false;

  // 优先匹配段内 `$$...$$`（可跨软换行）
  if (pos + 1 < max && src.charCodeAt(pos + 1) === 0x24) {
    const close = findDisplayMathClose(src, pos + 2, max);
    if (close !== -1 && close + 2 <= max && close > pos + 2) {
      // 候选区间跨越/切入代码或 WikiLink 跨度（闭合符在跨度内亦然）→ 整体拒绝。
      if (
        spanOverlapsAny(pos, close + 2, codeSpans) ||
        spanOverlapsAny(pos, close + 2, wikiSpans)
      ) {
        return false;
      }
      const latex = src.slice(pos + 2, close);
      if (latex.trim() !== "") {
        if (!silent) {
          const token = state.push("floral_math_inline", "", 0);
          token.content = latex;
          token.meta = { display: true, raw: src.slice(pos, close + 2) };
        }
        state.pos = close + 2;
        return true;
      }
    }
    return false;
  }

  // 行内单 `$...$`（与 scanMath / remark-math 同口径，含货币 `$5 和 $10` 防护）
  const after = pos + 1 < max ? src[pos + 1] : undefined;
  if (after === undefined || after === "$" || after === " " || after === "\t" || after === "\n") {
    return false;
  }

  let j = pos + 1;
  let found = -1;
  while (j < max) {
    const c = src[j];
    if (c === "\\") {
      // 反斜杠紧接换行：绝不跳过换行，否则单美元公式会错误跨行（`$a\<LF>b$`）。
      if (src[j + 1] === "\n") break;
      j += 2;
      continue;
    }
    if (c === "\n") break;
    if (c === "$") {
      found = j;
      break;
    }
    j++;
  }
  if (found === -1) return false;

  // 候选区间跨越/切入代码或 WikiLink 跨度（如 `$5 and \`$a$\`` 的闭合落在代码段内）→ 整体拒绝。
  if (spanOverlapsAny(pos, found + 1, codeSpans) || spanOverlapsAny(pos, found + 1, wikiSpans)) {
    return false;
  }

  const before = src[found - 1];
  const afterClose = found + 1 < max ? src[found + 1] : undefined;
  const inner = src.slice(pos + 1, found);
  const followedByDigit = afterClose !== undefined && /[0-9]/.test(afterClose);
  const innerHasSpaceAndDigit = /^\d/.test(inner) && /\s/.test(inner);
  if (
    before === " " ||
    before === "\t" ||
    (followedByDigit && innerHasSpaceAndDigit) ||
    inner.trim() === ""
  ) {
    return false;
  }

  if (!silent) {
    const token = state.push("floral_math_inline", "", 0);
    token.content = inner;
    token.meta = { display: false, raw: src.slice(pos, found + 1) };
  }
  state.pos = found + 1;
  return true;
});

/* ------------------------------------------------------------------ */
/* 行级原文切块                                                        */
/* ------------------------------------------------------------------ */

interface RawSegment {
  /** 起始逻辑行。 */
  startLine: number;
  /** 结束逻辑行（不含）。 */
  endLine: number;
  /** 原始行文本数组（已去 \r）。 */
  lines: string[];
  /** 切块成因。 */
  kind: "frontmatter" | "fence" | "html" | "refdef" | "footdef" | "table" | "normal";
}

const FENCE_RE = /^(\s{0,3})(`{3,}|~{3,})/;
const TABLE_SEP_RE = /^\s*\|?[\s:|-]+\|[\s:|-]*$/;
const REFDEF_RE = /^\s{0,3}\[[^\]]+\]:\s*\S/;
const FOOTDEF_RE = /^\s{0,3}\[\^[^\]]+\]:\s/;
/**
 * HTML 块起始：
 * - 普通块标签 `<div>`/`</div>`（原有）；
 * - `<!` 开头：注释 `<!-- ... -->`、DOCTYPE `<!DOCTYPE ...>`、CDATA `<![CDATA[` …；
 * - `<?` 开头：处理指令 `<?xml ...?>` 等。
 * 盲审 P1-5：`<!-- ... -->`、`<!DOCTYPE`、`<?` 这类标记以前在「普通段中段」会
 * 被当成段落里的 html_inline 丢掉或被 markdown-it 吞成 html_block 后整段消失；
 * 纳入切块后一律走 sourceBlock{raw} 兜底，零丢行。
 */
const HTML_BLOCK_START_RE =
  /^\s{0,3}(?:<\/?[A-Za-z][\w-]*(\s[^>]*)?\/?>|<!--|<\?|<![A-Z]|\[CDATA\[)/;

/** 从 lines 切出顶层段：空行分隔 + 特殊块感知（围栏/frontmatter/定义/HTML/表格不被空行误切）。 */
function segmentLines(lines: LineRecord[]): RawSegment[] {
  const texts = lines.map((l) => l.text);
  const segments: RawSegment[] = [];
  const n = texts.length;
  let i = 0;

  // YAML frontmatter：仅文档首行 --- 且存在闭合 ---/... 时整段切出。
  if (n > 0 && texts[0].trim() === "---") {
    let close = -1;
    for (let j = 1; j < n; j++) {
      const t = texts[j].trim();
      if (t === "---" || t === "...") {
        close = j;
        break;
      }
    }
    if (close > 0) {
      segments.push({
        startLine: 0,
        endLine: close + 1,
        lines: texts.slice(0, close + 1),
        kind: "frontmatter",
      });
      i = close + 1;
    }
  }

  while (i < n) {
    const line = texts[i];
    if (line.trim() === "") {
      i++;
      continue;
    }
    const start = i;

    // 围栏代码块：从开头吃到闭合围栏（含），块内空行不切。
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const fenceChar = fenceMatch[2][0];
      const fenceLen = fenceMatch[2].length;
      i++;
      while (i < n) {
        const cur = texts[i];
        i++;
        const m = FENCE_RE.exec(cur);
        if (
          m &&
          m[2][0] === fenceChar &&
          m[2].length >= fenceLen &&
          cur.slice(m[0].length).trim() === ""
        ) {
          break;
        }
      }
      segments.push({ startLine: start, endLine: i, lines: texts.slice(start, i), kind: "fence" });
      continue;
    }

    // 引用式链接定义（可含续行标题行）与脚注定义（可含缩进续行）。
    if (REFDEF_RE.test(line) && !FOOTDEF_RE.test(line)) {
      i++;
      // 定义后可能跟一行标题（"title"）；保守起见只吞紧邻的标题行。
      if (i < n && /^\s*("[^"]*"|'[^']*'|\([^)]*\))\s*$/.test(texts[i])) i++;
      segments.push({ startLine: start, endLine: i, lines: texts.slice(start, i), kind: "refdef" });
      continue;
    }
    if (FOOTDEF_RE.test(line)) {
      i++;
      while (i < n && (/^\s{2,}\S/.test(texts[i]) || texts[i].trim() === "")) {
        // 空行后若下一行不缩进则停（空行本身也纳入直至遇到非缩进行为止的保守处理：
        // 这里把空行算作定义的一部分，直到出现非空非缩进行为止）
        if (texts[i].trim() !== "") {
          i++;
        } else {
          // 预看：空行之后若是缩进行才继续吞
          let k = i + 1;
          while (k < n && texts[k].trim() === "") k++;
          if (k < n && /^\s{2,}\S/.test(texts[k])) {
            i++;
          } else {
            break;
          }
        }
      }
      segments.push({
        startLine: start,
        endLine: i,
        lines: texts.slice(start, i),
        kind: "footdef",
      });
      continue;
    }

    // HTML 块：块级标签开头到空行为止（与 CommonMark type 6/7 近似）。
    if (HTML_BLOCK_START_RE.test(line)) {
      i++;
      while (i < n && texts[i].trim() !== "") i++;
      segments.push({ startLine: start, endLine: i, lines: texts.slice(start, i), kind: "html" });
      continue;
    }

    // GFM 表格：表头行 + 对齐分隔行 + 数据行（直到空行）。
    if (i + 1 < n && line.includes("|") && TABLE_SEP_RE.test(texts[i + 1])) {
      i += 2;
      while (i < n && texts[i].trim() !== "" && texts[i].includes("|")) i++;
      segments.push({ startLine: start, endLine: i, lines: texts.slice(start, i), kind: "table" });
      continue;
    }

    // 普通段：连续非空行。注意 setext 标题第二行是 ===/---，仍算同一段；
    // markdown-it 会在段内把它解析成 heading，所以不能按空行误切开。
    i++;
    while (i < n && texts[i].trim() !== "") {
      i++;
    }
    segments.push({ startLine: start, endLine: i, lines: texts.slice(start, i), kind: "normal" });
  }
  return segments;
}

/* ------------------------------------------------------------------ */
/* 行内解析：双链 / 公式 / 图片 / 链接 / marks                         */
/* ------------------------------------------------------------------ */

const WIKI_RE = /\[\[([^\]|\n]+?)(?:\|([^\]\n]*?))?\]\]/g;

/**
 * remark-math 边界（与设计文档 §3.2 对齐）：
 * - `$$...$$`（可跨行）优先于单 `$`；
 * - 单 `$` 紧贴：开 `$` 后必须不是空白，闭 `$` 前必须不是空白，且不能是价格场景的第二个 `$` 前有空格；
 * - `\$` 转义不参与；货币 `$5 和 $10` 不成公式（第二个 $ 前为空格、不满足「闭 $ 前非空白且后紧贴非数字/标点」的组合判定走不通）；
 * - 代码span 内的 $ 不处理（由 markdown-it 的 code_inline token 隔离，行内扫描只处理 text token）。
 */
interface MathSpan {
  start: number;
  end: number;
  latex: string;
  display: boolean;
  raw: string;
}

function scanMath(text: string): MathSpan[] {
  const spans: MathSpan[] = [];
  // 与 floral_math 同口径：文本内的代码跨度/WikiLink 跨度是公式禁区，双保险防切碎。
  const codeSpans = findBacktickCodeSpans(text, 0, text.length);
  const wikiSpans = findWikiLinkSpans(text, 0, text.length, codeSpans);
  let i = 0;
  while (i < text.length) {
    if (isInsideAnySpan(i, wikiSpans) || isInsideAnySpan(i, codeSpans)) {
      i++;
      continue;
    }
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch !== "$") {
      i++;
      continue;
    }
    // 块级 $$：同行或跨行，先找闭合 $$（手写扫描前导反斜杠奇偶性，奇数个不算闭合）。
    if (text[i + 1] === "$") {
      const close = findDisplayMathClose(text, i + 2, text.length);
      if (
        close !== -1 &&
        !spanOverlapsAny(i, close + 2, codeSpans) &&
        !spanOverlapsAny(i, close + 2, wikiSpans)
      ) {
        const latex = text.slice(i + 2, close);
        spans.push({
          start: i,
          end: close + 2,
          latex,
          display: true,
          raw: text.slice(i, close + 2),
        });
        i = close + 2;
        continue;
      }
    }
    // 行内单 $：开定界后紧跟非空白、非 $、非换行
    const after = text[i + 1];
    if (after !== undefined && after !== "$" && after !== " " && after !== "\t" && after !== "\n") {
      // 找闭合单 $：中间不能含未转义 $、不能跨行（行内公式不跨段；同段软换行内允许但 remark-math 行内不跨行）
      let j = i + 1;
      let found = -1;
      while (j < text.length) {
        const c = text[j];
        if (c === "\\") {
          // 反斜杠紧接换行时绝不跳过换行，单美元公式不跨行。
          if (text[j + 1] === "\n") break;
          j += 2;
          continue;
        }
        if (c === "\n") break;
        if (c === "$") {
          found = j;
          break;
        }
        j++;
      }
      if (found !== -1) {
        const before = text[found - 1];
        const afterClose = text[found + 1];
        const inner = text.slice(i + 1, found);
        // 闭 $ 前非空白；且开 $ 之后、闭 $ 之前的 inner 不能以空白开头（已由 after 保证）
        // 货币防护：若 inner 含「数字」且开 $ 前为行首/空白、闭 $ 后为数字开头且中间含空格的 $10 场景，
        // remark-math 的实际规则是：$ 后紧贴、$ 前紧贴即可成公式，但「$5 和 $10」中第一个 $ 到第二个 $ 之间
        // 包含空格且第二个 $ 后跟数字——经典做法是要求闭合 $ 后不能紧跟数字（防止把价格配成公式）。
        const followedByDigit = afterClose !== undefined && /[0-9]/.test(afterClose);
        const innerHasSpaceAndDigit = /^\d/.test(inner) && /\s/.test(inner);
        if (
          before !== " " &&
          before !== "\t" &&
          !(followedByDigit && innerHasSpaceAndDigit) &&
          inner.trim() !== "" &&
          !spanOverlapsAny(i, found + 1, codeSpans) &&
          !spanOverlapsAny(i, found + 1, wikiSpans)
        ) {
          spans.push({
            start: i,
            end: found + 1,
            latex: inner,
            display: false,
            raw: text.slice(i, found + 1),
          });
          i = found + 1;
          continue;
        }
      }
    }
    i++;
  }
  return spans;
}

/**
 * 把一段纯文本拆成 text/wikiLink/mathInline 节点列。
 *
 * `scanMathInText` 默认关闭：`inlineChildrenToNodes` 处理的 text token 来自
 * markdown-it，其内容已被反转义（如 `\$x\$` 变成字面 `$x$`），真公式已由
 * `floral_math` 规则提前拆成 floral_math_inline token；若在此对已反转义文本
 * 二次跑 scanMath，`\$x\$` 会被误判为公式。仅当调用方传入的文本不是
 * markdown-it 产出（无 floral_math 预处理）时才应开启。
 */
function splitInlineText(
  text: string,
  options: { scanMathInText?: boolean } = {},
): ProseMirrorNodeJson[] {
  if (text === "") return [];
  // 先找双链与公式的区间，合并排序后一次切分（互不重叠时优先靠前者；重叠时先到者胜）。
  interface Span {
    start: number;
    end: number;
    node: ProseMirrorNodeJson;
  }
  const spans: Span[] = [];

  WIKI_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = WIKI_RE.exec(text)) !== null) {
    const target = m[1];
    const label = m[2] ?? m[1];
    const attrs: WikiLinkAttrs = { target, label, raw: m[0] };
    spans.push({
      start: m.index,
      end: m.index + m[0].length,
      node: { type: "wikiLink", attrs: attrs as unknown as Record<string, unknown> },
    });
    if (m[0].length === 0) WIKI_RE.lastIndex++;
  }

  for (const s of options.scanMathInText ? scanMath(text) : []) {
    if (s.display) {
      const attrs: MathBlockAttrs = { latex: s.latex, raw: s.raw };
      spans.push({
        start: s.start,
        end: s.end,
        node: {
          type: "mathInline",
          attrs: { ...attrs, display: true } as unknown as Record<string, unknown>,
        },
      });
    } else {
      const attrs: MathInlineAttrs = { latex: s.latex, raw: s.raw, display: false };
      spans.push({
        start: s.start,
        end: s.end,
        node: { type: "mathInline", attrs: attrs as unknown as Record<string, unknown> },
      });
    }
  }

  spans.sort((a, b) => a.start - b.start);
  const chosen: Span[] = [];
  for (const s of spans) {
    // spans 已按 start 升序、chosen 互不重叠：新 span 只可能与尾部重叠，
    // O(1) 尾部比较即可（旧 some() 全表扫描在密集 [[w]] 下退化为 O(N^2)）。
    const last = chosen[chosen.length - 1];
    if (!last || s.start >= last.end) chosen.push(s);
  }

  const nodes: ProseMirrorNodeJson[] = [];
  let cursor = 0;
  for (const s of chosen) {
    if (s.start > cursor) nodes.push({ type: "text", text: text.slice(cursor, s.start) });
    nodes.push(s.node);
    cursor = s.end;
  }
  if (cursor < text.length) nodes.push({ type: "text", text: text.slice(cursor) });
  if (nodes.length === 0 && text !== "") nodes.push({ type: "text", text });
  return nodes;
}

/** markdown-it inline token 的子 token → ProseMirror 行内节点列（含 marks 栈）。 */
function inlineChildrenToNodes(children: Token[] | null): ProseMirrorNodeJson[] {
  if (!children || children.length === 0) return [];
  const out: ProseMirrorNodeJson[] = [];
  const markStack: Array<{ type: string; attrs?: Record<string, unknown> }> = [];

  const withMarks = (node: ProseMirrorNodeJson): ProseMirrorNodeJson => {
    if (markStack.length === 0) return node;
    // code mark 与其它 mark 不共存（CommonMark 语义）；若在 code 内则只保留 code。
    const hasCode = markStack.some((mk) => mk.type === "code");
    const marks = hasCode ? markStack.filter((mk) => mk.type === "code") : [...markStack];
    return { ...node, marks: marks.map((mk) => ({ ...mk })) };
  };

  for (const tok of children) {
    switch (tok.type) {
      case "floral_math_inline": {
        const meta = (tok.meta ?? {}) as { display?: boolean; raw?: string };
        const display = Boolean(meta.display);
        const raw = meta.raw ?? (display ? `$$${tok.content}$$` : `$${tok.content}$`);
        const attrs = display
          ? ({ latex: tok.content, raw, display: true } as unknown as Record<string, unknown>)
          : ({
              latex: tok.content,
              raw,
              display: false,
            } satisfies MathInlineAttrs as unknown as Record<string, unknown>);
        out.push({
          type: "mathInline",
          attrs,
        });
        break;
      }
      case "text": {
        for (const n of splitInlineText(tok.content)) {
          out.push(n.type === "text" ? withMarks(n) : n);
        }
        break;
      }
      case "softbreak": {
        out.push({ type: "text", text: "\n" });
        break;
      }
      case "hardbreak": {
        out.push({ type: "hardBreak" });
        break;
      }
      case "code_inline": {
        out.push(withMarks({ type: "text", text: tok.content }));
        // code_inline 本身需带 code mark：marks 已经通过 withMarks 加了吗？
        // 上一行 withMarks 只加当前栈（此时栈里还没有 code）；下面修正：
        const last = out[out.length - 1];
        if (last) {
          const existing = (last.marks ?? []).filter((mk) => mk.type !== "code");
          last.marks = [...existing, { type: "code" }];
        }
        break;
      }
      case "strong_open":
        markStack.push({ type: "bold" });
        break;
      case "strong_close":
        popMark(markStack, "bold");
        break;
      case "em_open":
        markStack.push({ type: "italic" });
        break;
      case "em_close":
        popMark(markStack, "italic");
        break;
      case "s_open":
        markStack.push({ type: "strike" });
        break;
      case "s_close":
        popMark(markStack, "strike");
        break;
      case "link_open": {
        const href = getAttr(tok, "href") ?? "";
        const title = getAttr(tok, "title") ?? null;
        markStack.push({ type: "link", attrs: { href, title } });
        break;
      }
      case "link_close":
        popMark(markStack, "link");
        break;
      case "image": {
        const src = getAttr(tok, "src") ?? "";
        const title = getAttr(tok, "title") ?? null;
        const altText = (tok.children ?? []).map((c) => c.content ?? "").join("");
        const attrs: ImageAttrs = {
          src,
          alt: altText,
          title,
          raw: rebuildImageRaw(altText, src, title),
        };
        // 独立图片（段落只有一个子节点）保持 inline 语义；image 是原子行内节点。
        out.push({ type: "image", attrs: attrs as unknown as Record<string, unknown> });
        break;
      }
      case "html_inline": {
        // 行内 HTML 原样进文本（不回写坏原文的前提下未改块走 raw；结构化重写时原样透传）
        out.push(withMarks({ type: "text", text: tok.content }));
        break;
      }
      default:
        break;
    }
  }
  return out;
}

function popMark(
  stack: Array<{ type: string; attrs?: Record<string, unknown> }>,
  type: string,
): void {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].type === type) {
      stack.splice(i, 1);
      return;
    }
  }
}

function getAttr(tok: Token, name: string): string | null {
  if (!tok.attrs) return null;
  for (const [k, v] of tok.attrs) {
    if (k === name) return String(v);
  }
  return null;
}

/**
 * 图片 raw 重建：优先保证语义正确（src/alt/title）；未改块会直接用块 raw，
 * 所以这里只需在图片被改后能产出标准形式。含空格的 src 用 <...> 包裹。
 */
function rebuildImageRaw(alt: string, src: string, title: string | null): string {
  const safeSrc = /[\s()]/.test(src) ? `<${src}>` : src;
  const titlePart = title ? ` "${title.replace(/"/g, '\\"')}"` : "";
  return `![${alt}](${safeSrc}${titlePart})`;
}

/* ------------------------------------------------------------------ */
/* 块级 token → ProseMirror 节点                                       */
/* ------------------------------------------------------------------ */

/** 把一段 markdown-it token 流（块内部）翻译成一个 ProseMirror 顶层节点 JSON。 */
function tokensToBlockNode(tokens: Token[], rawLines: string[]): ProseMirrorNodeJson | null {
  if (tokens.length === 0) return null;
  const first = tokens[0];

  // 围栏 / 缩进代码
  if (first.type === "fence") {
    const language = (first.info ?? "").trim().split(/\s+/)[0] ?? "";
    const markup = first.markup || "```";
    const fenceChar = markup[0] ?? "`";
    let fenceLen = markup.length;
    // 从 rawLines 第一行重数围栏长度
    const m = FENCE_RE.exec(rawLines[0] ?? "");
    if (m) fenceLen = m[2].length;
    return {
      type: "codeBlock",
      attrs: { language, fenceChar, fenceLength: fenceLen },
      content: first.content ? [{ type: "text", text: first.content.replace(/\n$/, "") }] : [],
    };
  }
  if (first.type === "code_block") {
    return {
      type: "codeBlock",
      attrs: { language: "", fenceChar: "`", fenceLength: 3 },
      content: first.content ? [{ type: "text", text: first.content.replace(/\n$/, "") }] : [],
    };
  }

  // 水平线
  if (first.type === "hr") {
    return { type: "horizontalRule", attrs: { markup: first.markup || "---" } };
  }

  // 标题
  if (first.type === "heading_open") {
    const level = parseInt(first.tag.slice(1), 10) || 1;
    const inline = tokens.find((t) => t.type === "inline");
    return {
      type: "heading",
      attrs: { level },
      content: inline ? inlineChildrenToNodes(inline.children) : [],
    };
  }

  // 引用块 / Callout
  if (first.type === "blockquote_open") {
    return buildBlockquoteOrCallout(tokens, rawLines);
  }

  // 列表（普通 / 有序 / 任务）
  if (first.type === "bullet_list_open" || first.type === "ordered_list_open") {
    return buildList(tokens, rawLines);
  }

  // 表格（markdown-it 已解析的情形；GFM 表头我们已在切块层拦截，这里是兜底）
  if (first.type === "table_open") {
    return buildTableFromTokens(tokens);
  }

  // 段落（可能是纯 $$...$$ 块级公式）
  if (first.type === "paragraph_open") {
    const inline = tokens.find((t) => t.type === "inline");
    // 不再对整段文本做 `trimmed.startsWith("$$")` 捷径判定：那会绕过
    // floral_math 的代码跨度/WikiLink/转义闭合保护（`$$a\$$`、含反引号代码的
    // `$$x `a` x$$`、`$$[[a|$x$]]$$` 都曾被误建成 mathBlock）。统一走
    // inlineChildrenToNodes：真 display 公式由 floral_math 产出单节点，
    // 下方「单子节点 display mathInline → mathBlock」分支负责块级化；
    // 多行 $$ 的 softbreak 也不再是问题（floral_math 在段内整 src 上匹配）。
    const children = inline ? inlineChildrenToNodes(inline.children) : [];
    // 整段恰是一个 display math → mathBlock 顶层块
    if (
      children.length === 1 &&
      children[0].type === "mathInline" &&
      (children[0].attrs?.display as boolean) === true
    ) {
      const a = children[0].attrs as unknown as MathBlockAttrs;
      return {
        type: "mathBlock",
        attrs: { latex: a.latex, raw: a.raw } as unknown as Record<string, unknown>,
      };
    }
    return { type: "paragraph", content: children };
  }

  return null;
}

/** 引用块：首段首行 [!TYPE] 时升级为 callout。 */
function buildBlockquoteOrCallout(tokens: Token[], rawLines: string[]): ProseMirrorNodeJson {
  // 剥掉外层 blockquote_open/close，剩余是引用内部子块 token（否则会自我递归）
  const innerTokens = stripOuterBlockquote(tokens);
  // 找内部第一个 inline
  const firstInline = innerTokens.find((t) => t.type === "inline");
  const firstText = firstInline?.content ?? "";
  const calloutMatch = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](.*)$/i.exec(
    firstText.split("\n")[0] ?? "",
  );

  if (calloutMatch) {
    const rawHeader =
      rawLines[0]?.match(/\[![^\]]+\]/)?.[0] ?? `[!${calloutMatch[1].toUpperCase()}]`;
    // 标题 = 首行 [!TYPE] 之后的剩余文本
    const afterMarker = calloutMatch[2] ?? "";
    const title = afterMarker.trim() === "" ? null : afterMarker.trim();
    // 内容 token：摘掉首行 [!TYPE] 那一段（首段其余行保留）
    const contentTokens = stripCalloutHeaderTokens(innerTokens);
    const contents = blocksFromTokens(contentTokens, rawLines.slice(1));
    const attrs: CalloutAttrs = {
      calloutType: calloutMatch[1].toLowerCase() as CalloutAttrs["calloutType"],
      title,
      rawHeader,
      raw: rawLines.join("\n"),
    };
    return {
      type: "callout",
      attrs: attrs as unknown as Record<string, unknown>,
      content: contents,
    };
  }

  const children = blocksFromTokens(innerTokens, rawLines);
  return { type: "blockquote", content: children };
}

/** 去掉最外层 blockquote_open / blockquote_close（嵌套内层保留）。 */
function stripOuterBlockquote(tokens: Token[]): Token[] {
  let start = 0;
  let end = tokens.length;
  if (tokens[0]?.type === "blockquote_open") start = 1;
  if (tokens[tokens.length - 1]?.type === "blockquote_close") end = tokens.length - 1;
  return tokens.slice(start, end);
}

/** 去掉 callout 首行的 [!TYPE] 标记，返回剩余 token 视图（用于内容子块）。 */
function stripCalloutHeaderTokens(tokens: Token[]): Token[] {
  const out: Token[] = [];
  let stripped = false;
  for (const tok of tokens) {
    if (!stripped && tok.type === "inline") {
      const content = tok.content ?? "";
      const firstLineEnd = content.indexOf("\n");
      const firstLine = firstLineEnd === -1 ? content : content.slice(0, firstLineEnd);
      const m = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\].*$/i.exec(firstLine);
      if (m) {
        // 移除首行后的剩余（含换行）
        const rest = firstLineEnd === -1 ? "" : content.slice(firstLineEnd + 1);
        stripped = true;
        if (rest.trim() === "") continue; // 整段只剩标题行，该 inline 丢弃
        const clone = {
          ...tok,
          content: rest,
          children: inlineChildrenAfterFirstLine(tok.children, firstLineEnd),
        };
        out.push(clone as Token);
        continue;
      }
    }
    out.push(tok);
  }
  return out;
}

function inlineChildrenAfterFirstLine(
  children: Token[] | null,
  firstLineEnd: number,
): Token[] | null {
  if (!children) return null;
  if (firstLineEnd === -1) return [];
  // 以 softbreak 为分隔：去掉第一个 softbreak 及其之前的所有 token
  const result: Token[] = [];
  let past = false;
  for (const c of children) {
    if (!past) {
      if (c.type === "softbreak") past = true;
      continue;
    }
    result.push(c);
  }
  return result;
}

/** 把 token 流切成顶层子块列（引用/callout 内容用；按 nesting=0 的开块切分）。 */
function blocksFromTokens(tokens: Token[], rawLines: string[]): ProseMirrorNodeJson[] {
  const out: ProseMirrorNodeJson[] = [];
  let i = 0;
  let blockIndex = 0;
  while (i < tokens.length) {
    const start = i;
    const open = tokens[i];
    if (open.nesting === 1) {
      let depth = 0;
      while (i < tokens.length) {
        const t = tokens[i];
        if (t.nesting === 1) depth++;
        else if (t.nesting === -1) depth--;
        i++;
        if (depth === 0) break;
      }
    } else {
      i++;
    }
    const slice = tokens.slice(start, i);
    const node = tokensToBlockNode(slice, slice.length > 0 && rawLines.length > 0 ? rawLines : []);
    if (node) {
      out.push(node);
      blockIndex++;
    }
  }
  return out;
}

/* 列表 --------------------------------------------------------------- */

const TASK_MARKER_RE = /^\[([ xX])\](\s+|$)/;

function buildList(tokens: Token[], rawLines: string[]): ProseMirrorNodeJson {
  const openTok = tokens[0];
  const isOrdered = openTok.type === "ordered_list_open";
  let orderedAttrs: OrderedListAttrs | undefined;
  if (isOrdered) {
    const startNum = parseInt(openTok.info || "1", 10);
    orderedAttrs = {
      start: Number.isFinite(startNum) ? startNum : 1,
      delimiter: (openTok.markup === ")" ? ")" : ".") as OrderedListAttrs["delimiter"],
    };
  }

  // 按 list_item_open 切分各项（深度=1）。
  const items: Token[][] = [];
  let current: Token[] | null = null;
  let depth = 0;
  for (const tok of tokens) {
    if (tok.type === "list_item_open" && depth === 1) {
      current = [tok];
      items.push(current);
      depth++;
      continue;
    }
    if (tok.nesting === 1) depth++;
    else if (tok.nesting === -1) depth--;
    if (current) current.push(tok);
  }

  // 判定是否为任务列表：任一项首段落文本以 [ ]/[x]/[X] 开头（GFM 语义要求至少一项是任务）。
  const itemViews = items.map((itemTokens, idx) =>
    buildListItemView(itemTokens, rawLines, idx, orderedAttrs),
  );

  const allTasksOrNone = itemViews.every((v) => v.isTask) && itemViews.length > 0;
  const someTasks = itemViews.some((v) => v.isTask);

  if (allTasksOrNone || someTasks) {
    // 混合列表：任务项用 taskItem，其余保留 listItem（Tiptap schema 允许 taskItem 与 listItem 并存于 taskList？
    // 严格对齐 starter-kit 时 taskList 只含 taskItem；混合时整体走 taskList 并给非任务项 checked=null 语义不可靠，
    // 因此混合列表退回普通 list + 文本原样（[ ] 保留在文本中），这是无损优先的取舍。）
    if (allTasksOrNone) {
      const content = itemViews.map((v) => v.node);
      const nodeType: WysiwygNodeType = "taskList";
      const node: ProseMirrorNodeJson = { type: nodeType, content };
      if (orderedAttrs) node.attrs = { ...(orderedAttrs as unknown as Record<string, unknown>) };
      return node;
    }
  }

  const listType: WysiwygNodeType = isOrdered ? "orderedList" : "bulletList";
  const listNode: ProseMirrorNodeJson = {
    type: listType,
    // 混合列表降级为普通列表时必须把被剥掉的 `[ ] `/`[x] ` 前缀还回去
    // （buildListItemView 已把原文存进 taskPrefix），否则任务项改一个字后
    // 全部勾选标记永久丢失。纯任务列表走上方 taskList 分支，不经此路。
    content: itemViews.map((v) =>
      v.node.type === "taskItem" ? restoreTaskPrefixAsListItem(v) : v.node,
    ),
  };
  if (orderedAttrs) listNode.attrs = { ...(orderedAttrs as unknown as Record<string, unknown>) };
  return listNode;
}

interface ListItemView {
  isTask: boolean;
  node: ProseMirrorNodeJson;
  taskAttrs?: TaskItemAttrs;
  /** 原文任务前缀（如 `[ ] ` / `[X] `，含尾随空白），混合降级时原样还回文本。 */
  taskPrefix?: string;
}

/**
 * 把 taskItem 节点降级为普通 listItem 并还回原始 `[ ] ` 前缀文本（混合列表专用）。
 *
 * 前缀绝不塞进带 marks 的首文本节点：`- [ ] **one**` 若拼成带 bold 的
 * `[ ] one`，序列化会变成 `**\[ \] one**`；`` - [X] `two` `` 拼进 code
 * 节点会变成 `` `[X] two` ``，任务语义全毁。首节点带任意 marks 时前缀必须
 * 作为独立的无 marks 纯文本节点插入索引 0；首节点无 marks 时才可合并。
 */
function restoreTaskPrefixAsListItem(view: ListItemView): ProseMirrorNodeJson {
  const children = (view.node.content ?? []).map((child, index) => {
    if (index !== 0 || child.type !== "paragraph" || !view.taskPrefix) return child;
    const prefix = view.taskPrefix;
    const content = child.content ?? [];
    const first = content[0];
    const firstHasMarks = first?.type === "text" && (first.marks?.length ?? 0) > 0;
    const restored =
      first?.type === "text" && !firstHasMarks
        ? [{ ...first, text: prefix + (first.text ?? "") }, ...content.slice(1)]
        : [{ type: "text", text: prefix }, ...content];
    return { ...child, content: restored };
  });
  return {
    type: "listItem",
    content: children.length ? children : [{ type: "paragraph", content: [] }],
  };
}

function buildListItemView(
  itemTokens: Token[],
  _rawLines: string[],
  itemIndex: number,
  orderedAttrs?: OrderedListAttrs,
): ListItemView {
  const openTok = itemTokens[0];
  const marker = itemMarkerOf(openTok, orderedAttrs, itemIndex);
  const children: ProseMirrorNodeJson[] = [];
  let isTask = false;
  let taskAttrs: TaskItemAttrs | undefined;
  let taskPrefix: string | undefined;
  let firstParagraphSeen = false;

  let i = 1; // 跳过 list_item_open
  while (i < itemTokens.length) {
    const tok = itemTokens[i];
    if (tok.type === "list_item_close") break;
    if (tok.nesting === 1) {
      const start = i;
      let depth = 0;
      while (i < itemTokens.length) {
        const t = itemTokens[i];
        if (t.nesting === 1) depth++;
        else if (t.nesting === -1) depth--;
        i++;
        if (depth === 0) break;
      }
      const slice = itemTokens.slice(start, i);
      const child = tokensToBlockNode(slice, []);
      if (child) {
        if (!firstParagraphSeen && child.type === "paragraph") {
          firstParagraphSeen = true;
          // 任务判定：首段落第一个文本节点以 [ ]/[x]/[X] 开头
          const firstTextNode = (child.content ?? []).find((n) => n.type === "text");
          if (firstTextNode?.text) {
            const tm = TASK_MARKER_RE.exec(firstTextNode.text);
            if (tm) {
              isTask = true;
              const checkedChar = tm[1] as TaskItemAttrs["checkedChar"];
              taskAttrs = {
                checked: checkedChar !== " ",
                marker: marker.marker,
                indent: marker.indent,
                checkedChar,
              };
              // 去掉文本里的 [ ] 前缀（保留其后内容）；原文存进 taskPrefix，
              // 混合列表降级为普通列表时由 restoreTaskPrefixAsListItem 还回。
              taskPrefix = tm[0];
              const rest = firstTextNode.text.slice(tm[0].length);
              const contentArr = child.content ?? [];
              const idx = contentArr.indexOf(firstTextNode);
              const newChildren = contentArr.filter((_, j) => j !== idx);
              if (rest !== "") newChildren.splice(idx, 0, { ...firstTextNode, text: rest });
              child.content = newChildren;
              // 若首段落变空则保留空段落占位（Tiptap 要求 taskItem 至少一个块内容）
            }
          }
        }
        children.push(child);
      }
      continue;
    }
    i++;
  }

  if (isTask && taskAttrs) {
    const attrs = taskAttrs as unknown as Record<string, unknown>;
    return {
      isTask: true,
      node: {
        type: "taskItem",
        attrs,
        content: children.length ? children : [{ type: "paragraph", content: [] }],
      },
      taskAttrs,
      taskPrefix,
    };
  }
  return {
    isTask: false,
    node: {
      type: "listItem",
      content: children.length ? children : [{ type: "paragraph", content: [] }],
    },
  };
}

function itemMarkerOf(
  openTok: Token,
  orderedAttrs: OrderedListAttrs | undefined,
  itemIndex: number,
): { marker: string; indent: number } {
  // markdown-it 的 list_item_open markup 是列表标记字符；有序时 info 是序号。
  // 缩进由 map 行原文计算需 rawLines，这里用约定默认（-/*/+ 两格内容缩进），
  // 真正的逐项原文缩进只在未改块 raw 中保真；改动块序列化用 marker+indent 标准式。
  if (orderedAttrs) {
    const num = orderedAttrs.start + itemIndex;
    return { marker: `${num}${orderedAttrs.delimiter}`, indent: String(num).length + 2 };
  }
  const ch = openTok.markup || "-";
  return { marker: ch, indent: 2 };
}

/* 表格 ---------------------------------------------------------------- */

/** GFM 表格行切格：按未转义 | 切，\| 还原为 |，单元格内行内解析。 */
function splitTableRow(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  let i = 0;
  const push = () => {
    cells.push(cur);
    cur = "";
  };
  while (i < line.length) {
    const ch = line[i];
    if (ch === "\\" && line[i + 1] === "|") {
      cur += "|";
      i += 2;
      continue;
    }
    if (ch === "|") {
      push();
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  push();
  // 去掉首尾因行首/行尾 | 产生的空串
  if (cells.length > 0 && cells[0].trim() === "") cells.shift();
  if (cells.length > 0 && cells[cells.length - 1].trim() === "" && line.trimEnd().endsWith("|"))
    cells.pop();
  return cells;
}

function parseTableAligns(sepLine: string): TableAlign[] {
  return splitTableRow(sepLine).map((cell) => {
    const t = cell.trim();
    const left = t.startsWith(":");
    const right = t.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    if (left) return "left";
    return null;
  });
}

function buildTableNode(segLines: string[]): ProseMirrorNodeJson {
  const headerCells = splitTableRow(segLines[0] ?? "");
  const aligns =
    segLines.length >= 2
      ? parseTableAligns(segLines[1])
      : headerCells.map(() => null as TableAlign);
  const colCount = Math.max(headerCells.length, aligns.length);

  const makeRow = (cellTexts: string[], isHeader: boolean): ProseMirrorNodeJson => {
    const content: ProseMirrorNodeJson[] = [];
    for (let c = 0; c < colCount; c++) {
      const text = (cellTexts[c] ?? "").trim();
      const align = aligns[c] ?? null;
      const cellType = isHeader ? "tableHeader" : "tableCell";
      const nodes =
        text === "" ? [] : inlineChildrenToNodes(md.parseInline(text, {})[0]?.children ?? null);
      // TableKit 的 tableHeader/tableCell 是 block+：行内节点必须包一层 paragraph
      // （空单元格 = 一个空 paragraph），否则 doc.check() 拒收（盲审 P2）。
      const para: ProseMirrorNodeJson =
        nodes.length > 0 ? { type: "paragraph", content: nodes } : { type: "paragraph" };
      content.push({
        type: cellType,
        attrs: { align } as unknown as Record<string, unknown>,
        content: [para],
      });
    }
    return { type: "tableRow", content };
  };

  const rows: ProseMirrorNodeJson[] = [makeRow(headerCells, true)];
  for (let r = 2; r < segLines.length; r++) {
    rows.push(makeRow(splitTableRow(segLines[r]), false));
  }
  return { type: "table", content: rows };
}

/** 单元格行内节点 → block+ 的 paragraph 包裹（空单元格 = 空 paragraph）。 */
function wrapCellParagraph(nodes: ProseMirrorNodeJson[]): ProseMirrorNodeJson[] {
  return nodes.length > 0 ? [{ type: "paragraph", content: nodes }] : [{ type: "paragraph" }];
}

/** markdown-it table token 兜底（罕见；切块层已拦截表格，此处只防御）。 */
function buildTableFromTokens(tokens: Token[]): ProseMirrorNodeJson {
  // 从 token 里取 th/td 的 inline 文本与 style 对齐，拼成接近正确的表格。
  const rows: ProseMirrorNodeJson[] = [];
  let currentRow: ProseMirrorNodeJson[] | null = null;
  let inHead = false;
  for (const tok of tokens) {
    if (tok.type === "thead_open") inHead = true;
    if (tok.type === "thead_close") inHead = false;
    if (tok.type === "tr_open") currentRow = [];
    if (tok.type === "th_open" || tok.type === "td_open") {
      const style = getAttr(tok, "style") ?? "";
      const align: TableAlign = style.includes("text-align:left")
        ? "left"
        : style.includes("text-align:center")
          ? "center"
          : style.includes("text-align:right")
            ? "right"
            : null;
      const cellType = tok.type === "th_open" ? "tableHeader" : "tableCell";
      // 下一个 inline 是单元格内容；先给一个空 paragraph 占位（block+），
      // 拿到 inline 后再往 paragraph 里填（见下方 if (tok.type === "inline")）。
      currentRow?.push({
        type: cellType,
        attrs: { align } as unknown as Record<string, unknown>,
        content: wrapCellParagraph([]),
      });
      void inHead;
    }
    if (tok.type === "inline" && currentRow && currentRow.length > 0) {
      const lastCell = currentRow[currentRow.length - 1];
      lastCell.content = wrapCellParagraph(inlineChildrenToNodes(tok.children));
    }
    if (tok.type === "tr_close" && currentRow) {
      rows.push({ type: "tableRow", content: currentRow });
      currentRow = null;
    }
  }
  return { type: "table", content: rows };
}

/* ------------------------------------------------------------------ */
/* 主入口                                                              */
/* ------------------------------------------------------------------ */

function sourceBlockNode(
  seg: RawSegment,
  rawText: string,
): { node: ProseMirrorNodeJson; type: WysiwygNodeType } {
  const attrs: SourceBlockAttrs = { raw: rawText, startLine: seg.startLine, endLine: seg.endLine };
  return {
    node: { type: "sourceBlock", attrs: attrs as unknown as Record<string, unknown> },
    type: "sourceBlock",
  };
}

/**
 * 把 Markdown 解析为 ProseMirror 文档 + 块快照。
 *
 * 纯函数：不修改输入，可重复调用得到等价结果。
 */
export function parseMarkdown(mdText: string): ParsedMarkdownDoc {
  const { normalized, lines, lineEnding, trailingNewline } = splitLines(mdText);
  const segments = segmentLines(lines);

  /**
   * 按源文本真实行尾取一段原文（盲审 P1-4）：归一化坐标 [startOff, endOff] 对应
   * lines[startLine..endLine-1]，段内每行换行用其在源文本里的真实 \r\n / \n 拼回，
   * 不做全文统一行尾。BlockMeta.raw 就存这份带真实行尾的原文，serialize 未改块
   * 逐字节直出时即按原行尾；块间分隔符与尾随补齐在 serialize 里按主行尾处理。
   */
  const rawRange = (
    startLine: number,
    endLine: number,
    startOff: number,
    endOff: number,
  ): string => {
    void startOff;
    void endOff;
    let out = "";
    for (let li = startLine; li < endLine; li++) {
      const rec = lines[li];
      if (!rec) continue;
      out += rec.text;
      if (li < endLine - 1) out += rec.ending === "\r\n" ? "\r\n" : "\n";
    }
    return out;
  };

  /**
   * 取 [fromLine, toLine] 各行的真实行尾拼成分隔符序列（P1-4）：
   * 块边界分隔符 = 前一块末行行尾 + 中间空行各行行尾（含 toLine 那行的行尾？
   * 不含——toLine 是后继块首行，其行尾属于后继块 raw 内部）。
   * 注：endingsRange(prevEndLine, startLine) 中 prevEndLine 是「上一段的
   * endLine（不含）」，即刚好是分隔符起点的下一行索引；分隔符实际由
   * [prevEndLine-1 .. startLine-1] 各行行尾组成，包含前一块末行。
   * 首块前面为空串（开头空行由 leadingBlankLines 单独表达）。
   */
  const endingsRange = (fromLine: number, toLine: number): string => {
    let out = "";
    // fromLine 是上一块「下一行」的索引（endLine 不含语义）；分隔符从上一块
    // 末行（fromLine-1）开始，逐行取行尾直到后继块首行前一行（toLine-1）。
    for (let li = Math.max(0, fromLine - 1); li < toLine; li++) {
      const rec = lines[li];
      if (!rec) continue;
      out += rec.ending;
    }
    return out;
  };

  const blocks: BlockMeta[] = [];
  const content: ProseMirrorNodeJson[] = [];
  let leadingBlankLines = 0;

  // 文档开头空行：第一个 segment 之前的空行数
  if (segments.length > 0) {
    leadingBlankLines = segments[0].startLine;
  } else {
    leadingBlankLines = lines.filter((l) => l.text.trim() !== "").length === 0 ? lines.length : 0;
  }

  let prevEndLine = leadingBlankLines;

  for (let s = 0; s < segments.length; s++) {
    const seg = segments[s];
    const prefixBlankLines = Math.max(0, seg.startLine - prevEndLine);
    prevEndLine = seg.endLine;

    const segStartOffset = lines[seg.startLine]?.start ?? 0;
    const segEndOffset =
      (lines[seg.endLine - 1]?.start ?? 0) + (lines[seg.endLine - 1]?.text.length ?? 0);
    // 带真实行尾的原文（P1-4）：块内换行按行记录的 ending 拼回，不归一化。
    const rawWithEndings = rawRange(seg.startLine, seg.endLine, segStartOffset, segEndOffset);

    let node: ProseMirrorNodeJson | null = null;
    let nodeType: WysiwygNodeType = "paragraph";
    let editable = true;

    if (
      seg.kind === "frontmatter" ||
      seg.kind === "refdef" ||
      seg.kind === "footdef" ||
      seg.kind === "html"
    ) {
      const made = sourceBlockNode(seg, rawWithEndings);
      node = made.node;
      nodeType = "sourceBlock";
      editable = false;
    } else if (seg.kind === "fence") {
      const tokens = md.parse(seg.lines.join("\n") + "\n", {});
      const built = tokensToBlockNode(tokens, seg.lines);
      if (built && built.type === "codeBlock") {
        node = built;
        nodeType = "codeBlock";
      } else {
        const made = sourceBlockNode(seg, rawWithEndings);
        node = made.node;
        nodeType = "sourceBlock";
        editable = false;
      }
    } else if (seg.kind === "table") {
      node = buildTableNode(seg.lines);
      nodeType = "table";
    } else {
      // normal：整段喂 markdown-it（段内可含 setext 标题、列表、引用等）
      const segText = seg.lines.join("\n") + "\n";
      const tokens = md.parse(segText, {});
      // 段内可能产出多个顶层块（如 setext 标题紧跟段落同一段无空行不可能；
      // 但 loose 列表、引用多块会在同一 segment 内）——逐个建节点并按 segment 行段细分归属。
      // 为保真，每个子块共享同一 segment 的 raw 吗？不行：必须按 token.map 细切。
      const built = buildSegmentBlocks(seg, tokens, lines, normalized);
      if (built.length === 1) {
        node = built[0].node;
        nodeType = built[0].type;
        editable = built[0].editable;
      } else if (built.length > 1) {
        // 多块段：展开到顶层（每个子块独立成块，raw 按子块行范围切，带真实行尾 P1-4）
        for (let bi = 0; bi < built.length; bi++) {
          const b = built[bi];
          const subStart = lines[b.seg.startLine]?.start ?? segStartOffset;
          const subEnd =
            (lines[b.seg.endLine - 1]?.start ?? segStartOffset) +
            (lines[b.seg.endLine - 1]?.text.length ?? 0);
          const subRaw = rawRange(b.seg.startLine, b.seg.endLine, subStart, subEnd);
          // 顺延 prefixBlankLines 只算给首子块（段前空行）
          const subPrefixEndings =
            bi === 0
              ? blocks.length > 0
                ? endingsRange(blocks[blocks.length - 1].endLine, b.seg.startLine)
                : ""
              : endingsRange(built[bi - 1].seg.endLine, b.seg.startLine);
          const subBlock: BlockMeta = {
            index: blocks.length + content.length,
            type: b.type,
            startLine: b.seg.startLine,
            endLine: b.seg.endLine,
            start: subStart,
            end: subEnd,
            raw: subRaw,
            hash: hashNode(b.node),
            prefixBlankLines: b === built[0] ? prefixBlankLines : 0,
            prefixLineEndings: subPrefixEndings,
            editable: b.editable,
          };
          blocks.push(subBlock);
          content.push(b.node);
        }
        continue;
      } else {
        const made = sourceBlockNode(seg, rawWithEndings);
        node = made.node;
        nodeType = "sourceBlock";
        editable = false;
      }
    }

    if (!node) {
      const made = sourceBlockNode(seg, rawWithEndings);
      node = made.node;
      nodeType = "sourceBlock";
      editable = false;
    }

    const block: BlockMeta = {
      index: blocks.length,
      type: nodeType,
      startLine: seg.startLine,
      endLine: seg.endLine,
      start: segStartOffset,
      end: segEndOffset,
      raw: rawWithEndings,
      hash: hashNode(node),
      prefixBlankLines,
      prefixLineEndings:
        blocks.length > 0 ? endingsRange(blocks[blocks.length - 1].endLine, seg.startLine) : "",
      editable,
    };
    blocks.push(block);
    content.push(node);
  }

  // 重排 index 与 content 一一对应（多块段已先行 push，这里统一校正）
  for (let i = 0; i < blocks.length; i++) blocks[i].index = i;

  // 尾随空行数：归一化文本末尾连续的 \n 个数（「结尾\n\n」=2，「结尾\n」=1，无尾换行=0）
  let trailingBlankLines = 0;
  for (let k = normalized.length - 1; k >= 0 && normalized[k] === "\n"; k--) {
    trailingBlankLines++;
  }

  // 纯空白文档：连一个块都没有时保留全文，供 serialize 直出（盲审 P0-2）。
  // 但 StarterKit 的 doc 要求 block+：空 `content: []` 会让 `new Editor` 直接抛错、
  // `doc.check()` 拒收。故 blocks.length === 0 时兜底产出一个空 paragraph，
  // 同时保留 blankSource（存**原始带行尾**串，P1-4）：未编辑时 serialize 逐字节
  // 直出原空白串；用户一旦键入真实文字，serialize 按正常块序列化（见 serialize.ts）。
  const blankSource = blocks.length === 0 ? mdText : undefined;
  const docContent = blocks.length === 0 ? [{ type: "paragraph" } as ProseMirrorNodeJson] : content;

  const doc: ProseMirrorDocJson = {
    type: "doc",
    content: docContent,
    attrs: {
      blocks,
      trailingNewline,
      trailingBlankLines,
      lineEnding: lineEnding as "LF" | "CRLF",
      normalized,
      leadingBlankLines,
      ...(blankSource !== undefined ? { blankSource } : {}),
    },
  };

  return {
    doc,
    blocks,
    trailingNewline,
    trailingBlankLines,
    lineEnding,
    normalized,
    leadingBlankLines,
    blankSource,
  };
}

/** segment 内 token 细切：按顶层 token 的 map 切成多个子块（正常段通常只有一个）。 */
function buildSegmentBlocks(
  seg: RawSegment,
  tokens: Token[],
  lines: LineRecord[],
  normalized: string,
): Array<{ node: ProseMirrorNodeJson; type: WysiwygNodeType; editable: boolean; seg: RawSegment }> {
  void normalized;
  // 顶层切分：nesting 回到 0 的位置
  const groups: Token[][] = [];
  let i = 0;
  while (i < tokens.length) {
    const start = i;
    const open = tokens[i];
    if (open.nesting === 1) {
      let depth = 0;
      while (i < tokens.length) {
        const t = tokens[i];
        if (t.nesting === 1) depth++;
        else if (t.nesting === -1) depth--;
        i++;
        if (depth === 0) break;
      }
    } else {
      i++;
    }
    groups.push(tokens.slice(start, i));
  }

  const out: Array<{
    node: ProseMirrorNodeJson;
    type: WysiwygNodeType;
    editable: boolean;
    seg: RawSegment;
  }> = [];
  for (const group of groups) {
    const head = group[0];
    if (!head || head.type === "inline") continue;
    // 子块行范围：token.map（相对 segment 起行）或段首行
    const mapStart = head.map?.[0] ?? 0;
    const mapEnd = head.map?.[1] ?? seg.lines.length;
    const subSeg: RawSegment = {
      startLine: seg.startLine + mapStart,
      endLine: seg.startLine + Math.max(mapStart + 1, mapEnd),
      lines: lines
        .slice(seg.startLine + mapStart, seg.startLine + Math.max(mapStart + 1, mapEnd))
        .map((l) => l.text),
      kind: "normal",
    };
    const node = tokensToBlockNode(group, subSeg.lines);
    if (node) {
      out.push({
        node,
        type: node.type as WysiwygNodeType,
        editable: node.type !== "sourceBlock",
        seg: subSeg,
      });
    } else {
      // 盲审 P1-5：tokensToBlockNode 返回 null 的 token 组（html_block 等）
      // 一律包成 sourceBlock{raw} 兜底，绝不能静默丢弃——否则
      // `text\n<!-- c -->\nmore\n` 这类多块段会丢整行。
      const rawText = normalized.slice(
        lines[subSeg.startLine]?.start ?? 0,
        (lines[subSeg.endLine - 1]?.start ?? 0) + (lines[subSeg.endLine - 1]?.text.length ?? 0),
      );
      if (rawText.trim() !== "") {
        const made = sourceBlockNode(subSeg, rawText);
        out.push({ node: made.node, type: made.type, editable: false, seg: subSeg });
      }
    }
  }
  return out;
}

/** 便捷导出：担心名冲突时供 serialize.ts 做二次解析。 */
export function parseMarkdownToDoc(mdText: string): ProseMirrorDocJson {
  return parseMarkdown(mdText).doc;
}

export { detectLineEnding, hasTrailingNewline };

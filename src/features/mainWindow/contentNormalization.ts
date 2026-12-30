import MarkdownIt from "markdown-it";

export interface ContentSaveOptions {
  trimTrailingWhitespace: boolean;
  insertFinalNewline: boolean;
}

/** 保存规范化开关的默认值（均默认关闭，严格 opt-in）。 */
export function resolveContentSaveOptions(
  config?: { trimTrailingWhitespace?: boolean | null; insertFinalNewline?: boolean | null } | null,
): ContentSaveOptions {
  return {
    trimTrailingWhitespace: config?.trimTrailingWhitespace ?? false,
    insertFinalNewline: config?.insertFinalNewline ?? false,
  };
}

interface ContentLine {
  body: string;
  ending: string;
}

function splitLines(content: string): ContentLine[] {
  const lines: ContentLine[] = [];
  let start = 0;
  let index = 0;
  while (index < content.length) {
    const char = content[index];
    if (char === "\r" || char === "\n") {
      const endingLength = char === "\r" && content[index + 1] === "\n" ? 2 : 1;
      lines.push({
        body: content.slice(start, index),
        ending: content.slice(index, index + endingLength),
      });
      index += endingLength;
      start = index;
    } else {
      index += 1;
    }
  }
  if (start < content.length) {
    lines.push({ body: content.slice(start), ending: "" });
  }
  return lines;
}

/* ------------------------------------------------------------------ */
/* 围栏识别：改用 markdown-it 块解析（CommonMark 权威口径）              */
/* ------------------------------------------------------------------ */

const fenceParser = new MarkdownIt("commonmark");

export interface FencedCodeLineRange {
  /** 起始逻辑行（含开启围栏行）。 */
  startLine: number;
  /** 结束逻辑行（不含），未闭合围栏延伸到 EOF。 */
  endLine: number;
  /** 开启围栏符号原文（如 `~~~` / ```` ``` ````），供「EOF 虚拟行」判定闭合用。 */
  markup: string;
}

/**
 * 收集文档内全部围栏代码块的行区间 `[startLine, endLine)`。
 *
 * 实现：把 `\r\n` / `\r` 临时映射为 `\n` 后喂给 `MarkdownIt("commonmark")`，
 * 行号与本地 `splitLines` 严格 1:1 对齐（输出绝不改动原始换行符）。
 * markdown-it 的 token 流是扁平的：嵌套在 `list_item_open` / `blockquote_open`
 * 内的 `fence` token 直接出现并带有精确的原始 `map: [startLine, endLine]`，
 * 因此列表内围栏、引用内围栏、引用隐式退出（`> ~~~` 后跟 `- outside`）、
 * 伪闭合（`~~~abc` 不能闭合反引号 info string 含反引号不开启等）全部按
 * CommonMark 块结构判定，无需再手写状态机。
 */
export function getFencedCodeLineRanges(content: string): FencedCodeLineRange[] {
  if (!content) return [];
  const normalizedLf = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const tokens = fenceParser.parse(normalizedLf, {});
  const ranges: FencedCodeLineRange[] = [];
  for (const token of tokens) {
    if (token.type === "fence" && token.map) {
      ranges.push({ startLine: token.map[0], endLine: token.map[1], markup: token.markup });
    }
  }
  return ranges;
}

/**
 * 判定一行文本是否为指定围栏的闭合行：允许容器前缀（引用 `>` 等），剥离容器
 * 前缀后缩进最多 3 个空格（CommonMark 口径；4 个空格缩进是缩进代码块，不能
 * 闭合围栏），闭合符号须与开启符号同字符、长度不小于开启长度，且其后到行尾
 * 只能有空白。仅供「偏移落在全文 EOF 虚拟行」时区分已闭合 vs 未闭合围栏。
 */
function isFenceClosingLine(body: string, markup: string): boolean {
  const fenceChar = markup[0];
  if (!fenceChar) return false;
  const match = /^(?:[ \t]*>[ \t]?)* {0,3}(`{3,}|~{3,})[ \t]*$/.exec(body);
  if (!match) return false;
  return match[1][0] === fenceChar && match[1].length >= markup.length;
}

/**
 * 保存前的行尾空白清理 + 末尾换行补齐。
 *
 * 保护范围：围栏代码块（``` / ~~~，含未闭合到 EOF 的情况）内部行原样保留，
 * 行尾空白可能是代码字面量的一部分；这同时覆盖了 WYSIWYG 生成的代码块
 * （其 Markdown 形态就是围栏代码块）。
 * 行尾从不改动原有换行符（LF / CRLF / CR 原样保留）。
 */
export function normalizeContentForSave(content: string, options: ContentSaveOptions): string {
  if (!options.trimTrailingWhitespace && !options.insertFinalNewline) {
    return content;
  }

  const lines = splitLines(content);
  const protectedLines = lines.map(() => false);
  for (const range of getFencedCodeLineRanges(content)) {
    for (let lineIndex = range.startLine; lineIndex < range.endLine; lineIndex++) {
      if (lineIndex >= 0 && lineIndex < lines.length) protectedLines[lineIndex] = true;
    }
  }

  const normalizedLines = lines.map((line, index) => {
    const body =
      options.trimTrailingWhitespace && !protectedLines[index]
        ? line.body.replace(/[ \t]+$/, "")
        : line.body;
    return body + line.ending;
  });

  let normalized = normalizedLines.join("");
  if (
    options.insertFinalNewline &&
    normalized.length > 0 &&
    !normalized.endsWith("\n") &&
    !normalized.endsWith("\r")
  ) {
    // 沿用文档已有行尾风格：首个行尾是 \r\n、\r 还是 \n 决定补什么，无行尾时默认 \n，
    // 保证 `a\r\nb` 补成 `a\r\nb\r\n` 而不是混用 \n。
    const firstEnding = /\r\n|\r|\n/.exec(normalized)?.[0] ?? "\n";
    normalized += firstEnding;
  }
  return normalized;
}

/**
 * 判断偏移所在行是否处于围栏代码块内部（含开启/闭合围栏行本身）。
 * 与保存规范化共用 `getFencedCodeLineRanges` 的 markdown-it 块解析口径。
 * 供列表续行等编辑器逻辑跳过围栏内部使用。
 */
export function isOffsetInsideFencedCodeBlock(content: string, offset: number): boolean {
  if (!content) return false;
  const lines = splitLines(content);
  if (lines.length === 0) return false;

  const target = Math.max(0, Math.min(offset, content.length));
  // 偏移 → 逻辑行：行区间左闭右开（偏移恰等于下一行行首归属下一行）；
  // 落在全文末尾（== content.length）且文档以换行收尾时归「虚拟行」lines.length。
  let lineIndex = lines.length;
  let lineStart = 0;
  for (let i = 0; i < lines.length; i++) {
    const lineEnd = lineStart + lines[i].body.length + lines[i].ending.length;
    if (target < lineEnd) {
      lineIndex = i;
      break;
    }
    lineStart = lineEnd;
  }
  // 无尾换行时 EOF 偏移属于最后一行本身（光标贴在末行行尾）。
  if (lineIndex === lines.length && lines[lines.length - 1].ending === "") {
    lineIndex = lines.length - 1;
  }

  for (const range of getFencedCodeLineRanges(content)) {
    if (lineIndex >= range.startLine && lineIndex < range.endLine) return true;
    // 虚拟行（最后一个换行之后）：未闭合围栏仍延伸到 EOF，算围栏内；
    // 已闭合围栏（末行即闭合围栏行）则不算。开启围栏行自身
    // （endLine - 1 === startLine，只有一行开启行）绝不能被误判成闭合行。
    if (
      lineIndex === lines.length &&
      range.endLine === lines.length &&
      range.startLine < lines.length &&
      (lines.length - 1 === range.startLine ||
        !isFenceClosingLine(lines[lines.length - 1].body, range.markup))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 判断两份正文是否仅差一次保存规范化（如落盘后的规范化版本回环到编辑区时）。
 * 相等即视为同一份内容：编辑器保留原缓冲与光标/历史栈，不因行尾空白这类
 * 不可见差异被整篇重置（尤其 WYSIWYG 会因外部内容变化清掉 undo 栈）。
 */
export function isEquivalentAfterSaveNormalization(
  current: string,
  other: string,
  options: ContentSaveOptions,
): boolean {
  if (current === other) return true;
  if (!options.trimTrailingWhitespace && !options.insertFinalNewline) return false;
  return normalizeContentForSave(current, options) === other;
}

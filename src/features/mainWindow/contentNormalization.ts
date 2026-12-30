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

interface FenceMarker {
  char: string;
  length: number;
  /** 引用块深度：开启围栏行首 `>` 前缀的个数（`> ~~~` 为 1，无前缀为 0）。 */
  depth: number;
  /** 围栏符号之后的剩余文本（开启行是 info string，闭合行只能有空白）。 */
  rest: string;
}

type ActiveFence = Pick<FenceMarker, "char" | "length" | "depth">;

/**
 * 解析一行可能的围栏行：可选引用前缀 `(?: {0,3}> ?)*` + 至多 3 空格缩进 + 围栏符号 + 其余文本。
 * 同时记录引用深度，闭合围栏必须与开启围栏同深度（裸 `~~~` 不能闭合 `> ~~~`）。
 */
function parseFenceLine(body: string): FenceMarker | null {
  const match = /^((?: {0,3}> ?)*) {0,3}(`{3,}|~{3,})(.*)$/.exec(body);
  if (!match) return null;
  return {
    char: match[2][0],
    length: match[2].length,
    depth: (match[1].match(/>/g) ?? []).length,
    rest: match[3],
  };
}

/** 开启围栏：反引号围栏的 info string 不得含反引号（CommonMark）；波浪围栏允许任意 info string。 */
function isOpeningFence(marker: FenceMarker): boolean {
  return !(marker.char === "`" && marker.rest.includes("`"));
}

/**
 * 闭合围栏：同字符、同引用深度、长度不小于开启围栏，且围栏后到行尾只能有空格/制表符。
 * 因此 `~~~abc` 绝不能闭合 `~~~` 块，也不能被当作任意文本行放行。
 */
function isClosingFence(marker: FenceMarker, activeFence: ActiveFence): boolean {
  return (
    marker.char === activeFence.char &&
    marker.depth === activeFence.depth &&
    marker.length >= activeFence.length &&
    /^[ \t]*$/.test(marker.rest)
  );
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

  let activeFence: ActiveFence | null = null;
  const normalizedLines = splitLines(content).map((line) => {
    const marker = parseFenceLine(line.body);
    let protectedLine = false;
    if (activeFence) {
      protectedLine = true;
      if (marker && isClosingFence(marker, activeFence)) {
        activeFence = null;
      }
    } else if (marker && isOpeningFence(marker)) {
      protectedLine = true;
      activeFence = { char: marker.char, length: marker.length, depth: marker.depth };
    }

    const body =
      options.trimTrailingWhitespace && !protectedLine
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
 * 复用与保存规范化完全相同的严谨围栏状态机：引用深度须一致、反引号开启行
 * info string 含反引号不开启、`~~~abc` 这类伪闭合不结束围栏。
 * 供列表续行等编辑器逻辑跳过围栏内部使用。
 */
export function isOffsetInsideFencedCodeBlock(content: string, offset: number): boolean {
  const target = Math.max(0, Math.min(offset, content.length));
  let activeFence: ActiveFence | null = null;
  let lineStart = 0;

  for (const line of splitLines(content)) {
    const lineEnd = lineStart + line.body.length + line.ending.length;
    // 行区间左闭右开：偏移恰等于下一行行首时归属下一行；落到全文 EOF（无尾行）由循环后状态兜底。
    const isTargetLine = target >= lineStart && target < lineEnd;
    const marker = parseFenceLine(line.body);

    if (isTargetLine) {
      if (activeFence) return true;
      return Boolean(marker && isOpeningFence(marker));
    }

    if (activeFence) {
      if (marker && isClosingFence(marker, activeFence)) activeFence = null;
    } else if (marker && isOpeningFence(marker)) {
      activeFence = { char: marker.char, length: marker.length, depth: marker.depth };
    }
    lineStart = lineEnd;
  }

  // 偏移落在最后一行换行之后（splitLines 未产生空尾行）时，以 EOF 前的状态为准。
  return activeFence !== null;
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

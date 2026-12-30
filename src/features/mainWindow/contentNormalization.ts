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

function fenceMarker(body: string): { char: string; length: number } | null {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(body);
  if (!match) return null;
  return { char: match[1][0], length: match[1].length };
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

  let activeFence: { char: string; length: number } | null = null;
  const normalizedLines = splitLines(content).map((line) => {
    const marker = fenceMarker(line.body);
    let protectedLine = false;
    if (activeFence) {
      protectedLine = true;
      if (marker && marker.char === activeFence.char && marker.length >= activeFence.length) {
        activeFence = null;
      }
    } else if (marker) {
      protectedLine = true;
      activeFence = marker;
    }

    const body =
      options.trimTrailingWhitespace && !protectedLine
        ? line.body.replace(/[ \t]+$/, "")
        : line.body;
    return body + line.ending;
  });

  let normalized = normalizedLines.join("");
  if (options.insertFinalNewline && normalized.length > 0 && !normalized.endsWith("\n")) {
    normalized += "\n";
  }
  return normalized;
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

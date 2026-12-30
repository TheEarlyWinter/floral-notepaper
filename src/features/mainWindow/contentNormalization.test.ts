import { describe, expect, test } from "vitest";
import {
  getFencedCodeLineRanges,
  isEquivalentAfterSaveNormalization,
  isOffsetInsideFencedCodeBlock,
  normalizeContentForSave,
  resolveContentSaveOptions,
  type ContentSaveOptions,
} from "./contentNormalization";

const enabled: ContentSaveOptions = {
  trimTrailingWhitespace: true,
  insertFinalNewline: true,
};

const disabled: ContentSaveOptions = {
  trimTrailingWhitespace: false,
  insertFinalNewline: false,
};

describe("content normalization", () => {
  test("trims trailing spaces and tabs on every line", () => {
    expect(normalizeContentForSave("first  \nsecond\t\t\nthird \n", enabled)).toBe(
      "first\nsecond\nthird\n",
    );
  });

  test("preserves CRLF line endings while trimming", () => {
    expect(normalizeContentForSave("first  \r\nsecond\t\r\n", enabled)).toBe("first\r\nsecond\r\n");
  });

  test("inserts a single final newline for non-empty content", () => {
    expect(normalizeContentForSave("hello", enabled)).toBe("hello\n");
    expect(normalizeContentForSave("hello\n", enabled)).toBe("hello\n");
    expect(normalizeContentForSave("hello\n\n", enabled)).toBe("hello\n\n");
  });

  test("does not add a newline to empty content and keeps blank lines", () => {
    expect(normalizeContentForSave("", enabled)).toBe("");
    expect(normalizeContentForSave("   \n  ", enabled)).toBe("\n");
  });

  test("keeps content untouched when both options are disabled", () => {
    const original = "line  \n\tline";
    expect(normalizeContentForSave(original, disabled)).toBe(original);
  });

  test("trim-only and newline-only switches act independently", () => {
    expect(
      normalizeContentForSave("abc  ", { trimTrailingWhitespace: true, insertFinalNewline: false }),
    ).toBe("abc");
    expect(
      normalizeContentForSave("abc  ", { trimTrailingWhitespace: false, insertFinalNewline: true }),
    ).toBe("abc  \n");
  });

  test("protects fenced code block lines from trimming", () => {
    const source = "text  \n```js\nconst a = 1;  \n\t\n```\nafter \n";
    expect(normalizeContentForSave(source, enabled)).toBe(
      "text\n```js\nconst a = 1;  \n\t\n```\nafter\n",
    );
  });

  test("protects tilde fences and unclosed fences to EOF", () => {
    expect(normalizeContentForSave("~~~\ncode  \n~~~\nplain  ", enabled)).toBe(
      "~~~\ncode  \n~~~\nplain\n",
    );
    expect(normalizeContentForSave("```\ncode  ", enabled)).toBe("```\ncode  \n");
  });

  test("a pseudo-closing tilde line with trailing text does not close the fence", () => {
    // `~~~abc` 围栏后到行尾不是纯空白，绝不能闭合 `~~~` 块，块内行尾空白仍受保护。
    const source = "~~~\n~~~abc\nx  \n~~~\nplain  \n";
    expect(normalizeContentForSave(source, enabled)).toBe("~~~\n~~~abc\nx  \n~~~\nplain\n");
  });

  test("protects fenced code inside blockquotes (markdown-it block parsing)", () => {
    expect(normalizeContentForSave("> ~~~\n> x  \n> ~~~\nplain  \n", enabled)).toBe(
      "> ~~~\n> x  \n> ~~~\nplain\n",
    );
    // CommonMark 块结构：裸 `~~~` 行先让引用块隐式退出，随后它自己开启一个
    // 顶层围栏并延伸到 EOF（未闭合），故其后各行（含 plain）仍受保护。
    const mismatched = "> ~~~\n> x  \n~~~\ny  \n> ~~~\nplain  \n";
    expect(normalizeContentForSave(mismatched, enabled)).toBe(mismatched);
  });

  test("protects fenced code inside list items, outside lines are trimmed", () => {
    const source = "- ~~~\n  - code   \n  ~~~\n- outside  ";
    expect(normalizeContentForSave(source, enabled)).toBe("- ~~~\n  - code   \n  ~~~\n- outside\n");
  });

  test("blockquote fence exits implicitly when a non-quote line follows", () => {
    const source = "> ~~~\n> code  \n- outside  ";
    expect(normalizeContentForSave(source, enabled)).toBe("> ~~~\n> code  \n- outside\n");
  });

  test("CRLF and CR line endings are preserved while fence lines stay protected", () => {
    expect(normalizeContentForSave("~~~\r\ncode  \r\n~~~\r\nplain  \r\n", enabled)).toBe(
      "~~~\r\ncode  \r\n~~~\r\nplain\r\n",
    );
    expect(normalizeContentForSave("~~~\rcode  \r~~~\rplain  \r", enabled)).toBe(
      "~~~\rcode  \r~~~\rplain\r",
    );
  });

  test("getFencedCodeLineRanges reports markdown-it fence ranges", () => {
    const rangesOf = (content: string) =>
      getFencedCodeLineRanges(content).map((r) => [r.startLine, r.endLine]);
    expect(rangesOf("- ~~~\n  - code   \n  ~~~\n- outside  ")).toEqual([[0, 3]]);
    expect(rangesOf("> ~~~\n> code\n- outside")).toEqual([[0, 2]]);
    expect(rangesOf("~~~\n~~~abc\nx  \n~~~")).toEqual([[0, 4]]);
    expect(rangesOf("```a`b  \nplain  ")).toEqual([]);
    expect(rangesOf("~~~\ncode  ")).toEqual([[0, 2]]);
    expect(rangesOf("~~~\r\ncode  \r\n~~~\r\nplain  ")).toEqual([[0, 3]]);
    expect(rangesOf("~~~\rcode\r~~~\rplain")).toEqual([[0, 3]]);
  });

  test("a backtick fence whose info string contains a backtick does not open a fence", () => {
    // CommonMark：```a`b 不是开启围栏，以下行尾空白照常清理。
    expect(normalizeContentForSave("```a`b  \nplain  \n", enabled)).toBe("```a`b\nplain\n");
    // 波浪围栏允许任意 info string（含反引号），正常开启并保护块内行。
    expect(normalizeContentForSave("~~~a`b\nx  \n~~~\nplain  \n", enabled)).toBe(
      "~~~a`b\nx  \n~~~\nplain\n",
    );
  });

  test("insertFinalNewline preserves the document line-ending style", () => {
    expect(normalizeContentForSave("a\r\nb", enabled)).toBe("a\r\nb\r\n");
    expect(normalizeContentForSave("a\rb", enabled)).toBe("a\rb\r");
    expect(normalizeContentForSave("a\r", enabled)).toBe("a\r");
    expect(normalizeContentForSave("a\nb", enabled)).toBe("a\nb\n");
    expect(normalizeContentForSave("ab", enabled)).toBe("ab\n");
  });

  test("a shorter fence run does not close a longer opening fence", () => {
    const source = "````\n``` still code  \n````\ntext  \n";
    expect(normalizeContentForSave(source, enabled)).toBe("````\n``` still code  \n````\ntext\n");
  });

  test("offset inside fence detection follows the same strict fence state machine", () => {
    const fenced = "~~~\ncode\n~~~\nplain";
    expect(isOffsetInsideFencedCodeBlock(fenced, fenced.indexOf("code"))).toBe(true);
    expect(isOffsetInsideFencedCodeBlock(fenced, fenced.indexOf("plain"))).toBe(false);
    // 偏移恰在闭合围栏后首行行首时应归属下一行（围栏外），而非误判仍在围栏内。
    expect(isOffsetInsideFencedCodeBlock(fenced, fenced.indexOf("plain"))).toBe(false);
    const pseudoClosed = "~~~\n~~~abc\ncode";
    expect(isOffsetInsideFencedCodeBlock(pseudoClosed, pseudoClosed.indexOf("code"))).toBe(true);
    const quoted = "> ~~~\n> code\n> ~~~\nplain";
    expect(isOffsetInsideFencedCodeBlock(quoted, quoted.indexOf("code"))).toBe(true);
    expect(isOffsetInsideFencedCodeBlock(quoted, quoted.indexOf("plain"))).toBe(false);
    // 列表内围栏：围栏内行在内部、外行在外部。
    const listed = "- ~~~\n  - code   \n  ~~~\n- outside  ";
    expect(isOffsetInsideFencedCodeBlock(listed, listed.indexOf("code"))).toBe(true);
    expect(isOffsetInsideFencedCodeBlock(listed, listed.indexOf("outside"))).toBe(false);
    // 引用隐式退出：`- outside` 已在引用/围栏之外。
    const implicitExit = "> ~~~\n> code\n- outside";
    expect(isOffsetInsideFencedCodeBlock(implicitExit, implicitExit.indexOf("code"))).toBe(true);
    expect(isOffsetInsideFencedCodeBlock(implicitExit, implicitExit.indexOf("outside"))).toBe(
      false,
    );
    // CRLF/CR 文档行号与 LF 严格对齐。
    const crlf = "~~~\r\ncode\r\n~~~\r\nplain";
    expect(isOffsetInsideFencedCodeBlock(crlf, crlf.indexOf("code"))).toBe(true);
    expect(isOffsetInsideFencedCodeBlock(crlf, crlf.indexOf("plain"))).toBe(false);
    const cr = "~~~\rcode\r~~~\rplain";
    expect(isOffsetInsideFencedCodeBlock(cr, cr.indexOf("code"))).toBe(true);
    expect(isOffsetInsideFencedCodeBlock(cr, cr.indexOf("plain"))).toBe(false);
  });

  test("EOF virtual line: opening fence line itself is never its closing line", () => {
    // `"~~~\n"` 只有开启围栏一行且未闭合，EOF 虚拟行仍在围栏内；
    // 把开启行误判成闭合行会错误返回 false。
    const source = "~~~\n";
    expect(isOffsetInsideFencedCodeBlock(source, source.length)).toBe(true);
    const withCode = "~~~\ncode\n";
    expect(isOffsetInsideFencedCodeBlock(withCode, withCode.length)).toBe(true);
  });

  test("EOF virtual line: 4-space indented fence run does not close (CommonMark)", () => {
    // 剥离容器前缀后缩进最多 3 个空格；4 个空格不是闭合行，EOF 仍在未闭合围栏内。
    const source = "~~~\n    ~~~\n";
    expect(isOffsetInsideFencedCodeBlock(source, source.length)).toBe(true);
    // 3 个空格缩进仍是合法闭合行，EOF 虚拟行在围栏外。
    const closed = "~~~\n   ~~~\n";
    expect(isOffsetInsideFencedCodeBlock(closed, closed.length)).toBe(false);
  });

  test("EOF virtual line: properly closed fence ends before EOF", () => {
    const source = "~~~\n~~~\n";
    expect(isOffsetInsideFencedCodeBlock(source, source.length)).toBe(false);
  });

  test("resolves options with opt-in defaults", () => {
    expect(resolveContentSaveOptions(null)).toEqual(disabled);
    expect(resolveContentSaveOptions(undefined)).toEqual(disabled);
    expect(resolveContentSaveOptions({ trimTrailingWhitespace: true })).toEqual({
      trimTrailingWhitespace: true,
      insertFinalNewline: false,
    });
  });

  test("equivalence only holds for normalization-only differences", () => {
    expect(isEquivalentAfterSaveNormalization("abc  ", "abc\n", enabled)).toBe(true);
    expect(isEquivalentAfterSaveNormalization("abc", "abc", enabled)).toBe(true);
    expect(isEquivalentAfterSaveNormalization("abc  ", "abd\n", enabled)).toBe(false);
    expect(isEquivalentAfterSaveNormalization("abc  ", "abc\n", disabled)).toBe(false);
  });
});

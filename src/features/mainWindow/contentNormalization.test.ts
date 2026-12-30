import { describe, expect, test } from "vitest";
import {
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

  test("protects fenced code inside blockquotes and requires matching quote depth to close", () => {
    expect(normalizeContentForSave("> ~~~\n> x  \n> ~~~\nplain  \n", enabled)).toBe(
      "> ~~~\n> x  \n> ~~~\nplain\n",
    );
    // 裸 `~~~`（深度 0）不能闭合 `> ~~~`（深度 1）：其后各行仍在围栏内受保护。
    const mismatched = "> ~~~\n> x  \n~~~\ny  \n> ~~~\nplain  \n";
    expect(normalizeContentForSave(mismatched, enabled)).toBe(
      "> ~~~\n> x  \n~~~\ny  \n> ~~~\nplain\n",
    );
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

import { describe, expect, test } from "vitest";
import {
  isEquivalentAfterSaveNormalization,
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

  test("a shorter fence run does not close a longer opening fence", () => {
    const source = "````\n``` still code  \n````\ntext  \n";
    expect(normalizeContentForSave(source, enabled)).toBe("````\n``` still code  \n````\ntext\n");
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

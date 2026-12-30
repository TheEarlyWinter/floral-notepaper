import type { Element, Root } from "hast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { describe, expect, test } from "vitest";
import rehypeParagraphSpacing from "./rehypeParagraphSpacing";
import remarkAlerts from "./remarkAlerts";

function collectProse(
  markdown: string,
  spacing: number,
  preserve: boolean,
): Array<{
  tag: string;
  gap: number | undefined;
  trimBottom: boolean | undefined;
  text: string;
}> {
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkAlerts)
    .use(remarkRehype)
    .use(rehypeParagraphSpacing, spacing, preserve);
  const tree = processor.runSync(processor.parse(markdown), { value: markdown }) as Root;
  return tree.children
    .filter(
      (node): node is Element =>
        node.type === "element" && (node.tagName === "p" || node.tagName === "blockquote"),
    )
    .map((node) => ({
      tag: node.tagName,
      gap: node.data?.previewGap,
      trimBottom: node.data?.trimPreviewBottom,
      text: node.children
        .map((child) =>
          child.type === "text" ? child.value : child.type === "element" ? child.tagName : "",
        )
        .join(""),
    }));
}

describe("rehypeParagraphSpacing", () => {
  test("counts extra blank lines between adjacent top-level prose blocks", () => {
    const prose = collectProse("One\n\nTwo\n\n\nThree\n\n\n\nFour", 0, true);

    expect(prose.map((block) => block.gap)).toEqual([undefined, undefined, 1, 2]);
  });

  test("adds the base spacing argument for every prose gap and can ignore extra blank lines", () => {
    expect(
      collectProse("> First  \n> Second\n\nOne\n\n\nTwo", 1, false).map((block) => block.gap),
    ).toEqual([undefined, 1, 1]);

    const withPreserve = collectProse("> First  \n> Second\n\nOne\n\n\nTwo", 1, true);
    expect(withPreserve.map((block) => block.gap)).toEqual([undefined, 1, 2]);
    expect(withPreserve[0].trimBottom).toBe(true);
  });

  test("trims the previous blockquote only when a positive gap is applied", () => {
    const trimmed = collectProse("> Quote\n\n\nParagraph", 0, true);
    expect(trimmed[0].trimBottom).toBe(true);
    expect(trimmed[1].gap).toBe(1);

    const untouched = collectProse("> Quote\n\nParagraph", 0, true);
    expect(untouched[0].trimBottom).toBeUndefined();
    expect(untouched[1].gap).toBeUndefined();
  });

  test("does not insert spacing within lists, across code blocks, or around alerts", () => {
    const prose = collectProse(
      [
        "- One",
        "",
        "  Two",
        "",
        "~~~",
        "x",
        "",
        "y",
        "~~~",
        "",
        "After code",
        "",
        "> [!TIP]",
        "> Alert",
        "",
        "After alert",
      ].join("\n"),
      1,
      true,
    );

    expect(prose.find((block) => block.text === "After code")?.gap).toBeUndefined();
    expect(prose.find((block) => block.text === "After alert")?.gap).toBeUndefined();
    expect(prose.some((block) => block.text === "Two")).toBe(false);

    const proseWithGap = collectProse("After alert\n\n\nStill prose", 0, true);
    expect(proseWithGap.find((block) => block.text === "Still prose")?.gap).toBe(1);
  });

  test("handles CRLF source with whitespace-only blank lines", () => {
    const prose = collectProse("First\r\n  \r\n\r\nSecond", 0, true);
    expect(prose[1].gap).toBe(1);
  });
});

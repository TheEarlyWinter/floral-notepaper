import type { Root } from "hast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { visit } from "unist-util-visit";
import { describe, expect, test } from "vitest";
import remarkCountdown from "./remarkCountdown";

function transform(markdown: string): string {
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkCountdown)
    .use(remarkRehype);
  const tree = processor.runSync(processor.parse(markdown), { value: markdown }) as Root;
  const spans: string[] = [];
  visit(tree, "element", (node) => {
    if (node.tagName === "span") {
      const target =
        node.properties.dataCountdownTarget ?? node.properties["data-countdown-target"];
      if (target) spans.push(String(target));
    }
  });
  return spans.join("|");
}

describe("remarkCountdown", () => {
  test("marks valid legacy and compact countdown markers and keeps surrounding text", () => {
    const processor = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .use(remarkCountdown)
      .use(remarkRehype);
    const markdown = "截止：{{countdown:2026-12-20 23:59}}，紧凑：{{countdown:20261221 0100}}";
    const tree = processor.runSync(processor.parse(markdown), { value: markdown }) as Root;

    expect(transform(markdown)).toBe("2026-12-20 23:59|20261221 0100");

    const texts: string[] = [];
    visit(tree, "element", (node) => {
      if (
        node.tagName === "span" &&
        (node.properties.dataCountdownTarget || node.properties["data-countdown-target"])
      ) {
        texts.push(
          node.children.map((child) => (child.type === "text" ? child.value : "")).join(""),
        );
      }
    });
    expect(texts).toEqual(["{{countdown:2026-12-20 23:59}}", "{{countdown:20261221 0100}}"]);
  });

  test("leaves invalid markers, inline code, and fenced code unchanged", () => {
    const markdown = [
      "无效：{{countdown:2026-02-30 23:59}} 和 {{countdown:tomorrow}}",
      "",
      "行内 `{{countdown:2026-12-20 23:59}}`",
      "",
      "```text",
      "{{countdown:2026-12-20 23:59}}",
      "```",
    ].join("\n");

    expect(transform(markdown)).toBe("");
  });

  test("works inside paragraphs, list items, and table cells", () => {
    const markdown = [
      "段落：{{countdown:2026-12-20 23:59}}",
      "",
      "- 列表：{{countdown:20261221 0100}}",
      "",
      "| 项目 | 截止 |",
      "| --- | --- |",
      "| 作业 | {{countdown:2026-12-22 08:00}} |",
    ].join("\n");

    expect(transform(markdown)).toBe("2026-12-20 23:59|20261221 0100|2026-12-22 08:00");
  });
});

import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { MarkdownPreview, toggleTaskCheckboxAtOffset } from "./MarkdownPreview";

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `asset://${path}`,
}));

afterEach(() => {
  vi.useRealTimers();
});

describe("MarkdownPreview", () => {
  test("marks rendered Markdown content as selectable", () => {
    const markup = renderToStaticMarkup(<MarkdownPreview content="# 花笺\n\n正文" />);

    expect(markup).toContain("markdown-selectable");
    expect(markup).toContain("<h1");
    expect(markup).toContain("花笺");
    expect(markup).toContain("正文");
  });

  test("uses rehype-slug IDs that match the outline generator for punctuation", () => {
    const markup = renderToStaticMarkup(<MarkdownPreview content="# 标题 & 测试" />);

    expect(markup).toContain('id="标题--测试"');
  });

  test("keeps code block controls outside the horizontally scrollable pre", () => {
    const markup = renderToStaticMarkup(
      <MarkdownPreview content={"```text\nvery long code line\n```"} />,
    );

    const preCloseIndex = markup.indexOf("</pre>");
    const buttonIndex = markup.indexOf("<button");

    expect(markup).toContain("markdown-code-block");
    expect(markup).toContain("markdown-code-scroll");
    expect(preCloseIndex).toBeGreaterThan(-1);
    expect(buttonIndex).toBeGreaterThan(preCloseIndex);
  });

  test("renders task lists without bullet discs, isolates checked text, and includes copy button", () => {
    const markup = renderToStaticMarkup(
      <MarkdownPreview
        content={"- [x] 父任务\n  - [ ] 未完成子任务\n- [ ] 独立待办"}
        onContentChange={() => {}}
      />,
    );

    expect(markup).toContain("contains-task-list");
    // ul 保留 list-disc（供混合列表普通项圆点），list-none 只落在 task-list-item 上。
    expect(markup).toContain("task-list-item list-none");
    expect(markup).toContain("list-disc");
    expect(markup).toContain('data-task-checked="true"');
    expect(markup).toContain('data-task-checked="false"');
    expect(markup).toContain("task-list-item-text");
    expect(markup).toContain("task-copy-btn");

    const checkedTextIdx = markup.indexOf('<span class="task-list-item-text">父任务</span>');
    const nestedUlIdx = markup.indexOf('<ul class="contains-task-list', checkedTextIdx);
    expect(checkedTextIdx).toBeGreaterThan(-1);
    expect(nestedUlIdx).toBeGreaterThan(checkedTextIdx);
  });

  test("keeps disc bullets on plain items in a mixed task list while task items stay marker-free", () => {
    const markup = renderToStaticMarkup(
      <MarkdownPreview
        content={"- 普通项\n- [ ] 待办项\n- 另一普通项"}
        onContentChange={() => {}}
      />,
    );

    expect(markup).toContain("contains-task-list");
    // ul 仍是 disc 列表：普通 <li> 继承圆点（不带 list-none），不被整表样式误伤。
    const plainItem = markup.match(/<li class="[^"]*">普通项<\/li>/)?.[0] ?? "";
    expect(plainItem).not.toBe("");
    expect(plainItem).not.toContain("list-none");
    expect(plainItem).not.toContain("task-list-item");
    // 待办项自身 list-none，只挂 task-list-item，不与 disc 双标记。
    expect(markup).toMatch(
      /<li class="task-list-item list-none[^"]*"[^>]*data-task-checked="false"/,
    );
    // 图片无关项仍正常渲染（确认 ul 结构未被破坏）。
    expect(markup).toContain("待办项");
    expect(markup).toContain("另一普通项");
  });

  test("renders a relative external Markdown image through the approved asset base", () => {
    const markup = renderToStaticMarkup(
      <MarkdownPreview
        content="![流程图](./assets/flow.png)"
        externalImageBaseDir="C:/Users/Alice/Documents/project"
        externalFilePath="C:/Users/Alice/Documents/project/readme.md"
      />,
    );

    expect(markup).toContain("正在加载本地图片");
  });

  test("removes raw HTML styles and executable attributes", () => {
    const markup = renderToStaticMarkup(
      <MarkdownPreview
        renderHtml
        content={
          '<p style="position:fixed;inset:0">untrusted</p><img src="x" onerror="alert(1)"><script>alert(1)</script>'
        }
      />,
    );

    expect(markup).toContain("untrusted");
    expect(markup).not.toContain("position:fixed");
    expect(markup).not.toContain("onerror");
    expect(markup).not.toContain("<script");
  });

  test("renders a placeholder instead of loading a remote image", () => {
    const markup = renderToStaticMarkup(
      <MarkdownPreview content="![tracking pixel](https://example.com/pixel.png)" />,
    );

    expect(markup).toContain("已阻止或无法加载图片");
    expect(markup).not.toContain("https://example.com/pixel.png");
  });

  test("enables GFM task checkboxes only when onContentChange is provided", () => {
    const markdown = "- [ ] Buy milk\n- [x] Ship release";

    const readOnlyMarkup = renderToStaticMarkup(<MarkdownPreview content={markdown} />);
    expect(readOnlyMarkup).toMatch(/<input[^>]*type="checkbox"[^>]*disabled=""/);

    const interactiveMarkup = renderToStaticMarkup(
      <MarkdownPreview content={markdown} onContentChange={vi.fn()} />,
    );
    const inputs = interactiveMarkup.match(/<input[^>]*>/g) ?? [];
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).not.toContain("disabled");
    expect(inputs[0]).toContain('aria-label="Buy milk"');
    expect(inputs[0]).toContain('data-task-offset="3"');
    expect(inputs[1]).not.toContain("disabled");
    expect(inputs[1]).toContain('checked=""');
    expect(inputs[1]).toContain('aria-label="Ship release"');
    expect(inputs[1]).toContain('data-task-offset="18"');
  });

  test("keeps raw HTML inputs disabled and sanitized even with renderHtml and onContentChange", () => {
    const markdown = [
      '- [ ] Real task <input type="checkbox" data-task-offset="0">',
      '<li class="task-list-item"><input type="checkbox" onclick="alert(1)" data-task-offset="3"> Forged</li>',
      '<input type="text" value="pwn" onclick="alert(2)">',
    ].join("\n");

    const markup = renderToStaticMarkup(
      <MarkdownPreview content={markdown} renderHtml onContentChange={vi.fn()} />,
    );
    const inputs = markup.match(/<input[^>]*>/g) ?? [];
    expect(inputs).toHaveLength(4);
    // Only the GFM task checkbox is enabled
    expect(inputs[0]).not.toContain("disabled");
    expect(inputs[0]).toContain('data-task-offset="3"');
    // All raw HTML inputs remain disabled and stripped of executable attributes
    expect(inputs[1]).toContain('disabled=""');
    expect(inputs[2]).toContain('disabled=""');
    expect(inputs[3]).toContain('disabled=""');
    expect(markup).not.toContain("onclick");
  });

  test("toggles only verified task checkbox markers at offset without altering formatting", () => {
    const markdown = "  - [ ] First\r\n  - [X] Second";

    expect(toggleTaskCheckboxAtOffset(markdown, 5, true)).toBe("  - [x] First\r\n  - [X] Second");
    expect(toggleTaskCheckboxAtOffset(markdown, 20, false)).toBe("  - [ ] First\r\n  - [ ] Second");
    expect(toggleTaskCheckboxAtOffset(markdown, 2, true)).toBeNull();
    expect(toggleTaskCheckboxAtOffset(markdown, 4, true)).toBeNull();
    expect(toggleTaskCheckboxAtOffset(markdown, 999, true)).toBeNull();
  });

  test("preserves wiki links and GFM alerts alongside interactive task lists", () => {
    const markdown = "> [!TIP]\n> Check [[note-1|Project Plan]]\n\n- [ ] Review";
    const markup = renderToStaticMarkup(
      <MarkdownPreview content={markdown} onContentChange={vi.fn()} />,
    );

    expect(markup).toContain("markdown-alert-tip");
    expect(markup).toContain("Project Plan");
    expect(markup).toContain('aria-label="Review"');
    expect(markup).not.toContain("disabled");
  });

  test("renders clickable wiki-link buttons with decoded targets in both default and HTML modes", () => {
    const markdown =
      "链接一 [[note:eb0b9183-7e7a-4f4d-b886-8c3ad156b589|Tokio 运行时深入]] 与 [[简单标题]]";

    for (const renderHtml of [false, true]) {
      const markup = renderToStaticMarkup(
        <MarkdownPreview content={markdown} renderHtml={renderHtml} onOpenWikiLink={vi.fn()} />,
      );

      expect(markup).toContain("<button");
      expect(markup).toContain('data-wiki-target="note:eb0b9183-7e7a-4f4d-b886-8c3ad156b589"');
      expect(markup).toContain('data-wiki-target="简单标题"');
      expect(markup).toContain("Tokio 运行时深入");
    }
  });

  test("keeps unsafe javascript links neutralized even when preserving wiki scheme", () => {
    for (const renderHtml of [false, true]) {
      const markup = renderToStaticMarkup(
        <MarkdownPreview content="[xss](javascript:alert(1))" renderHtml={renderHtml} />,
      );

      expect(markup).toContain("xss");
      expect(markup).not.toContain("javascript:");
    }
  });

  test("renders inline countdown markers in paragraphs using the local clock", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 20, 21, 17, 0));

    const markup = renderToStaticMarkup(
      <MarkdownPreview content={"健康宣讲 PPT 截止时间：\n\n{{countdown:2026-12-20 23:59}}"} />,
    );

    expect(markup).toContain("健康宣讲 PPT 截止时间：");
    expect(markup).toContain('role="timer"');
    expect(markup).toContain('data-countdown-state="remaining"');
    expect(markup).toContain("markdown-countdown");
    expect(markup).toContain("02h 42m");
    expect(markup).not.toContain("{{countdown:");
  });

  test("renders compact countdown markers alongside the original format", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 20, 21, 17, 0));

    const markup = renderToStaticMarkup(
      <MarkdownPreview
        content={"原格式：{{countdown:2026-12-20 23:59}}，紧凑格式：{{countdown:20261220 2359}}"}
      />,
    );

    expect(markup.match(/role="timer"/g)).toHaveLength(2);
    expect(markup.match(/02h 42m/g)).toHaveLength(2);
    expect(markup).not.toContain("{{countdown:");
  });

  test("renders multiple countdowns in list items and GFM table cells", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 20, 21, 17, 0));
    const content = [
      "同一段两个倒计时：{{countdown:2026-12-20 23:59}} 和 {{countdown:2026-12-21 01:00}}",
      "",
      "- 列表中的作业：{{countdown:2026-12-20 23:59}}",
      "",
      "| 项目 | 剩余时间 |",
      "| --- | --- |",
      "| 外拍作业 | {{countdown:20261221 0100}} |",
    ].join("\n");

    const markup = renderToStaticMarkup(<MarkdownPreview content={content} />);

    expect(markup).toContain("<ul");
    expect(markup).toContain("<table");
    expect(markup.match(/role="timer"/g)).toHaveLength(4);
    expect(markup.match(/02h 42m/g)).toHaveLength(2);
    expect(markup.match(/03h 43m/g)).toHaveLength(2);
    expect(markup).not.toContain("{{countdown:");
  });

  test("leaves markers inside inline code and fenced code blocks untouched", () => {
    const content = [
      "行内：`{{countdown:2026-12-20 23:59}}` 和 `{{countdown:20261220 2359}}`",
      "",
      "```text",
      "{{countdown:2026-12-20 23:59}}",
      "{{countdown:20261220 2359}}",
      "```",
    ].join("\n");

    const markup = renderToStaticMarkup(<MarkdownPreview content={content} />);

    expect(markup).not.toContain('role="timer"');
    expect(markup.match(/\{\{countdown:2026-12-20 23:59\}\}/g)).toHaveLength(2);
    expect(markup.match(/\{\{countdown:20261220 2359\}\}/g)).toHaveLength(2);
    expect(markup).toContain("<code");
    expect(markup).toContain("markdown-code-block");
  });

  test("leaves invalid countdown syntax as text without failing the rest of the document", () => {
    const content = [
      "无效日期：{{countdown:2026-02-30 23:59}}",
      "",
      "无效时间：{{countdown:2026-12-20 25:70}}",
      "",
      "无效紧凑日期：{{countdown:20260230 2359}}",
      "",
      "无效紧凑时间：{{countdown:20261220 2500}}",
      "",
      "缺少时间：{{countdown:2026-12-20}}，错误格式：{{countdown:tomorrow}}",
      "",
      "仍然正常：**正文**",
    ].join("\n");

    const markup = renderToStaticMarkup(<MarkdownPreview content={content} />);

    expect(markup).not.toContain('role="timer"');
    expect(markup).toContain("{{countdown:2026-02-30 23:59}}");
    expect(markup).toContain("{{countdown:2026-12-20 25:70}}");
    expect(markup).toContain("{{countdown:20260230 2359}}");
    expect(markup).toContain("{{countdown:20261220 2500}}");
    expect(markup).toContain("{{countdown:2026-12-20}}");
    expect(markup).toContain("{{countdown:tomorrow}}");
    expect(markup).toContain("<strong");
    expect(markup).toContain("仍然正常");
  });

  test("keeps valid countdowns working next to invalid syntax and rich Markdown", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 20, 21, 17, 0));
    const content =
      "**有效**：{{countdown:2026-12-20 23:59}}，无效：{{countdown:2026-02-30 23:59}}，[链接](https://example.com)";

    const markup = renderToStaticMarkup(<MarkdownPreview content={content} />);

    expect(markup.match(/role="timer"/g)).toHaveLength(1);
    expect(markup).toContain("02h 42m");
    expect(markup).toContain("{{countdown:2026-02-30 23:59}}");
    expect(markup).toContain("<strong");
    expect(markup).toContain("<a ");
  });

  test("keeps countdowns rendered when raw HTML mode is enabled and sanitized", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 20, 21, 17, 0));

    const markup = renderToStaticMarkup(
      <MarkdownPreview
        content={"<div>原始 HTML</div>\n\n{{countdown:2026-12-20 23:59}}"}
        renderHtml
      />,
    );

    expect(markup).toContain("原始 HTML");
    expect(markup).toContain('role="timer"');
    expect(markup).toContain("02h 42m");
  });

  test("preserves extra blank lines between prose and quotes when enabled", () => {
    const markup = renderToStaticMarkup(
      <MarkdownPreview
        content={"> First  \n> Second\n\nOne\n\nTwo\n\n\nThree"}
        preserveBlankLines
      />,
    );

    expect(markup).toContain("<br");
    expect(
      markup.match(/margin-top:calc\(var\(--editor-paragraph-spacing\) \+ 1lh\)/g),
    ).toHaveLength(1);
  });

  test("keeps extra blank lines collapsed by default and handles CRLF plus raw HTML", () => {
    const content = "First\r\n  \r\n\r\nSecond";

    expect(renderToStaticMarkup(<MarkdownPreview content={content} />)).not.toContain(
      "margin-top:",
    );
    const markup = renderToStaticMarkup(
      <MarkdownPreview content={content} preserveBlankLines renderHtml />,
    );
    expect(markup).toContain("margin-top:calc(var(--editor-paragraph-spacing) + 1lh)");
  });

  test("does not insert spacing within lists or across code blocks", () => {
    const markup = renderToStaticMarkup(
      <MarkdownPreview content={"- One\n\n  Two\n\n~~~\nx\n\ny\n~~~\n\nEnd"} preserveBlankLines />,
    );
    expect(markup).not.toContain("margin-top:");
  });
});

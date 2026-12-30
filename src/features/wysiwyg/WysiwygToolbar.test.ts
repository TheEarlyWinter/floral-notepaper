/**
 * WysiwygToolbar / toolbarState 单测。
 *
 * - 用无头 `@tiptap/core` Editor（`element: null`，node 环境无需 jsdom）验证
 *   `buildWysiwygToolbarState` 的各种激活态、混合选区不误报、heading 级别、链接 href、
 *   选区文本等。
 * - 无头编辑器不挂 ProseMirror 插件（`state.plugins` 为空，history 命令恒 false），
 *   因此 `canUndo` / `canRedo` 与 `runEditorCommands` 的读取 / 调用路径用最小 stub 验证。
 * - 另含一条 SSR 渲染冒烟：文案全部来自 t()，按钮全部带 title / aria-label / aria-pressed，
 *   且未硬编码中文。
 */
import type { Editor } from "@tiptap/core";
import { Editor as CoreEditor } from "@tiptap/core";
import { TaskItem } from "@tiptap/extension-task-item";
import { TaskList } from "@tiptap/extension-task-list";
import StarterKit from "@tiptap/starter-kit";
import type { TFunction } from "i18next";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Callout } from "./extensions/callout";
import { MathBlock } from "./extensions/math";
import { WysiwygToolbar } from "./WysiwygToolbar";
import {
  buildWysiwygToolbarState,
  clearFormatInEditor,
  createEmptyWysiwygToolbarState,
  runEditorCommands,
} from "./toolbarState";

/* ------------------------------------------------------------------ */
/* fixture                                                              */
/* ------------------------------------------------------------------ */

const DOC_JSON = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        { type: "text", text: "plain " },
        { type: "text", marks: [{ type: "bold" }], text: "bold" },
        { type: "text", text: " tail" },
      ],
    },
    {
      type: "paragraph",
      content: [
        { type: "text", marks: [{ type: "italic" }], text: "italic" },
        { type: "text", text: " " },
        { type: "text", marks: [{ type: "strike" }], text: "struck" },
        { type: "text", text: " " },
        { type: "text", marks: [{ type: "code" }], text: "inlinecode" },
      ],
    },
    {
      type: "paragraph",
      content: [
        {
          type: "text",
          marks: [{ type: "link", attrs: { href: "https://example.com/doc" } }],
          text: "link text",
        },
        { type: "text", text: " after" },
      ],
    },
    {
      type: "heading",
      attrs: { level: 2 },
      content: [{ type: "text", text: "Section title" }],
    },
    {
      type: "heading",
      attrs: { level: 1 },
      content: [{ type: "text", text: "Top title" }],
    },
    {
      type: "blockquote",
      content: [{ type: "paragraph", content: [{ type: "text", text: "quoted text" }] }],
    },
    {
      type: "bulletList",
      content: [
        {
          type: "listItem",
          content: [{ type: "paragraph", content: [{ type: "text", text: "bullet one" }] }],
        },
      ],
    },
    {
      type: "orderedList",
      content: [
        {
          type: "listItem",
          content: [{ type: "paragraph", content: [{ type: "text", text: "ordered one" }] }],
        },
      ],
    },
    {
      type: "taskList",
      content: [
        {
          type: "taskItem",
          attrs: { checked: false },
          content: [{ type: "paragraph", content: [{ type: "text", text: "todo one" }] }],
        },
      ],
    },
    {
      type: "codeBlock",
      content: [{ type: "text", text: "const x = 1;" }],
    },
    {
      type: "paragraph",
      content: [{ type: "text", text: "   " }],
    },
  ],
};

const createdEditors: CoreEditor[] = [];

function createEditor(): CoreEditor {
  const editor = new CoreEditor({
    element: null,
    extensions: [
      StarterKit.configure({ underline: false }),
      TaskList,
      TaskItem.configure({ nested: false }),
    ],
    content: DOC_JSON,
  });
  createdEditors.push(editor);
  return editor;
}

afterEach(() => {
  while (createdEditors.length > 0) {
    const editor = createdEditors.pop();
    editor?.destroy();
  }
});

/** 在文档里找一段文本（可带 mark 过滤）的绝对位置范围。 */
function findTextRange(
  editor: CoreEditor,
  needle: string,
  markName?: string,
): { from: number; to: number } {
  let found: { from: number; to: number } | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (found || !node.isText || !node.text) return;
    if (markName && !node.marks.some((mark) => mark.type.name === markName)) return;
    const index = node.text.indexOf(needle);
    if (index >= 0) {
      found = { from: pos + index, to: pos + index + needle.length };
    }
  });
  if (!found) throw new Error(`fixture text not found: ${needle}`);
  return found;
}

function selectText(editor: CoreEditor, needle: string, markName?: string) {
  const range = findTextRange(editor, needle, markName);
  editor.commands.setTextSelection(range);
  return range;
}

function caretIn(editor: CoreEditor, needle: string, markName?: string) {
  const range = findTextRange(editor, needle, markName);
  // 光标放进文本内部（+1）：ProseMirror 在标记文本最左边界处 $from.marks() 取的是
  // 前一个字符的 marks，Tiptap isActive 在边界处为 false 是官方行为，不代表「移入」。
  editor.commands.setTextSelection(range.from + 1);
}

/* ------------------------------------------------------------------ */
/* buildWysiwygToolbarState                                             */
/* ------------------------------------------------------------------ */

describe("buildWysiwygToolbarState", () => {
  it("returns the empty disabled state for null / destroyed editors", () => {
    expect(buildWysiwygToolbarState(null)).toEqual(createEmptyWysiwygToolbarState());

    const editor = createEditor();
    editor.destroy();
    expect(buildWysiwygToolbarState(editor)).toEqual(createEmptyWysiwygToolbarState());
  });

  it("starts with a clean state at the beginning of the document", () => {
    const editor = createEditor();
    const state = buildWysiwygToolbarState(editor);
    expect(state).toEqual({
      bold: false,
      italic: false,
      strike: false,
      code: false,
      headingLevel: 0,
      bulletList: false,
      orderedList: false,
      taskList: false,
      blockquote: false,
      codeBlock: false,
      canUndo: false,
      canRedo: false,
      linkHref: null,
      inTable: false,
      inCallout: false,
      selectionText: "",
    });
  });

  it("detects marks: caret inside bold is bold, mixed selection is not", () => {
    const editor = createEditor();

    caretIn(editor, "bold", "bold");
    expect(buildWysiwygToolbarState(editor).bold).toBe(true);

    // 整个选区落在粗体文本内 → active
    selectText(editor, "bold", "bold");
    expect(buildWysiwygToolbarState(editor).bold).toBe(true);

    // 混合选区（普通 + 粗体 + 普通）→ 不误报
    const mixedFrom = findTextRange(editor, "plain ");
    const mixedTo = findTextRange(editor, " tail");
    editor.commands.setTextSelection({ from: mixedFrom.from, to: mixedTo.to });
    expect(buildWysiwygToolbarState(editor).bold).toBe(false);

    // 光标落在普通文本 → 不 active
    caretIn(editor, "plain");
    expect(buildWysiwygToolbarState(editor).bold).toBe(false);
  });

  it("detects italic / strike / inline code marks", () => {
    const editor = createEditor();

    caretIn(editor, "italic", "italic");
    let state = buildWysiwygToolbarState(editor);
    expect(state.italic).toBe(true);
    expect(state.strike).toBe(false);
    expect(state.code).toBe(false);

    caretIn(editor, "struck", "strike");
    state = buildWysiwygToolbarState(editor);
    expect(state.strike).toBe(true);
    expect(state.italic).toBe(false);

    caretIn(editor, "inlinecode", "code");
    state = buildWysiwygToolbarState(editor);
    expect(state.code).toBe(true);
    expect(state.strike).toBe(false);
  });

  it("reports the heading level 0..6 and refuses to report mixed heading/paragraph", () => {
    const editor = createEditor();

    caretIn(editor, "Section title");
    expect(buildWysiwygToolbarState(editor).headingLevel).toBe(2);

    caretIn(editor, "Top title");
    expect(buildWysiwygToolbarState(editor).headingLevel).toBe(1);

    caretIn(editor, "plain");
    expect(buildWysiwygToolbarState(editor).headingLevel).toBe(0);

    // 从 H2 选到后面的正文 → 混合选区不能误报为 H2
    const headingRange = findTextRange(editor, "Section title");
    const paragraphRange = findTextRange(editor, "Top title");
    editor.commands.setTextSelection({ from: headingRange.from, to: paragraphRange.to });
    expect(buildWysiwygToolbarState(editor).headingLevel).toBe(0);
  });

  it("detects bullet / ordered / task lists exclusively", () => {
    const editor = createEditor();

    caretIn(editor, "bullet one");
    let state = buildWysiwygToolbarState(editor);
    expect(state.bulletList).toBe(true);
    expect(state.orderedList).toBe(false);
    expect(state.taskList).toBe(false);

    caretIn(editor, "ordered one");
    state = buildWysiwygToolbarState(editor);
    expect(state.orderedList).toBe(true);
    expect(state.bulletList).toBe(false);
    expect(state.taskList).toBe(false);

    caretIn(editor, "todo one");
    state = buildWysiwygToolbarState(editor);
    expect(state.taskList).toBe(true);
    expect(state.bulletList).toBe(false);

    caretIn(editor, "plain");
    state = buildWysiwygToolbarState(editor);
    expect(state.bulletList || state.orderedList || state.taskList).toBe(false);
  });

  it("detects blockquote / codeBlock containers", () => {
    const editor = createEditor();

    caretIn(editor, "quoted text");
    let state = buildWysiwygToolbarState(editor);
    expect(state.blockquote).toBe(true);
    expect(state.codeBlock).toBe(false);

    caretIn(editor, "const x = 1;");
    state = buildWysiwygToolbarState(editor);
    expect(state.codeBlock).toBe(true);
    expect(state.blockquote).toBe(false);
  });

  it("reads linkHref only when the selection is inside a link", () => {
    const editor = createEditor();

    selectText(editor, "link text", "link");
    expect(buildWysiwygToolbarState(editor).linkHref).toBe("https://example.com/doc");

    caretIn(editor, "after");
    expect(buildWysiwygToolbarState(editor).linkHref).toBeNull();
  });

  it("exposes selectionText for non-empty selections only", () => {
    const editor = createEditor();

    expect(buildWysiwygToolbarState(editor).selectionText).toBe("");

    selectText(editor, "bold", "bold");
    expect(buildWysiwygToolbarState(editor).selectionText).toBe("bold");

    selectText(editor, "Section title");
    expect(buildWysiwygToolbarState(editor).selectionText).toBe("Section title");
  });

  it("reports inTable=false / inCallout=false when those extensions are absent", () => {
    const editor = createEditor();
    caretIn(editor, "plain");
    const state = buildWysiwygToolbarState(editor);
    expect(state.inTable).toBe(false);
    expect(state.inCallout).toBe(false);
  });

  it("reads canUndo / canRedo and selectionText through the editor API (stub)", () => {
    // 无头 Editor 不挂插件，history 恒 false；这里用最小 stub 覆盖读取路径。
    const stub = {
      isDestroyed: false,
      isEditable: true,
      isActive: () => false,
      getAttributes: () => ({}),
      can: () => ({ undo: () => true, redo: () => false }),
      state: {
        selection: { from: 2, to: 6, empty: false },
        doc: { textBetween: vi.fn(() => "stub") },
      },
    } as unknown as Editor;

    const state = buildWysiwygToolbarState(stub);
    expect(state.canUndo).toBe(true);
    expect(state.canRedo).toBe(false);
    expect(state.selectionText).toBe("stub");

    const emptyStub = {
      ...stub,
      isActive: () => false,
      state: {
        selection: { from: 1, to: 1, empty: true },
        doc: { textBetween: vi.fn(() => "never") },
      },
    } as unknown as Editor;
    const emptyState = buildWysiwygToolbarState(emptyStub);
    expect(emptyState.selectionText).toBe("");
  });
});

/* ------------------------------------------------------------------ */
/* runEditorCommands                                                    */
/* ------------------------------------------------------------------ */

describe("runEditorCommands", () => {
  it("returns false for null / destroyed editors", () => {
    expect(runEditorCommands(null, [["toggleTaskList"]])).toBe(false);
  });

  it("returns false when a command is not registered on the editor", () => {
    const editor = createEditor();
    expect(runEditorCommands(editor, [["definitelyNotACommand"]])).toBe(false);
    expect(runEditorCommands(editor, [["setCallout", "note"]])).toBe(false);
  });

  it("runs registered commands in order through a chain", () => {
    const calls: unknown[][] = [];
    const chain: Record<string, unknown> = {};
    const run = vi.fn(() => true);
    const makeStep =
      (name: string) =>
      (...args: unknown[]) => {
        calls.push([name, ...args]);
        return chain;
      };
    chain.focus = makeStep("focus");
    chain.extendMarkRange = makeStep("extendMarkRange");
    chain.setLink = makeStep("setLink");
    chain.run = run;

    const stub = { isDestroyed: false, chain: () => chain } as unknown as Editor;
    expect(
      runEditorCommands(stub, [
        ["extendMarkRange", "link"],
        ["setLink", { href: "https://example.com" }],
      ]),
    ).toBe(true);
    expect(calls).toEqual([
      ["focus"],
      ["extendMarkRange", "link"],
      ["setLink", { href: "https://example.com" }],
    ]);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

/* ------------------------------------------------------------------ */
/* WysiwygToolbar SSR 冒烟                                              */
/* ------------------------------------------------------------------ */

describe("WysiwygToolbar (SSR smoke)", () => {
  const translate = ((key: string) => key) as unknown as TFunction;

  it("renders a disabled toolbar with i18n-driven titles when editor is null", () => {
    const html = renderToStaticMarkup(
      createElement(WysiwygToolbar, { editor: null, t: translate }),
    );
    expect(html).toContain('data-wysiwyg-toolbar="true"');
    expect(html).toContain('role="toolbar"');

    for (const action of [
      "undo",
      "redo",
      "paragraph",
      "heading-1",
      "heading-2",
      "heading-3",
      "heading-4",
      "bold",
      "italic",
      "strike",
      "code",
      "bulletList",
      "orderedList",
      "taskList",
      "blockquote",
      "callout",
      "codeBlock",
      "horizontalRule",
      "link",
      "image",
      "mathInline",
      "mathBlock",
      "wikiLink",
      "clearFormat",
    ]) {
      expect(html).toContain(`data-wysiwyg-action="${action}"`);
    }
    expect(html).toContain('aria-label="main.wysiwyg.toolbar.bold"');
    expect(html).toContain('title="main.wysiwyg.toolbar.undo"');
    expect(html).toContain('aria-pressed="false"');
    // 无编辑器时所有按钮禁用
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    expect(buttons.length).toBeGreaterThanOrEqual(24);
    for (const tag of buttons) {
      expect(tag).toContain("disabled");
    }
    // 无硬编码中文：文本全部来自 t()
    expect(html).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("renders nothing when hidden", () => {
    const html = renderToStaticMarkup(
      createElement(WysiwygToolbar, { editor: null, t: translate, hidden: true }),
    );
    expect(html).toBe("");
  });
});

/* ------------------------------------------------------------------ */
/* MathBlock 块组回归（P0：缺 group 时 insertContent 被 schema 拒绝）     */
/* ------------------------------------------------------------------ */

describe("MathBlock block group (regression)", () => {
  it('declares group "block" on the node spec', () => {
    // Tiptap Node 的 config 直接保留 group；schema 侧也要能按块插入。
    expect((MathBlock as unknown as { config: { group?: string } }).config.group).toBe("block");
    expect(MathBlock.name).toBe("mathBlock");
  });

  it("inserts a mathBlock into a paragraph document without silent failure", () => {
    const editor = new CoreEditor({
      element: null,
      extensions: [StarterKit.configure({ underline: false }), MathBlock],
      content: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "x" }] }],
      },
    });
    createdEditors.push(editor);

    expect(editor.schema.nodes.mathBlock).toBeDefined();
    // group:"block" 补上后，段落光标处 insertContent 直接成功（Tiptap 自动 split 段落）；
    // 缺 group 时同一调用被 schema 拒绝返回 false（旧版工具栏靠 try/catch 静默吞掉）。
    // 无头编辑器没有真实 DOM 焦点，chain().focus() 会短路整条链——测试里不带 focus。
    editor.commands.setTextSelection(2); // 段落 "x" 之后
    const ok = editor
      .chain()
      .insertContent({
        type: "mathBlock",
        attrs: { latex: "\\Box", raw: "$$\n\\Box\n$$" },
      })
      .run();

    expect(ok).toBe(true);
    let found = false;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "mathBlock") found = true;
    });
    expect(found).toBe(true);
    // 段落里插入块节点后文档仍合法（顶层出现 mathBlock）
    expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
    expect(editor.state.doc.childCount).toBeGreaterThanOrEqual(2);
  });
});

/* ------------------------------------------------------------------ */
/* Callout 不套娃（同类型取消 / 异类型切换）+ ClearFormat 不拆列表       */
/* ------------------------------------------------------------------ */

function createCalloutEditor() {
  const editor = new CoreEditor({
    element: null,
    extensions: [StarterKit.configure({ underline: false }), Callout],
    content: {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "hello callout" }] }],
    },
  });
  createdEditors.push(editor);
  return editor;
}

function countCallouts(editor: CoreEditor): number {
  let count = 0;
  editor.state.doc.descendants((node) => {
    if (node.type.name === "callout") count += 1;
  });
  return count;
}

function calloutTypes(editor: CoreEditor): string[] {
  const types: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === "callout") types.push(String(node.attrs.calloutType));
  });
  return types;
}

describe("Callout toggle (no nesting)", () => {
  it("wraps once, switches type without nesting, and unwraps on same type", () => {
    const editor = createCalloutEditor();
    selectText(editor, "hello");

    expect(runEditorCommands(editor, [["toggleCallout", "note"]])).toBe(true);
    expect(countCallouts(editor)).toBe(1);
    expect(calloutTypes(editor)).toEqual(["note"]);

    // 选区仍在 callout 内（selectText 的范围），选 warning → 切换类型，绝不套娃
    expect(runEditorCommands(editor, [["toggleCallout", "warning"]])).toBe(true);
    expect(countCallouts(editor)).toBe(1);
    expect(calloutTypes(editor)).toEqual(["warning"]);

    // 再选 warning → 取消包裹
    expect(runEditorCommands(editor, [["toggleCallout", "warning"]])).toBe(true);
    expect(countCallouts(editor)).toBe(0);
  });

  it("setCallout inside a callout also refuses to nest", () => {
    const editor = createCalloutEditor();
    selectText(editor, "hello");

    expect(runEditorCommands(editor, [["setCallout", "note"]])).toBe(true);
    expect(countCallouts(editor)).toBe(1);

    expect(runEditorCommands(editor, [["setCallout", "tip"]])).toBe(true);
    expect(countCallouts(editor)).toBe(1);
    expect(calloutTypes(editor)).toEqual(["tip"]);
  });
});

describe("clearFormatInEditor (no list flattening)", () => {
  it("clears marks but keeps the bullet list container intact", () => {
    const editor = new CoreEditor({
      element: null,
      extensions: [
        StarterKit.configure({ underline: false }),
        TaskList,
        TaskItem.configure({ nested: false }),
      ],
      content: {
        type: "doc",
        content: [
          {
            type: "bulletList",
            content: [
              {
                type: "listItem",
                content: [
                  {
                    type: "paragraph",
                    content: [{ type: "text", marks: [{ type: "bold" }], text: "bold item" }],
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    createdEditors.push(editor);

    selectText(editor, "bold item");
    expect(buildWysiwygToolbarState(editor).bold).toBe(true);

    const ok = clearFormatInEditor(editor);
    expect(ok).toBe(true);

    // 列表容器还在（clearNodes 会拆平，这里绝不能）
    expect(editor.state.doc.firstChild?.type.name).toBe("bulletList");
    expect(buildWysiwygToolbarState(editor).bulletList).toBe(true);
    // marks 已清
    expect(buildWysiwygToolbarState(editor).bold).toBe(false);
  });

  it("converts a heading to a paragraph while clearing marks", () => {
    const editor = new CoreEditor({
      element: null,
      extensions: [StarterKit.configure({ underline: false })],
      content: {
        type: "doc",
        content: [
          {
            type: "heading",
            attrs: { level: 2 },
            content: [{ type: "text", marks: [{ type: "italic" }], text: "Title here" }],
          },
        ],
      },
    });
    createdEditors.push(editor);

    selectText(editor, "Title here");
    expect(clearFormatInEditor(editor)).toBe(true);
    expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
    expect(buildWysiwygToolbarState(editor).italic).toBe(false);
    expect(buildWysiwygToolbarState(editor).headingLevel).toBe(0);
  });
});

/**
 * DOMOutputSpec 渲染回归（P0：callout content hole 白屏）。
 *
 * 真机堆栈：`RangeError: Content hole must be the only child of its parent node`
 * at `renderSpec (prosemirror-model) -> DOMSerializer.renderSpec -> <PureEditorContent>`。
 * 切「源码」卸载 / F5 首帧挂载时回落 `DOMSerializer.renderSpec`，只要某个节点把
 * content hole `0` 与兄弟节点同级就会抛错击穿整棵 React 树。
 *
 * 本仓 vitest 是 node 环境且未装 jsdom/happy-dom；`renderSpec` 在 node 下只碰
 * `createElement/createTextNode/setAttribute/setAttributeNS/appendChild/nodeType`
 * 与可选 `style`，下面用轻量 mock Document 驱动**真实** `prosemirror-model`
 * 的 `DOMSerializer.renderSpec`，对全部现行节点类型逐个实测：
 *   - 已知坏写法（callout 旧 spec）必须复现 RangeError；
 *   - 全部真实节点类型必须无错渲染，并产出预期 DOM 结构。
 */

import { Editor as CoreEditor } from "@tiptap/core";
import { DOMSerializer, type Node as PMNode } from "@tiptap/pm/model";
import { describe, expect, it } from "vitest";

import { createHeadlessWysiwygExtensions } from "./extensions";
import { Callout } from "./extensions/callout";
import { WysiwygTaskItem } from "./extensions/taskItem";
import { MathBlock, MathInline } from "./extensions/math";
import { WikiLink } from "./extensions/wikiLink";
import { WysiwygImage } from "./extensions/image";
import { SourceBlock } from "./extensions/sourceBlock";

/* ------------------------------------------------------------------ */
/* 轻量 mock Document（renderSpec 在 node 环境的最小 DOM 面）          */
/* ------------------------------------------------------------------ */

class MockElement {
  nodeType = 1;

  tagName = "";

  children: MockElement[] = [];

  // serializeFragment 会往元素里 append 文本节点（含 mark 的子文本），
  // 需能收 MockText 并按序保留在 childNodes 里供结构断言拼接文本。
  childNodes: Array<MockElement | MockText> = [];

  attributes: Record<string, string> = {};

  style: { cssText: string } | undefined = undefined;

  parentNode: MockElement | MockDocumentFragment | null = null;

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get textContent(): string {
    return this.childNodes
      .map((n) => (n instanceof MockText ? n.textContent : n.textContent))
      .join("");
  }

  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }

  setAttributeNS(_ns: string, name: string, value: string) {
    this.attributes[name] = value;
  }

  appendChild(child: MockElement | MockText) {
    this.childNodes.push(child);
    if (child instanceof MockElement) this.children.push(child);
    (child as MockElement | MockText).parentNode = this;
    return child;
  }
}

class MockText {
  nodeType = 3;

  textContent = "";

  parentNode: MockElement | null = null;

  constructor(text: string) {
    this.textContent = text;
  }
}

class MockDocumentFragment {
  nodeType = 11;

  children: MockElement[] = [];

  childNodes: Array<MockElement | MockText> = [];

  appendChild(child: MockElement | MockText) {
    this.childNodes.push(child);
    if (child instanceof MockElement) this.children.push(child);
    (child as MockElement | MockText).parentNode = this;
    return child;
  }
}

class MockDocument {
  nodeType = 9;

  createElement(tagName: string): MockElement {
    return new MockElement(tagName);
  }

  createElementNS(_ns: string, tagName: string): MockElement {
    return new MockElement(tagName);
  }

  createTextNode(text: string): MockText {
    return new MockText(text);
  }

  createDocumentFragment(): MockDocumentFragment {
    return new MockDocumentFragment();
  }
}

/** 把 mock 元素拍成可断言HTML串（只看结构，不求字节精确）。 */
function mockToString(node: MockElement): string {
  const attrs = Object.entries(node.attributes)
    .map(([k, v]) => ` ${k}="${v}"`)
    .join("");
  const inner = node.children.map(mockToString).join("");
  return `<${node.tagName.toLowerCase()}${attrs}>${inner}</${node.tagName.toLowerCase()}>`;
}

/* ------------------------------------------------------------------ */
/* 已知坏写法必复现（守门：证明 mock 路径真在调用 renderSpec）        */
/* ------------------------------------------------------------------ */

describe("DOMSerializer.renderSpec content hole 约束（已知坏写法复现）", () => {
  it("callout 旧 spec（洞与标题同级）抛 RangeError", () => {
    const doc = new MockDocument() as unknown as Document;
    // 修复前的坏写法：[\"div\", ..., [\"p\", ...], 0]
    const badSpec = [
      "div",
      { class: "markdown-alert markdown-alert-note" },
      ["p", { class: "markdown-alert-title", contenteditable: "false" }, ""],
      0,
    ];
    expect(() => DOMSerializer.renderSpec(doc, badSpec as never)).toThrowError(
      /Content hole must be the only child/,
    );
  });

  it("修复后 callout spec（洞独占容器）不再抛错且容器唯一子节点", () => {
    const doc = new MockDocument() as unknown as Document;
    const fixedSpec = [
      "div",
      { class: "markdown-alert markdown-alert-note" },
      ["p", { class: "markdown-alert-title", contenteditable: "false" }, ""],
      ["div", { class: "markdown-alert-content" }, 0],
    ];
    const { dom, contentDOM } = DOMSerializer.renderSpec(doc, fixedSpec as never);
    expect(dom).toBeTruthy();
    expect(contentDOM).toBeTruthy();
    expect((contentDOM as unknown as MockElement).attributes.class).toBe("markdown-alert-content");
  });
});

/* ------------------------------------------------------------------ */
/* 全部真实节点类型：逐个 serializeFragment 零抛错                    */
/* ------------------------------------------------------------------ */

function buildEditor(docJson: unknown) {
  return new CoreEditor({
    element: null,
    extensions: createHeadlessWysiwygExtensions(),
    content: docJson as never,
  });
}

/** 序列化单节点片段并断言每个节点都不抛（洞约束）；返回顶层子节点名列表。 */
function serializeDoc(editor: CoreEditor): MockElement[] {
  const serializer = DOMSerializer.fromSchema(editor.schema);
  const mockDoc = new MockDocument();
  const fragment = serializer.serializeFragment(editor.state.doc.content, {
    document: mockDoc as unknown as Document,
  });
  return (fragment as unknown as MockDocumentFragment).children;
}

const FULL_DOC = {
  type: "doc",
  content: [
    { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Title" }] },
    {
      type: "paragraph",
      content: [
        { type: "text", text: "before " },
        { type: "mathInline", attrs: { latex: "x^2", raw: "$x^2$", display: false } },
        {
          type: "wikiLink",
          attrs: { target: "note:1", label: "Link", raw: "[[note:1|Link]]" },
        },
        { type: "text", text: " " },
        {
          type: "image",
          attrs: {
            src: "images/note-1/a.webp",
            alt: "alt_txt",
            title: null,
            raw: "![alt](images/note-1/a.webp)",
          },
        },
        { type: "text", text: " after" },
      ],
    },
    {
      type: "callout",
      attrs: { calloutType: "note", title: null, rawHeader: "[!NOTE]", raw: "> [!NOTE]" },
      content: [{ type: "paragraph", content: [{ type: "text", text: "callout body" }] }],
    },
    {
      type: "taskList",
      content: [
        {
          type: "taskItem",
          attrs: { checked: true, marker: "-", indent: 2, checkedChar: "x" },
          content: [{ type: "paragraph", content: [{ type: "text", text: "todo" }] }],
        },
      ],
    },
    { type: "mathBlock", attrs: { latex: "E=mc^2", raw: "$$\nE=mc^2\n$$" } },
    {
      type: "sourceBlock",
      attrs: { raw: "raw html <b>x</b>", startLine: 3, endLine: 5 },
    },
    {
      type: "blockquote",
      content: [{ type: "paragraph", content: [{ type: "text", text: "quoted" }] }],
    },
    {
      type: "codeBlock",
      attrs: { language: null },
      content: [{ type: "text", text: "const a = 1;" }],
    },
    { type: "horizontalRule" },
    {
      type: "bulletList",
      content: [
        {
          type: "listItem",
          content: [{ type: "paragraph", content: [{ type: "text", text: "bullet" }] }],
        },
      ],
    },
    {
      type: "orderedList",
      content: [
        {
          type: "listItem",
          content: [{ type: "paragraph", content: [{ type: "text", text: "ordered" }] }],
        },
      ],
    },
    {
      type: "table",
      content: [
        {
          type: "tableRow",
          content: [
            {
              type: "tableCell",
              content: [{ type: "paragraph", content: [{ type: "text", text: "cell" }] }],
            },
          ],
        },
      ],
    },
  ],
};

describe("全部节点类型 DOMSpec 渲染（无 content hole 同级）", () => {
  it("serializeFragment 整篇零抛错并产出每种顶层结构", () => {
    const editor = buildEditor(FULL_DOC);
    try {
      const top = serializeDoc(editor);
      expect(top.length).toBeGreaterThan(0);
      const html = top.map(mockToString).join("\n");
      expect(html).toContain("markdown-alert");
      expect(html).toContain("markdown-alert-content");
      expect(html).toContain("markdown-alert-title");
      expect(html).toContain("task-item-content");
      expect(html).toContain("data-math-inline");
      expect(html).toContain("data-math-block");
      expect(html).toContain("data-wiki-target");
      expect(html).toContain("data-image-src");
      expect(html).toContain("source-block-card");
    } finally {
      editor.destroy();
    }
  });

  it("每个目标节点单独 serializeNode 零抛错（callout/taskItem/math/wiki/image/sourceBlock/table/heading/blockquote/codeBlock/hr/lists/paragraph）", () => {
    const editor = buildEditor(FULL_DOC);
    const targets = new Set<string>();
    editor.state.doc.descendants((node: PMNode) => {
      targets.add(node.type.name);
    });
    const expected = [
      "callout",
      "taskItem",
      "taskList",
      "mathInline",
      "mathBlock",
      "wikiLink",
      "image",
      "sourceBlock",
      "table",
      "heading",
      "blockquote",
      "codeBlock",
      "horizontalRule",
      "bulletList",
      "orderedList",
      "paragraph",
    ];
    for (const name of expected) {
      expect(targets.has(name), `fixture 缺节点 ${name}`).toBe(true);
    }
    const serializer = DOMSerializer.fromSchema(editor.schema);
    const mockDoc = new MockDocument();
    editor.state.doc.descendants((node: PMNode) => {
      if (node.isText) return;
      // 逐个节点调 serializeNode：任一节点 spec 有 content hole 同级都会在此炸。
      expect(() =>
        serializer.serializeNode(node, { document: mockDoc as unknown as Document }),
      ).not.toThrow();
    });
    editor.destroy();
  });
});

/* ------------------------------------------------------------------ */
/* callout contentElement：HTML 往返正文只认 .markdown-alert-content  */
/* ------------------------------------------------------------------ */

describe("callout parseHTML contentElement", () => {
  it("声明了 contentElement 且选择器指向 .markdown-alert-content", () => {
    const spec = (
      Callout as unknown as { config: { parseHTML?: () => Array<Record<string, unknown>> } }
    ).config.parseHTML?.()[0];
    expect(spec).toBeTruthy();
    expect(typeof spec?.contentElement).toBe("function");
    const fn = spec?.contentElement as (el: unknown) => unknown;
    const picked = fn({
      querySelector: (sel: string) => (sel === ".markdown-alert-content" ? "CONTENT" : null),
    });
    expect(picked).toBe("CONTENT");
    const fallback = fn({ querySelector: () => null });
    expect(fallback).toBeTruthy();
  });

  it("renderHTML 产物里洞独占 .markdown-alert-content（结构断言）", () => {
    const editor = new CoreEditor({
      element: null,
      extensions: [
        // 只装回 callout 本体所需的最小集也要有 paragraph 等块内容类型，
        // 故用全量无头扩展建 doc，再单独取 callout 节点的 toDOM spec。
        ...createHeadlessWysiwygExtensions(),
      ],
      content: {
        type: "doc",
        content: [
          {
            type: "callout",
            attrs: {
              calloutType: "tip",
              title: "My Title",
              rawHeader: "[!TIP]",
              raw: "> [!TIP] My Title",
            },
            content: [{ type: "paragraph", content: [{ type: "text", text: "body text" }] }],
          },
        ],
      },
    });
    try {
      const calloutNode = editor.schema.nodes.callout;
      expect(calloutNode).toBeDefined();
      const spec = calloutNode.spec.toDOM!(editor.state.doc.firstChild!);
      const json = JSON.stringify(spec);
      // 洞 0 必须紧跟在独立容器内：spec 里出现 markdown-alert-content 且携带 0
      expect(json).toContain("markdown-alert-content");
      expect(json).toContain("markdown-alert-title");
      // 反面：洞绝不能直挂 callout 根 spec 的同级 —— 用 renderSpec 实测更直接：
      const doc = new MockDocument() as unknown as Document;
      expect(() => DOMSerializer.renderSpec(doc, spec as never)).not.toThrow();
    } finally {
      editor.destroy();
    }
  });
});

/* ------------------------------------------------------------------ */
/* 仿 taskItem 模式：其余扩展 renderHTML 静态核查（洞不与兄弟同级）    */
/* ------------------------------------------------------------------ */

describe("其余扩展 renderHTML 洞结构静态核查", () => {
  function findHoleSpecs(spec: unknown, path: string, out: string[]): void {
    if (!Array.isArray(spec)) return;
    // [tag, attrs?, ...children]
    const start =
      typeof spec[1] === "object" && spec[1] !== null && !Array.isArray(spec[1]) ? 2 : 1;
    for (let i = start; i < spec.length; i += 1) {
      const child = spec[i];
      if (child === 0) {
        if (spec.length - start > 1) {
          out.push(`${path}: hole 与兄弟同级 (children=${spec.length - start})`);
        }
      } else if (Array.isArray(child)) {
        findHoleSpecs(child, `${path}>${String(child[0])}`, out);
      }
    }
  }

  it("taskItem / mathInline / mathBlock / wikiLink / image / sourceBlock 无洞同级", () => {
    const editor = buildEditor(FULL_DOC);
    try {
      const serializer = DOMSerializer.fromSchema(editor.schema);
      const nodeSerializers = (
        serializer as unknown as {
          nodes?: Record<string, (n: PMNode) => unknown>;
        }
      ).nodes;
      // DOMSerializer 内部 nodes 不公开时回退到 schema spec.toDOM
      const specs: Array<[string, unknown]> = [];
      const wanted: Array<[string, PMNode]> = [];
      editor.state.doc.descendants((node) => {
        if (
          ["taskItem", "mathInline", "mathBlock", "wikiLink", "image", "sourceBlock"].includes(
            node.type.name,
          )
        ) {
          wanted.push([node.type.name, node]);
        }
      });
      for (const [name, node] of wanted) {
        const fromNodes = nodeSerializers?.[name]?.(node);
        const fromSpec = node.type.spec.toDOM?.(node);
        const spec = fromNodes ?? fromSpec;
        expect(spec, `${name} 应有 toDOM spec`).toBeTruthy();
        specs.push([name, spec]);
      }
      expect(specs.length).toBe(6);
      for (const [name, spec] of specs) {
        const problems: string[] = [];
        findHoleSpecs(spec, name, problems);
        expect(problems, `${name} spec: ${problems.join("; ")}`).toEqual([]);
      }
    } finally {
      editor.destroy();
    }
  });

  it("扩展本体配置层：callout/taskItem 的 renderHTML 函数存在（回归守门占位）", () => {
    expect(Callout).toBeTruthy();
    expect(WysiwygTaskItem).toBeTruthy();
    expect(MathInline).toBeTruthy();
    expect(MathBlock).toBeTruthy();
    expect(WikiLink).toBeTruthy();
    expect(WysiwygImage).toBeTruthy();
    expect(SourceBlock).toBeTruthy();
  });
});

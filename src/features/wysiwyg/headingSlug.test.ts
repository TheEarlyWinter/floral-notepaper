/**
 * headingSlug 装饰区间回归（P1：Decoration.node 少算 nodeSize 致锚点失效）。
 *
 * 根因：旧写 `Decoration.node(h.pos, h.pos + 1, ...)`，而 ProseMirror 要求
 * `Decoration.node(from, to)` 精确覆盖整节点 `[pos, pos + node.nodeSize]`，
 * 写 `pos + 1` 永远匹配不到 heading 节点，`id` / `data-heading-index`
 * 不会挂到真实 DOM，大纲点击定位失效。
 *
 * 本测用无头 Editor 建真实 doc，走生产同一路径（HeadingSlug 插件 + 导出的
 * collectHeadings/buildDecorations），断言每条 decoration：
 *   from === heading.pos，to === heading.pos + heading.nodeSize，
 *   attrs.id 与 computeHeadingSlugs 一致、attrs["data-heading-index"] 正确。
 */

import { Editor as CoreEditor } from "@tiptap/core";
import { describe, expect, it } from "vitest";

import { createHeadlessWysiwygExtensions } from "./extensions";
import { buildDecorations, collectHeadings, computeHeadingSlugs } from "./extensions/headingSlug";

/** Decoration.node 的 attrs 实际挂在 dec.type.attrs（dec.spec 是拷贝用 spec）。 */
function decAttrs(dec: { type: { attrs?: Record<string, string> } }): Record<string, string> {
  return dec.type.attrs ?? {};
}

const DOC = {
  type: "doc",
  content: [
    { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Alpha" }] },
    { type: "paragraph", content: [{ type: "text", text: "body" }] },
    { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Beta Section" }] },
    { type: "heading", attrs: { level: 3 }, content: [{ type: "text", text: "Alpha" }] },
  ],
};

function makeEditor() {
  return new CoreEditor({
    element: null,
    extensions: createHeadlessWysiwygExtensions(),
    content: DOC as never,
  });
}

describe("collectHeadings", () => {
  it("记录每标题 pos + nodeSize + text，且 nodeSize 与节点真实 nodeSize 一致", () => {
    const editor = makeEditor();
    try {
      const headings = collectHeadings(editor.state.doc);
      expect(headings).toHaveLength(3);
      // 与 doc.descendants 直接量出的真实 nodeSize 对齐
      const real: Array<{ pos: number; nodeSize: number }> = [];
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === "heading") real.push({ pos, nodeSize: node.nodeSize });
      });
      expect(headings.map((h) => ({ pos: h.pos, nodeSize: h.nodeSize }))).toEqual(real);
      expect(headings.map((h) => h.text)).toEqual(["Alpha", "Beta Section", "Alpha"]);
      // nodeSize 必须大于 1（旧 bug 就是把它当 +1 用）：heading 至少有开合标记
      for (const h of headings) expect(h.nodeSize).toBeGreaterThan(1);
    } finally {
      editor.destroy();
    }
  });
});

describe("buildDecorations 装饰区间", () => {
  it("每条 decoration 精确覆盖整 heading 节点 [pos, pos+nodeSize]", () => {
    const editor = makeEditor();
    try {
      const headings = collectHeadings(editor.state.doc);
      const slugs = computeHeadingSlugs(headings);
      const set = buildDecorations(editor.state.doc);
      const decs = set.find();
      expect(decs).toHaveLength(headings.length);
      decs.forEach((dec, i) => {
        const h = headings[i]!;
        expect(dec.from).toBe(h.pos);
        expect(dec.to).toBe(h.pos + h.nodeSize);
        // 旧 bug 的实质：to 绝不能只有 pos+1
        expect(dec.to).not.toBe(h.pos + 1);
        const attrs = decAttrs(dec as never);
        expect(attrs.id).toBe(slugs[i]);
        expect(attrs["data-heading-index"]).toBe(String(i));
        expect(attrs.class).toBe("wysiwyg-heading-anchor");
      });
      // slugger 同名去重：第三条 "Alpha" 应带 -1 后缀
      expect(slugs[2]).toBe(`${slugs[0]}-1`);
    } finally {
      editor.destroy();
    }
  });
});

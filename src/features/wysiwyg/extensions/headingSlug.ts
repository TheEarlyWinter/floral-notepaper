/**
 * Heading slug 标注：为渲染出的标题 DOM 赋予与
 * `outlineUtils.ts` / `github-slugger` 一致的 `id` 与 `data-heading-index`。
 *
 * 做法：ProseMirror plugin 在每次 doc 变化时，遍历所有 heading 节点，
 * 按文档顺序用 GithubSlugger 生成 slug，并把 Decoration.attrs 写到 DOM。
 * OutlinePanel 点击大纲时 `document.getElementById(id)` 即可精准定位到
 * WYSIWYG 编辑器内的标题（重名标题由 slugger 自动加 -1 后缀，与预览一致）。
 *
 * 文本口径与 outlineUtils.stripInlineMarkdown 对齐：剥离行内标记后再 slug，
 * 这里直接读 heading 的 `textContent`（ProseMirror 已把 marks 展开为纯文本），
 * 再走同样的剥离正则，保证两端 ID 一致。
 */

import GithubSlugger from "github-slugger";
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { Node as PMNode } from "@tiptap/pm/model";

export const headingSlugKey = new PluginKey("wysiwygHeadingSlug");

/** 与 outlineUtils.stripInlineMarkdown 保持同口径的纯文本清洗（只作用于已展开的纯文本）。 */
function stripForSlug(text: string): string {
  return text
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/==([^=]+)==/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, "$1")
    .replace(/(\*\*|__)([^*_]*)\1/g, "$2")
    .replace(/~~([^~]*)~~/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\$([^$]+)\$/g, "$1")
    .replace(/(^|[^*])\*([^*\n]*)\*(?=$|[^*])/g, "$1$2")
    .replace(/(^|[^_])_([^_\n]*)_(?=$|[^_])/g, "$1$2")
    .trim();
}

/** 按文档顺序为每个 heading 生成与 outlineUtils 一致的 slug 列表。 */
export function computeHeadingSlugs(headings: Array<{ text: string }>): string[] {
  const slugger = new GithubSlugger();
  return headings.map((h, i) => {
    const cleaned = stripForSlug(h.text);
    return slugger.slug(cleaned) || `heading-${i + 1}`;
  });
}

/** 收集文档内所有 heading 的 (pos, nodeSize, text)。 */
export function collectHeadings(
  doc: PMNode,
): Array<{ pos: number; nodeSize: number; text: string }> {
  const out: Array<{ pos: number; nodeSize: number; text: string }> = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "heading") {
      out.push({ pos, nodeSize: node.nodeSize, text: node.textContent ?? "" });
    }
    return true;
  });
  return out;
}

/**
 * 按文档顺序为每个 heading 造 DOM 锚点装饰。
 * `Decoration.node` 必须精确覆盖整节点 `[pos, pos + nodeSize]`；
 * 写 `pos + 1` 永远匹配不到 heading 节点（此前大纲锚点失效的真 bug）。
 */
export function buildDecorations(doc: PMNode): DecorationSet {
  const headings = collectHeadings(doc);
  const slugs = computeHeadingSlugs(headings);
  const decorations: Decoration[] = headings.map((h, i) =>
    Decoration.node(h.pos, h.pos + h.nodeSize, {
      id: slugs[i],
      "data-heading-index": String(i),
      class: "wysiwyg-heading-anchor",
    }),
  );
  return DecorationSet.create(doc, decorations);
}

export const HeadingSlug = Extension.create({
  name: "headingSlug",

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: headingSlugKey,
        state: {
          init(_config, state) {
            return buildDecorations(state.doc);
          },
          apply(tr, oldDecs, _oldState, newState) {
            if (!tr.docChanged) return oldDecs;
            return buildDecorations(newState.doc);
          },
        },
        props: {
          decorations(state) {
            return this.getState(state);
          },
        },
      }),
    ];
  },
});

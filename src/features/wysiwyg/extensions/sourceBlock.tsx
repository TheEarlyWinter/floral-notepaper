/**
 * sourceBlock 只读原子兜底块。
 *
 * - 承接 frontmatter / HTML 块 / 引用式链接定义 / 脚注定义 / 未识别语法。
 * - NodeView 显示等宽原文卡片与徽标；双击触发 `onRequestSourceEdit(startLine, endLine)`，
 *   由集成波次切到源码模式并定位到对应行。
 * - `contenteditable=false` + `selectable`；序列化只认 `raw`，逐字节直出。
 */

import { Node, mergeAttributes } from "@tiptap/core";
import type { NodeViewProps } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer } from "@tiptap/react";
import { useTranslation } from "react-i18next";

import type { SourceBlockAttrs } from "../types";

export interface SourceBlockExtensionOptions {
  /** 双击源码块时请求切源码编辑（startLine/endLine 为逻辑行，0-based）。 */
  onRequestSourceEdit?: (startLine: number, endLine: number) => void;
}

function SourceBlockView(props: NodeViewProps) {
  const { node, editor } = props;
  const { t } = useTranslation();
  const attrs = node.attrs as unknown as SourceBlockAttrs;
  const options = (editor.extensionManager.extensions.find((e) => e.name === "sourceBlock")
    ?.options ?? {}) as SourceBlockExtensionOptions;
  const isSelected = Boolean((props as { selected?: boolean }).selected);

  const handleDoubleClick = (event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    options.onRequestSourceEdit?.(attrs.startLine, attrs.endLine);
  };

  return (
    <NodeViewWrapper
      as="div"
      className={`source-block-card${isSelected ? " selected" : ""}`}
      contentEditable={false}
      data-source-start-line={String(attrs.startLine)}
      data-source-end-line={String(attrs.endLine)}
      onDoubleClick={handleDoubleClick}
      title={t("main.wysiwyg.hint.sourceEdit", { defaultValue: "双击切到源码编辑此块" })}
    >
      <span className="source-block-badge" aria-hidden="true">
        {t("main.wysiwyg.block.source", { defaultValue: "源码" })}
      </span>
      <pre className="source-block-pre">
        <code>{attrs.raw}</code>
      </pre>
    </NodeViewWrapper>
  );
}

export const SourceBlock = Node.create<SourceBlockExtensionOptions>({
  name: "sourceBlock",

  group: "block",
  atom: true,
  selectable: true,
  defining: true,
  draggable: false,

  addOptions() {
    return { onRequestSourceEdit: undefined };
  },

  addAttributes() {
    return {
      raw: {
        default: "",
        parseHTML: () => null,
        renderHTML: () => ({}),
      },
      startLine: { default: 0 },
      endLine: { default: 0 },
    };
  },

  parseHTML() {
    return [
      {
        tag: "div[data-source-block]",
        getAttrs: (element) => {
          const el = element as HTMLElement;
          const raw = el.querySelector("code")?.textContent ?? el.textContent ?? "";
          return {
            raw,
            startLine: Number(el.getAttribute("data-source-start-line") ?? 0) || 0,
            endLine: Number(el.getAttribute("data-source-end-line") ?? 0) || 0,
          };
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const attrs = node.attrs as unknown as SourceBlockAttrs;
    return [
      "div",
      mergeAttributes(HTMLAttributes, {
        "data-source-block": "true",
        "data-source-start-line": String(attrs.startLine),
        "data-source-end-line": String(attrs.endLine),
        class: "source-block-card",
        contenteditable: "false",
      }),
      ["pre", { class: "source-block-pre" }, ["code", {}, attrs.raw]],
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(SourceBlockView);
  },
});

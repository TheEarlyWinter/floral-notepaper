/**
 * callout 容器块节点（`> [!NOTE]` 五类标注块）。
 *
 * - NodeView 复用花笺 Callout 视觉：`markdown-alert markdown-alert-${type}`
 *   + 本地化标题（备注/提示/重要/警告/注意）；自定义标题存在时显示自定义标题。
 * - 命令 `setCallout(type, title?)` / `toggleCallout(type)`。
 * - 序列化：serialize.ts 的 `serializeCallout` 按
 *   `> [!TYPE]` + 子块逐行 `> ` 输出；未改块走 raw（保住原大小写 rawHeader）。
 */

import { Node, mergeAttributes } from "@tiptap/core";
import type { NodeViewProps, CommandProps } from "@tiptap/core";
import { liftTarget } from "@tiptap/pm/transform";
import { NodeViewWrapper, NodeViewContent, ReactNodeViewRenderer } from "@tiptap/react";
import { useTranslation } from "react-i18next";

import type { CalloutAttrs } from "../types";

export type CalloutType = CalloutAttrs["calloutType"];

export const CALLOUT_TYPES: CalloutType[] = ["note", "tip", "important", "warning", "caution"];

function buildRawHeader(type: CalloutType): string {
  return `[!${type.toUpperCase()}]`;
}

function buildRaw(type: CalloutType, title: string | null): string {
  const header = title ? `[!${type.toUpperCase()}] ${title}` : `[!${type.toUpperCase()}]`;
  return `> ${header}`;
}

function CalloutView(props: NodeViewProps) {
  const { node } = props;
  const attrs = node.attrs as unknown as CalloutAttrs;
  const { t } = useTranslation();
  const titleMap: Record<CalloutType, string> = {
    note: t("markdown.alert.note", { defaultValue: "备注" }),
    tip: t("markdown.alert.tip", { defaultValue: "提示" }),
    important: t("markdown.alert.important", { defaultValue: "重要" }),
    warning: t("markdown.alert.warning", { defaultValue: "警告" }),
    caution: t("markdown.alert.caution", { defaultValue: "注意" }),
  };
  const displayTitle =
    attrs.title ?? titleMap[attrs.calloutType] ?? attrs.calloutType.toUpperCase();

  return (
    <NodeViewWrapper
      as="div"
      className={`markdown-alert markdown-alert-${attrs.calloutType}`}
      role="note"
      data-callout-type={attrs.calloutType}
    >
      <p className="markdown-alert-title" contentEditable={false}>
        {displayTitle}
      </p>
      <NodeViewContent />
    </NodeViewWrapper>
  );
}

export const Callout = Node.create({
  name: "callout",

  group: "block",
  content: "block+",
  defining: true,

  addAttributes() {
    return {
      calloutType: { default: "note" },
      title: { default: null },
      rawHeader: {
        default: "[!NOTE]",
        parseHTML: () => null,
        renderHTML: () => ({}),
      },
      raw: {
        default: "",
        parseHTML: () => null,
        renderHTML: () => ({}),
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: "div[data-callout-type]",
        // 只认 .markdown-alert-content 为正文容器（仿 taskItem 的 contentElement），
        // 否则 HTML 往返时标题 <p> 会被当正文段落解析进 callout 内容。
        contentElement: (element) =>
          (element as HTMLElement).querySelector(".markdown-alert-content") ??
          (element as HTMLElement),
        getAttrs: (element) => {
          const el = element as HTMLElement;
          const calloutType = (el.getAttribute("data-callout-type") ?? "note") as CalloutType;
          const titleEl = el.querySelector(".markdown-alert-title");
          const titleText = titleEl?.textContent?.trim() ?? "";
          const title = titleText === "" ? null : titleText;
          return {
            calloutType,
            title,
            rawHeader: buildRawHeader(calloutType),
            raw: buildRaw(calloutType, title),
          };
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const attrs = node.attrs as unknown as CalloutAttrs;
    return [
      "div",
      mergeAttributes(HTMLAttributes, {
        "data-callout-type": attrs.calloutType,
        class: `markdown-alert markdown-alert-${attrs.calloutType}`,
        role: "note",
      }),
      ["p", { class: "markdown-alert-title", contenteditable: "false" }, attrs.title ?? ""],
      // content hole 必须独占父节点（ProseMirror 硬规定）；与标题 <p> 同级时
      // DOMSerializer.renderSpec 抛 RangeError 整树白屏。给它独立容器，
      // parseHTML 的 contentElement 同口径只取该容器当正文。
      ["div", { class: "markdown-alert-content" }, 0],
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(CalloutView);
  },

  addCommands() {
    return {
      setCallout:
        (type: CalloutType, title?: string | null) =>
        ({
          commands,
          state,
        }: {
          commands: CommandProps["commands"];
          state: CommandProps["state"];
        }) => {
          // 已在 callout 内：不套娃嵌套（wrapIn 会再包一层 callout）。
          // 选同类型 → 取消包裹（lift）；选别类型 → 直接改外层 calloutType（切换）。
          const $from = state.selection.$from;
          for (let depth = $from.depth; depth >= 0; depth -= 1) {
            const node = $from.node(depth);
            if (node.type.name !== "callout") continue;
            const currentType = (node.attrs.calloutType ?? "note") as CalloutType;
            if (currentType === type) {
              // 取消包裹：liftTarget 找可提升深度，再 tr.lift(range, target) 把子块顶出。
              return commands.command(({ tr, dispatch }) => {
                // 取 callout 内部块的 range（选区所在块），lift 到外层——
                // 直接对 callout 节点本身 blockRange 只会得到 doc 层 range（liftTarget=null）。
                const inner = $from.blockRange(state.selection.$to);
                if (!inner) return false;
                const target = liftTarget(inner);
                if (target == null || depth < target) return false;
                tr.lift(inner, target);
                dispatch?.(tr);
                return true;
              });
            }
            return commands.updateAttributes("callout", {
              calloutType: type,
              title: title ?? null,
              rawHeader: buildRawHeader(type),
              raw: buildRaw(type, title ?? null),
            });
          }
          const calloutNode = state.schema.nodes.callout as never;
          if (!calloutNode) return false;
          return (
            commands as never as {
              wrapIn: (name: string, attrs: Record<string, unknown>) => boolean;
            }
          ).wrapIn("callout", {
            calloutType: type,
            title: title ?? null,
            rawHeader: buildRawHeader(type),
            raw: buildRaw(type, title ?? null),
          });
        },
      toggleCallout:
        (type: CalloutType, title?: string | null) =>
        ({ commands }: { commands: CommandProps["commands"] }) => {
          // 与 setCallout 同语义：同类型取消、异类型切换、未包裹则包裹。
          // 工具栏 Callout 菜单统一走 toggleCallout，绝不套娃。
          return (
            commands as never as { setCallout: (t: CalloutType, ti?: string | null) => boolean }
          ).setCallout(type, title);
        },
    } as never;
  },
});

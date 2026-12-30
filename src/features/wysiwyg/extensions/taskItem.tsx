/**
 * 自定义 TaskItem：保留 `marker` / `indent` / `checkedChar` 属性，
 * 点击 checkbox 通过 ProseMirror transaction 立即同步回 Markdown。
 *
 * 设计要点（见 astra_risk_checklist §1 待办行）：
 * - 只改本 taskItem 的 `checked` attr，序列化由 serialize.ts 重写整个 taskList 块，
 *   但 marker/indent/checkedChar 原样传承 → `* [ ]` 勾选后仍是 `* [x]`，
 *   同文案多项只变目标项（事务定位单节点，不重排其它块）。
 * - checkedChar 记录原大小写：`[X]` 勾选变未勾选后写回 `[ ]`；未勾选→勾选写小写 `x`
 *   （serialize.ts 的结构化路径用 `checked ? "x" : " "`，checkedChar 仅用于未改块哈希比对）。
 */

import { InputRule, Node, mergeAttributes } from "@tiptap/core";
import type { NodeViewProps } from "@tiptap/core";
import { NodeViewWrapper, NodeViewContent, ReactNodeViewRenderer } from "@tiptap/react";
import { useTranslation } from "react-i18next";

import type { TaskItemAttrs } from "../types";

export interface TaskItemExtensionOptions {
  HTMLAttributes?: Record<string, unknown>;
}

function TaskItemView(props: NodeViewProps) {
  const { node, editor, getPos } = props;
  const { t } = useTranslation();
  const attrs = node.attrs as unknown as TaskItemAttrs;

  const handleToggle = (checked: boolean) => {
    if (!editor.isEditable) return;
    const pos = typeof getPos === "function" ? getPos() : null;
    if (typeof pos !== "number") return;
    editor
      .chain()
      .command(({ tr }) => {
        const current = tr.doc.nodeAt(pos);
        if (!current || current.type.name !== "taskItem") return false;
        const prev = current.attrs as unknown as TaskItemAttrs;
        tr.setNodeMarkup(pos, undefined, {
          ...prev,
          checked,
          checkedChar: checked ? "x" : " ",
        });
        return true;
      })
      .run();
  };

  return (
    <NodeViewWrapper
      as="li"
      data-type="taskItem"
      data-checked={String(Boolean(attrs.checked))}
      className="task-item"
    >
      <label
        contentEditable={false}
        className="task-item-checkbox-label"
        onMouseDown={(e) => e.preventDefault()}
      >
        <input
          type="checkbox"
          className="task-item-checkbox"
          checked={Boolean(attrs.checked)}
          aria-label={t(
            attrs.checked ? "main.wysiwyg.task.markUndone" : "main.wysiwyg.task.markDone",
            {
              defaultValue: attrs.checked ? "标记为未完成" : "标记为已完成",
            },
          )}
          onMouseDown={(e) => e.stopPropagation()}
          onChange={(e) => handleToggle(e.currentTarget.checked)}
          onClick={(e) => e.stopPropagation()}
        />
      </label>
      <NodeViewContent className="task-item-content" />
    </NodeViewWrapper>
  );
}

export const WysiwygTaskItem = Node.create<TaskItemExtensionOptions>({
  name: "taskItem",

  content: "paragraph+",
  defining: true,

  addOptions() {
    return { HTMLAttributes: {} };
  },

  addAttributes() {
    return {
      checked: { default: false },
      marker: { default: "-" },
      indent: { default: 2 },
      checkedChar: { default: " " },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'li[data-type="taskItem"]',
        priority: 51,
        contentElement: (element) => {
          const el = element as HTMLElement;
          return el.querySelector(".task-item-content") ?? el.querySelector("div") ?? el;
        },
        getAttrs: (element) => {
          const el = element as HTMLElement;
          const checked = el.getAttribute("data-checked") === "true";
          return {
            checked,
            marker: el.getAttribute("data-marker") ?? "-",
            indent: Number(el.getAttribute("data-indent") ?? 2) || 2,
            checkedChar: checked ? "x" : " ",
          };
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const attrs = node.attrs as unknown as TaskItemAttrs;
    return [
      "li",
      mergeAttributes(this.options.HTMLAttributes ?? {}, HTMLAttributes, {
        "data-type": "taskItem",
        "data-checked": String(Boolean(attrs.checked)),
        "data-marker": attrs.marker ?? "-",
        "data-indent": String(attrs.indent ?? 2),
      }),
      [
        "label",
        { class: "task-item-checkbox-label", contenteditable: "false" },
        [
          "input",
          {
            type: "checkbox",
            ...(attrs.checked ? { checked: "checked" } : {}),
            class: "task-item-checkbox",
          },
        ],
      ],
      ["div", { class: "task-item-content" }, 0],
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(TaskItemView);
  },

  addKeyboardShortcuts() {
    return {
      Enter: () => this.editor.commands.splitListItem("taskItem"),
      Tab: () => this.editor.commands.sinkListItem(this.name),
      "Shift-Tab": () => this.editor.commands.liftListItem("taskItem"),
    };
  },

  addInputRules() {
    // `[ ] ` / `[x] ` / `[X] ` 开头 → taskItem。
    //
    // 不能用 wrappingInputRule：它在当前 textblock 上 findWrapping(taskItem)，
    // 裸 paragraph 下能包成 taskList>taskItem，但用户先打 `- ` 时 StarterKit 的
    // BulletList 输入规则已把当前块包进 bulletList>listItem，findWrapping 在
    // listItem 内再找 taskItem 会被 schema 拒绝（taskItem 只能在 taskList 内），
    // 规则返回 null 不删字面，`[ ] ` 原样残留并落盘成 `\[ \]`。
    //
    // 正解是自定义 InputRule：先删 range，再 toggleTaskList() 把当前列表/段落
    // 转换成 taskList>taskItem（Tiptap 3 的 toggleList 会整表转换 bulletList
    // 的全部项——内容不丢，只是同表其它项一并变成待办项），最后按光标所在的
    // taskItem 写入 checked/marker/indent/checkedChar。checkedChar 保留原大小写
    // 语义：`[x]` / `[X]` 直接呈勾选态（serialize 走 checked ? "x" : " "）。
    return [
      new InputRule({
        find: /^\s*\[([xX ])\]\s$/,
        handler: ({ state, range, match, chain }) => {
          const rawCh = (match[1] ?? " ") as string;
          const ch = rawCh.toLowerCase();
          const checked = ch === "x";
          const attrs: TaskItemAttrs = {
            checked,
            marker: "-",
            indent: 2,
            checkedChar: checked ? "x" : " ",
          };
          // 1) 删掉刚打的 `[ ] ` 字面；2) 整表/当前段落转 taskList；
          // 3) 同链内按当前选区定位 taskItem 写属性（toggle 后选区仍在原段落，
          //    toggleList 内部已把选区映射进新 taskItem 的 paragraph）。
          chain().deleteRange(range).toggleTaskList().run();
          const $from = state.selection.$from;
          for (let depth = $from.depth; depth > 0; depth -= 1) {
            if ($from.node(depth).type.name !== "taskItem") continue;
            const pos = $from.before(depth);
            state.tr.setNodeMarkup(pos, undefined, {
              ...($from.node(depth).attrs as TaskItemAttrs),
              ...attrs,
            });
            return;
          }
          // 选区不在 taskItem 内（异常 schema）时不硬写，避免把错误 markup 塞进文档。
        },
      }),
    ];
  },
});

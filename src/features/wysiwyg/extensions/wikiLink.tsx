/**
 * wikiLink 行内原子节点。
 *
 * - 序列化：未改时 serialize 直接用 `raw`（`[[target|label]]` 原串）；
 *   改了时按 attrs 重拼（label === target 时只写 `[[target]]`）。
 * - NodeView：渲染成可点击的双链气泡，**单击直接打开** `onOpenWikiLink(target)`
 *   （mousedown 里 stopPropagation，避免 ProseMirror 先把节点设为 NodeSelection
 *   导致 click 时 isSelected=true、单击永远跳不动）。
 * - 补全：`[[` 触发 `@tiptap/suggestion`，数据源复用
 *   `filterWikiLinkCandidates` / `formatWikiLinkCompletion`（与 textarea 版共用纯函数，
 *   绝不修改 WikiLinkAutocomplete）。浮层用 `ReactRenderer` 挂 `document.body`，
 *   `@floating-ui/dom` 手动定位（computePosition + flip + shift + offset(6)，fixed），
 *   支持 ArrowUp/Down/Enter/Tab/Escape 与鼠标点选；onExit 销毁 renderer 并移除容器。
 */

import { Node, mergeAttributes } from "@tiptap/core";
import type { NodeViewProps } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer, ReactRenderer } from "@tiptap/react";
import Suggestion from "@tiptap/suggestion";
import type { SuggestionProps } from "@tiptap/suggestion";
import { PluginKey } from "@tiptap/pm/state";
import { computePosition, flip, offset, shift } from "@floating-ui/dom";
import { useTranslation } from "react-i18next";

import type { NoteMetadata } from "../../notes/types";
import {
  filterWikiLinkCandidates,
  formatWikiLinkCompletion,
  type WikiLinkTrigger,
} from "../../notes/wikiLinkCompletion";
import { wikiLinkSyntax } from "../../notes/wikiLinks";
import type { WikiLinkAttrs } from "../types";

export const wikiLinkSuggestionKey = new PluginKey("wysiwygWikiLinkSuggestion");

export interface WikiLinkExtensionOptions {
  /** 所有可链接的笔记元数据（供 [[ 自动补全）。 */
  notes?: NoteMetadata[];
  /** 当前笔记 id（补全时排除自身，与 textarea 版一致）。 */
  excludeNoteId?: string | null;
  /** 点击双链时打开目标笔记（target 为 note:<id> 形式或标题）。 */
  onOpenWikiLink?: (target: string) => void;
  /** 是否启用 [[ 自动补全（headless 测试时可关）。 */
  suggestionEnabled?: boolean;
}

function buildWikiRaw(target: string, label: string): string {
  return label === target ? `[[${target}]]` : `[[${target}|${label}]]`;
}

function WikiLinkView(props: NodeViewProps) {
  const { node, editor } = props;
  const { t } = useTranslation();
  const attrs = node.attrs as unknown as WikiLinkAttrs;
  const options = (editor.extensionManager.extensions.find((e) => e.name === "wikiLink")?.options ??
    {}) as WikiLinkExtensionOptions;

  const handleMouseDown = (event: React.MouseEvent) => {
    // 拦住 ProseMirror 的 mousedown 选区逻辑：不让它先把本节点设为 NodeSelection，
    // 否则随后的 click 里 isSelected=true，单击永远跳不动（旧行为）。
    event.preventDefault();
    event.stopPropagation();
  };

  const handleClick = (event: React.MouseEvent) => {
    if (!options.onOpenWikiLink) return;
    event.preventDefault();
    event.stopPropagation();
    options.onOpenWikiLink(attrs.target);
  };

  return (
    <NodeViewWrapper
      as="span"
      className="wiki-link-node"
      data-wiki-target={attrs.target}
      data-wiki-label={attrs.label}
      onMouseDown={handleMouseDown}
      onClick={handleClick}
      title={t("main.wysiwyg.linkTooltip", {
        label: attrs.label || attrs.target,
        defaultValue: "跳转到关联笔记：{{label}}",
      })}
    >
      <span className="wiki-link-text">{attrs.label || attrs.target}</span>
    </NodeViewWrapper>
  );
}

/* ------------------------------------------------------------------ */
/* [[ 补全浮层（ReactRenderer + floating-ui 手动定位）                    */
/*                                                                     */
/* 不用 props.mount()：手动 computePosition 才能拿到 offset(6)+flip+shift  */
/* 的精确控制（与 BubbleMenu 同构）。onExit 必须销毁 renderer、停掉       */
/* autoUpdate、移除容器 DOM，绝不泄漏。                                    */
/* ------------------------------------------------------------------ */

export interface WikiLinkSuggestionListProps {
  items: NoteMetadata[];
  selectedIndex: number;
  onSelect: (index: number) => void;
  onHover: (index: number) => void;
}

/** 候选列表：标题 + 分类（缺分类时只显示标题）；空候选显示友好提示。 */
export function WikiLinkSuggestionList({
  items,
  selectedIndex,
  onSelect,
  onHover,
}: WikiLinkSuggestionListProps) {
  const { t } = useTranslation();
  if (items.length === 0) {
    return (
      <div className="floral-wysiwyg-suggestion-empty" role="status">
        {t("main.wysiwyg.wiki.noResults", { defaultValue: "没有匹配的笔记" })}
      </div>
    );
  }
  return (
    <>
      {items.map((note, index) => {
        const active = index === selectedIndex;
        const label =
          note.title?.trim() || t("common.untitledNote", { defaultValue: "无标题笔记" });
        const category = note.category?.trim() ?? "";
        return (
          <button
            key={note.id}
            type="button"
            role="option"
            aria-selected={active}
            data-active={active ? "true" : undefined}
            className={`floral-wysiwyg-suggestion-item${active ? " is-active" : ""}`}
            onMouseEnter={() => onHover(index)}
            onMouseDown={(event) => {
              // 先拦 mousedown 防止编辑器失焦/选区被抢，click 再真正插入。
              event.preventDefault();
              event.stopPropagation();
            }}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onSelect(index);
            }}
          >
            <span className="floral-wysiwyg-suggestion-title">{label}</span>
            {category ? (
              <span className="floral-wysiwyg-suggestion-category">{category}</span>
            ) : null}
          </button>
        );
      })}
    </>
  );
}

function createWikiLinkSuggestionRenderer() {
  let renderer: ReactRenderer<WikiLinkSuggestionListProps> | null = null;
  let container: HTMLDivElement | null = null;
  let cleanupAutoUpdate: (() => void) | null = null;
  let currentProps: SuggestionProps<NoteMetadata> | null = null;
  let selectedIndex = 0;

  const syncProps = () => {
    if (!renderer || !currentProps) return;
    renderer.updateProps({
      items: currentProps.items,
      selectedIndex,
      onSelect: (index: number) => {
        const props = currentProps;
        if (!props) return;
        const item = props.items[index];
        if (item) props.command(item);
      },
      onHover: (index: number) => {
        if (selectedIndex !== index) {
          selectedIndex = index;
          syncProps();
        }
      },
    });
  };

  const updatePosition = () => {
    if (!container || !currentProps?.clientRect) return;
    const rect = currentProps.clientRect();
    if (!rect) return;
    const reference = {
      getBoundingClientRect: () => rect,
    };
    void computePosition(reference, container, {
      strategy: "fixed",
      placement: "bottom-start",
      middleware: [offset(6), flip({ padding: 8 }), shift({ padding: 8 })],
    }).then((result) => {
      if (!container) return;
      container.style.left = `${Math.round(result.x)}px`;
      container.style.top = `${Math.round(result.y)}px`;
    });
  };

  const onScrollOrResize = () => updatePosition();

  const teardown = () => {
    cleanupAutoUpdate?.();
    cleanupAutoUpdate = null;
    if (container) {
      container.removeEventListener("scroll", onScrollOrResize, true);
      container.remove();
      container = null;
    }
    renderer?.destroy();
    renderer = null;
    currentProps = null;
    selectedIndex = 0;
  };

  return {
    onStart(props: SuggestionProps<NoteMetadata>) {
      teardown();
      currentProps = props;
      selectedIndex = 0;
      container = document.createElement("div");
      container.className = "floral-wysiwyg-suggestion";
      container.setAttribute("role", "listbox");
      document.body.appendChild(container);

      renderer = new ReactRenderer(WikiLinkSuggestionList, {
        props: {
          items: props.items,
          selectedIndex,
          onSelect: (index: number) => {
            const item = props.items[index];
            if (item) props.command(item);
          },
          onHover: (index: number) => {
            if (selectedIndex !== index) {
              selectedIndex = index;
              syncProps();
            }
          },
        },
        editor: props.editor,
      });
      container.appendChild(renderer.element);

      // 滚动/尺寸变化跟随光标（capture 抓编辑器内部滚动容器）。
      window.addEventListener("resize", onScrollOrResize);
      document.addEventListener("scroll", onScrollOrResize, true);
      cleanupAutoUpdate = () => {
        window.removeEventListener("resize", onScrollOrResize);
        document.removeEventListener("scroll", onScrollOrResize, true);
      };
      updatePosition();
    },
    onUpdate(props: SuggestionProps<NoteMetadata>) {
      currentProps = props;
      const count = props.items.length;
      if (count === 0) selectedIndex = 0;
      else if (selectedIndex >= count) selectedIndex = count - 1;
      syncProps();
      updatePosition();
    },
    onKeyDown({ event }: { event: KeyboardEvent }): boolean {
      if (!currentProps) return false;
      const count = currentProps.items.length;

      if (event.key === "ArrowDown") {
        event.preventDefault();
        if (count > 0) selectedIndex = (selectedIndex + 1) % count;
        syncProps();
        return true;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        if (count > 0) selectedIndex = (selectedIndex - 1 + count) % count;
        syncProps();
        return true;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        const item = currentProps.items[selectedIndex];
        if (!item) return false;
        event.preventDefault();
        currentProps.command(item);
        return true;
      }
      // Escape 由 suggestion 插件本身处理（调用 onKeyDown 后 dispatchExit），
      // 这里返回 false 交还插件统一退出，避免双重销毁。
      return false;
    },
    onExit() {
      teardown();
    },
  };
}

export const WikiLink = Node.create<WikiLinkExtensionOptions>({
  name: "wikiLink",

  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  draggable: false,

  addOptions() {
    return {
      notes: [],
      excludeNoteId: null,
      onOpenWikiLink: undefined,
      suggestionEnabled: true,
    };
  },

  addAttributes() {
    return {
      target: { default: "" },
      label: { default: "" },
      raw: {
        default: "",
        // raw 不被 HTML 解析覆盖：序列化只认 attrs.raw，HTML 往返不参与。
        parseHTML: () => null,
        renderHTML: () => ({}),
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: "span[data-wiki-target]",
        getAttrs: (element) => {
          const el = element as HTMLElement;
          const target = el.getAttribute("data-wiki-target") ?? "";
          const label = el.getAttribute("data-wiki-label") ?? target;
          const raw = buildWikiRaw(target, label);
          return { target, label, raw };
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const attrs = node.attrs as unknown as WikiLinkAttrs;
    return [
      "span",
      mergeAttributes(HTMLAttributes, {
        "data-wiki-target": attrs.target,
        "data-wiki-label": attrs.label,
        class: "wiki-link-node",
      }),
      attrs.label || attrs.target,
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(WikiLinkView);
  },

  addCommands() {
    return {
      insertWikiLink:
        (target: string, label: string) =>
        ({ chain }: { chain: () => import("@tiptap/core").ChainedCommands }) => {
          const raw = buildWikiRaw(target, label);
          return chain()
            .focus()
            .insertContent({ type: "wikiLink", attrs: { target, label, raw } })
            .run();
        },
    } as never;
  },

  addProseMirrorPlugins() {
    if (!this.options.suggestionEnabled) return [];
    const notesRef = () => this.options.notes ?? [];
    const excludeRef = () => this.options.excludeNoteId ?? null;

    return [
      Suggestion({
        editor: this.editor,
        pluginKey: wikiLinkSuggestionKey,
        char: "[[",
        allowSpaces: true,
        // 触发后允许查标题片段（含空格），但不含 ] / |（那是闭合/分隔符）。
        allowedPrefixes: [" ", "\t", "\n"],
        decorationClass: "wysiwyg-wiki-suggestion",
        decorationTag: "span",
        items: ({ query }) => {
          const candidates = filterWikiLinkCandidates(notesRef(), query, excludeRef(), 8);
          return candidates;
        },
        command: ({ editor, range, props }) => {
          const note = props as NoteMetadata;
          const text = formatWikiLinkCompletion(note);
          // 解析稳定链接 id 优先：`[[note:<id>|标题]]`，与现有 WikiLinkAutocomplete 同源。
          const m = /\[\[([^|\]]+)(?:\|([^\]]*))?\]\]/.exec(text);
          const target = m?.[1] ?? `note:${note.id}`;
          const label = m?.[2] ?? note.title;
          editor
            .chain()
            .focus()
            .deleteRange(range)
            .insertContent({
              type: "wikiLink",
              attrs: { target, label, raw: buildWikiRaw(target, label) },
            })
            .run();
        },
        render: () => {
          // 单例引用：onStart/onUpdate/onKeyDown/onExit 必须操作同一个闭包实例，
          // 否则 onExit 销毁不到 onStart 建的 renderer（内存泄漏红线）。
          const renderer = createWikiLinkSuggestionRenderer();
          return {
            onStart: renderer.onStart,
            onUpdate: renderer.onUpdate,
            onKeyDown: renderer.onKeyDown,
            onExit: renderer.onExit,
          };
        },
      }),
    ];
  },
});

/**
 * 把一条笔记元数据转成 wikiLink 插入内容（工具栏/侧栏插链共用）。
 * 优先稳定 id 形式，与 `wikiLinkSyntax` 一致。
 */
export function wikiLinkContentFromNote(note: Pick<NoteMetadata, "id" | "title">): {
  type: "wikiLink";
  attrs: WikiLinkAttrs;
} {
  const syntax = wikiLinkSyntax(note);
  const m = /\[\[([^|\]]+)(?:\|([^\]]*))?\]\]/.exec(syntax);
  const target = m?.[1] ?? `note:${note.id}`;
  const label = m?.[2] ?? note.title;
  return { type: "wikiLink", attrs: { target, label, raw: buildWikiRaw(target, label) } };
}

/** 审计用：当前触发器形状与 WikiLinkTrigger 对齐（供 WysiwygEditor 波次复用）。 */
export type { WikiLinkTrigger };

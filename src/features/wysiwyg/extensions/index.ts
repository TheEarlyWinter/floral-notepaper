/**
 * WYSIWYG 扩展装配（createWysiwygExtensions / createHeadlessWysiwygExtensions）。
 *
 * 关键约束：
 * - StarterKit 3.35.3 已内置 link / underline / undoRedo / trailingNode 等：
 *   配置为 `underline: false`、`link: { openOnClick: false, autolink: true }`，
 *   **不重复注册 Link**（会报 duplicate extension）。
 * - TableKit 一站式注册 table/row/header/cell。
 * - 全局 Ctrl/Cmd+F/H/S/W/K 由 useMainWindowShortcuts（document keydown）处理；
 *   本文件**不注册**这些键的 keymap，确保编辑器内 keydown 冒泡到 document 时
 *   仍能被全局监听捕获（且编辑器快捷键只在编辑区聚焦时生效）。
 */

import StarterKit from "@tiptap/starter-kit";
import { TableKit } from "@tiptap/extension-table";
import { TaskList } from "@tiptap/extension-task-list";
import Placeholder from "@tiptap/extension-placeholder";

import { Callout } from "./callout";
import { HeadingSlug } from "./headingSlug";
import { WysiwygImage } from "./image";
import { MathBlock, MathInline } from "./math";
import { SourceBlock } from "./sourceBlock";
import { WysiwygTaskItem } from "./taskItem";
import { WikiLink } from "./wikiLink";
import type { WikiLinkExtensionOptions } from "./wikiLink";
import type { ImageExtensionOptions } from "./image";
import type { SourceBlockExtensionOptions } from "./sourceBlock";

export interface WysiwygExtensionOptions {
  /** 双链数据源（[[ 自动补全 + 点击打开需上层注入）。 */
  wikiLink?: WikiLinkExtensionOptions;
  /** 图片解析根目录（NodeView 用，不回写 src）。 */
  image?: ImageExtensionOptions;
  /** 源码块双击跳源码编辑。 */
  sourceBlock?: SourceBlockExtensionOptions;
  /** 占位文案（Placeholder 扩展）。 */
  placeholder?: string;
  /** 是否启用 [[ 自动补全（默认 true；headless 测试可关）。 */
  wikiSuggestion?: boolean;
}

/**
 * 创建完整 WYSIWYG 扩展集（React 宿主：带 ReactNodeView）。
 * 供 WysiwygEditor 组件以 `new Editor({ extensions: createWysiwygExtensions(opts) })` 使用。
 *
 * 注意 trailingNode 必须关闭：StarterKit 内置的 trailingNode 会在每笔事务后
 * 给 doc 末追加一个空 paragraph（appendTransaction），而 serialize 把它当作
 * 真实块重排 → 每开一次文档尾多一个空行、getMarkdown() 与原文永不相等。
 * WYSIWYG 的「底部空段落」应由 serialize 的 trailingBlankLines + 块间空行
 * 规则表达，不需要 ProseMirror 层的 trailingNode。文档末尾需要可定位的
 * 光标点时，用 setSelectionByMarkdownOffset 钳到末块末尾即可。
 */
export function createWysiwygExtensions(options: WysiwygExtensionOptions = {}) {
  const wikiOptions: WikiLinkExtensionOptions = {
    suggestionEnabled: options.wikiSuggestion ?? true,
    ...options.wikiLink,
  };

  return [
    StarterKit.configure({
      underline: false,
      link: { openOnClick: false, autolink: true },
      trailingNode: false,
    }),
    // StarterKit 不含 taskList/taskItem（3.x 在 extension-list），需要显式注册；
    // 用本波次自定义的 WysiwygTaskItem（保留 marker/indent/checkedChar）而非官方默认版。
    TaskList,
    WysiwygTaskItem,
    TableKit,
    Placeholder.configure({
      placeholder: options.placeholder ?? "",
      emptyNodeClass: "is-editor-empty",
    }),
    WikiLink.configure(wikiOptions),
    MathInline,
    MathBlock,
    Callout,
    SourceBlock.configure(options.sourceBlock ?? {}),
    WysiwygImage.configure(options.image ?? {}),
    HeadingSlug,
  ];
}

/**
 * 无头（headless）扩展集：不挂 Placeholder/NodeView 渲染依赖，供 vitest 用
 * `@tiptap/core` 的 `Editor` 纯逻辑测试（装载不标脏、回灌、往返等）。
 * 其中 wikiLink 的 Suggestion 关掉（避开 DOM 依赖），其余与 React 版同构，
 * 保证测试测的 schema 与生产一致。
 */
export function createHeadlessWysiwygExtensions(options: WysiwygExtensionOptions = {}) {
  const wikiOptions: WikiLinkExtensionOptions = {
    suggestionEnabled: false,
    ...options.wikiLink,
  };

  return [
    StarterKit.configure({
      underline: false,
      link: { openOnClick: false, autolink: true },
      // 同 React 版：trailingNode 会给 doc 末尾追加空段落，污染序列化尾随空行。
      trailingNode: false,
    }),
    TaskList,
    WysiwygTaskItem,
    TableKit,
    WikiLink.configure(wikiOptions),
    MathInline,
    MathBlock,
    Callout,
    SourceBlock.configure(options.sourceBlock ?? {}),
    WysiwygImage.configure(options.image ?? {}),
    HeadingSlug,
  ];
}

export {
  WikiLink,
  MathInline,
  MathBlock,
  Callout,
  SourceBlock,
  WysiwygImage,
  WysiwygTaskItem,
  HeadingSlug,
};
export { wikiLinkContentFromNote, wikiLinkSuggestionKey } from "./wikiLink";
export { renderMathHtml, buildInlineRaw, buildBlockRaw } from "./math";
export { computeHeadingSlugs } from "./headingSlug";
export type { WikiLinkExtensionOptions } from "./wikiLink";
export type { ImageExtensionOptions } from "./image";
export type { SourceBlockExtensionOptions } from "./sourceBlock";

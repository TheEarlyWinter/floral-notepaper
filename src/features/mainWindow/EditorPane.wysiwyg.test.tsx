/**
 * EditorPane WYSIWYG 分支集成渲染回归测试（Wave 3 总装）。
 *
 * 环境：Node + renderToStaticMarkup（与本仓 EditorToolbar.test 同范式，无 jsdom）。
 * - wysiwyg 分支应渲染出 .floral-wysiwyg-editor 外壳与滚动容器（data-testid=wysiwyg-scroll-container）；
 * - edit/split/preview 分支保持原样（textarea / 预览容器），互不串扰；
 * - 无选中笔记时 wysiwyg 分支不渲染编辑器，只显示空提示。
 *
 * WysiwygEditor 内部走 useEditor（Tiptap React），SSR 下 editor 为 null 时
 * EditorContent 不抛错、只渲染外壳；图片插入纯函数 insertImageNodeAtSelection
 * 的 attrs 形状单独断言（相对路径原样保留、raw 重建）。
 */
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import type { TFunction } from "i18next";

import { EditorPane } from "./EditorPane";
import { insertImageNodeAtSelection, insertImageNodesAtSelection } from "../wysiwyg/WysiwygEditor";
import type { WysiwygEditorHandleWithImage } from "../wysiwyg/WysiwygEditor";

const translate = ((key: string, options?: { defaultValue?: string }) =>
  options?.defaultValue ?? key) as unknown as TFunction;

function makeProps(
  overrides: Partial<React.ComponentProps<typeof EditorPane>> = {},
): React.ComponentProps<typeof EditorPane> {
  return {
    t: translate,
    effectiveViewMode: "wysiwyg",
    splitContainerRef: createRef<HTMLDivElement>(),
    contentRef: createRef<HTMLTextAreaElement>(),
    previewScrollRef: createRef<HTMLDivElement>(),
    wysiwygEditorRef: createRef<WysiwygEditorHandleWithImage | null>(),
    wysiwygScrollRef: createRef<HTMLDivElement>(),
    selectedId: "note-1",
    isLoading: false,
    isExternal: false,
    notes: [],
    focusMode: false,
    settingsOpen: false,
    aboutOpen: false,
    splitRatio: 0.5,
    isResizingSplit: false,
    onStartResizeSplit: vi.fn(),
    toolbarButtons: [],
    content: "# 标题\n\n正文内容",
    deferredContent: "# 标题\n\n正文内容",
    contentValueRef: { current: "# 标题\n\n正文内容" },
    onContentChange: vi.fn(),
    setContent: vi.fn(),
    markDirty: vi.fn(),
    fontSize: 14,
    allowRawHtml: false,
    imageBaseDir: "C:\\notes\\images",
    externalImageBaseDir: null,
    selectedExternalFile: null,
    outlineOpen: false,
    headings: [],
    onToggleOutline: vi.fn(),
    onCloseOutline: vi.fn(),
    onPaste: vi.fn(),
    onDrop: vi.fn(),
    onDragOver: vi.fn(),
    onEditorScroll: vi.fn(),
    onPreviewScroll: vi.fn(),
    onOpenWikiLink: vi.fn(),
    findOpen: false,
    findShowReplace: false,
    findFocusSignal: 0,
    onToggleFindReplace: vi.fn(),
    onCloseFind: vi.fn(),
    ...overrides,
  };
}

describe("EditorPane WYSIWYG 集成", () => {
  test("wysiwyg 模式渲染所见即所得外壳与滚动容器（不渲染 textarea）", () => {
    const markup = renderToStaticMarkup(<EditorPane {...makeProps()} />);
    expect(markup).toContain("floral-wysiwyg-editor");
    expect(markup).toContain('data-testid="wysiwyg-scroll-container"');
    expect(markup).not.toContain("<textarea");
  });

  test("edit 模式仍渲染 textarea 原路径（回归）", () => {
    const markup = renderToStaticMarkup(
      <EditorPane {...makeProps({ effectiveViewMode: "edit" })} />,
    );
    expect(markup).toContain("<textarea");
    expect(markup).not.toContain("floral-wysiwyg-editor");
  });

  test("preview 模式不渲染 wysiwyg 外壳（回归）", () => {
    const markup = renderToStaticMarkup(
      <EditorPane {...makeProps({ effectiveViewMode: "preview" })} />,
    );
    expect(markup).not.toContain("floral-wysiwyg-editor");
    expect(markup).not.toContain('data-testid="wysiwyg-scroll-container"');
  });

  test("无选中笔记时 wysiwyg 分支只显示空提示", () => {
    const markup = renderToStaticMarkup(<EditorPane {...makeProps({ selectedId: null })} />);
    expect(markup).not.toContain("floral-wysiwyg-editor");
    expect(markup).toContain("选择或新建一篇笔记");
  });

  test("insertImageNodeAtSelection 保留相对路径并重建 raw", () => {
    const run = vi.fn(() => true);
    const insertContent = vi.fn(() => ({ run }));
    const focus = vi.fn(() => ({ insertContent }));
    const chain = vi.fn(() => ({ focus }));
    const editor = {
      schema: {
        nodes: {
          image: { create: vi.fn((attrs: Record<string, unknown>) => attrs) },
        },
      },
      state: { selection: { from: 0, to: 0 } },
      view: { dispatch: vi.fn() },
      chain,
    };

    const ok = insertImageNodeAtSelection(editor as never, "images/note-1/abc.webp", "截图");

    expect(ok).toBe(true);
    expect(insertContent).toHaveBeenCalledWith({
      type: "image",
      attrs: {
        src: "images/note-1/abc.webp",
        alt: "截图",
        title: null,
        raw: "![截图](images/note-1/abc.webp)",
      },
    });
    expect(run).toHaveBeenCalledOnce();
  });

  test("insertImageNodeAtSelection 无编辑器时返回 false 不抛错", () => {
    expect(insertImageNodeAtSelection(null, "images/note-1/x.png")).toBe(false);
  });

  test("insertImageNodeAtSelection 透传插入失败（run=false）的真实返回值", () => {
    const run = vi.fn(() => false);
    const insertContent = vi.fn((_content: unknown) => ({ run }));
    const focus = vi.fn(() => ({ insertContent }));
    const chain = vi.fn(() => ({ focus }));
    const editor = {
      schema: { nodes: { image: { create: vi.fn() } } },
      state: { selection: { from: 0, to: 0 } },
      view: { dispatch: vi.fn() },
      chain,
    };

    expect(insertImageNodeAtSelection(editor as never, "images/note-1/a.png")).toBe(false);
    expect(run).toHaveBeenCalledOnce();
  });

  test("insertImageNodeAtSelection 无 image 节点类型时返回 false 且不触发 chain", () => {
    const chain = vi.fn();
    const editor = {
      schema: { nodes: {} },
      state: { selection: { from: 0, to: 0 } },
      view: { dispatch: vi.fn() },
      chain,
    };

    expect(insertImageNodeAtSelection(editor as never, "images/note-1/a.png")).toBe(false);
    expect(chain).not.toHaveBeenCalled();
  });

  test("insertImageNodesAtSelection 将多张图作为独立 image 节点一次性插入（不把多行塞进单个 src）", () => {
    const run = vi.fn(() => true);
    const insertContent = vi.fn((_content: unknown) => ({ run }));
    const focus = vi.fn(() => ({ insertContent }));
    const chain = vi.fn(() => ({ focus }));
    const editor = {
      schema: { nodes: { image: { create: vi.fn() } } },
      state: { selection: { from: 0, to: 0 } },
      view: { dispatch: vi.fn() },
      chain,
    };

    const ok = insertImageNodesAtSelection(editor as never, [
      "images/note-1/a.png",
      "images/note-1/b.png",
    ]);

    expect(ok).toBe(true);
    // 单次事务连续插入：chain 只调用一次，onUpdate 也就只回调一次
    expect(chain).toHaveBeenCalledOnce();
    expect(insertContent).toHaveBeenCalledWith([
      {
        type: "image",
        attrs: {
          src: "images/note-1/a.png",
          alt: "",
          title: null,
          raw: "![](images/note-1/a.png)",
        },
      },
      {
        type: "image",
        attrs: {
          src: "images/note-1/b.png",
          alt: "",
          title: null,
          raw: "![](images/note-1/b.png)",
        },
      },
    ]);
    const inserted = insertContent.mock.calls[0]?.[0] as Array<{ attrs: { src: string } }>;
    expect(inserted).toHaveLength(2);
    for (const node of inserted) {
      expect(node.attrs.src).not.toContain("\n");
    }
  });

  test("insertImageNodesAtSelection 空输入 / 无编辑器 / 插入失败时返回 false", () => {
    expect(insertImageNodesAtSelection(null, ["images/note-1/a.png"])).toBe(false);

    const okEditor = {
      schema: { nodes: { image: { create: vi.fn() } } },
      state: { selection: { from: 0, to: 0 } },
      view: { dispatch: vi.fn() },
      chain: () => ({
        focus: () => ({ insertContent: (_content: unknown) => ({ run: () => true }) }),
      }),
    };
    expect(insertImageNodesAtSelection(okEditor as never, [])).toBe(false);
    expect(insertImageNodesAtSelection(okEditor as never, ["   "])).toBe(false);

    const failingEditor = {
      schema: { nodes: { image: { create: vi.fn() } } },
      state: { selection: { from: 0, to: 0 } },
      view: { dispatch: vi.fn() },
      chain: () => ({
        focus: () => ({ insertContent: (_content: unknown) => ({ run: () => false }) }),
      }),
    };
    expect(insertImageNodesAtSelection(failingEditor as never, ["images/note-1/a.png"])).toBe(
      false,
    );
  });
});

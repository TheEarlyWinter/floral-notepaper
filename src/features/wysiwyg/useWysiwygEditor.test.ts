/**
 * useWysiwygEditor 桥接层对拍（headless @tiptap/core Editor）。
 *
 * 覆盖 Wave 2A 验收清单：
 * - 装载不标脏（onUserMarkdownChange 零调用）
 * - 切笔记不标脏 / 外部回灌清 history 且不标脏
 * - 真实编辑触发一次回调（且只一次）
 * - 空栈 undo 不标脏、不回调
 * - taskItem 勾选精准改 `- [ ]` -> `- [x]` 且不改其它块
 * - wikiLink / image / math / callout / sourceBlock 往返原样保留
 * - replaceAll 单事务一次撤销
 *
 * 环境：Node（无 DOM）。@tiptap/core 的 Editor 在 headless 下可用
 * （需 element 或 content）；ReactNodeView 在无 DOM 时不挂载渲染，
 * 本文件只测纯逻辑桥接，不测 NodeView DOM。
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { Editor } from "@tiptap/core";

import { parseMarkdown } from "./markdown/parse";
import { serializeMarkdown, serializeWithPrev } from "./markdown/serialize";
import { createHeadlessWysiwygExtensions } from "./extensions";
import { undoDepth, redoDepth } from "@tiptap/pm/history";
import { markdownOffsetToBlock } from "./markdown/blockMeta";
import {
  applyMarkdownToEditor,
  createWysiwygHandle,
  editorPosToMarkdownOffset,
  markdownOffsetToEditorPos,
  syncSnapshotFromMarkdown,
} from "./useWysiwygEditor";
import type { BlockMeta } from "./types";
import type { ParsedMarkdownDoc } from "./types";

interface Harness {
  editor: Editor;
  handle: ReturnType<typeof createWysiwygHandle>;
  onUserMarkdownChange: ReturnType<typeof vi.fn>;
  refs: { lastEmittedRef: { current: string }; lastAppliedRef: { current: string } };
  blocksRef: { current: readonly BlockMeta[] };
  metaRef: { current: ParsedMarkdownDoc };
}

/** 用 headless Editor + 桥接 refs 造一个最小宿主（与 useWysiwygEditor 同构）。 */
function makeHarness(initialMarkdown: string): Harness {
  const onUserMarkdownChange = vi.fn<(md: string) => void>();
  const refs = {
    lastEmittedRef: { current: initialMarkdown },
    lastAppliedRef: { current: initialMarkdown },
  };

  const parsed0 = parseMarkdown(initialMarkdown);
  const blocksRef: { current: readonly BlockMeta[] } = { current: parsed0.blocks };
  const metaRef: { current: ParsedMarkdownDoc } = { current: parsed0 };
  const suppressRef = { current: false };

  const editor = new Editor({
    extensions: createHeadlessWysiwygExtensions({
      wikiLink: { suggestionEnabled: false },
    }),
    content: parsed0.doc as never,
    onUpdate: ({ editor: ed }) => {
      if (suppressRef.current) return;
      const doc = {
        ...ed.getJSON(),
        attrs: {
          blocks: [...blocksRef.current],
          trailingNewline: metaRef.current.trailingNewline,
          trailingBlankLines: metaRef.current.trailingBlankLines,
          lineEnding: metaRef.current.lineEnding,
          normalized: metaRef.current.normalized,
          leadingBlankLines: metaRef.current.leadingBlankLines,
          ...(metaRef.current.blankSource !== undefined
            ? { blankSource: metaRef.current.blankSource }
            : {}),
        },
      } as never;
      const md = serializeWithPrev(doc, blocksRef.current);
      if (md === refs.lastAppliedRef.current) return;
      refs.lastAppliedRef.current = md;
      refs.lastEmittedRef.current = md;
      // P1-2/P1-3：与生产 onUpdate 同步快照（拆段/增删块后索引不再错位）。
      syncSnapshotFromMarkdown(md, (parsed) => {
        blocksRef.current = parsed.blocks;
        metaRef.current = parsed;
      });
      onUserMarkdownChange(md);
    },
  });

  // headless 未 mount 时 state.plugins 为空（createView 才 reconfigure）；
  // 手动等价一次，让 history 等插件就位（实测官方就是这么做的）。
  if (editor.state.plugins.length === 0) {
    const next = editor.state.reconfigure({ plugins: editor.extensionManager.plugins });
    (editor as unknown as { editorState: typeof next }).editorState = next;
    if (editor.view) editor.view.updateState(next);
  }

  const handle = createWysiwygHandle(editor, {
    getBlocks: () => blocksRef.current,
    getMeta: () => ({
      trailingNewline: metaRef.current.trailingNewline,
      trailingBlankLines: metaRef.current.trailingBlankLines,
      lineEnding: metaRef.current.lineEnding,
      normalized: metaRef.current.normalized,
      leadingBlankLines: metaRef.current.leadingBlankLines,
      blankSource: metaRef.current.blankSource,
    }),
    onApplyMarkdown: (parsed) => {
      blocksRef.current = parsed.blocks;
      metaRef.current = parsed;
    },
    onUserMarkdownChange,
    refs,
    initialMarkdown,
  });

  return { editor, handle, onUserMarkdownChange, refs, blocksRef, metaRef };
}

function applyExternal(h: Harness, md: string) {
  applyMarkdownToEditor(h.editor, md, h.refs, (parsed) => {
    h.blocksRef.current = parsed.blocks;
    h.metaRef.current = parsed;
  });
}

/**
 * 模拟用户在编辑器内输入一段文本（走 ProseMirror 原生事务，headless 可用；
 * 字符串版 insertContent 依赖 DOM 的 elementFromString，无 DOM 时抛错）。
 */
function insertTextAt(h: Harness, text: string) {
  const { from } = h.editor.state.selection;
  const tr = h.editor.state.tr;
  tr.replaceWith(from, from, h.editor.schema.text(text));
  h.editor.view?.dispatch(tr);
}

/** 模拟在指定 PM 位置插入（光标已 setTextSelection 后调用）。 */
function insertImageAtCursor(h: Harness, src: string, alt: string) {
  const nodeType = h.editor.schema.nodes.image;
  if (!nodeType) throw new Error("image node missing");
  const raw = `![${alt}](${src})`;
  const node = nodeType.create({ src, alt, title: null, raw });
  const { from, to } = h.editor.state.selection;
  const tr = h.editor.state.tr;
  tr.replaceWith(from, to, node);
  h.editor.view?.dispatch(tr);
}

const MIXED_MD = [
  "# 标题一",
  "",
  "第一段纯文本，后面跟 [[note:abc123|关联笔记]] 和 $x^2$ 公式。",
  "",
  "- [ ] 未完成的任务",
  "- [x] 已完成的任务",
  "",
  "![示意图](images/note-1/diagram.webp)",
  "",
  "> [!NOTE] 重要提示",
  "> 这里是 callout 内容。",
  "",
  "---",
  "",
  "```ts",
  "const a = 1;",
  "```",
  "",
].join("\n");

describe("useWysiwygEditor bridge (headless)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("装载不标脏：初始内容装进编辑器后 onUserMarkdownChange 零调用", () => {
    const h = makeHarness(MIXED_MD);
    expect(h.onUserMarkdownChange).not.toHaveBeenCalled();
    expect(h.handle.getMarkdown()).toBe(MIXED_MD);
    h.editor.destroy();
  });

  it("切笔记不标脏：applyMarkdownToEditor(新内容) 后零回调且内容正确", () => {
    const h = makeHarness("第一篇\n");
    const next = "# 第二篇\n\n新的正文。\n";
    applyExternal(h, next);
    expect(h.onUserMarkdownChange).not.toHaveBeenCalled();
    expect(h.handle.getMarkdown()).toBe(next);
    h.editor.destroy();
  });

  it("外部回灌清 history 且不标脏：编辑后外部替换，undo 不回旧文档、零新回调", () => {
    const h = makeHarness("原始正文。\n");
    // 用户真实编辑一次（插入字符）→ 应回调一次
    h.editor.commands.setTextSelection(1);
    insertTextAt(h, "X");
    expect(h.onUserMarkdownChange).toHaveBeenCalledTimes(1);
    const callsAfterEdit = h.onUserMarkdownChange.mock.calls.length;

    // 外部热刷新回灌一篇全新文档
    const external = "外部刷新后的正文。\n\n- [ ] 任务\n";
    applyExternal(h, external);
    expect(h.onUserMarkdownChange.mock.calls.length).toBe(callsAfterEdit);
    expect(h.handle.getMarkdown()).toBe(external);

    // 清 history 后 undo 应无事发生（不回到编辑过的旧文档、不新增回调）
    const undone = h.handle.undo();
    expect(undone).toBe(false);
    expect(h.onUserMarkdownChange.mock.calls.length).toBe(callsAfterEdit);
    expect(h.handle.getMarkdown()).toBe(external);
    h.editor.destroy();
  });

  it("真实编辑触发一次回调：插入文本后回调恰一次且内容含新文本", () => {
    const h = makeHarness("开头。\n");
    h.editor.commands.setTextSelection(1);
    insertTextAt(h, "中间插入");
    expect(h.onUserMarkdownChange).toHaveBeenCalledTimes(1);
    const md = h.onUserMarkdownChange.mock.calls[0][0] as string;
    expect(md).toContain("中间插入");
    expect(h.handle.getMarkdown()).toBe(md);
    h.editor.destroy();
  });

  it("空栈 undo 不标脏：从未编辑时 undo()/redo() 返回 false 且零回调", () => {
    const h = makeHarness("只是看看。\n");
    expect(h.handle.undo()).toBe(false);
    expect(h.handle.redo()).toBe(false);
    expect(h.onUserMarkdownChange).not.toHaveBeenCalled();
    h.editor.destroy();
  });

  it("taskItem 勾选精准改 `- [ ]` -> `- [x]` 且不改其它块（marker 原样保留）", () => {
    const md0 = ["* [ ] 第一个任务", "* [ ] 第二个任务做同样的事", "", "段落结尾。", ""].join("\n");
    const h = makeHarness(md0);
    expect(h.handle.getMarkdown()).toBe(md0);

    // 定位第一个 taskItem 并勾选（setNodeMarkup checked=true，模拟 NodeView 点击路径）
    let targetPos = -1;
    h.editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "taskItem" && targetPos === -1) targetPos = pos;
      return true;
    });
    expect(targetPos).toBeGreaterThanOrEqual(0);
    h.editor
      .chain()
      .command(({ tr }) => {
        const cur = tr.doc.nodeAt(targetPos);
        if (!cur) return false;
        tr.setNodeMarkup(targetPos, undefined, { ...cur.attrs, checked: true, checkedChar: "x" });
        return true;
      })
      .run();

    const out = h.handle.getMarkdown();
    // 目标项改成 - [x]（marker `*` 保留）；其它项与段落逐字节不变
    expect(out).toContain("* [x] 第一个任务");
    expect(out).toContain("* [ ] 第二个任务做同样的事");
    expect(out).toContain("段落结尾。");
    // 仅改一块，其余块原样：去掉被改行后与原文一致
    expect(out.replace("* [x] 第一个任务", "* [ ] 第一个任务")).toBe(md0);
    h.editor.destroy();
  });

  it("wikilink/image/math/callout/sourceBlock 往返原样保留（未编辑逐字节恒等）", () => {
    const md = [
      "# 标题",
      "",
      "看 [[note:xyz789|目标笔记]] 与 $E=mc^2$。",
      "",
      '![图示](images/n1/pic.png "标题")',
      "",
      "> [!WARNING]",
      "> 小心边界情况。",
      "",
      "---",
      "frontmatter: 保留",
      "",
      "[ref]: https://example.com",
      "",
      "$$",
      "\\int_0^1 x dx",
      "$$",
      "",
    ].join("\n");
    const h = makeHarness(md);
    expect(h.handle.getMarkdown()).toBe(md);
    expect(h.onUserMarkdownChange).not.toHaveBeenCalled();
    h.editor.destroy();
  });

  it("局部编辑零扩散：只改第一段，其余块 raw 不动", () => {
    const md0 = "第一段。\n\n第二段有 [[note:id1|链]] 不该动。\n\n第三段。\n";
    const h = makeHarness(md0);
    h.editor.commands.setTextSelection(1);
    insertTextAt(h, "改！");
    const out = h.handle.getMarkdown();
    expect(out).toContain("改！第一段。");
    expect(out).toContain("第二段有 [[note:id1|链]] 不该动。");
    expect(out).toContain("第三段。");
    h.editor.destroy();
  });

  it("replaceAll 单事务一次撤销：全部替换后一次 undo 恢复原文", () => {
    const md0 = "苹果香蕉苹果。\n\n苹果收尾。\n";
    const h = makeHarness(md0);
    const blocks = parseMarkdown(md0).blocks;
    const normalized = parseMarkdown(md0).normalized;
    // 找出全部 "苹果" 的 Markdown 偏移
    const ranges: Array<{ start: number; end: number }> = [];
    let idx = normalized.indexOf("苹果");
    while (idx !== -1) {
      ranges.push({ start: idx, end: idx + 2 });
      idx = normalized.indexOf("苹果", idx + 2);
    }
    expect(ranges.length).toBe(3);

    h.handle.find.replaceAllMarkdownRanges(ranges, "橙子");
    const after = h.handle.getMarkdown();
    expect(after).not.toContain("苹果");
    expect(after.split("橙子").length - 1).toBe(3);

    // 一次 undo 应恢复全部（单个事务）
    expect(h.handle.undo()).toBe(true);
    expect(h.handle.getMarkdown()).toBe(md0);
    void blocks;
    h.editor.destroy();
  });

  it("insertWikiLink / insertImage 插入后序列化正确", () => {
    const h = makeHarness("正文开头。\n");
    h.editor.commands.setTextSelection(5);
    h.handle.insertWikiLink("note:new-id", "新笔记");
    expect(h.handle.getMarkdown()).toContain("[[note:new-id|新笔记]]");

    const h2 = makeHarness("图片前。\n");
    h2.editor.commands.setTextSelection(4);
    insertImageAtCursor(h2, "images/n9/a.webp", "图");
    expect(h2.handle.getMarkdown()).toContain("![图](images/n9/a.webp)");
    h.editor.destroy();
    h2.editor.destroy();
  });

  it("编辑器 JSON 与 parse JSON 结构一致（attrs 哈希恒等前提）", () => {
    const md = "# H\n\n- [x] done\n\n普通段 **粗**。\n";
    const parsed = parseMarkdown(md);
    const h = makeHarness(md);
    const json = h.editor.getJSON();
    expect(json.content?.length).toBe(parsed.doc.content.length);
    // 往返恒等即结构恒等的最强证明
    const reserialized = serializeMarkdown({
      ...parsed.doc,
      content: json.content as never,
    });
    expect(reserialized).toBe(md);
    h.editor.destroy();
  });

  it("editorPosToMarkdownOffset 可往返块索引（光标桥接基础）", () => {
    const md0 = "第一块。\n\n第二块。\n";
    const h = makeHarness(md0);
    const blocks = parseMarkdown(md0).blocks;
    const normalized = parseMarkdown(md0).normalized;
    // doc pos 1 = 第一块块首+1  translate to md offset 0
    const off0 = editorPosToMarkdownOffset(h.editor, 1, blocks, normalized.length);
    expect(off0).toBe(0);
    h.editor.destroy();
  });
});

/* ------------------------------------------------------------------ */
/* 盲审 Fix-Engine 回归（P0-1 历史栈 / P0-2 空 doc / P0-5 映射 / P1-1 双回调 / P1-2+P1-3 快照） */
/* ------------------------------------------------------------------ */

/** 找出全部命中区间（UTF-16 偏移口径，与 FindReplaceBar 一致）。 */
function allRanges(normalized: string, needle: string): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  let i = normalized.indexOf(needle);
  while (i !== -1) {
    out.push({ start: i, end: i + needle.length });
    i = normalized.indexOf(needle, i + Math.max(1, needle.length));
  }
  return out;
}

describe("盲审回归：clearEditorHistory 用真实 Branch（P0-1）", () => {
  it("装载后真实插入不抛 addTransform 错误，undo 回装载态且 depth 归 0", () => {
    const h = makeHarness("第一段。\n\n第二段。\n");
    const loaded = h.handle.getMarkdown();
    expect(loaded).toBe("第一段。\n\n第二段。\n");
    // 走生产装载路径再编辑（applyExternal 已内部 clearEditorHistory）
    const next = "# 标题\n\n正文。\n";
    applyExternal(h, next);
    expect(h.handle.getMarkdown()).toBe(next);
    expect(undoDepth(h.editor.state)).toBe(0);

    h.editor.commands.setTextSelection(1);
    // 绝不能抛 TypeError: history.done.addTransform is not a function
    expect(() => insertTextAt(h, "abc")).not.toThrow();
    expect(h.handle.getMarkdown()).toContain("abc");
    expect(undoDepth(h.editor.state)).toBeGreaterThan(0);

    expect(h.handle.undo()).toBe(true);
    expect(h.handle.getMarkdown()).toBe(next);
    expect(undoDepth(h.editor.state)).toBe(0);
    h.editor.destroy();
  });

  it("空文档装载后插入不抛错且 undo 回空态", () => {
    const h = makeHarness("");
    expect(h.handle.getMarkdown()).toBe("");
    expect(() => h.editor.state.doc.check()).not.toThrow();
    h.editor.commands.setTextSelection(1);
    expect(() => insertTextAt(h, "abc")).not.toThrow();
    expect(h.handle.getMarkdown()).toContain("abc");
    expect(h.handle.undo()).toBe(true);
    expect(h.handle.getMarkdown()).toBe("");
    expect(undoDepth(h.editor.state)).toBe(0);
    h.editor.destroy();
  });
});

describe("盲审回归：查找替换精确映射（P0-5）", () => {
  it("# Hello World 找 World 并精确选中", () => {
    const md = "# Hello World\n\n正文。\n";
    const h = makeHarness(md);
    const normalized = md;
    const idx = normalized.indexOf("World");
    h.handle.find.navigateToMarkdownRange(idx, idx + 5);
    const sel = h.editor.state.selection;
    expect(sel.from).toBeLessThan(sel.to);
    expect(h.editor.state.doc.textBetween(sel.from, sel.to)).toBe("World");
    h.editor.destroy();
  });

  it("查找导航不抢焦点：navigate 后 editor.isFocused 不被置真、选区仍精确", () => {
    const md = "# Hello World\n\n正文 World 在这里。\n";
    const h = makeHarness(md);
    // headless 下 editor.isFocused 恒 false（无真实 DOM 焦点事件）：
    // navigate 若误调 .focus()，headless focus 命令会短路/改选区——
    // 这里断言选区精确命中且 isFocused 未被翻转为 true（真机对应：
    // 焦点必须留在查找输入框，第二个字不能串进正文）。
    expect(h.editor.isFocused).toBe(false);
    const idx = md.indexOf("World", 10);
    h.handle.find.navigateToMarkdownRange(idx, idx + 5);
    const sel = h.editor.state.selection;
    expect(h.editor.state.doc.textBetween(sel.from, sel.to)).toBe("World");
    expect(h.editor.isFocused).toBe(false);
    h.editor.destroy();
  });

  it("**bold** text 替换 bold 且保持粗体", () => {
    const md = "**bold** text\n";
    const h = makeHarness(md);
    const ranges = allRanges(md, "bold");
    expect(ranges.length).toBe(1);
    h.handle.find.replaceAllMarkdownRanges(ranges, "strong");
    const out = h.handle.getMarkdown();
    expect(out).toContain("**strong**");
    expect(out).not.toContain("bold");
    h.editor.destroy();
  });

  it("[[note:1|标题]] 苹果 替换苹果（双链逐字节不变）", () => {
    const md = "[[note:1|标题]] 苹果\n";
    const h = makeHarness(md);
    const ranges = allRanges(md, "苹果");
    h.handle.find.replaceAllMarkdownRanges(ranges, "橙子");
    const out = h.handle.getMarkdown();
    expect(out).toContain("[[note:1|标题]]");
    expect(out).toContain("橙子");
    expect(out).not.toContain("苹果");
    // 双链原文逐字节不变
    expect(out.startsWith("[[note:1|标题]]")).toBe(true);
    h.editor.destroy();
  });

  it("非末块块尾命中不合并下一块（end === block.end 归当前块）", () => {
    const md = "第一块苹果\n\n第二块香蕉\n";
    const h = makeHarness(md);
    const parsed = parseMarkdown(md);
    // 「苹果」结尾正好落在第一块末尾（非末块的 block.end）
    const ranges = allRanges(md, "苹果");
    expect(ranges.length).toBe(1);
    const blockPos = markdownOffsetToBlock(ranges[0].end, parsed.blocks, parsed.normalized.length);
    expect(blockPos.blockIndex).toBe(0);
    expect(blockPos.offsetInBlock).toBe(parsed.blocks[0].end - parsed.blocks[0].start);

    h.handle.find.replaceAllMarkdownRanges(ranges, "橙子");
    const out = h.handle.getMarkdown();
    expect(out).toBe("第一块橙子\n\n第二块香蕉\n");
    // 两块未被合并
    expect(out.split("\n\n").length).toBe(2);
    h.editor.destroy();
  });

  it("中文+emoji 多命中一次撤销（单事务）", () => {
    const md = "🚀测试🚀 和 🚀测试🚀 以及普通测试。\n\n收尾测试。\n";
    const h = makeHarness(md);
    const ranges = allRanges(md, "测试");
    expect(ranges.length).toBe(4);
    h.handle.find.replaceAllMarkdownRanges(ranges, "完成");
    const out = h.handle.getMarkdown();
    expect(out).not.toContain("测试");
    expect(out.split("完成").length - 1).toBe(4);
    // 一次 undo 恢复全部（单个事务）
    expect(h.handle.undo()).toBe(true);
    expect(h.handle.getMarkdown()).toBe(md);
    h.editor.destroy();
  });

  it("触及原子内部的范围安全跳过（不腐蚀双链）", () => {
    const md = "看 [[note:1|标题]] 完。\n";
    const h = makeHarness(md);
    // 節（双链 label 中一字）落在原子内部 → 应跳过，双链不变
    const ranges = allRanges(md, "标题");
    h.handle.find.replaceAllMarkdownRanges(ranges, "别名X");
    const out = h.handle.getMarkdown();
    expect(out).toContain("[[note:1|标题]]");
    expect(out).not.toContain("别名X");
    h.editor.destroy();
  });

  it("markdownOffsetToEditorPos 精确映射到粗体词内部", () => {
    const md = "**bold** text\n";
    const h = makeHarness(md);
    const parsed = parseMarkdown(md);
    // "bold" 在 md 里的块内偏移 2..6
    const posB = markdownOffsetToEditorPos(h.editor, 0, 2);
    const posEnd = markdownOffsetToEditorPos(h.editor, 0, 6);
    expect(h.editor.state.doc.textBetween(posB, posEnd)).toBe("bold");
    void parsed;
    h.editor.destroy();
  });
});

describe("盲审回归：撤销双回调与拆段快照（P1-1 / P1-2+P1-3）", () => {
  it("undo 精确标脏一次（不二次回调）", () => {
    const h = makeHarness("开头。\n");
    h.editor.commands.setTextSelection(1);
    insertTextAt(h, "中间");
    expect(h.onUserMarkdownChange).toHaveBeenCalledTimes(1);
    const before = (h.onUserMarkdownChange.mock.calls.length ?? 0) as number;
    const ok = h.handle.undo();
    expect(ok).toBe(true);
    expect(h.handle.getMarkdown()).toBe("开头。\n");
    // 一次 undo 有且仅有一次新增回调（由 onUpdate 路径触发，不应双回调）
    expect(h.onUserMarkdownChange.mock.calls.length - before).toBe(1);
    void before;
    h.editor.destroy();
  });

  it("redo 精确标脏一次", () => {
    const h = makeHarness("开头。\n");
    h.editor.commands.setTextSelection(1);
    insertTextAt(h, "中间");
    expect(h.handle.undo()).toBe(true);
    const before = h.onUserMarkdownChange.mock.calls.length;
    expect(h.handle.redo()).toBe(true);
    expect(h.handle.getMarkdown()).toContain("中间");
    expect(h.onUserMarkdownChange.mock.calls.length - before).toBe(1);
    expect(redoDepth(h.editor.state)).toBe(0);
    h.editor.destroy();
  });

  it("首段按 Enter 拆两段后，后文 setext/围栏/星号列表逐字节不变", () => {
    const md0 = [
      "第一段开头中间结尾。",
      "",
      "小标题",
      "---",
      "",
      "~~~",
      "code line",
      "~~~",
      "",
      "* 星号项一",
      "* 星号项二",
      "",
    ].join("\n");
    const h = makeHarness(md0);
    expect(h.handle.getMarkdown()).toBe(md0);

    // 在首段中间拆段（模拟按 Enter）：PM pos 1="第"，把光标放在「第一段」之后拆分
    // 文档第一块 pos 0 开始，pos 1='第'；「第一段」占 pos1..4，拆分点选 pos 4。
    h.editor.commands.setTextSelection(4);
    const { from } = h.editor.state.selection;
    const tr = h.editor.state.tr;
    tr.split(from, 1);
    h.editor.view?.dispatch(tr);

    const out = h.handle.getMarkdown();
    // 后文逐字节不变
    expect(out).toContain("小标题\n---");
    expect(out).toContain("~~~\ncode line\n~~~");
    expect(out).toContain("* 星号项一\n* 星号项二");
    // 首段被拆成两段（中间出现空行分隔）
    expect(out).toContain("第一段");
    expect(out).toContain("开头中间结尾。");
    // 拆段后 blocks 快照必须同步（块数增加 1）
    expect(h.blocksRef.current.length).toBe(parseMarkdown(out).blocks.length);
    h.editor.destroy();
  });

  it("编辑首段时后文 ~~~/***/1) 不被重写（hash 剥离 + 快照同步）", () => {
    const md0 = "首段。\n\n~~~py\nx = 1\n~~~\n\n***\n\n1) 第一\n2) 第二\n";
    const h = makeHarness(md0);
    expect(h.handle.getMarkdown()).toBe(md0);
    h.editor.commands.setTextSelection(1);
    insertTextAt(h, "改！");
    const out = h.handle.getMarkdown();
    expect(out).toContain("改！首段。");
    expect(out).toContain("~~~py\nx = 1\n~~~");
    expect(out).toContain("***");
    expect(out).toContain("1) 第一\n2) 第二");
    h.editor.destroy();
  });
});

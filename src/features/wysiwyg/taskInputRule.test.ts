/**
 * `[ ] ` / `[x] ` 输入规则回归（P1 真机打字体验）。
 *
 * 真机复现：先打 `- ` → StarterKit BulletList 规则包成 bulletList>listItem；
 * 再在 listItem 内打 `[ ] `，旧 wrappingInputRule 的 findWrapping 在 listItem
 * 内找 taskItem 被 schema 拒绝，字面残留落盘成 `\[ \]`。
 *
 * 本仓 vitest 是 node 环境（无 jsdom）：Editor 的 view 是 PM 状态代理，
 * inputRulesPlugin 的 handleTextInput 仍能经代理 dispatch 驱动真实规则链。
 * 这里逐字模拟用户打字（每个字符走 handleTextInput，未被规则吃掉才插文本），
 * 与真机输入路径同构；断言 doc 变 taskList>taskItem、checked 正确、
 * 无字面残留、序列化口径正确。
 */
import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";

import { createHeadlessWysiwygExtensions } from "./extensions";
import { parseMarkdown } from "./markdown/parse";
import { serializeMarkdown } from "./markdown/serialize";
import { createWysiwygHandle } from "./useWysiwygEditor";
import type { BlockMeta } from "./types";
import type { ParsedMarkdownDoc } from "./types";

const editors: Editor[] = [];

function makeEditor(initialMarkdown: string): Editor {
  const parsed = parseMarkdown(initialMarkdown);
  const editor = new Editor({
    element: null,
    extensions: createHeadlessWysiwygExtensions(),
    content: parsed.doc as never,
  });
  // headless 未 mount 时手动等价一次 reconfigure，让 inputRulesPlugin 就位
  // （与 useWysiwygEditor.test.ts harness 同口径）。
  const next = editor.state.reconfigure({ plugins: editor.extensionManager.plugins });
  (editor as unknown as { editorState: typeof next }).editorState = next;
  editors.push(editor);
  return editor;
}

afterEach(() => {
  while (editors.length) editors.pop()?.destroy();
});

/** 与真机 PM handleTextInput 同路径：规则插件优先，未命中才插入字符。 */
function typeChar(editor: Editor, ch: string): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const plugins: any[] = editor.state.plugins.filter(
    (p: any) => typeof p?.props?.handleTextInput === "function",
  );
  const { from, to } = editor.state.selection;
  for (const plugin of plugins) {
    if (plugin.props.handleTextInput(editor.view, from, to, ch)) return;
  }
  editor.view?.dispatch(editor.state.tr.insertText(ch, from, to));
}

function typeText(editor: Editor, text: string): void {
  for (const ch of text) typeChar(editor, ch);
}

/** 定位第 n 个 paragraph 的文本起点 pos 并落光标。 */
function placeCursorAtParaStart(editor: Editor, paraIndex1Based: number): void {
  let seen = 0;
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === "paragraph") {
      seen += 1;
      if (seen === paraIndex1Based) found = pos + 1;
    }
    return true;
  });
  if (found < 0) throw new Error(`paragraph #${paraIndex1Based} not found`);
  editor.commands.setTextSelection(found);
}

function serialize(editor: Editor): string {
  const json = editor.getJSON();
  return serializeMarkdown({
    type: "doc",
    content: json.content,
    attrs: (json as { attrs?: unknown }).attrs,
  } as never);
}

function findTaskItems(editor: Editor): Array<{ pos: number; attrs: Record<string, unknown> }> {
  const out: Array<{ pos: number; attrs: Record<string, unknown> }> = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === "taskItem") out.push({ pos, attrs: { ...(node.attrs as object) } });
    return true;
  });
  return out;
}

describe("taskItem 输入规则：bulletList 内打 [ ] / [x]", () => {
  it("bulletList 首项段首打 `[ ] ` 转 taskList 且无字面残留", () => {
    const editor = makeEditor("- 买菜做饭\n");
    placeCursorAtParaStart(editor, 1);
    typeText(editor, "[ ] ");
    const items = findTaskItems(editor);
    expect(items.length).toBe(1);
    expect(items[0].attrs).toMatchObject({
      checked: false,
      marker: "-",
      indent: 2,
      checkedChar: " ",
    });
    expect(editor.state.doc.textContent).not.toContain("[ ]");
    expect(serialize(editor)).toBe("- [ ] 买菜做饭\n");
    // 光标仍在段首同一 taskItem 内（toggle 后选区映射回原段首）：
    // 继续打字应落在同一 taskItem、且排在原「买菜做饭」之前。
    typeText(editor, "，再买盐");
    expect(serialize(editor)).toBe("- [ ] ，再买盐买菜做饭\n");
  });

  it("bulletList 内打 `[x] ` 直接呈勾选态", () => {
    const editor = makeEditor("- 已完成\n");
    placeCursorAtParaStart(editor, 1);
    typeText(editor, "[x] ");
    const items = findTaskItems(editor);
    expect(items.length).toBe(1);
    expect(items[0].attrs).toMatchObject({ checked: true, checkedChar: "x" });
    expect(serialize(editor)).toBe("- [x] 已完成\n");
  });

  it("bulletList 内打 `[X] `（大写）同样勾选，checkedChar 归一为 x", () => {
    const editor = makeEditor("- 已完成\n");
    placeCursorAtParaStart(editor, 1);
    typeText(editor, "[X] ");
    const items = findTaskItems(editor);
    expect(items.length).toBe(1);
    expect(items[0].attrs).toMatchObject({ checked: true, checkedChar: "x" });
    expect(serialize(editor)).toBe("- [x] 已完成\n");
  });

  it("多项 bulletList 第二项打 `[x] `：整表转 taskList 不丢内容，仅目标项勾选", () => {
    const editor = makeEditor("- 第一项\n- 第二项\n- 第三项\n");
    placeCursorAtParaStart(editor, 2);
    typeText(editor, "[x] ");
    const items = findTaskItems(editor);
    // toggleTaskList 整表转换：三项都在，三项都在 taskList 内
    expect(items.length).toBe(3);
    expect(editor.state.doc.firstChild?.type.name).toBe("taskList");
    expect(editor.state.doc.textContent).toContain("第一项");
    expect(editor.state.doc.textContent).toContain("第二项");
    expect(editor.state.doc.textContent).toContain("第三项");
    expect(editor.state.doc.textContent).not.toContain("[x]");
    // 仅第二项勾选
    expect(items[0].attrs.checked).toBe(false);
    expect(items[1].attrs).toMatchObject({ checked: true, checkedChar: "x" });
    expect(items[2].attrs.checked).toBe(false);
    expect(serialize(editor)).toBe("- [ ] 第一项\n- [x] 第二项\n- [ ] 第三项\n");
  });
});

describe("taskItem 输入规则：裸段落打 [ ] / [x]", () => {
  it("空段落行首打 `[ ] ` 转 taskList>taskItem", () => {
    const editor = makeEditor("");
    editor.commands.setTextSelection(1);
    typeText(editor, "[ ] ");
    const items = findTaskItems(editor);
    expect(items.length).toBe(1);
    expect(items[0].attrs).toMatchObject({
      checked: false,
      marker: "-",
      indent: 2,
      checkedChar: " ",
    });
    expect(editor.state.doc.firstChild?.type.name).toBe("taskList");
    typeText(editor, "买菜做饭");
    expect(serialize(editor)).toBe("- [ ] 买菜做饭\n");
  });

  it("裸段落行首打 `[x] ` 转勾选 taskItem", () => {
    const editor = makeEditor("");
    editor.commands.setTextSelection(1);
    typeText(editor, "[x] ");
    const items = findTaskItems(editor);
    expect(items.length).toBe(1);
    expect(items[0].attrs).toMatchObject({ checked: true, checkedChar: "x" });
    typeText(editor, "已完成");
    expect(serialize(editor)).toBe("- [x] 已完成\n");
  });

  it("非段首打 `[ ] ` 不触发（段中文本原样保留）", () => {
    const editor = makeEditor("前缀\n");
    editor.commands.setTextSelection(3);
    typeText(editor, "[ ] ");
    const items = findTaskItems(editor);
    expect(items.length).toBe(0);
    expect(editor.state.doc.textContent).toContain("[ ] ");
    // 段中插入：`[ ] ` 仍是普通文本，序列化按行内转义口径写出 `\[ \] `
    expect(serialize(editor)).toBe("前缀\\[ \\] \n");
  });
});

describe("taskItem 输入规则：桥接层端到端（handle.getMarkdown）", () => {
  it("bulletList 内打 `[ ] ` 后 handle 序列化无转义残留", () => {
    const initial = "- 买菜做饭\n";
    const editor = makeEditor(initial);
    const parsed0 = parseMarkdown(initial);
    const blocksRef: { current: readonly BlockMeta[] } = { current: parsed0.blocks };
    const metaRef: { current: ParsedMarkdownDoc } = { current: parsed0 };
    const refs = {
      lastEmittedRef: { current: initial },
      lastAppliedRef: { current: initial },
    };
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
      onUserMarkdownChange: () => undefined,
      refs,
      initialMarkdown: initial,
    });
    placeCursorAtParaStart(editor, 1);
    typeText(editor, "[ ] ");
    const out = handle.getMarkdown();
    expect(out).toBe("- [ ] 买菜做饭\n");
    expect(out).not.toContain("\\[");
  });
});

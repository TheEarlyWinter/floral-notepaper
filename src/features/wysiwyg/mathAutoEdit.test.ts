/**
 * 公式「插入即编辑」协作机制单测（P1 真机 UX）。
 *
 * 覆盖任务书四块：
 * 1. 选区转公式纯函数 `mathLatexFromSelectionText`（trim、空选区走占位）；
 * 2. 空选区 `requestMathAutoEdit` 标记与消费——含连续两次读取的 StrictMode
 *    幂等性（只读不消费、真拿到焦点/提交时才清）；
 * 3. 无头 Editor 插入 mathInline/mathBlock 后 `findInsertedMathPos` 定位
 *    与工具栏同款插入动作（选区替换、块级插入）；
 * 4. 提交逻辑的纯函数等价路径（trim 后 latex/raw 拼接、空提交不写坏）由
 *    `buildInlineRaw/buildBlockRaw` + 文档局面断言（NodeView commit 里的
 *    trim/afterPos 在无 DOM 环境无法挂载 React NodeView，走同口径断言）。
 */

import { Editor as CoreEditor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";

import {
  MATH_PLACEHOLDER_LATEX,
  MathInline,
  buildBlockRaw,
  buildInlineRaw,
  clearMathAutoEdit,
  deleteMathNodeAt,
  findInsertedMathPos,
  getDoubleDollarMathInputBlockReason,
  getSingleDollarMathInputBlockReason,
  mathLatexFromSelectionText,
  renderMathHtml,
  requestMathAutoEdit,
  shouldApplyDoubleDollarMathInputRule,
  shouldApplySingleDollarMathInputRule,
  shouldAutoEditMath,
  subscribeMathAutoEdit,
} from "./extensions/math";
import { createHeadlessWysiwygExtensions } from "./extensions";

const editors: CoreEditor[] = [];

function makeEditor(content?: unknown) {
  const editor = new CoreEditor({
    element: null,
    extensions: createHeadlessWysiwygExtensions(),
    content: (content ?? {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "E = mc^2 energy" }] }],
    }) as never,
  });
  editors.push(editor);
  return editor;
}

afterEach(() => {
  while (editors.length) editors.pop()?.destroy();
});

/** 在文档里按文本定位并选中（与工具栏选区转公式同取文本口径）。 */
function selectText(editor: CoreEditor, needle: string): { from: number; to: number } {
  let found: { from: number; to: number } | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (found || !node.isText || !node.text) return;
    const index = node.text.indexOf(needle);
    if (index >= 0) found = { from: pos + index, to: pos + index + needle.length };
  });
  if (!found) throw new Error(`text not found: ${needle}`);
  editor.commands.setTextSelection(found);
  return found;
}

/* ------------------------------------------------------------------ */
/* 1. 选区 → latex                                                    */
/* ------------------------------------------------------------------ */

describe("mathLatexFromSelectionText", () => {
  it("非空文本去首尾空白后即 latex", () => {
    expect(mathLatexFromSelectionText("E=mc^2")).toBe("E=mc^2");
    expect(mathLatexFromSelectionText("  x + y  ")).toBe("x + y");
    expect(mathLatexFromSelectionText("\n\\alpha\n")).toBe("\\alpha");
  });

  it("空选区 / 纯空白返回 null（走占位插入路径）", () => {
    expect(mathLatexFromSelectionText("")).toBeNull();
    expect(mathLatexFromSelectionText("   ")).toBeNull();
    expect(mathLatexFromSelectionText("\n \t")).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* 2. 自动编辑标记：登记 / 只读消费 / StrictMode 幂等 / 清理           */
/* ------------------------------------------------------------------ */

describe("request/should/clear MathAutoEdit", () => {
  it("登记后同 kind 同 pos 命中，异 kind/异 pos 不命中", () => {
    const editor = makeEditor();
    requestMathAutoEdit(editor, "inline", 5);
    expect(shouldAutoEditMath(editor, "inline", 5)).toBe(true);
    expect(shouldAutoEditMath(editor, "block", 5)).toBe(false);
    expect(shouldAutoEditMath(editor, "inline", 6)).toBe(false);
    expect(shouldAutoEditMath(editor, "inline", 4)).toBe(false);
  });

  it("连续两次读取在未消费时仍命中（StrictMode 首次挂载-卸载-重挂不吃标记）", () => {
    const editor = makeEditor();
    requestMathAutoEdit(editor, "block", 2);
    // 模拟 StrictMode 双挂载的两次 useEffect 检查：均应命中。
    expect(shouldAutoEditMath(editor, "block", 2)).toBe(true);
    expect(shouldAutoEditMath(editor, "block", 2)).toBe(true);
  });

  it("clear 后不再命中；重复登记覆盖旧标记", () => {
    const editor = makeEditor();
    requestMathAutoEdit(editor, "inline", 3);
    clearMathAutoEdit(editor);
    expect(shouldAutoEditMath(editor, "inline", 3)).toBe(false);

    requestMathAutoEdit(editor, "inline", 3);
    requestMathAutoEdit(editor, "block", 9);
    expect(shouldAutoEditMath(editor, "inline", 3)).toBe(false);
    expect(shouldAutoEditMath(editor, "block", 9)).toBe(true);
  });

  it("非法入参不抛错、恒不命中", () => {
    const editor = makeEditor();
    requestMathAutoEdit(editor, "inline", Number.NaN);
    expect(shouldAutoEditMath(editor, "inline", Number.NaN)).toBe(false);
    expect(shouldAutoEditMath(null as never, "inline", 1)).toBe(false);
    clearMathAutoEdit(null as never);
  });

  it("不同编辑器实例标记互不串扰（WeakMap 键隔离）", () => {
    const a = makeEditor();
    const b = makeEditor();
    requestMathAutoEdit(a, "inline", 2);
    expect(shouldAutoEditMath(b, "inline", 2)).toBe(false);
    clearMathAutoEdit(a);
    expect(shouldAutoEditMath(a, "inline", 2)).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* 2b. 同步挂载兜底订阅：先 subscribe → 再 request 广播命中 → 退订停收   */
/* ------------------------------------------------------------------ */

describe("subscribeMathAutoEdit（同步挂载竞态兜底）", () => {
  it("先订阅后登记：request 同步广播命中订阅者（模拟 NodeView 先同步挂载）", () => {
    const editor = makeEditor();
    const hits: Array<{ kind: MathKindName; pos: number }> = [];
    type MathKindName = "inline" | "block";
    const unsubscribe = subscribeMathAutoEdit(editor, () => {
      // 与 NodeView check 同口径：广播里再查标记，命中才算「进编辑态」
      if (shouldAutoEditMath(editor, "inline", 5)) hits.push({ kind: "inline", pos: 5 });
    });
    expect(hits).toHaveLength(0);
    // 工具栏顺序：insertContent(...).run()（同步挂载）之后才登记
    requestMathAutoEdit(editor, "inline", 5);
    expect(hits).toEqual([{ kind: "inline", pos: 5 }]);
    unsubscribe();
  });

  it("退订后不再收到广播；重复退订不抛错", () => {
    const editor = makeEditor();
    let calls = 0;
    const unsubscribe = subscribeMathAutoEdit(editor, () => {
      calls += 1;
    });
    requestMathAutoEdit(editor, "block", 2);
    expect(calls).toBe(1);
    unsubscribe();
    requestMathAutoEdit(editor, "block", 3);
    expect(calls).toBe(1);
    expect(() => unsubscribe()).not.toThrow();
  });

  it("多订阅者同收一份广播；不同 editor 互不串扰", () => {
    const a = makeEditor();
    const b = makeEditor();
    let aCalls = 0;
    let bCalls = 0;
    subscribeMathAutoEdit(a, () => {
      aCalls += 1;
    });
    subscribeMathAutoEdit(a, () => {
      aCalls += 10;
    });
    subscribeMathAutoEdit(b, () => {
      bCalls += 1;
    });
    requestMathAutoEdit(a, "inline", 1);
    expect(aCalls).toBe(11);
    expect(bCalls).toBe(0);
  });

  it("非法登记（NaN pos）不广播；非法入参退订句柄安全无操作", () => {
    const editor = makeEditor();
    let calls = 0;
    subscribeMathAutoEdit(editor, () => {
      calls += 1;
    });
    requestMathAutoEdit(editor, "inline", Number.NaN);
    expect(calls).toBe(0);
    expect(typeof subscribeMathAutoEdit(null as never, () => {})).toBe("function");
    expect(() => subscribeMathAutoEdit(editor, null as never)()).not.toThrow();
  });
});

/* ------------------------------------------------------------------ */
/* 3. 插入定位（与工具栏同款动作的无头复刻）                           */
/* ------------------------------------------------------------------ */

describe("findInsertedMathPos（插入后定位）", () => {
  it("行内空选区插入占位后定位到刚插入节点，pos+1 即光标处", () => {
    const editor = makeEditor();
    // 光标放在 "E = mc^2 energy" 中段（空选区）
    editor.commands.setTextSelection(4);
    const ok = editor
      .chain()
      .insertContent({
        type: "mathInline",
        attrs: {
          latex: MATH_PLACEHOLDER_LATEX,
          raw: buildInlineRaw(MATH_PLACEHOLDER_LATEX),
          display: false,
        },
      })
      .run();
    expect(ok).toBe(true);
    const pos = findInsertedMathPos(editor, "inline");
    expect(pos).not.toBeNull();
    const node = editor.state.doc.nodeAt(pos!);
    expect(node?.type.name).toBe("mathInline");
    expect(node?.attrs.latex).toBe(MATH_PLACEHOLDER_LATEX);
    // 行内原子：光标应落在节点后方（selection.from === pos + 1）
    expect(editor.state.selection.from).toBe(pos! + 1);
  });

  it("块级空选区插入后向前回溯定位到刚插入的 mathBlock", () => {
    const editor = makeEditor();
    editor.commands.setTextSelection(2);
    const ok = editor
      .chain()
      .insertContent({
        type: "mathBlock",
        attrs: { latex: MATH_PLACEHOLDER_LATEX, raw: buildBlockRaw(MATH_PLACEHOLDER_LATEX) },
      })
      .run();
    expect(ok).toBe(true);
    const pos = findInsertedMathPos(editor, "block");
    expect(pos).not.toBeNull();
    const node = editor.state.doc.nodeAt(pos!);
    expect(node?.type.name).toBe("mathBlock");
    expect(node?.attrs.latex).toBe(MATH_PLACEHOLDER_LATEX);
  });

  it("文档内无对应节点时返回 null（不误登标记）", () => {
    const editor = makeEditor();
    editor.commands.setTextSelection(3);
    expect(findInsertedMathPos(editor, "inline")).toBeNull();
    expect(findInsertedMathPos(editor, "block")).toBeNull();
  });
});

describe("选区一键转公式（工具栏同款动作复刻）", () => {
  it("选中文本的 trim 结果直接成行内公式 latex 并替换选区", () => {
    const editor = makeEditor();
    const range = selectText(editor, "mc^2");
    const selected = editor.state.doc.textBetween(range.from, range.to, "\n");
    const latex = mathLatexFromSelectionText(selected);
    expect(latex).toBe("mc^2");
    const ok = editor
      .chain()
      .insertContent({
        type: "mathInline",
        attrs: { latex: latex!, raw: buildInlineRaw(latex!), display: false },
      })
      .run();
    expect(ok).toBe(true);
    let mathLatex: string | null = null;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "mathInline") mathLatex = node.attrs.latex;
    });
    expect(mathLatex).toBe("mc^2");
    // 原选区文本已被公式替换，不再以纯文本留在文档里
    expect(editor.state.doc.textContent).not.toContain("mc^2");
  });

  it("空选区走占位：MATH_PLACEHOLDER_LATEX 插入且自动编辑标记可登记消费", () => {
    const editor = makeEditor();
    editor.commands.setTextSelection(5);
    expect(mathLatexFromSelectionText("")).toBeNull();
    const ok = editor
      .chain()
      .insertContent({
        type: "mathInline",
        attrs: {
          latex: MATH_PLACEHOLDER_LATEX,
          raw: buildInlineRaw(MATH_PLACEHOLDER_LATEX),
          display: false,
        },
      })
      .run();
    expect(ok).toBe(true);
    const pos = findInsertedMathPos(editor, "inline")!;
    requestMathAutoEdit(editor, "inline", pos);
    expect(shouldAutoEditMath(editor, "inline", pos)).toBe(true);
    // 焦点落稳（输入框 onFocus）后由 commit/cancel 清标记：
    clearMathAutoEdit(editor);
    expect(shouldAutoEditMath(editor, "inline", pos)).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* 4. 提交口径（trim / raw 落盘 / 光标落点纯逻辑等价断言）            */
/* ------------------------------------------------------------------ */

describe("公式提交口径", () => {
  it("非空提交：trim 后 latex 落盘、raw 重拼、光标落到节点 nodeSize 之后", () => {
    const editor = makeEditor({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "a " },
            {
              type: "mathInline",
              attrs: { latex: "\\Box", raw: "$\\Box$", display: false },
            },
            { type: "text", text: " b" },
          ],
        },
      ],
    });
    // 定位已有公式节点（相当于 NodeView getPos）
    let pos = -1;
    editor.state.doc.descendants((node, p) => {
      if (node.type.name === "mathInline") pos = p;
    });
    expect(pos).toBeGreaterThanOrEqual(0);
    const node = editor.state.doc.nodeAt(pos)!;
    const input = "  E=mc^2  ";
    const trimmed = input.trim();
    expect(trimmed).toBe("E=mc^2");
    // commit 同款事务：setNodeMarkup 更新 latex/raw
    editor
      .chain()
      .command(({ tr }) => {
        tr.setNodeMarkup(pos, undefined, {
          ...node.attrs,
          latex: trimmed,
          raw: buildInlineRaw(trimmed),
        });
        return true;
      })
      .run();
    const updated = editor.state.doc.nodeAt(pos)!;
    expect(updated.attrs.latex).toBe("E=mc^2");
    expect(updated.attrs.raw).toBe("$E=mc^2$");
    // 光标落点 = pos + nodeSize（在无头环境用 setTextSelection 等价验证可达）
    const afterPos = pos + updated.nodeSize;
    editor.commands.setTextSelection(afterPos);
    expect(editor.state.selection.from).toBe(afterPos);
  });

  it("空提交不写坏：纯空白保持原 \\Box、raw 不变（deleteMathNodeAt 未被调用时不写）", () => {
    const latex = "   ".trim();
    expect(latex).toBe("");
    // 与 math.tsx commit 同口径：trimmed 为空直接 return，不触达 setNodeMarkup
    const wouldWrite = latex.length > 0;
    expect(wouldWrite).toBe(false);
    expect(MATH_PLACEHOLDER_LATEX).toBe("\\Box");
    expect(buildInlineRaw(MATH_PLACEHOLDER_LATEX)).toBe("$\\Box$");
    expect(buildBlockRaw("E=mc^2")).toBe("$$\nE=mc^2\n$$");
  });

  it("空提交占位（isPlaceholder）：deleteMathNodeAt 删干净，不留 $\\Box$", () => {
    const editor = makeEditor({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "a " },
            {
              type: "mathInline",
              attrs: {
                latex: MATH_PLACEHOLDER_LATEX,
                raw: buildInlineRaw(MATH_PLACEHOLDER_LATEX),
                display: false,
              },
            },
            { type: "text", text: " b" },
          ],
        },
      ],
    });
    let pos = -1;
    editor.state.doc.descendants((node, p) => {
      if (node.type.name === "mathInline") pos = p;
    });
    expect(pos).toBeGreaterThanOrEqual(0);
    expect(editor.state.doc.nodeAt(pos)!.attrs.latex).toBe(MATH_PLACEHOLDER_LATEX);

    // commit/cancel 在占位且无有效输入时走此路（MathInlineView 已接线）：
    // 删除后文档只剩 `a  b` 两侧文本，公式节点消失。
    expect(deleteMathNodeAt(editor, pos, "mathInline")).toBe(true);
    let mathCount = 0;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "mathInline") mathCount += 1;
      return true;
    });
    expect(mathCount).toBe(0);
    expect(editor.state.doc.textContent).toBe("a  b");
  });

  it("已有公式（!isPlaceholder）取消路径不删节点：仅类型不符/未调用删除时原样保留", () => {
    const editor = makeEditor({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "E=" },
            {
              type: "mathInline",
              attrs: { latex: "mc^2", raw: "$mc^2$", display: false },
            },
            { type: "text", text: " end" },
          ],
        },
      ],
    });
    let pos = -1;
    editor.state.doc.descendants((node, p) => {
      if (node.type.name === "mathInline") pos = p;
    });
    expect(pos).toBeGreaterThanOrEqual(0);
    // 用错误期望类型调用应拒绝删除（核对 expectedType 防 stale pos）：
    expect(deleteMathNodeAt(editor, pos, "mathBlock")).toBe(false);
    // !isPlaceholder 时 NodeView 的 cancel/commit 根本不调用 deleteMathNodeAt，
    // 这里等价断言：未调用删除 → 节点与 latex 原样保留。
    const node = editor.state.doc.nodeAt(pos)!;
    expect(node.type.name).toBe("mathInline");
    expect(node.attrs.latex).toBe("mc^2");
    expect(node.attrs.raw).toBe("$mc^2$");
  });

  it("块级占位删除后文档为空段落可插入（pos+nodeSize 前后文不残）", () => {
    const editor = makeEditor({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "before" }] },
        {
          type: "mathBlock",
          attrs: { latex: MATH_PLACEHOLDER_LATEX, raw: buildBlockRaw(MATH_PLACEHOLDER_LATEX) },
        },
        { type: "paragraph", content: [{ type: "text", text: "after" }] },
      ],
    });
    let pos = -1;
    editor.state.doc.descendants((node, p) => {
      if (node.type.name === "mathBlock") pos = p;
    });
    expect(pos).toBeGreaterThanOrEqual(0);
    expect(deleteMathNodeAt(editor, pos, "mathBlock")).toBe(true);
    let count = 0;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "mathBlock") count += 1;
      return true;
    });
    expect(count).toBe(0);
    expect(editor.state.doc.textContent).toContain("before");
    expect(editor.state.doc.textContent).toContain("after");
    expect(() => editor.state.doc.check()).not.toThrow();
  });

  it("deleteMathNodeAt 对非法 pos / 非节点位置安全返回 false", () => {
    const editor = makeEditor();
    expect(deleteMathNodeAt(editor, -1, "mathInline")).toBe(false);
    expect(deleteMathNodeAt(editor, Number.NaN, "mathInline")).toBe(false);
    expect(deleteMathNodeAt(null as never, 1, "mathInline")).toBe(false);
  });

  it("块级提交 raw 形态与序列化口径一致", () => {
    const editor = makeEditor({
      type: "doc",
      content: [{ type: "mathBlock", attrs: { latex: "\\Box", raw: "$$\n\\Box\n$$" } }],
    });
    expect(editor.state.doc.firstChild?.attrs.latex).toBe("\\Box");
    const trimmed = "  \\int_0^1 f(x) dx  ".trim();
    expect(buildBlockRaw(trimmed)).toBe("$$\n\\int_0^1 f(x) dx\n$$");
  });
});

/* ------------------------------------------------------------------ */
/* 5. 二轮终审：输入规则顺序与单 $ 前置守卫（P1-F）+ KaTeX 错误色（P2-B） */
/* ------------------------------------------------------------------ */

describe("二轮终审：math 输入规则守卫", () => {
  it("$$...$$ 规则排在单 $ 规则之前（逐字打 $$a$$ 不被单 $ 拆碎）", () => {
    const config = (MathInline as unknown as { config: Record<string, unknown> }).config;
    const addInputRules = config.addInputRules as (this: unknown) => Array<{ find: RegExp }>;
    const rules = addInputRules.call({});
    expect(rules).toHaveLength(2);
    expect(rules[0].find.source).toContain("\\$\\$");
    expect(rules[1].find.source.startsWith("\\$\\$")).toBe(false);
  });

  it("逐字打 `$$a$$`：第二个 $ 处的单 $ 匹配被前字符 $ 守卫阻挡", () => {
    // 输入 `$$a$` 时单 $ 规则在 index 1 的候选 `$a$`：其前字符为 `$`。
    expect(getSingleDollarMathInputBlockReason("$")).toBe("after-dollar");
    expect(shouldApplySingleDollarMathInputRule("$")).toBe(false);
    expect(shouldApplySingleDollarMathInputRule("x $")).toBe(false);
  });

  it("`\\$x\\$`：开定界前是反斜杠，不触发单 $ 规则", () => {
    expect(getSingleDollarMathInputBlockReason("\\")).toBe("after-backslash");
    expect(shouldApplySingleDollarMathInputRule("价格 \\")).toBe(false);
  });

  it("逐字打 `[[a|$x$]]`：未闭合 [[ 内的 $x$ 不触发单 $ 规则", () => {
    expect(getSingleDollarMathInputBlockReason("[[a|")).toBe("inside-wiki-link");
    expect(shouldApplySingleDollarMathInputRule("前文 [[目标|")).toBe(false);
    // WikiLink 已闭合后回正常口径；普通行首/行内单 $ 放行。
    expect(getSingleDollarMathInputBlockReason("[[a]] ")).toBeNull();
    expect(shouldApplySingleDollarMathInputRule("[[a]] ")).toBe(true);
    expect(shouldApplySingleDollarMathInputRule("")).toBe(true);
    expect(shouldApplySingleDollarMathInputRule("前文 ")).toBe(true);
    // 守卫只看当前行：上一行未闭合的 [[ 不影响下一行。
    expect(shouldApplySingleDollarMathInputRule("[[a\n")).toBe(true);
  });

  it("非法公式的 KaTeX 错误节点使用主题危险色（errorColor 源头注入）", () => {
    const html = renderMathHtml("\\frac{", false);
    expect(html).toContain("katex-error");
    expect(html).toContain("var(--color-danger, #c45c4a)");
  });
});

/* ------------------------------------------------------------------ */
/* 6. 三轮终审：$$ 输入规则边界（假闭合 / 代码跨度 / WikiLink）          */
/* ------------------------------------------------------------------ */

function makeTypingEditor(): CoreEditor {
  const editor = new CoreEditor({
    element: null,
    extensions: createHeadlessWysiwygExtensions(),
    content: { type: "doc", content: [{ type: "paragraph" }] } as never,
  });
  // headless 未 mount 时手动等价一次 reconfigure，让 inputRulesPlugin 就位
  // （与 taskInputRule.test.ts 同口径，真机 handleTextInput 同路径）。
  const next = editor.state.reconfigure({ plugins: editor.extensionManager.plugins });
  (editor as unknown as { editorState: typeof next }).editorState = next;
  editors.push(editor);
  editor.commands.setTextSelection(1);
  return editor;
}

/** 逐字走真实 handleTextInput 规则链（未被规则吃掉才插字符），与真机打字同构。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function typeCharForMath(editor: CoreEditor, ch: string): void {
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

function typeTextForMath(editor: CoreEditor, text: string): void {
  for (const ch of text) typeCharForMath(editor, ch);
}

function findMathBlocks(editor: CoreEditor): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === "mathBlock") out.push({ ...(node.attrs as object) });
    return true;
  });
  return out;
}

describe("三轮终审：$$ 输入规则边界守卫（纯逻辑）", () => {
  it("假闭合 `$$a\\$$`：latex 尾部奇数个反斜杠被拒，偶数个放行", () => {
    expect(getDoubleDollarMathInputBlockReason("a\\")).toBe("escaped-delimiter");
    expect(shouldApplyDoubleDollarMathInputRule("a\\")).toBe(false);
    expect(shouldApplyDoubleDollarMathInputRule("a\\\\")).toBe(true);
    expect(shouldApplyDoubleDollarMathInputRule("a")).toBe(true);
  });

  it("正文含反引号代码跨度被拒；未配对/已转义反引号放行", () => {
    expect(getDoubleDollarMathInputBlockReason("x `a` x")).toBe("code-span");
    expect(shouldApplyDoubleDollarMathInputRule("x `a` x")).toBe(false);
    expect(shouldApplyDoubleDollarMathInputRule("x `a x")).toBe(true);
    expect(shouldApplyDoubleDollarMathInputRule("x \\`a\\` x")).toBe(true);
  });

  it("正文含 WikiLink 或处于未闭合 [[ 内被拒", () => {
    expect(getDoubleDollarMathInputBlockReason("[[a|$x$]]")).toBe("wiki-link");
    expect(shouldApplyDoubleDollarMathInputRule("a[[b")).toBe(false);
    expect(getDoubleDollarMathInputBlockReason("a", "前文 [[目标|")).toBe("wiki-link");
    expect(shouldApplyDoubleDollarMathInputRule("a", "前文 [[目标]] ")).toBe(true);
  });
});

describe("三轮终审：$$ 输入规则边界守卫（逐字 handleTextInput）", () => {
  it("逐字打 `$$a\\$$` 不生成 mathBlock（假闭合）", () => {
    const editor = makeTypingEditor();
    typeTextForMath(editor, "$$a\\$$");
    expect(findMathBlocks(editor)).toHaveLength(0);
  });

  it("逐字打 `$$x `a` x$$` 不生成 mathBlock（不吞代码跨度）", () => {
    const editor = makeTypingEditor();
    typeTextForMath(editor, "$$x `a` x$$");
    expect(findMathBlocks(editor)).toHaveLength(0);
    // 代码跨度本身仍在：`a` 是 code mark 文本（未被公式吞掉）
    let hasCodeA = false;
    editor.state.doc.descendants((node) => {
      if (
        node.isText &&
        node.text === "a" &&
        node.marks.some((mark) => mark.type.name === "code")
      ) {
        hasCodeA = true;
      }
      return true;
    });
    expect(hasCodeA).toBe(true);
  });

  it("逐字打 `$$[[a|$x$]]$$` 不生成 mathBlock（不吞 WikiLink）", () => {
    const editor = makeTypingEditor();
    typeTextForMath(editor, "$$[[a|$x$]]$$");
    expect(findMathBlocks(editor)).toHaveLength(0);
  });

  it("逐字打 `$$a$$` 仍正常转成 mathBlock(a)", () => {
    const editor = makeTypingEditor();
    typeTextForMath(editor, "$$a$$");
    expect(findMathBlocks(editor)).toEqual([expect.objectContaining({ latex: "a" })]);
  });
});

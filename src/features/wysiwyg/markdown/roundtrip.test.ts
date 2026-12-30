/**
 * 无损往返高强度单测（P0 门槛）。
 *
 * 覆盖 opus_wysiwyg_plan.md §9.1 第 1–3 条与 §3 全部语法：
 * 1. serialize(parse(md)) === md（未编辑逐字节恒等）
 * 2. 局部编辑零扩散（只改第 k 块，其余逐字节不变）
 * 3. taskItem 精准改写（marker/缩进/勾选原大小写保留；围栏/HTML 不误判）
 * 4. 特殊节点 attrs 契约（wikiLink / math / image / callout / sourceBlock）
 *
 * 盲审修复回归（Fix-Engine）：
 * - P0-2 空/纯空白文档 doc 结构合法（真实 Editor doc.check()）且未编辑逐字节直出；
 * - P2 表格单元格 paragraph 包裹合法、空单元格/对齐/转义竖线 doc.check() 通过；
 * - P1-5 html_block（注释/DOCTYPE/处理指令/CDATA）在多块段里零丢行；
 * - P1-2/P1-3 hashNode 剥离 schema 吞掉的 attr（编辑首段时后文波浪围栏/星号分隔线/1) 列表原样直出）；
 * - P1-4 混合 LF/CRLF 逐块保真（未改块按各自原行尾，不全文统一改写）。
 * doc.check() 必须建真实 Editor（headless），绝不能只检 JSON 字符串。
 */
import { describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";

import { parseMarkdown, parseMarkdownToDoc } from "./parse";
import { serializeMarkdown, serializeNodeToMarkdown, serializeWithPrev } from "./serialize";
import { hashNode, markdownOffsetToBlock, blockToMarkdownOffset } from "./blockMeta";
import { createHeadlessWysiwygExtensions } from "../extensions";

/** 把 parse 结果装进真实 Editor 并跑 doc.check()（结构合法性的唯一可信判据）。 */
function expectDocChecks(md: string): Editor {
  const parsed = parseMarkdown(md);
  const ed = new Editor({
    extensions: createHeadlessWysiwygExtensions(),
    content: parsed.doc as never,
  });
  expect(() => ed.state.doc.check()).not.toThrow();
  return ed;
}

/** 只取顶层节点类型序列，方便断言结构。 */
function topTypes(md: string): string[] {
  return parseMarkdown(md).doc.content.map((n) => n.type);
}

/** 深拷贝 doc（模拟编辑器里改 attrs/content 后的新文档）。 */
function cloneDoc(md: string) {
  const parsed = parseMarkdown(md);
  return { doc: JSON.parse(JSON.stringify(parsed.doc)) as typeof parsed.doc, parsed };
}

/* ------------------------------------------------------------------ */
/* 1. 未编辑恒等（逐字节 ===）                                          */
/* ------------------------------------------------------------------ */

const IDENTITY_CASES: Array<[string, string]> = [
  ["空文档", ""],
  ["仅换行", "\n"],
  ["单行无尾换行", "只有一行没有尾换行"],
  ["单行有尾换行", "只有一行有尾换行\n"],
  ["多空行混合", "\n\n开头空行\n\n\n\n中间多空行\n\n\n结尾\n\n"],
  ["CRLF 文档", "第一行\r\n第二行\r\n\r\n第二段。\r\n"],
  ["CRLF 无尾换行", "没有尾换行的 CRLF\r\n第二行"],
  ["setext 一级标题", "标题\n====\n\n正文。\n"],
  ["setext 二级标题", "小标题\n---\n\n正文。\n"],
  ["ATX 标题+尾随空格", "# 标题   \n\n正文。\n"],
  ["星号列表", "* 星一\n* 星二\n* 星三\n"],
  ["加号列表", "+ 加一\n+ 加二\n"],
  ["有序 1) 列表", "1) 第一\n2) 第二\n3) 第三\n"],
  ["有序起始非 1", "3. 第三\n4. 第四\n"],
  ["嵌套列表", "- 顶层\n  - 嵌套一\n  - 嵌套二\n    - 更深\n- 回顶层\n"],
  ["松散列表", "- 第一项\n\n- 第二项\n\n- 第三项\n"],
  ["双链纯标题", "去 [[笔记标题]] 看看。\n"],
  ["双链别名", "去 [[note:abc123|显示名]] 看看。\n"],
  ["双链混排", "前 [[目标]] 中 [[note:id9|别名]] 后 $x^2$ 完05\n"],
  ["行内公式", "行内 $x^2 + y^2$ 公式结束。\n"],
  ["块级公式多行", "$$\nE = mc^2\n$$\n"],
  ["块级公式单行", "$$x^2$$\n"],
  ["转义美元符", "价格是 \\$5，公式 $x$ 正常。\n"],
  ["货币金额", "一共 $5 和 $10，不应成公式。\n"],
  [
    "GFM 表格含对齐与转义竖线",
    "| 列A | 列B | 列C |\n| :--- | :---: | ---: |\n| a\\|b | c | d |\n|  | 空 | e |\n",
  ],
  ["GFM 表格无首尾竖线", "A | B\n--- | ---:\n1 | 2\n"],
  ["Callout NOTE", "> [!NOTE]\n> 这是提示内容。\n> 第二行。\n"],
  ["Callout TIP", "> [!TIP]\n> 小贴士。\n"],
  ["Callout IMPORTANT 带标题", "> [!IMPORTANT] 重要标题\n> 内容。\n"],
  ["Callout WARNING 小写", "> [!warning]\n> 小写警告。\n"],
  ["Callout CAUTION", "> [!CAUTION]\n> 注意。\n"],
  ["普通引用多段", "> 第一段\n>\n> 第二段\n"],
  ["嵌套引用", "> 外层\n>\n> > 内层\n"],
  ["内置图片", "![Alt 文字](images/note1/a.webp)\n"],
  ["内置图片带标题", '![图](images/note1/b.png "大图标题")\n'],
  ["外部相对路径图片", "![外图](../assets/pic.jpg)\n"],
  ["段中图片混排", "前文 ![图](images/n/x.png) 后文 [[双链]] 与 $a+b$。\n"],
  ["HTML 块", "<div>\n<p>HTML 内容</p>\n</div>\n\n普通段落。\n"],
  ["行内 HTML", "段落里的 <b>加粗</b> 与 <u>下划线</u> 文本。\n"],
  ["YAML frontmatter", "---\ntitle: 测试\ntags:\n  - a\n  - b\n---\n\n正文开始。\n"],
  ["脚注引用与定义", "正文带脚注[^1]引用。\n\n[^1]: 这是脚注定义。\n"],
  ["引用式链接定义", '正文 [链接][ref] 引用。\n\n[ref]: https://example.com "标题"\n'],
  ["围栏代码块反引号", "```ts\nconst x = 1;\n// 注释\n```\n"],
  ["围栏代码块波浪线含空行", "~~~\n第一行\n\n第三行（空行不切块）\n~~~\n"],
  ["围栏内伪待办", "```\n- [ ] 这不是任务\n- [x] 这也不是\n```\n"],
  ["缩进代码块", "普通段落。\n\n    这是缩进代码块\n    第二行\n"],
  ["任务列表混合标记", "- [ ] 待办一\n- [x] 待办二\n* [X] 待办三星号大写\n"],
  ["有序任务列表", "1. [ ] 有序待办\n2. [x] 有序已办\n"],
  ["硬换行两空格", "第一行  \n第二行继续\n"],
  ["各级标题", "# 一级\n\n## 二级\n\n### 三级\n\n#### 四级\n\n##### 五级\n\n###### 六级\n"],
  ["水平线变体", "上文。\n\n---\n\n中段。\n\n***\n\n下文。\n\n___\n"],
  ["中英混排加粗斜体", "这是 **粗体** 和 *斜体* 与 ~~删除线~~ 以及 `代码 $x$`。\n"],
  ["链接带标题", '见 [官网](https://example.com "主页") 页面。\n'],
  ["自动链接与行内代码公式混排", "标题里的 $x$ 公式与 `code $not$` 代码。\n\n普通段落。\n"],
  [
    "长文档混合",
    "# 标题\n\n引言 [[note:a1|链接]] 与 $E=mc^2$。\n\n- [ ] 任务\n- [x] 完成\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n> [!TIP]\n> 提示。\n\n![图](images/n1/p.webp)\n\n```py\nprint(1)\n```\n\n结尾段落。\n",
  ],
];

describe("未编辑恒等：serialize(parse(md)) === md", () => {
  for (const [name, md] of IDENTITY_CASES) {
    it(name, () => {
      const parsed = parseMarkdown(md);
      const out = serializeMarkdown(parsed.doc);
      expect(out).toBe(md);
    });
  }
});

/* ------------------------------------------------------------------ */
/* 2. 局部编辑零扩散                                                   */
/* ------------------------------------------------------------------ */

describe("局部编辑零扩散", () => {
  it("只给第 2 块加粗一个词，其余块逐字节不变", () => {
    const md = "# 标题\n\n第一段保持不变。\n\n第二段这里有个词要改。\n\n尾段也不动。\n";
    const { doc, parsed } = cloneDoc(md);
    // 在第 3 个顶层块（index 2）里给“词”加 bold：找到对应 text 节点后拆分加 marks
    const para = doc.content[2];
    const texts = para.content ?? [];
    const targetIdx = texts.findIndex((n) => n.type === "text" && n.text?.includes("词"));
    expect(targetIdx).toBeGreaterThanOrEqual(0);
    const t = texts[targetIdx];
    const pos = (t.text ?? "").indexOf("词");
    const head = (t.text ?? "").slice(0, pos);
    const tail = (t.text ?? "").slice(pos + 1);
    const boldNode = { type: "text", text: "词", marks: [{ type: "bold" }] };
    const replacement = [
      ...(head ? [{ type: "text", text: head }] : []),
      boldNode,
      ...(tail ? [{ type: "text", text: tail }] : []),
    ];
    para.content = [...texts.slice(0, targetIdx), ...replacement, ...texts.slice(targetIdx + 1)];

    const out = serializeMarkdown(doc, { prevBlocks: parsed.blocks });
    // 其它块逐字节不变：按 \n\n 切分后第 1、2、4 块与原文一致
    const origParts = md.split("\n\n");
    const outParts = out.split("\n\n");
    expect(outParts.length).toBe(origParts.length);
    expect(outParts[0]).toBe(origParts[0]);
    expect(outParts[1]).toBe(origParts[1]);
    expect(outParts[3]).toBe(origParts[3]);
    expect(outParts[2]).toContain("**词**");
  });

  it("只勾选任务列表里的一项，其余任务项与其它块不变", () => {
    const md = "说明段落。\n\n- [ ] 第一项\n- [ ] 第二项\n- [ ] 第三项\n\n尾段。\n";
    const { doc, parsed } = cloneDoc(md);
    const taskList = doc.content.find((n) => n.type === "taskList")!;
    expect(taskList).toBeDefined();
    const second = (taskList.content ?? [])[1];
    expect(second.type).toBe("taskItem");
    second.attrs = { ...(second.attrs as object), checked: true, checkedChar: "x" };
    const out = serializeMarkdown(doc, { prevBlocks: parsed.blocks });
    expect(out).toContain("- [x] 第二项");
    expect(out).toContain("- [ ] 第一项");
    expect(out).toContain("- [ ] 第三项");
    expect(out.startsWith("说明段落。")).toBe(true);
    expect(out.endsWith("尾段。\n")).toBe(true);
    // 非目标任务项 marker 与勾选字符字节级不变（原文就是 - [ ]）
    expect(out).toContain("- [ ] 第一项\n- [x] 第二项\n- [ ] 第三项");
  });

  it("增量序列化：未改块输出等于 BlockMeta.raw", () => {
    const md = "# 标题\n\n正文一段。\n\n第二段 *斜体* 混排。\n";
    const parsed = parseMarkdown(md);
    const out = serializeMarkdown(parsed.doc, { prevBlocks: parsed.blocks });
    const blocks = parsed.blocks;
    for (const b of blocks) {
      expect(out).toContain(b.raw);
    }
    expect(out).toBe(md);
  });
});

/* ------------------------------------------------------------------ */
/* 3. taskItem 精准改写                                                */
/* ------------------------------------------------------------------ */

describe("taskItem 精准改写", () => {
  it("* [X] 保留星号标记与大写勾选字符（未改直出）", () => {
    const md = "* [X] 星号大写完成\n";
    const parsed = parseMarkdown(md);
    const list = parsed.doc.content[0];
    expect(list.type).toBe("taskList");
    const item = (list.content ?? [])[0];
    expect(item.type).toBe("taskItem");
    const attrs = item.attrs as unknown as {
      checked: boolean;
      marker: string;
      checkedChar: string;
    };
    expect(attrs.checked).toBe(true);
    expect(attrs.marker).toBe("*");
    expect(attrs.checkedChar).toBe("X");
    expect(serializeMarkdown(parsed.doc)).toBe(md);
  });

  it("有序任务保留编号 marker", () => {
    const md = "1. [ ] 有序待办\n2. [x] 有序已办\n";
    const parsed = parseMarkdown(md);
    const list = parsed.doc.content[0];
    expect(list.type).toBe("taskList");
    const items = list.content ?? [];
    expect((items[0].attrs as { marker: string }).marker).toBe("1.");
    expect((items[1].attrs as { marker: string }).marker).toBe("2.");
    expect(serializeMarkdown(parsed.doc)).toBe(md);
  });

  it("围栏内的 [ ] 绝不误判为 taskItem", () => {
    const md = "```\n- [ ] 伪待办\n```\n\n- [ ] 真待办\n";
    const types = topTypes(md);
    expect(types).toEqual(["codeBlock", "taskList"]);
    expect(serializeMarkdown(parseMarkdown(md).doc)).toBe(md);
  });

  it("HTML 块内的 checkbox 文本不误判", () => {
    const md = '<div><input type="checkbox"> 不是真任务</div>\n\n段落。\n';
    const parsed = parseMarkdown(md);
    expect(parsed.doc.content[0].type).toBe("sourceBlock");
    expect(serializeMarkdown(parsed.doc)).toBe(md);
  });

  it("纯列表（无任务项）不误判为 taskList", () => {
    const md = "- 普通项一\n- 普通项二\n";
    const parsed = parseMarkdown(md);
    expect(parsed.doc.content[0].type).toBe("bulletList");
    expect(serializeMarkdown(parsed.doc)).toBe(md);
  });

  it("嵌套任务：顶层 taskList 内含嵌套普通列表（未改恒等）", () => {
    const md = "- [ ] 顶层任务\n  - 子项说明\n- [x] 第二项顶层\n";
    const parsed = parseMarkdown(md);
    expect(serializeMarkdown(parsed.doc)).toBe(md);
  });
});

/* ------------------------------------------------------------------ */
/* 4. 特殊节点契约                                                     */
/* ------------------------------------------------------------------ */

describe("特殊节点 attrs 契约", () => {
  it("wikiLink 保留 target/label/raw", () => {
    const md = "看 [[笔记标题]] 与 [[note:abc123|别名]] 两个链接。\n";
    const parsed = parseMarkdown(md);
    const para = parsed.doc.content[0];
    const links = (para.content ?? []).filter((n) => n.type === "wikiLink");
    expect(links.length).toBe(2);
    expect(links[0].attrs).toMatchObject({
      target: "笔记标题",
      label: "笔记标题",
      raw: "[[笔记标题]]",
    });
    expect(links[1].attrs).toMatchObject({
      target: "note:abc123",
      label: "别名",
      raw: "[[note:abc123|别名]]",
    });
  });

  it("mathInline 保留 latex/raw，货币不误判公式", () => {
    const md = "公式 $x^2$ 与价格 $5 和 $10 元。\n";
    const parsed = parseMarkdown(md);
    const para = parsed.doc.content[0];
    const maths = (para.content ?? []).filter((n) => n.type === "mathInline");
    expect(maths.length).toBe(1);
    expect(maths[0].attrs).toMatchObject({ latex: "x^2", raw: "$x^2$" });
    expect(serializeMarkdown(parsed.doc)).toBe(md);
  });

  it("mathBlock 多行 $$ 独占块", () => {
    const md = "$$\nE = mc^2\n$$\n";
    const parsed = parseMarkdown(md);
    expect(parsed.doc.content[0].type).toBe("mathBlock");
    expect(parsed.doc.content[0].attrs).toMatchObject({
      latex: "\nE = mc^2\n",
      raw: "$$\nE = mc^2\n$$",
    });
  });

  it("image 保留 src/alt/title/raw 且相对路径不改写", () => {
    const md = '![Alt 文字](images/note1/a.webp "标题")\n';
    const parsed = parseMarkdown(md);
    const para = parsed.doc.content[0];
    const img = (para.content ?? []).find((n) => n.type === "image");
    expect(img?.attrs).toMatchObject({
      src: "images/note1/a.webp",
      alt: "Alt 文字",
      title: "标题",
    });
    expect(serializeMarkdown(parsed.doc)).toBe(md);
  });

  it("callout 保留 calloutType/title/rawHeader/raw", () => {
    const md = "> [!WARNING] 自定义标题\n> 警告内容。\n";
    const parsed = parseMarkdown(md);
    const node = parsed.doc.content[0];
    expect(node.type).toBe("callout");
    expect(node.attrs).toMatchObject({
      calloutType: "warning",
      title: "自定义标题",
      rawHeader: "[!WARNING]",
    });
    expect((node.attrs as { raw: string }).raw).toBe("> [!WARNING] 自定义标题\n> 警告内容。");
    expect(serializeMarkdown(parsed.doc)).toBe(md);
  });

  it("五类 Callout 均可往返", () => {
    for (const t of ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"]) {
      const md = `> [!${t}]\n> 内容。\n`;
      const parsed = parseMarkdown(md);
      expect(parsed.doc.content[0].type).toBe("callout");
      expect(serializeMarkdown(parsed.doc)).toBe(md);
    }
  });

  it("sourceBlock 承接 frontmatter / HTML / 引用定义 / 脚注", () => {
    const cases: Array<[string, string]> = [
      ["frontmatter", "---\ntitle: x\n---\n\n正文。\n"],
      ["html", "<div>\n内容\n</div>\n\n段落。\n"],
      ["refdef", "正文 [x][r]。\n\n[r]: https://e.com\n"],
      ["footdef", "正文[^1]。\n\n[^1]: 定义。\n"],
    ];
    for (const [name, md] of cases) {
      const parsed = parseMarkdown(md);
      expect(
        parsed.blocks.some((b) => b.type === "sourceBlock"),
        name,
      ).toBe(true);
      expect(serializeMarkdown(parsed.doc), name).toBe(md);
    }
  });

  it("GFM 表格解析出对齐 align", () => {
    const md = "| A | B | C |\n| :--- | :---: | ---: |\n| 1 | 2 | 3 |\n";
    const parsed = parseMarkdown(md);
    const table = parsed.doc.content[0];
    expect(table.type).toBe("table");
    const headerCells = (table.content?.[0].content ?? []) as unknown as Array<{
      attrs: { align: string | null };
    }>;
    expect(headerCells.map((c) => c.attrs.align)).toEqual(["left", "center", "right"]);
  });

  it("setext 标题解析为 heading level", () => {
    const md = "标题\n====\n\n小节\n---\n";
    const parsed = parseMarkdown(md);
    const headings = parsed.doc.content.filter((n) => n.type === "heading");
    expect((headings[0].attrs as { level: number }).level).toBe(1);
    expect((headings[1].attrs as { level: number }).level).toBe(2);
  });
});

/* ------------------------------------------------------------------ */
/* 5. 偏移映射（blockMeta）                                            */
/* ------------------------------------------------------------------ */

describe("Markdown 偏移 ↔ 块映射", () => {
  it("正文中的偏移能定位到正确块", () => {
    const md = "# 标题\n\n第一段正文。\n\n第二段正文。\n";
    const parsed = parseMarkdown(md);
    const offset = parsed.normalized.indexOf("第二段");
    const pos = markdownOffsetToBlock(offset, parsed.blocks, parsed.normalized.length);
    expect(pos.blockIndex).toBe(2);
    expect(
      blockToMarkdownOffset(
        pos.blockIndex,
        pos.offsetInBlock,
        parsed.blocks,
        parsed.normalized.length,
      ),
    ).toBe(offset);
  });

  it("块间空行偏移归到下一块块首", () => {
    const md = "第一段。\n\n\n第二段。\n";
    const parsed = parseMarkdown(md);
    // normalized: 第一段。(0-3) \n(4) \n(5) \n(6) 第二段。(7..)
    // offset 5 在空行区，应归第二块块首（点击空行不落进无节点区）
    const pos = markdownOffsetToBlock(5, parsed.blocks, parsed.normalized.length);
    expect(pos.blockIndex).toBe(1);
    expect(pos.offsetInBlock).toBe(0);
  });

  it("每块 hash 与节点结构对应（改节点必变 hash）", () => {
    const md = "一段。\n\n二段。\n";
    const parsed = parseMarkdown(md);
    const node = parsed.doc.content[1];
    expect(hashNode(node)).toBe(parsed.blocks[1].hash);
    const cloned = JSON.parse(JSON.stringify(node)) as typeof node;
    cloned.content![0].text = "改了。";
    expect(hashNode(cloned)).not.toBe(parsed.blocks[1].hash);
  });
});

/* ------------------------------------------------------------------ */
/* 6. 边界健壮性                                                       */
/* ------------------------------------------------------------------ */

describe("边界健壮性", () => {
  it("空列表项不崩溃且恒等", () => {
    const md = "- \n- 有内容\n";
    expect(serializeMarkdown(parseMarkdown(md).doc)).toBe(md);
  });

  it("只有空白的文档", () => {
    const md = "   \n\n  \n";
    expect(serializeMarkdown(parseMarkdown(md).doc)).toBe(md);
  });

  it("无尾换行文档只勾选任务后仍无尾换行", () => {
    const md = "- [ ] 任务无尾换行";
    const { doc } = cloneDoc(md);
    const list = doc.content[0];
    const item = (list.content ?? [])[0];
    item.attrs = { ...(item.attrs as object), checked: true, checkedChar: "x" };
    const out = serializeMarkdown(doc);
    expect(out.endsWith("\n")).toBe(false);
    expect(out).toContain("[x]");
  });

  it("块类型全部在白名单内", () => {
    const md =
      "# H\n\npara **b**\n\n- [ ] t\n\n- li\n\n1. ol\n\n> q\n\n```\ncode\n```\n\n---\n\n| a |\n|---|\n| 1 |\n\n$$\nx\n$$\n\n> [!NOTE]\n> c\n\n![i](images/n/x.png)\n\n<div>html</div>\n\n[[wiki]] $y$\n";
    const types = topTypes(md);
    const allowed = new Set([
      "paragraph",
      "heading",
      "blockquote",
      "codeBlock",
      "horizontalRule",
      "bulletList",
      "orderedList",
      "listItem",
      "taskList",
      "taskItem",
      "table",
      "tableRow",
      "tableHeader",
      "tableCell",
      "image",
      "wikiLink",
      "mathInline",
      "mathBlock",
      "callout",
      "sourceBlock",
      "hardBreak",
    ]);
    for (const t of types) expect(allowed.has(t)).toBe(true);
    expect(serializeMarkdown(parseMarkdown(md).doc)).toBe(md);
  });
});

/* ------------------------------------------------------------------ */
/* 7. 盲审修复回归：空 doc / 表格 block+ / html_block 零丢行（P0-2、P2、P1-5） */
/* ------------------------------------------------------------------ */

describe("盲审回归：空文档与表格的 doc.check()（真实 Editor）", () => {
  it('空文档 "" doc 合法且未编辑逐字节直出', () => {
    const ed = expectDocChecks("");
    expect(ed.getJSON().content?.length).toBe(1);
    expect(serializeMarkdown(parseMarkdown("").doc)).toBe("");
    ed.destroy();
  });

  it('"\\n" 与 "\\n\\n\\n" 纯换行文档 doc 合法且恒等', () => {
    for (const md of ["\n", "\n\n\n"]) {
      const ed = expectDocChecks(md);
      expect(serializeMarkdown(parseMarkdown(md).doc)).toBe(md);
      ed.destroy();
    }
  });

  it("纯空格空白文档 doc 合法且恒等", () => {
    const md = "   \n\n  \n";
    const ed = expectDocChecks(md);
    expect(serializeMarkdown(parseMarkdown(md).doc)).toBe(md);
    ed.destroy();
  });

  it("空白文档键入真实文字后正常序列化（blankSource 不再直出）", () => {
    const parsed = parseMarkdown("");
    const children = parsed.doc.content ?? [];
    // 模拟用户在空 paragraph 里键入：把 doc 的 paragraph 填上文本后序列化
    const withText = {
      ...parsed.doc,
      content: [{ type: "paragraph", content: [{ type: "text", text: "你好" }] }],
    };
    expect(serializeMarkdown(withText)).toBe("你好");
    expect(children.length).toBe(1);
  });

  it("表格单元格 block+ 合法（空单元格/对齐/转义竖线）且恒等", () => {
    const md = "| A | B | C |\n| :--- | :---: | ---: |\n| a\\|b | c | d |\n|  | 空 | e |\n";
    const ed = expectDocChecks(md);
    const table = parseMarkdown(md).doc.content[0];
    // 每个单元格只有一个 paragraph 子块
    for (const row of table.content ?? []) {
      for (const cell of row.content ?? []) {
        expect(cell.type === "tableHeader" || cell.type === "tableCell").toBe(true);
        expect(cell.content?.length).toBe(1);
        expect(cell.content?.[0].type).toBe("paragraph");
      }
    }
    expect(serializeMarkdown(parseMarkdown(md).doc)).toBe(md);
    ed.destroy();
  });

  it("tbl 单元格改写时 serialize 正确拆出 paragraph 内文本", () => {
    const md = "| A | B |\n|---|---|\n| 1 | 2 |\n";
    const parsed = parseMarkdown(md);
    const doc = JSON.parse(JSON.stringify(parsed.doc));
    const table = doc.content[0];
    // 改第二个数据行第一格文本
    const cell = table.content[1].content[0];
    cell.content[0].content = [{ type: "text", text: "改了" }];
    const out = serializeMarkdown(doc, { prevBlocks: parsed.blocks });
    expect(out).toContain("| 改了 | 2 |");
    expect(out).toContain("| A | B |");
  });

  it("全部 IDENTITY_CASES 的 doc 都通过真实 doc.check()", () => {
    for (const [name, md] of IDENTITY_CASES) {
      const ed = expectDocChecks(md);
      ed.destroy();
      void name;
    }
  });
});

describe("盲审回归：html_block 零丢行（P1-5）", () => {
  it("text\\n<!-- c -->\\nmore 往返恒等不丢行", () => {
    const md = "text\n<!-- c -->\nmore\n";
    const parsed = parseMarkdown(md);
    expect(serializeMarkdown(parsed.doc)).toBe(md);
    const raws = parsed.blocks.map((b) => b.raw).join("\n");
    expect(raws).toContain("<!-- c -->");
  });

  it("DOCTYPE / 处理指令 / CDATA 各自成块且恒等", () => {
    const cases = [
      "<!DOCTYPE html>\n\n正文。\n",
      '<?xml version="1.0"?>\n\n正文。\n',
      "<![CDATA[xxx]]>\n\n正文。\n",
      "<!-- 注释行 -->\n\n正文。\n",
    ];
    for (const md of cases) {
      const ed = expectDocChecks(md);
      expect(serializeMarkdown(parseMarkdown(md).doc)).toBe(md);
      ed.destroy();
    }
  });

  it("多块段里的 html_block 不被吞（段+注释+段）", () => {
    const md = "前段。\n\n<!-- 中间注释 -->\n\n后段。\n";
    expect(serializeMarkdown(parseMarkdown(md).doc)).toBe(md);
  });
});

/* ------------------------------------------------------------------ */
/* 8. 盲审回归：hashNode 剥离 schema 吞掉的 attr（P1-2/P1-3 哈希侧）          */
/* ------------------------------------------------------------------ */

describe("盲审回归：schema 吞掉的 attr 不进哈希", () => {
  it("编辑首段时后文 ~~~ 围栏 / *** 分隔线 / 1) 有序列表逐字节直出", () => {
    const md = [
      "首段要改。",
      "",
      "~~~py",
      "x = 1",
      "~~~",
      "",
      "***",
      "",
      "1) 第一",
      "2) 第二",
      "",
      "| A | B |",
      "|---|---|",
      "| 1 | 2 |",
      "",
    ].join("\n");
    const parsed = parseMarkdown(md);
    const doc = JSON.parse(JSON.stringify(parsed.doc));
    // 改首段一个字（只动首段，模拟编辑器里改第一个字后的 JSON）
    const first = doc.content[0];
    first.content[0].text = "首段改好了。";
    const out = serializeMarkdown(doc, { prevBlocks: parsed.blocks });
    expect(out).toContain("~~~py\nx = 1\n~~~");
    expect(out).toContain("***");
    expect(out).toContain("1) 第一\n2) 第二");
    expect(out).toContain("| A | B |\n|---|---|");
    expect(out).toContain("首段改好了。");
  });

  it("parse 侧与 editor 侧 JSON 哈希一致（schema 吞 attr 后仍同哈希）", () => {
    const cases = [
      "~~~py\nx = 1\n~~~\n",
      "甲。\n\n***\n\n乙。\n",
      "1) 第一\n2) 第二\n",
      "| A | B |\n| :--- | ---: |\n| a\\|b |  |\n",
      '见 [官网](https://example.com "主页") 页面。\n',
    ];
    for (const md of cases) {
      const parsed = parseMarkdown(md);
      const ed = new Editor({
        extensions: createHeadlessWysiwygExtensions(),
        content: parsed.doc as never,
      });
      const editorJson = ed.getJSON().content ?? [];
      expect(editorJson.length).toBe(parsed.doc.content.length);
      for (let i = 0; i < editorJson.length; i++) {
        expect(hashNode(editorJson[i]), `block ${i} of ${JSON.stringify(md.slice(0, 20))}`).toBe(
          parsed.blocks[i].hash,
        );
      }
      ed.destroy();
    }
  });

  it("真正改文本/mark 必变哈希（剥离不掩盖真实编辑）", () => {
    const md = "普通段 **粗** 文字。\n";
    const parsed = parseMarkdown(md);
    const node = parsed.doc.content[0];
    const cloned = JSON.parse(JSON.stringify(node));
    // 加粗一个词 → 哈希必须变化
    cloned.content[0].text = "普通段 改了 ";
    expect(hashNode(cloned)).not.toBe(parsed.blocks[0].hash);
    // 只改 schema 吞掉的 attr（fenceChar）→ 哈希不变（否则后文无辜重写）
    const codeMd = "```py\nx=1\n```\n";
    const codeParsed = parseMarkdown(codeMd);
    const codeNode = codeParsed.doc.content[0];
    const codeCloned = JSON.parse(JSON.stringify(codeNode));
    delete codeCloned.attrs.fenceChar;
    delete codeCloned.attrs.fenceLength;
    expect(hashNode(codeCloned)).toBe(codeParsed.blocks[0].hash);
    void serializeNodeToMarkdown;
  });
});

/* ------------------------------------------------------------------ */
/* 9. 盲审回归：混合 LF/CRLF 逐块保真（P1-4）                                  */
/* ------------------------------------------------------------------ */

describe("盲审回归：混合 LF/CRLF 逐块保留真实行尾", () => {
  it("混合行尾未编辑恒等（LF 块保持 LF、CRLF 块保持 CRLF）", () => {
    const md = "第一段。\r\n\r\n第二段。\n\n第三段。\r\n";
    expect(serializeMarkdown(parseMarkdown(md).doc)).toBe(md);
  });

  it("改第一段时第二段（LF）不被强行改成 CRLF、第三段（CRLF）不被改成 LF", () => {
    const md = "第一段。\r\n\r\n第二段。\n\n第三段。\r\n";
    const parsed = parseMarkdown(md);
    const doc = JSON.parse(JSON.stringify(parsed.doc));
    doc.content[0].content[0].text = "第一段改了。";
    const out = serializeMarkdown(doc, { prevBlocks: parsed.blocks });
    // 原文第二段是 LF 行尾：out 里第二段与第三段之间的分隔应是 LF
    expect(out).toContain("第二段。\n\n第三段。");
    expect(out).toContain("第三段。\r\n");
    // 第一段若被重写则按主行尾 CRLF 输出
    expect(out).toContain("第一段改了。");
  });

  it("全 CRLF 文档改一块其余块仍 CRLF", () => {
    const md = "一。\r\n\r\n二。\r\n\r\n三。\r\n";
    expect(serializeMarkdown(parseMarkdown(md).doc)).toBe(md);
    const parsed = parseMarkdown(md);
    const doc = JSON.parse(JSON.stringify(parsed.doc));
    doc.content[0].content[0].text = "一改。";
    const out = serializeMarkdown(doc, { prevBlocks: parsed.blocks });
    expect(out).toContain("二。\r\n\r\n三。");
  });
});

/* ------------------------------------------------------------------ */
/* 10. 真机 CUA 回归：段内 $$...$$ 与行内 $...$ 保留 LaTeX 反斜杠       */
/* ------------------------------------------------------------------ */

describe("真机 CUA 回归：段内公式不被 markdown-it 转义规则吃掉反斜杠", () => {
  it("段内 $$a = b + c \\\\ d = e$$ 保留双反斜杠，编辑同段其它文字后往返不丢", () => {
    const md = "行内公式：$E=mc^2$ 与矩阵换行：\n$$a = b + c \\\\ d = e$$\n";
    const parsed = parseMarkdown(md);
    const para = parsed.doc.content[0];
    const mathNodes = (para.content ?? []).filter((n) => n.type === "mathInline");
    expect(mathNodes).toHaveLength(2);
    expect(mathNodes[0].attrs?.latex).toBe("E=mc^2");
    expect(mathNodes[1].attrs?.latex).toBe("a = b + c \\\\ d = e");
    expect(mathNodes[1].attrs?.display).toBe(true);
    expect(mathNodes[1].attrs?.raw).toBe("$$a = b + c \\\\ d = e$$");
    expect(serializeMarkdown(parsed.doc)).toBe(md);

    // 修改同段前缀文字触发结构化重写，公式的双反斜杠仍原样保留
    const edited = JSON.parse(JSON.stringify(parsed.doc));
    edited.content[0].content[0].text = "修改后：";
    const out = serializeMarkdown(edited, { prevBlocks: parsed.blocks });
    expect(out).toContain("$$a = b + c \\\\ d = e$$");
  });

  it("行内 $a\\_b + \\{x\\} \\* y$ 与 $a \\\\ b$ 保留所有反斜杠，且 \\$5 不误判为公式", () => {
    const md = "符号 $a\\_b + \\{x\\} \\* y$、换行 $a \\\\ b$，以及转义 \\$5 和 \\$10。\n";
    const parsed = parseMarkdown(md);
    const mathNodes = (parsed.doc.content[0].content ?? []).filter((n) => n.type === "mathInline");
    expect(mathNodes).toHaveLength(2);
    expect(mathNodes[0].attrs?.latex).toBe("a\\_b + \\{x\\} \\* y");
    expect(mathNodes[1].attrs?.latex).toBe("a \\\\ b");
    expect(serializeMarkdown(parsed.doc)).toBe(md);
  });
});

/* ------------------------------------------------------------------ */
/* 11. 终审回归：floral_math 跨代码/Wiki/换行/转义闭合边界（P1-5）        */
/* ------------------------------------------------------------------ */

describe("终审回归：公式边界不跨越代码跨度与 WikiLink", () => {
  it("`$5 and `$a$`` 不把代码段内的 $ 当闭合符，保留文本 + code mark", () => {
    const md = "x $5 and `$a$`\n";
    const parsed = parseMarkdown(md);
    const para = parsed.doc.content[0];
    const children = para.content ?? [];
    expect(children.filter((n) => n.type === "mathInline")).toHaveLength(0);
    const codeNode = children.find(
      (n) =>
        n.type === "text" && n.text === "$a$" && (n.marks ?? []).some((mk) => mk.type === "code"),
    );
    expect(codeNode, JSON.stringify(children)).toBeDefined();
    const textBefore = children
      .slice(0, children.indexOf(codeNode!))
      .map((n) => n.text ?? "")
      .join("");
    expect(textBefore).toBe("x $5 and ");
    expect(serializeMarkdown(parsed.doc)).toBe(md);
  });

  it("纯代码 `$a$` 仍是 code mark 不是公式", () => {
    const md = "`$a$`\n";
    const parsed = parseMarkdown(md);
    const children = parsed.doc.content[0].content ?? [];
    expect(children.filter((n) => n.type === "mathInline")).toHaveLength(0);
    expect(
      children.some(
        (n) =>
          n.type === "text" && n.text === "$a$" && (n.marks ?? []).some((mk) => mk.type === "code"),
      ),
    ).toBe(true);
    expect(serializeMarkdown(parsed.doc)).toBe(md);
  });

  it("`[[a|$x$]]` 完整保留为单个 wikiLink 节点，内部 $ 不被切成公式", () => {
    const md = "x [[a|$x$]]\n";
    const parsed = parseMarkdown(md);
    const children = parsed.doc.content[0].content ?? [];
    const links = children.filter((n) => n.type === "wikiLink");
    expect(links).toHaveLength(1);
    expect(links[0].attrs).toMatchObject({ target: "a", label: "$x$", raw: "[[a|$x$]]" });
    expect(children.filter((n) => n.type === "mathInline")).toHaveLength(0);
    expect(serializeMarkdown(parsed.doc)).toBe(md);
  });

  it("单美元后反斜杠紧接换行不跨行成公式（`$a\\<LF>b$`）", () => {
    const md = "x $a\\\nb$\n";
    const parsed = parseMarkdown(md);
    const children = parsed.doc.content[0].content ?? [];
    expect(children.filter((n) => n.type === "mathInline")).toHaveLength(0);
    expect(serializeMarkdown(parsed.doc)).toBe(md);
  });

  it("`$$a\\$$$` 公式为 `a\\$`（奇数个前导反斜杠的 $$ 不闭合），后接 ` y`", () => {
    const md = "x $$a\\$$$ y\n";
    const parsed = parseMarkdown(md);
    const children = parsed.doc.content[0].content ?? [];
    const maths = children.filter((n) => n.type === "mathInline");
    expect(maths).toHaveLength(1);
    expect(maths[0].attrs).toMatchObject({
      latex: "a\\$",
      raw: "$$a\\$$$",
      display: true,
    });
    const afterMath = children
      .slice(children.indexOf(maths[0]) + 1)
      .map((n) => n.text ?? "")
      .join("");
    expect(afterMath).toBe(" y");
    expect(serializeMarkdown(parsed.doc)).toBe(md);
  });

  it("`$$a\\\\$$` 偶数个前导反斜杠仍是合法闭合，公式为 `a\\\\`", () => {
    const md = "x $$a\\\\$$ y\n";
    const parsed = parseMarkdown(md);
    const maths = (parsed.doc.content[0].content ?? []).filter((n) => n.type === "mathInline");
    expect(maths).toHaveLength(1);
    expect(maths[0].attrs?.latex).toBe("a\\\\");
    expect(serializeMarkdown(parsed.doc)).toBe(md);
  });
});

/* ------------------------------------------------------------------ */
/* 12. 二轮终审回归：整段 $$ 捷径移除 + `\$x\$` 不再二次误判（P1-F）      */
/* ------------------------------------------------------------------ */

describe("二轮终审：整段 $$ 不再绕过 floral_math 边界保护", () => {
  it("`$$a\\$$` 无真 display 闭合：不建成 mathBlock，由 floral_math 作单美元行内公式（首 $ 为文本）", () => {
    const md = "$$a\\$$\n";
    const parsed = parseMarkdown(md);
    // 旧整段捷径会把它建成 latex=`a\` 的 mathBlock；现统一走 floral_math：
    // `$$` 无真闭合被拒，第二个 `$` 起作行内公式 `$a\$$`，首 `$` 保留为文本。
    expect(parsed.doc.content[0].type).toBe("paragraph");
    const children = parsed.doc.content[0].content ?? [];
    expect(children[0]).toMatchObject({ type: "text", text: "$" });
    expect(children.filter((n) => n.type === "mathInline")).toEqual([
      expect.objectContaining({
        attrs: expect.objectContaining({ latex: "a\\$", raw: "$a\\$$", display: false }),
      }),
    ]);
    expect(serializeMarkdown(parsed.doc)).toBe(md);
  });

  it("`$$x `a` x$$` 含代码跨度：不是公式，代码仍是 code mark", () => {
    const md = "$$x `a` x$$\n";
    const parsed = parseMarkdown(md);
    const children = parsed.doc.content[0].content ?? [];
    expect(children.filter((n) => n.type === "mathInline")).toHaveLength(0);
    expect(
      children.some(
        (n) =>
          n.type === "text" && n.text === "a" && (n.marks ?? []).some((mk) => mk.type === "code"),
      ),
    ).toBe(true);
    expect(serializeMarkdown(parsed.doc)).toBe(md);
  });

  it("`$$[[a|$x$]]$$` 含 WikiLink：不是公式，WikiLink 完整保留", () => {
    const md = "$$[[a|$x$]]$$\n";
    const parsed = parseMarkdown(md);
    const children = parsed.doc.content[0].content ?? [];
    expect(children.filter((n) => n.type === "mathInline")).toHaveLength(0);
    const links = children.filter((n) => n.type === "wikiLink");
    expect(links).toHaveLength(1);
    expect(links[0].attrs).toMatchObject({ target: "a", label: "$x$", raw: "[[a|$x$]]" });
    expect(serializeMarkdown(parsed.doc)).toBe(md);
  });

  it("`\\$x\\$` 转义美元：已反转义文本不再被二次扫描成公式", () => {
    const md = "价格 \\$x\\$ 符号\n";
    const parsed = parseMarkdown(md);
    const children = parsed.doc.content[0].content ?? [];
    expect(children.filter((n) => n.type === "mathInline")).toHaveLength(0);
    expect(serializeMarkdown(parsed.doc)).toBe(md);
  });

  it("真整段 `$$x$$` 仍由单节点分支建成 mathBlock", () => {
    const parsed = parseMarkdown("$$x$$\n");
    expect(parsed.doc.content[0].type).toBe("mathBlock");
    expect(parsed.doc.content[0].attrs).toMatchObject({ latex: "x", raw: "$$x$$" });
    expect(serializeMarkdown(parsed.doc)).toBe("$$x$$\n");
  });
});

/* ------------------------------------------------------------------ */
/* 13. 二轮终审回归：公式解析线性性能 + 混合待办无损（P1-G / P1-H）     */
/* ------------------------------------------------------------------ */

describe("二轮终审：公式解析性能与混合待办", () => {
  it("重复 800 次 `$x$ `k` [[w]]` 一次解析远低于 150ms（O(N)，回归 O(N^2) 炸弹）", () => {
    const md = "$x$ `k` [[w]] ".repeat(800) + "\n";
    // 先热身一次（模块/正则预热），再计时正式解析。
    parseMarkdownToDoc(md);
    const startedAt = performance.now();
    const doc = parseMarkdownToDoc(md);
    const elapsedMs = performance.now() - startedAt;
    expect(elapsedMs).toBeLessThan(150);
    const maths = (doc.content?.[0].content ?? []).filter((n) => n.type === "mathInline");
    expect(maths.length).toBe(800);
  });

  it("密集 6400 次连续 `[[w]]` 解析远低于 100ms（WikiLink 选择线性 O(N)）", () => {
    const md = "[[w]]".repeat(6400) + "\n";
    // 先热身一次（模块/正则预热），再计时正式解析。
    parseMarkdownToDoc(md);
    const startedAt = performance.now();
    const doc = parseMarkdownToDoc(md);
    const elapsedMs = performance.now() - startedAt;
    expect(elapsedMs).toBeLessThan(100);
    const links = (doc.content?.[0].content ?? []).filter((n) => n.type === "wikiLink");
    expect(links.length).toBe(6400);
  });

  it("混合待办列表编辑普通项后勾选前缀一字不丢", () => {
    const md = "- [ ] one\n- plain\n- [X] two\n";
    const parsed = parseMarkdown(md);
    // 混合（有任务有普通项）降级为普通 bulletList，但前缀须留在文本里。
    expect(parsed.doc.content[0].type).toBe("bulletList");
    expect(serializeMarkdown(parsed.doc)).toBe(md);

    const doc = JSON.parse(JSON.stringify(parsed.doc));
    const list = doc.content[0];
    const secondItemPara = list.content[1].content[0];
    expect(secondItemPara.content[0].text).toBe("plain");
    secondItemPara.content[0].text = "plain!";
    const out = serializeWithPrev(doc, parsed.blocks);
    expect(out).toBe("- [ ] one\n- plain!\n- [X] two\n");
  });

  it("改混合列表中任务项文本时其余任务前缀也不丢", () => {
    const md = "- [ ] one\n- plain\n- [x] two\n";
    const parsed = parseMarkdown(md);
    const doc = JSON.parse(JSON.stringify(parsed.doc));
    const firstPara = doc.content[0].content[0].content[0];
    // 模拟在该项末尾继续输入一个字（文本节点保留 `[ ] ` 前缀整体）。
    firstPara.content[0].text += "!";
    const out = serializeWithPrev(doc, parsed.blocks);
    expect(out).toBe("- [ ] one!\n- plain\n- [x] two\n");
  });

  it("带格式混合待办：任务前缀独立于 bold/code marks，编辑后逐字节保真", () => {
    const md = "- [ ] **one**\n- plain\n- [X] `two`\n";
    const parsed = parseMarkdown(md);
    expect(parsed.doc.content[0].type).toBe("bulletList");
    // 前缀必须是独立的无 marks 文本节点，绝不混进 bold/code 节点
    const items = parsed.doc.content[0].content ?? [];
    const firstPara = items[0]!.content?.[0];
    expect(firstPara!.content?.[0]).toMatchObject({ type: "text", text: "[ ] " });
    expect(firstPara!.content?.[0].marks).toBeUndefined();
    expect(firstPara!.content?.[1].marks).toEqual([{ type: "bold" }]);
    const thirdPara = items[2]!.content?.[0];
    expect(thirdPara!.content?.[0]).toMatchObject({ type: "text", text: "[X] " });
    expect(thirdPara!.content?.[1].marks).toEqual([{ type: "code" }]);
    expect(serializeMarkdown(parsed.doc)).toBe(md);

    const doc = JSON.parse(JSON.stringify(parsed.doc));
    const secondItemPara = doc.content[0].content[1].content[0];
    expect(secondItemPara.content[0].text).toBe("plain");
    secondItemPara.content[0].text = "plain!";
    const out = serializeWithPrev(doc, parsed.blocks);
    expect(out).toBe("- [ ] **one**\n- plain!\n- [X] `two`\n");
  });

  it("转义美元编辑回写：`\\$x\\$` 追加 `!` 后重解析仍是普通文本、无公式节点", () => {
    const md = "\\$x\\$\n";
    const parsed = parseMarkdown(md);
    const doc = JSON.parse(JSON.stringify(parsed.doc));
    const textNode = doc.content[0].content[0];
    expect(textNode).toMatchObject({ type: "text", text: "$x$" });
    textNode.text += "!";
    const out = serializeWithPrev(doc, parsed.blocks);
    expect(out).toBe("\\$x\\$!\n");
    const reparsed = parseMarkdownToDoc(out);
    const collect = (nodes: Array<{ type: string; content?: unknown[] }> | undefined): string[] =>
      (nodes ?? []).flatMap((n) => [
        n.type,
        ...collect(n.content as Array<{ type: string; content?: unknown[] }> | undefined),
      ]);
    expect(collect(reparsed.content as never)).not.toContain("mathInline");
    expect(reparsed.content?.[0].content?.[0]).toMatchObject({ type: "text", text: "$x$!" });
  });

  it("普通单价 `$5` 编辑回写不被转义", () => {
    const md = "$5\n";
    const parsed = parseMarkdown(md);
    const doc = JSON.parse(JSON.stringify(parsed.doc));
    const textNode = doc.content[0].content[0];
    expect(textNode).toMatchObject({ type: "text", text: "$5" });
    textNode.text += "!";
    const out = serializeWithPrev(doc, parsed.blocks);
    expect(out).toBe("$5!\n");
    expect(parseMarkdownToDoc(out).content?.[0].content?.[0]).toMatchObject({
      type: "text",
      text: "$5!",
    });
  });
});

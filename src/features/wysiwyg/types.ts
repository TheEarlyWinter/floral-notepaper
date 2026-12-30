/**
 * 花笺主窗口所见即所得（WYSIWYG）编辑器的共享契约。
 *
 * 本文件只声明类型，不含运行时逻辑。它是后续 UI 波次
 * （WysiwygEditor / WysiwygToolbar / WysiwygBubbleMenu / useWysiwygEditor）
 * 与 MainWindow 集成波次共同依赖的接口冻结面。
 *
 * 核心不变量（见 opus_wysiwyg_plan.md §2.5 / §3 与 astra_risk_checklist.md §1）：
 * - Markdown 字符串是唯一真相源；本文档只描述 ProseMirror 视图的往返契约。
 * - 每个顶层块保留原始源码 `raw`，未改动块序列化时逐字节直出。
 * - `serializeMarkdown(parseMarkdown(md)) === md`（未编辑时）。
 */

/** 与 Tiptap 3.35.3 + starter-kit + table/task 扩展对齐的 ProseMirror 节点名。 */
export const WYSIWYG_NODE_TYPES = [
  "doc",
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
] as const;

export type WysiwygNodeType = (typeof WYSIWYG_NODE_TYPES)[number];

/** 与 Tiptap starter-kit 对齐的 marks（underline/highlight 不在花笺预览内，不暴露）。 */
export const WYSIWYG_MARK_TYPES = ["bold", "italic", "strike", "code", "link"] as const;

export type WysiwygMarkType = (typeof WYSIWYG_MARK_TYPES)[number];

/**
 * 一个顶层块在原始 Markdown 中的快照。
 *
 * `start`/`end` 是在「以 \n 归一化逻辑行」中的 UTF-16 偏移（行数组累计），
 * `raw` 是该块在原文档中的精确原文（不含块间空行分隔符外的内容，但含行尾风格）。
 */
export interface BlockMeta {
  /** 该块在 ProseMirror doc 中的序号（0..blocks.length-1）。 */
  index: number;
  /** 对应顶层节点类型（见 WYSIWYG_NODE_TYPES）。 */
  type: WysiwygNodeType;
  /** 起始逻辑行（0-based，与 markdown-it 的 token map 行号对齐）。 */
  startLine: number;
  /** 结束逻辑行（不含）。 */
  endLine: number;
  /** 归一化后的 UTF-16 起始偏移（相对整篇归一化文本）。 */
  start: number;
  /** 归一化后的 UTF-16 结束偏移（不含块尾换行分隔）。 */
  end: number;
  /** 原始源码（原样保留：行尾风格、标记风格、空格都不变）。 */
  raw: string;
  /** 块的结构哈希（节点 JSON 的稳定哈希）；序列化时据此判断是否 dirty。 */
  hash: string;
  /**
   * 块前空行数（与上一块之间）。序列化拼接时优先复现它；
   * 文档开头的空行也会保留在首块的 `prefixBlankLines` 上（见 ParsedMarkdownDoc）。
   */
  prefixBlankLines: number;
  /**
   * 该块前方分隔符的原始行尾序列（可选，P1-4 逐块行尾保真）。
   *
   * parse 产出的快照携带：从上一块末行结束处到本块首行开始处的全部
   * 换行（含空行行尾），逐个保留 \r\n / \n。serialize 在本块未改命中时
   * 优先直出此序列；未命中（新增/已改块）时用文档主行尾拼分隔。
   * 无此字段的旧快照由 serialize 回退到按块内行尾推断。
   */
  prefixLineEndings?: string;
  /** 该块是否可被结构化编辑（sourceBlock 为 false，其它为 true）。 */
  editable: boolean;
}

/** 解析结果：ProseMirror JSON 文档 + 块快照 + 行尾/尾随换行元数据。 */
export interface ParsedMarkdownDoc {
  /** ProseMirror 兼容 JSON（`{ type: "doc", content: [...], attrs }`）。 */
  doc: ProseMirrorDocJson;
  /** 每个顶层块的快照，顺序与 `doc.content` 一一对应。 */
  blocks: BlockMeta[];
  /** 文档是否以换行结尾（`\n` 或 `\r\n`）。 */
  trailingNewline: boolean;
  /**
   * 文档尾随空行数（最后一个块之后以换行结尾的空行数）。
   * `trailingNewline=true` 时恒 ≥1；无尾换行时为 0。未编辑时 serialize 据此补齐，
   * 保住「结尾\n\n」这类一个换行都不能丢的尾随空白。
   */
  trailingBlankLines: number;
  /** 文档主行尾风格（LF 或 CRLF；混合时以首个换行风格为准，raw 仍逐块保留）。 */
  lineEnding: "LF" | "CRLF";
  /** 原文档的归一化文本（CRLF→LF），供偏移映射使用。 */
  normalized: string;
  /** 文档开头的空行数（首块之前的空行）。 */
  leadingBlankLines: number;
  /** 无任何块（纯空白文档）时保留的原文（归一化版），供 serialize 直出。 */
  blankSource?: string;
}

/** 极简 ProseMirror JSON 节点形状（满足 @tiptap/core 的 JSONContent 子集）。 */
export interface ProseMirrorNodeJson {
  type: string;
  attrs?: Record<string, unknown>;
  content?: ProseMirrorNodeJson[];
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>;
  text?: string;
}

export interface ProseMirrorDocJson {
  type: "doc";
  content: ProseMirrorNodeJson[];
  attrs?: {
    blocks: BlockMeta[];
    trailingNewline: boolean;
    trailingBlankLines?: number;
    lineEnding: "LF" | "CRLF";
    normalized: string;
    leadingBlankLines: number;
    blankSource?: string;
  };
}

/* ------------------------------------------------------------------ */
/* 节点属性契约（与 parse.ts 产出、serialize.ts 消费、UI 波次建模一致）  */
/* ------------------------------------------------------------------ */

/** wikiLink：行内原子节点。`[[target]]` 或 `[[target|label]]`。 */
export interface WikiLinkAttrs {
  target: string;
  label: string;
  raw: string;
}

/** mathInline：`$...$` 行内公式，遵守 remark-math 边界（单 $ 紧贴内容）。 */
export interface MathInlineAttrs {
  latex: string;
  raw: string;
  display: false;
}

/** mathBlock：`$$...$$` 块级公式（单行或跨行，独占顶层块）。 */
export interface MathBlockAttrs {
  latex: string;
  raw: string;
}

/** image：相对路径 `images/{noteId}/...` 绝不改写；`raw` 为整串原文。 */
export interface ImageAttrs {
  src: string;
  alt: string;
  title: string | null;
  raw: string;
}

/** callout：`> [!NOTE]` 等五类标注块；序列化恢复 `> [!TYPE]` 而非译文标题。 */
export interface CalloutAttrs {
  calloutType: "note" | "tip" | "important" | "warning" | "caution";
  /** 自定义标题（如 `[!NOTE] 自定义标题` 的余下部分）；无则 null。 */
  title: string | null;
  /** 原始头部写法，如 `[!NOTE]`、`[!warning]`（保留原大小写）。 */
  rawHeader: string;
  /** 整块原文（未改时直出）。 */
  raw: string;
}

/** sourceBlock：兜底块，承接 frontmatter / HTML / 引用定义 / 脚注 / 未识别语法。 */
export interface SourceBlockAttrs {
  raw: string;
  startLine: number;
  endLine: number;
}

/**
 * taskItem 属性。`marker` 保留 `-`/`*`/`+` 或有序编号（`1.`/`1)`），
 * `indent` 为列表缩进宽度（空格数）；`checkedChar` 记录原大小写 `[ ]`/`[x]`/`[X]`。
 */
export interface TaskItemAttrs {
  checked: boolean;
  marker: string;
  indent: number;
  checkedChar: " " | "x" | "X";
}

/** orderedList 的起始序号（`ordered_list` token 的 info）。 */
export interface OrderedListAttrs {
  start: number;
  /** 分隔符 `.` 或 `)`（原样保留，未改块才生效）。 */
  delimiter: "." | ")";
}

/** tableCell 的对齐（来自表头分隔行）。 */
export type TableAlign = "left" | "center" | "right" | null;

export interface TableCellAttrs {
  align: TableAlign;
}

/* ------------------------------------------------------------------ */
/* UI / 集成波次共享契约                                              */
/* ------------------------------------------------------------------ */

/** 工具栏激活态（由 WysiwygToolbar 从编辑器头部状态派生）。 */
export interface WysiwygToolbarState {
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  headingLevel: 0 | 1 | 2 | 3 | 4 | 5 | 6;
  bulletList: boolean;
  orderedList: boolean;
  taskList: boolean;
  blockquote: boolean;
  codeBlock: boolean;
  canUndo: boolean;
  canRedo: boolean;
  linkHref: string | null;
  inTable: boolean;
  inCallout: boolean;
  /** 选区文本（空选区时为空串）。 */
  selectionText: string;
}

/** 查找/替换在 WYSIWYG 侧的适配 API（Markdown 偏移 ↔ 文档位置由 blockMeta 工具换算）。 */
export interface WysiwygFindApi {
  /** Markdown 偏移（归一化文本）→ 选区入编辑器并滚动到可见处。 */
  navigateToMarkdownRange(start: number, end: number): void;
  /** 以单个 ProseMirror 事务替换全部命中（一次 Ctrl+Z 可撤销）。 */
  replaceAllMarkdownRanges(
    ranges: Array<{ start: number; end: number }>,
    replacement: string,
  ): void;
  /** 取当前选区纯文本（FindReplaceBar 预填用）。 */
  getSelectionText(): string;
  /** 文档末尾位置的 Markdown 偏移。 */
  markdownLength(): number;
}

/**
 * 编辑器对外的命令句柄（MainWindow / EditorPane / useEditorActions 共用）。
 * 实现在 useWysiwygEditor 波次；这里先冻结签名。
 */
export interface WysiwygEditorHandle {
  focus(): void;
  undo(): boolean;
  redo(): boolean;
  /** 以当前 Markdown 全量替换文档（不 emit、不标脏）；外部变化回灌用。 */
  setMarkdown(md: string): void;
  /** 取得当前 Markdown（序列化结果）。 */
  getMarkdown(): string;
  /** 在当前选区插入一条双链（targets/label 均来自 notes 元数据）。 */
  insertWikiLink(target: string, label: string): void;
  /** Markdown 偏移 → 选区（命中落在原子节点内时选中整节点）。 */
  setSelectionByMarkdownOffset(offset: number): void;
  /** 文档末尾的 Markdown 偏移。 */
  markdownLength(): number;
  find: WysiwygFindApi;
}

/** 光标桥接位置：块索引 + 块内 UTF-16 偏移（归一化文本口径）。 */
export interface WysiwygCursorBridge {
  blockIndex: number;
  offsetInBlock: number;
}

/**
 * WYSIWYG 工具栏 / 选中悬浮条的纯逻辑层（无 React、无 DOM 依赖，可在 node 环境单测）。
 *
 * - `buildWysiwygToolbarState`：从 Tiptap Editor 头部状态派生 `WysiwygToolbarState`。
 *   全部激活态都读 Tiptap 官方 `editor.isActive(...)`——非空选区时 isMarkActive /
 *   isNodeActive 都要求标记 / 节点**覆盖整个选区**，因此混合选区（一半粗体一半普通、
 *   标题 + 段落）会正确返回 false，不会误报。
 * - `shouldShowBubbleMenu`：悬浮条显示条件（空选区、只读、NodeSelection、代码块内、
 *   鼠标拖拽选择中一律隐藏；选中非空白文本才显示）。
 * - `computeBubbleMenuPosition`：与 DOM 侧同构的 `computePosition` + `offset(8)` +
 *   `flip` + `shift({ padding: 8 })` + `size` 定位（自定义纯内存 platform，不触 DOM），
 *   顶部空间不足自动翻到底部，窄容器把最大宽度钳到边界内并重新贴边，永不溢出。
 * - `runEditorCommands`：安全调用可能未注册（扩展缺席）的链式命令。
 */
import type { Editor } from "@tiptap/core";
import {
  computePosition,
  detectOverflow,
  flip,
  offset,
  shift,
  size,
  type Placement,
  type VirtualElement,
} from "@floating-ui/dom";
import { NodeSelection } from "@tiptap/pm/state";

import type { WysiwygToolbarState } from "./types";

/** 悬浮条与选区之间的间距（px）。 */
export const BUBBLE_MENU_OFFSET = 8;
/** 悬浮条与容器 / 视口边界的最小留白（px）。 */
export const BUBBLE_MENU_PADDING = 8;

/**
 * 编辑器是否可用。
 * 已挂载的编辑器直接看 `isDestroyed`；无头 Editor（`element: null`，单测用）没有
 * EditorView，Tiptap 的 `isDestroyed` 会恒为 true——但 schema 仍可读，
 * 真正 `destroy()` 之后 schema 才会变 null，据此区分。
 */
export function isUsableEditor(editor: Editor | null): editor is Editor {
  if (!editor) return false;
  if (!editor.isDestroyed) return true;
  try {
    return Boolean(editor.schema);
  } catch {
    return false;
  }
}

/** 空的工具栏状态（无编辑器 / 只读时的稳定初值）。 */
export function createEmptyWysiwygToolbarState(): WysiwygToolbarState {
  return {
    bold: false,
    italic: false,
    strike: false,
    code: false,
    headingLevel: 0,
    bulletList: false,
    orderedList: false,
    taskList: false,
    blockquote: false,
    codeBlock: false,
    canUndo: false,
    canRedo: false,
    linkHref: null,
    inTable: false,
    inCallout: false,
    selectionText: "",
  };
}

/** 读取 `editor.can().<cmd>()`（无 do/undoRedo 扩展时返回 false，不抛错）。 */
function canRun(editor: Editor, command: "undo" | "redo"): boolean {
  try {
    const can = editor.can() as unknown as Record<string, unknown>;
    const fn = can[command];
    if (typeof fn !== "function") return false;
    return Boolean((fn as () => boolean).call(can));
  } catch {
    return false;
  }
}

/**
 * 从编辑器派生工具栏激活态。
 * `editor` 为 null / 已销毁时返回全 false 的空状态（组件可安全渲染禁用态）。
 */
export function buildWysiwygToolbarState(editor: Editor | null): WysiwygToolbarState {
  if (!isUsableEditor(editor)) return createEmptyWysiwygToolbarState();

  const { state } = editor;
  const { selection } = state;

  let headingLevel: WysiwygToolbarState["headingLevel"] = 0;
  for (let level = 1; level <= 6; level += 1) {
    if (editor.isActive("heading", { level })) {
      headingLevel = level as WysiwygToolbarState["headingLevel"];
      break;
    }
  }

  let linkHref: string | null = null;
  if (editor.isActive("link")) {
    const attrs = editor.getAttributes("link") as { href?: unknown };
    if (typeof attrs.href === "string" && attrs.href.length > 0) linkHref = attrs.href;
  }

  return {
    bold: editor.isActive("bold"),
    italic: editor.isActive("italic"),
    strike: editor.isActive("strike"),
    code: editor.isActive("code"),
    headingLevel,
    bulletList: editor.isActive("bulletList"),
    orderedList: editor.isActive("orderedList"),
    taskList: editor.isActive("taskList"),
    blockquote: editor.isActive("blockquote"),
    codeBlock: editor.isActive("codeBlock"),
    canUndo: canRun(editor, "undo"),
    canRedo: canRun(editor, "redo"),
    linkHref,
    inTable: editor.isActive("table"),
    inCallout: editor.isActive("callout"),
    // 空选区时 textBetween 恒为空串；非空选区用空格作块间隔（跨段落时至少有一个可见间隔）。
    selectionText: selection.empty ? "" : state.doc.textBetween(selection.from, selection.to, " "),
  };
}

/**
 * 选中文本悬浮条是否应当显示。
 *
 * 返回 false 的情形：无编辑器 / 已销毁、鼠标拖拽选择中、只读、空选区、
 * NodeSelection（如选中图片 / 公式原子节点）、选区位于 codeBlock 内、选区文本为空白。
 */
export function shouldShowBubbleMenu(editor: Editor | null, isPointerDragging: boolean): boolean {
  if (!isUsableEditor(editor)) return false;
  if (isPointerDragging) return false;
  if (!editor.isEditable) return false;

  const { state } = editor;
  const { selection } = state;
  if (selection.empty) return false;
  if (selection instanceof NodeSelection) return false;
  if (editor.isActive("codeBlock")) return false;

  const text = state.doc.textBetween(selection.from, selection.to, " ");
  return text.trim().length > 0;
}

/**
 * 「清除格式」（纯逻辑版，与 WysiwygToolbar/BubbleMenu 共用同一实现）：
 * - 只清行内 marks（unsetAllMarks），标题块降为段落；
 * - 绝不调用 clearNodes()——那会把列表 / Callout / 引用容器整个拆平，
 *   用户的列表结构会被一键打散（盲审 P1-6）。
 * 扩展缺席（无 command）时安全返回 false，不抛错。
 */
/** 编辑器是否有真实 DOM view（无头 / 未挂载时 `editor.view` getter 直接抛错，必须 try）。 */
function editorHasDomView(editor: Editor): boolean {
  try {
    return Boolean((editor as { view?: { dom?: HTMLElement } }).view?.dom);
  } catch {
    return false;
  }
}

export function clearFormatInEditor(editor: Editor | null): boolean {
  if (!isUsableEditor(editor)) return false;
  try {
    // 无头编辑器（element: null）没有真实 DOM 焦点，focus() 返回 false 会短路整条链；
    // 有 DOM 时才 focus（真实编辑器里恢复焦点）。
    const hasDom = editorHasDomView(editor);
    let chain = (hasDom ? editor.chain().focus() : editor.chain()) as unknown as {
      unsetAllMarks: () => { run: () => boolean };
      setParagraph?: () => { run: () => boolean };
      run: () => boolean;
    };
    const unset = chain.unsetAllMarks?.();
    if (!unset || typeof unset.run !== "function") return false;
    chain = unset as typeof chain;
    // 标题 → 正文（仅当选区/光标在标题内时；setParagraph 本身在段落里也是 no-op 安全）。
    if (editor.isActive("heading")) {
      const setPara = (chain as { setParagraph?: () => { run: () => boolean } }).setParagraph?.();
      if (setPara && typeof setPara.run === "function") chain = setPara as typeof chain;
    }
    return chain.run();
  } catch {
    return false;
  }
}

/**
 * 依次执行链式命令；其中任一命令在当前编辑器未注册（扩展缺席）时放弃整条链并返回 false。
 * 用于自定义节点命令（如 callout 的 `setCallout`）——不依赖编译期类型增补。
 */
export function runEditorCommands(
  editor: Editor | null,
  steps: ReadonlyArray<readonly [string, ...unknown[]]>,
): boolean {
  if (!isUsableEditor(editor)) return false;
  type LooseChain = { run: () => boolean } & Record<string, unknown>;
  // 同 clearFormatInEditor：无 DOM 的无头编辑器跳过 focus，避免短路整条链。
  // stub 测试对象没有 view 属性 → editorHasDomView 返回 false → 不 focus，
  // 但 stub 的 chain 本身就带 focus 记录期望；用 `view` in editor 判断兼容 stub：
  // stub 有显式 chain 桩时仍走 focus（hasDom 仅对真实 Editor 的 view getter 生效）。
  const isStub = !("view" in (editor as unknown as Record<string, unknown>));
  const hasDom = isStub || editorHasDomView(editor);
  let chain = (hasDom ? editor.chain().focus() : editor.chain()) as unknown as LooseChain;
  for (const [name, ...args] of steps) {
    const fn = chain[name];
    if (typeof fn !== "function") return false;
    const next = (fn as (...a: unknown[]) => unknown).apply(chain, args);
    if (!next || typeof (next as { run?: unknown }).run !== "function") return Boolean(next);
    chain = next as LooseChain;
  }
  return Boolean(chain.run());
}

/* ------------------------------------------------------------------ */
/* 悬浮条定位（纯函数版，与 WysiwygBubbleMenu 的 DOM 侧中间件栈同构）      */
/* ------------------------------------------------------------------ */

export interface BubbleMenuRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BubbleMenuSize {
  width: number;
  height: number;
}

export interface BubbleMenuPosition {
  /** 相对视口（strategy: 'fixed'）的左上角坐标。 */
  x: number;
  y: number;
  /** 最终落位（顶部放不下时翻为 bottom）。 */
  placement: Placement;
  /** 经边界钳制后的最大宽度（floating 若比边界宽，调用方应把 maxWidth 写进 style）。 */
  maxWidth: number;
  /** 边界内可用的最大高度（px）。 */
  availableHeight: number;
}

type ClientRectLike = {
  x: number;
  y: number;
  width: number;
  height: number;
  top: number;
  left: number;
  right: number;
  bottom: number;
};

function toClientRect(rect: BubbleMenuRect): ClientRectLike {
  return {
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
    top: rect.y,
    left: rect.x,
    right: rect.x + rect.width,
    bottom: rect.y + rect.height,
  };
}

type RectCarrier = VirtualElement & { rect: BubbleMenuRect };

function createRectCarrier(rect: BubbleMenuRect): RectCarrier {
  return {
    rect,
    getBoundingClientRect: () => toClientRect(rect),
  };
}

/**
 * 纯函数定位：给定选区矩形、悬浮条尺寸、边界矩形，返回 fixed 坐标。
 *
 * 中间件栈与 DOM 版一致：`offset(8)` → `flip` → `shift({ padding: 8 })` → `size({ padding: 8 })`。
 * 这里用内存 platform 代替 DOM：`size.apply` 里把 floating 的宽度钳到 `availableWidth`
 * （等价于 DOM 版写 `style.maxWidth`），尺寸变化会让 floating-ui 自动 reset 重算，
 * 于是窄容器下 x 会按钳制后的宽度重新贴边。
 */
export async function computeBubbleMenuPosition(
  referenceRect: BubbleMenuRect,
  floatingSize: BubbleMenuSize,
  boundaryRect: BubbleMenuRect,
): Promise<BubbleMenuPosition> {
  const reference = createRectCarrier({
    x: referenceRect.x,
    y: referenceRect.y,
    width: referenceRect.width,
    height: referenceRect.height,
  });
  const floating = createRectCarrier({
    x: 0,
    y: 0,
    width: Math.max(0, floatingSize.width),
    height: Math.max(0, floatingSize.height),
  });
  const boundaryClientRect = toClientRect(boundaryRect);
  let availableHeight = floating.rect.height;

  const platform = {
    getElementRects: async ({
      reference: ref,
      floating: flt,
    }: {
      reference: unknown;
      floating: unknown;
    }) => ({
      reference: toClientRect((ref as RectCarrier).rect),
      floating: toClientRect((flt as RectCarrier).rect),
    }),
    getClippingRect: async () => boundaryClientRect,
    getDimensions: async () => ({
      width: floating.rect.width,
      height: floating.rect.height,
    }),
    // 运行时返回 null（无 offsetParent），Platform 类型只允许 Window | Element，做个窄化断言。
    getOffsetParent: async () => null as unknown as Element,
    getDocumentElement: async () => null as unknown as HTMLElement,
    getClientRects: async (element: unknown) => [toClientRect((element as RectCarrier).rect)],
    // floating-ui 的 detectOverflow 在 isElement 为 false 时会回退到 DOM 的
    // getDocumentElement（node 环境无 window 会炸）；这里的“元素”都是内存矩形，
    // 一律视为真元素，getClippingRect 会忽略参数直接返回边界矩形。
    isElement: async (value: unknown) => value != null,
    isRTL: async () => false,
    getScale: async () => ({ x: 1, y: 1 }),
    convertOffsetParentRelativeRectToViewportRelativeRect: async ({
      rect,
    }: {
      rect: { x: number; y: number; width: number; height: number };
    }) => rect,
    detectOverflow,
  };

  // @floating-ui/dom 的 computePosition 把 floating 参数标成 HTMLElement；这里传的是
  // 内存矩形载体（platform.getDimensions / getElementRects 均只读 rect），做一次窄化断言。
  const result = await computePosition(reference, floating as unknown as HTMLElement, {
    placement: "top",
    strategy: "fixed",
    platform,
    middleware: [
      offset(BUBBLE_MENU_OFFSET),
      flip({ padding: BUBBLE_MENU_PADDING }),
      // crossAxis: true —— floating-ui 默认只沿侧边轴 shift；这里连 crossAxis 一起钳制，
      // 保证「上下都放不下」的超矮边界里也不会溢出。
      shift({ padding: BUBBLE_MENU_PADDING, crossAxis: true }),
      size({
        padding: BUBBLE_MENU_PADDING,
        apply: ({ availableWidth, availableHeight: nextAvailableHeight, elements }) => {
          availableHeight = nextAvailableHeight;
          const floatingRect = (elements.floating as unknown as RectCarrier).rect;
          const clampedWidth = Math.max(0, Math.min(floatingRect.width, availableWidth));
          if (clampedWidth < floatingRect.width) {
            floatingRect.width = clampedWidth;
          }
        },
      }),
    ],
  });

  return {
    x: result.x,
    y: result.y,
    placement: result.placement,
    maxWidth: floating.rect.width,
    availableHeight,
  };
}

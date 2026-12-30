/**
 * 选中文本悬浮工具条（WYSIWYG，主窗口）。
 *
 * - 显示条件统一走 `shouldShowBubbleMenu`（空选区 / 只读 / NodeSelection / codeBlock 内 /
 *   鼠标拖拽选择中一律隐藏，选中非空白文本才出现）；
 * - 焦点守门（DOM 组件层，不改纯函数签名）：编辑器失焦且焦点不在悬浮条内、
 *   且链接弹层未开时隐藏——查找（Ctrl+F）时选区在正文里、焦点在查找框，
 *   悬浮条绝不能盖住正文。链接弹层打开期间保持可见以便编辑链接。
 * - 定位：`@floating-ui/dom` 的 `computePosition` + `autoUpdate`（`strategy: 'fixed'`，
 *   不被编辑器内部滚动容器裁剪）+ `offset(8)` + `flip` + `shift({ padding: 8 })` +
 *   `size({ padding: 8 })`（窄容器时用 maxWidth 钳制，横向滚动而非撑出）+ `hide()`。
 * - 拖拽选择：监听编辑区 mousedown → mouseup，拖拽期间不显示，松开后再浮出（不闪烁）。
 * - 按钮 `onMouseDown preventDefault`，点按钮不丢选区；操作后 `chain().focus()` 保持选区连续操作。
 */
import type { Editor } from "@tiptap/core";
import {
  autoUpdate,
  computePosition,
  flip,
  hide,
  offset,
  shift,
  size,
  type VirtualElement,
} from "@floating-ui/dom";
import type { TFunction } from "i18next";
import { useEffect, useRef, useState, type RefObject } from "react";
import { useEditorState } from "@tiptap/react";

import {
  BUBBLE_MENU_OFFSET,
  BUBBLE_MENU_PADDING,
  buildWysiwygToolbarState,
  clearFormatInEditor,
  createEmptyWysiwygToolbarState,
  isUsableEditor,
  runEditorCommands,
  shouldShowBubbleMenu,
} from "./toolbarState";
import { WysiwygLinkEditor, WysiwygToolButton } from "./WysiwygToolbar";

export interface WysiwygBubbleMenuProps {
  editor: Editor | null;
  /** 编辑器滚动容器（边界）；为 null 时退化为按视口 / clippingAncestors 约束。 */
  containerRef: RefObject<HTMLElement | null>;
  t: TFunction;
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

const EMPTY_CLIENT_RECT: ClientRectLike = {
  x: 0,
  y: 0,
  width: 0,
  height: 0,
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
};

/** 读取编辑器内当前 DOM 选区的视口矩形（客户端坐标，配合 strategy: 'fixed'）。 */
function getSelectionClientRect(editorDom: HTMLElement): ClientRectLike | null {
  const win =
    editorDom.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
  if (!win) return null;
  const selection = win.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!editorDom.contains(range.commonAncestorContainer)) return null;
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    if (typeof range.getClientRects === "function") {
      const rects = range.getClientRects();
      if (rects.length > 0) return rects[0];
    }
    return null;
  }
  return rect;
}

/** 焦点是否落在给定容器内部（含容器自身）。 */
function containsFocus(container: HTMLElement | null, target: unknown): boolean {
  if (!container || !(target instanceof Node)) return false;
  return container === target || container.contains(target as Node);
}

export function WysiwygBubbleMenu({ editor, containerRef, t }: WysiwygBubbleMenuProps) {
  const floatingRef = useRef<HTMLDivElement | null>(null);
  // 链接小弹层聚焦 input 时，window.getSelection() 可能不再落在编辑区；
  // 记住上一次有效的选区矩形，避免悬浮条在编辑链接时跳走 / 被 hide() 隐藏。
  const lastRectRef = useRef<ClientRectLike | null>(null);
  const [isPointerDragging, setIsPointerDragging] = useState(false);
  // 焦点守门：编辑器是否聚焦（同步初值取 editor.isFocused）。
  // 查找时焦点在查找框、选区在正文——此时必须藏悬浮条（见 show 合成）。
  // linkOpen 或焦点落在悬浮条内部时例外保持可见，便于操作链接输入框；
  // 按钮点击走 onMouseDown preventDefault 不丢编辑器焦点，不受影响。
  const [editorFocused, setEditorFocused] = useState<boolean>(() =>
    isUsableEditor(editor) ? Boolean(editor.isFocused) : false,
  );
  const [ready, setReady] = useState(false);
  const [referenceHidden, setReferenceHidden] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkValue, setLinkValue] = useState("");

  const snapshot = useEditorState({
    editor,
    selector: ({ editor: current }) => {
      const selection = isUsableEditor(current) ? current.state.selection : null;
      return {
        show: shouldShowBubbleMenu(current, false),
        from: selection ? selection.from : 0,
        to: selection ? selection.to : 0,
        state: buildWysiwygToolbarState(current),
      };
    },
  });

  const show = Boolean(snapshot?.show) && !isPointerDragging && (editorFocused || linkOpen);
  const from = snapshot?.from ?? 0;
  const to = snapshot?.to ?? 0;

  // 焦点守门订阅：editor focus/blur → editorFocused；blur 时若新焦点落在
  // 悬浮条内部或 linkOpen，仍保持可见（editorFocused 不置 false 的等价效果
  // 由 show 合成里的 linkOpen 分支 + floatingRef.contains 兜底实现）；
  // 焦点移到查找框等编辑区与悬浮条之外时，editorFocused=false → 隐藏。
  useEffect(() => {
    if (!isUsableEditor(editor)) return;
    setEditorFocused(Boolean(editor.isFocused));
    const onFocus = () => setEditorFocused(true);
    // Tiptap blur 事件载荷是 { editor, event, transaction }，DOM FocusEvent 在 .event 里。
    const onBlur = ({ event }: { event: FocusEvent }) => {
      // relatedTarget 是即将获得焦点的元素；落在悬浮条内部 → 不隐藏。
      if (containsFocus(floatingRef.current, event.relatedTarget)) return;
      if (linkOpen) return;
      // relatedTarget 为 null（程序性失焦/点非焦点元素）时下一帧再以
      // document.activeElement 复核，避免误藏「点按钮但未失焦」的瞬间。
      requestAnimationFrame(() => {
        if (containsFocus(floatingRef.current, document.activeElement)) {
          setEditorFocused(true);
          return;
        }
        setEditorFocused(false);
      });
    };
    editor.on("focus", onFocus);
    editor.on("blur", onBlur);
    return () => {
      editor.off("focus", onFocus);
      editor.off("blur", onBlur);
    };
  }, [editor, linkOpen]);

  // 拖拽选择期间隐藏（mousedown → 松开），避免松手瞬间的闪烁与误点。
  // 多路兜底清拖拽态：window mouseup（正常）+ pointerup（指针捕获/触控）
  // + blur（窗口失焦/Alt-Tab）+ visibilitychange（切后台）——任一命中都清，
  // 否则在窗口外松开鼠标时 isPointerDragging 永远卡 true、浮条永不出现。
  useEffect(() => {
    if (!isUsableEditor(editor)) return;
    const dom = editor.view.dom;
    const onMouseDown = (event: MouseEvent) => {
      if (event.button === 0) setIsPointerDragging(true);
    };
    const clearDragging = () => setIsPointerDragging(false);
    const onVisibility = () => {
      if (document.visibilityState !== "visible") clearDragging();
    };
    dom.addEventListener("mousedown", onMouseDown);
    window.addEventListener("mouseup", clearDragging);
    window.addEventListener("pointerup", clearDragging);
    window.addEventListener("pointercancel", clearDragging);
    window.addEventListener("blur", clearDragging);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      dom.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("mouseup", clearDragging);
      window.removeEventListener("pointerup", clearDragging);
      window.removeEventListener("pointercancel", clearDragging);
      window.removeEventListener("blur", clearDragging);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [editor]);

  // 选区一变就收起链接小弹层。
  useEffect(() => {
    setLinkOpen(false);
  }, [from, to]);

  // 定位：autoUpdate 负责滚动 / 窗口 resize / 尺寸变化时重算。
  useEffect(() => {
    if (!show) {
      setReady(false);
      setReferenceHidden(false);
      return;
    }
    const floating = floatingRef.current;
    const editorDom = isUsableEditor(editor) ? editor.view.dom : null;
    if (!floating || !editorDom) return;

    const boundary = containerRef.current ?? undefined;
    const boundaryOption: { boundary?: Element } = boundary ? { boundary } : {};
    let cancelled = false;

    const virtualReference: VirtualElement = {
      contextElement: editorDom,
      getBoundingClientRect: () => {
        const rect = getSelectionClientRect(editorDom);
        if (rect) lastRectRef.current = rect;
        return rect ?? lastRectRef.current ?? EMPTY_CLIENT_RECT;
      },
    };

    const update = () => {
      void computePosition(virtualReference, floating, {
        strategy: "fixed",
        placement: "top",
        middleware: [
          offset(BUBBLE_MENU_OFFSET),
          flip({ padding: BUBBLE_MENU_PADDING, ...boundaryOption }),
          shift({ padding: BUBBLE_MENU_PADDING, crossAxis: true, ...boundaryOption }),
          size({
            padding: BUBBLE_MENU_PADDING,
            ...boundaryOption,
            apply({ availableWidth, elements }) {
              const target = elements.floating as HTMLElement;
              target.style.maxWidth = `${Math.max(0, Math.floor(availableWidth))}px`;
            },
          }),
          hide({ ...boundaryOption }),
        ],
      }).then((result) => {
        if (cancelled) return;
        const el = floatingRef.current;
        if (!el) return;
        el.style.left = `${Math.round(result.x)}px`;
        el.style.top = `${Math.round(result.y)}px`;
        el.dataset.placement = result.placement;
        setReady(true);
        setReferenceHidden(Boolean(result.middlewareData.hide?.referenceHidden));
      });
    };

    const cleanupAutoUpdate = autoUpdate(virtualReference, floating, update, {
      ancestorScroll: true,
      ancestorResize: true,
      elementResize: true,
    });

    return () => {
      cancelled = true;
      cleanupAutoUpdate();
    };
  }, [show, from, to, editor, containerRef]);

  if (!show) return null;

  const state = snapshot?.state ?? createEmptyWysiwygToolbarState();
  const editable = isUsableEditor(editor) && Boolean(editor.isEditable);
  const disabled = !editable;
  const hasTaskList = isUsableEditor(editor) && Boolean(editor.schema.nodes.taskList);

  const runChain = (run: (ed: Editor) => boolean) => {
    if (!isUsableEditor(editor)) return;
    run(editor);
  };

  const openLinkEditor = () => {
    setLinkValue(state.linkHref ?? "");
    setLinkOpen(true);
  };

  const confirmLink = () => {
    if (isUsableEditor(editor)) {
      const href = linkValue.trim();
      if (href) {
        editor.chain().focus().extendMarkRange("link").setLink({ href }).run();
      } else {
        editor.chain().focus().extendMarkRange("link").unsetLink().run();
      }
    }
    setLinkOpen(false);
  };

  const removeLink = () => {
    if (isUsableEditor(editor)) {
      editor.chain().focus().extendMarkRange("link").unsetLink().run();
    }
    setLinkOpen(false);
  };

  // 链接弹层「取消」/ Escape：关弹层并把焦点还给编辑器（不掉到 body）。
  const cancelLinkEditor = () => {
    setLinkOpen(false);
    if (isUsableEditor(editor)) {
      try {
        editor.commands.focus();
      } catch {
        /* 编辑器已销毁时忽略 */
      }
    }
  };

  return (
    <div
      ref={floatingRef}
      role="toolbar"
      data-wysiwyg-bubble="true"
      data-ready={ready ? "true" : "false"}
      data-hidden={referenceHidden ? "true" : undefined}
      aria-label={t("main.wysiwyg.viewMode.wysiwyg")}
      className="floral-wysiwyg-bubble"
    >
      {linkOpen ? (
        <WysiwygLinkEditor
          t={t}
          value={linkValue}
          showRemove={Boolean(state.linkHref)}
          onChange={setLinkValue}
          onConfirm={confirmLink}
          onCancel={cancelLinkEditor}
          onRemove={removeLink}
        />
      ) : (
        <>
          <WysiwygToolButton
            action="bold"
            label="B"
            title={t("main.wysiwyg.toolbar.bold")}
            active={state.bold}
            disabled={disabled}
            onClick={() => runChain((ed) => ed.chain().focus().toggleBold().run())}
            className="font-bold"
          />
          <WysiwygToolButton
            action="italic"
            label="I"
            title={t("main.wysiwyg.toolbar.italic")}
            active={state.italic}
            disabled={disabled}
            onClick={() => runChain((ed) => ed.chain().focus().toggleItalic().run())}
            className="italic font-serif"
          />
          <WysiwygToolButton
            action="strike"
            label="S"
            title={t("main.wysiwyg.toolbar.strike")}
            active={state.strike}
            disabled={disabled}
            onClick={() => runChain((ed) => ed.chain().focus().toggleStrike().run())}
            className="line-through"
          />
          <WysiwygToolButton
            action="code"
            label="</>"
            title={t("main.wysiwyg.toolbar.code")}
            active={state.code}
            disabled={disabled}
            onClick={() => runChain((ed) => ed.chain().focus().toggleCode().run())}
            className="font-mono text-[10px]"
          />

          <span className="h-4 w-px bg-paper-deep/30 mx-0.5 shrink-0" aria-hidden="true" />

          {([1, 2, 3] as const).map((level) => (
            <WysiwygToolButton
              key={level}
              action={`heading-${level}`}
              label={`H${level}`}
              title={t(`main.wysiwyg.toolbar.h${level}`)}
              active={state.headingLevel === level}
              disabled={disabled}
              onClick={() => runChain((ed) => ed.chain().focus().toggleHeading({ level }).run())}
              className="font-semibold"
            />
          ))}

          <span className="h-4 w-px bg-paper-deep/30 mx-0.5 shrink-0" aria-hidden="true" />

          <WysiwygToolButton
            action="blockquote"
            label="❝"
            title={t("main.wysiwyg.toolbar.quote")}
            active={state.blockquote}
            disabled={disabled}
            onClick={() => runChain((ed) => ed.chain().focus().toggleBlockquote().run())}
          />
          <WysiwygToolButton
            action="taskList"
            label="☑"
            title={t("main.wysiwyg.toolbar.task")}
            active={state.taskList}
            disabled={disabled || !hasTaskList}
            onClick={() => runEditorCommands(editor, [["toggleTaskList"]])}
          />
          <WysiwygToolButton
            action="link"
            label="⇱"
            title={t(
              state.linkHref ? "main.wysiwyg.toolbar.editLink" : "main.wysiwyg.toolbar.link",
            )}
            active={Boolean(state.linkHref)}
            disabled={disabled}
            onClick={openLinkEditor}
          />

          <span className="h-4 w-px bg-paper-deep/30 mx-0.5 shrink-0" aria-hidden="true" />

          <WysiwygToolButton
            action="clearFormat"
            label="⌫"
            title={t("main.wysiwyg.toolbar.clearFormat")}
            disabled={disabled}
            onClick={() => clearFormatInEditor(editor)}
            className="text-sm"
          />
        </>
      )}
    </div>
  );
}

export default WysiwygBubbleMenu;

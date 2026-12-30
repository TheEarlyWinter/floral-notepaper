/**
 * 主窗口所见即所得编辑器外壳（Wave 3 总装）。
 *
 * 职责边界：
 * - 装配 useWysiwygEditor（无脏标状态桥）+ WysiwygToolbar + WysiwygBubbleMenu + EditorContent；
 * - 滚动容器同时承担 outline 高亮（scrollContainerRef）与 CSS.highlights 命中高亮挂载点；
 * - 图片粘贴/拖拽/工具栏选图共用 uploadPastedImagesForWysiwyg 一套上传链路，
 *   切笔记防插错（getCurrentNoteId 复核）与外部文件拦截都在该函数内；
 * - 对外通过 forwardRef 暴露完整 WysiwygEditorHandle（含 insertImage 与 find API）。
 *
 * 脏标纪律：useWysiwygEditor 的 onUserMarkdownChange 只在真实编辑时回调一次，
 * 本组件只透传 onUserMarkdownChange 上层（setContent + markDirty），自己不标脏。
 */
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  type ClipboardEvent,
  type DragEvent,
  type FocusEvent,
  type RefObject,
} from "react";
import type { TFunction } from "i18next";
import { EditorContent } from "@tiptap/react";
import { showToast } from "../../components/Toast";
import type { NoteMetadata } from "../notes/types";
import { getErrorMessage } from "../notes/api";
import { useWysiwygEditor } from "./useWysiwygEditor";
import { WysiwygToolbar } from "./WysiwygToolbar";
import { WysiwygBubbleMenu } from "./WysiwygBubbleMenu";
import {
  collectImageFilesFromClipboard,
  collectImageFilesFromDataTransfer,
  uploadPastedImagesForWysiwyg,
} from "./useWysiwygImagePaste";
import type { WysiwygEditorHandle } from "./types";

/**
 * 本组件对外暴露的完整句柄：在冻结的 WysiwygEditorHandle 基础上补齐
 * insertImage（任务书明确要求 forwardRef 暴露它；冻结类型内暂无该字段，
 * 故在此本地扩展，避免改动 types.ts）。
 */
export type WysiwygEditorHandleWithImage = WysiwygEditorHandle & {
  /** 插入单张图片；返回真实成功与否（编辑器未就绪/视图已卸载时为 false）。 */
  insertImage: (src: string, alt?: string) => boolean;
  /**
   * 在当前选区按序插入多张图片（单次事务生成多个规范 image 节点）。
   * 返回是否全部插入成功；任一失败返回 false（不产生把多行 Markdown 塞进单个 src 的损坏节点）。
   */
  insertImages: (relativePaths: readonly string[]) => boolean;
};

export interface WysiwygEditorProps {
  t: TFunction;
  /** 当前 Markdown（唯一真相源，来自 useNoteState.content）。 */
  content: string;
  /** 用户真实编辑 → 上层 setContent + markDirty（本组件不重复标脏）。 */
  onUserMarkdownChange: (markdown: string) => void;
  /** 双链点击打开笔记。 */
  onOpenWikiLink?: (target: string) => void;
  /** sourceBlock 双击 → 切源码模式并跳行。 */
  onRequestSourceEdit?: (startLine: number, endLine: number) => void;
  /** 当前笔记 ID（图片上传目录 + 切笔记防错校验用）。 */
  noteId: string | null;
  /** 外部文件禁止内置图片上传（与 textarea 版 disabled:isExternal 同语义）。 */
  isExternal?: boolean;
  /** 工作区搜索命中偏移：编辑器就绪后跳转选区并清除 pending。 */
  pendingHitOffset?: number | null;
  onPendingHitOffsetConsumed?: () => void;
  /** 工具栏/悬浮条隐藏条件（沿用 EditorPane 现有口径）。 */
  focusMode?: boolean;
  settingsOpen?: boolean;
  aboutOpen?: boolean;
  fontSize: number;
  imageBaseDir: string | null;
  externalImageBaseDir: string | null;
  externalFilePath?: string;
  /** 可链接笔记列表（[[ 自动补全数据源）。 */
  notes?: NoteMetadata[];
  /** 取当前笔记 ID（图片保存完成后复核仍是发起笔记）；缺省回退 noteId prop。 */
  getCurrentNoteId?: () => string | null;
  /** 图片压缩（与设置项对齐，透传给 uploadPastedImagesForWysiwyg）。 */
  compressWebp?: boolean;
  compressQuality?: number;
  /** 显示图片插入失败提示（缺省 showToast）。 */
  onImageError?: (message: string) => void;
  /** 编辑器滚动容器 ref（OutlinePanel 高亮 + BubbleMenu 边界）。 */
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
  /** 切笔记世代键：配合 selectedId 变化在父层 key 重建，杜绝跨笔记 undo 串扰。 */
  noteTransitionKey?: number;
  /** 编辑面失焦回调（挂在滚动容器上，contentEditable 的 focusout 会冒泡至此）。 */
  onBlur?: (event: FocusEvent<HTMLElement>) => void;
}

function rebuildImageRaw(src: string, alt: string): string {
  const safeSrc = /[\s()]/.test(src) ? `<${src}>` : src;
  return `![${alt}](${safeSrc})`;
}

/**
 * 纯函数：按相对路径在编辑器选区插入图片节点。
 * 导出供测试直接断言插入的 attrs（含 raw 与相对路径绝不被改写）。
 */
export function insertImageNodeAtSelection(
  editor: {
    schema: {
      nodes: Record<string, { create: (attrs: Record<string, unknown>) => unknown } | undefined>;
    };
    state: { selection: { from: number; to: number } };
    view: { dispatch: (tr: unknown) => void } | undefined;
    chain: () => { focus: () => { insertContent: (content: unknown) => { run: () => boolean } } };
  } | null,
  src: string,
  alt = "",
): boolean {
  if (!editor) return false;
  const nodeType = editor.schema.nodes.image;
  if (!nodeType) return false;
  try {
    return Boolean(
      editor
        .chain()
        .focus()
        .insertContent({
          type: "image",
          attrs: { src, alt, title: null, raw: rebuildImageRaw(src, alt) },
        })
        .run(),
    );
  } catch {
    return false;
  }
}

/**
 * 纯函数：在当前选区一次性插入多张图片节点（单次事务，onUpdate 只回调一次）。
 * 每张图各自生成独立的 image 节点（src 为干净相对路径），绝不把多行 Markdown 整串当 src。
 * 空数组 / 编辑器未就绪 / 无 image 节点类型时返回 false。
 */
export function insertImageNodesAtSelection(
  editor: {
    schema: {
      nodes: Record<string, { create: (attrs: Record<string, unknown>) => unknown } | undefined>;
    };
    state: { selection: { from: number; to: number } };
    view: { dispatch: (tr: unknown) => void } | undefined;
    chain: () => { focus: () => { insertContent: (content: unknown) => { run: () => boolean } } };
  } | null,
  relativePaths: readonly string[],
): boolean {
  if (!editor) return false;
  if (!editor.schema.nodes.image) return false;
  const cleanPaths = relativePaths.filter(
    (path) => typeof path === "string" && path.trim().length > 0,
  );
  if (cleanPaths.length === 0) return false;
  try {
    const nodes = cleanPaths.map((src) => ({
      type: "image",
      attrs: { src, alt: "", title: null, raw: rebuildImageRaw(src, "") },
    }));
    return Boolean(editor.chain().focus().insertContent(nodes).run());
  } catch {
    return false;
  }
}

export const WysiwygEditor = forwardRef<WysiwygEditorHandleWithImage, WysiwygEditorProps>(
  function WysiwygEditor(props, ref) {
    const {
      t,
      content,
      onUserMarkdownChange,
      onOpenWikiLink,
      onRequestSourceEdit,
      noteId,
      isExternal = false,
      pendingHitOffset = null,
      onPendingHitOffsetConsumed,
      focusMode = false,
      settingsOpen = false,
      aboutOpen = false,
      fontSize,
      imageBaseDir,
      externalImageBaseDir,
      externalFilePath,
      notes,
      getCurrentNoteId,
      compressWebp = true,
      compressQuality = 0.85,
      onImageError,
      scrollContainerRef,
      noteTransitionKey = 0,
      onBlur,
    } = props;

    const hidden = focusMode || settingsOpen || aboutOpen;
    const internalScrollRef = useRef<HTMLDivElement | null>(null);
    const effectiveScrollRef = scrollContainerRef ?? internalScrollRef;
    const fileInputRef = useRef<HTMLInputElement | null>(null);

    // 占位文案透传给 useWysiwygEditor（并发线程补充可选字段 placeholder；
    // 用交叉类型局部声明，字段尚未落盘时也不破坏类型检查，落盘后自然衔接）。
    const wysiwygEditorOptions: Parameters<typeof useWysiwygEditor>[0] & { placeholder?: string } =
      {
        content,
        onUserMarkdownChange,
        onOpenWikiLink,
        onRequestSourceEdit,
        imageBaseDir: imageBaseDir ?? undefined,
        externalImageBaseDir: externalImageBaseDir ?? undefined,
        externalFilePath,
        notes,
        noteId,
        editable: Boolean(noteId),
        placeholder: t("main.wysiwyg.placeholder", { defaultValue: "开始写作……" }),
      };
    const { editor, handle } = useWysiwygEditor(wysiwygEditorOptions);

    const noteIdRef = useRef(noteId);
    noteIdRef.current = noteId;
    const getCurrentNoteIdRef = useRef(getCurrentNoteId);
    getCurrentNoteIdRef.current = getCurrentNoteId;
    const resolveCurrentNoteId = useCallback(
      () => getCurrentNoteIdRef.current?.() ?? noteIdRef.current,
      [],
    );

    const insertImage = useCallback(
      (src: string, alt = "") => insertImageNodeAtSelection(editor as never, src, alt),
      [editor],
    );

    const insertImages = useCallback(
      (relativePaths: readonly string[]) =>
        insertImageNodesAtSelection(editor as never, relativePaths),
      [editor],
    );

    useImperativeHandle(ref, () => {
      const base: WysiwygEditorHandle = handle ?? {
        focus: () => undefined,
        undo: () => false,
        redo: () => false,
        setMarkdown: () => undefined,
        getMarkdown: () => content,
        insertWikiLink: () => undefined,
        setSelectionByMarkdownOffset: () => undefined,
        markdownLength: () => content.length,
        find: {
          navigateToMarkdownRange: () => undefined,
          replaceAllMarkdownRanges: () => undefined,
          getSelectionText: () => "",
          markdownLength: () => content.length,
        },
      };
      return {
        ...base,
        insertImage,
        insertImages,
        focus: () => {
          if (handle) {
            handle.focus();
          } else {
            editor?.commands.focus();
          }
        },
      };
    }, [content, editor, handle, insertImage, insertImages]);

    // 工作区搜索命中：编辑器就绪后跳转选区并清除 pending（仅消费一次）。
    const consumedPendingRef = useRef<number | null>(null);
    useEffect(() => {
      if (!handle || pendingHitOffset == null || pendingHitOffset < 0) return;
      if (consumedPendingRef.current === pendingHitOffset) return;
      consumedPendingRef.current = pendingHitOffset;
      handle.setSelectionByMarkdownOffset(pendingHitOffset);
      onPendingHitOffsetConsumed?.();
    }, [handle, onPendingHitOffsetConsumed, pendingHitOffset]);

    const reportImageError = useCallback(
      (message: string) => {
        if (onImageError) {
          onImageError(message);
        } else {
          showToast(message);
        }
      },
      [onImageError],
    );

    const uploadImages = useCallback(
      async (files: readonly File[]) => {
        if (files.length === 0) return;
        const originNoteId = resolveCurrentNoteId();
        // 上传完成但插入失败（如异步期间切到 edit 模式导致编辑器卸载）时
        // 不静默产生孤儿文件：收集失败路径并在末尾明确提示。
        const failedPaths: string[] = [];
        await uploadPastedImagesForWysiwyg({
          files,
          noteId: originNoteId,
          isExternal,
          getCurrentNoteId: resolveCurrentNoteId,
          compressWebp,
          compressQuality,
          onInsertImage: (relativePath) => {
            if (!insertImage(relativePath)) failedPaths.push(relativePath);
          },
          onError: reportImageError,
          t,
        });
        if (failedPaths.length > 0) {
          reportImageError(
            t("main.wysiwyg.image.insertFailed", {
              defaultValue:
                "图片已保存但未能插入当前编辑器（可能已切换视图），请重新插入：{{path}}",
              path: failedPaths.join("、"),
            }),
          );
        }
      },
      [
        resolveCurrentNoteId,
        insertImage,
        isExternal,
        compressWebp,
        compressQuality,
        reportImageError,
        t,
      ],
    );

    const handlePaste = useCallback(
      (event: ClipboardEvent<HTMLDivElement>) => {
        const files = collectImageFilesFromClipboard(event.clipboardData?.items);
        if (files.length === 0) return;
        event.preventDefault();
        void uploadImages(files).catch((error) => {
          if (onImageError) onImageError(getErrorMessage(error));
          else showToast(getErrorMessage(error));
        });
      },
      [uploadImages, onImageError],
    );

    const handleDrop = useCallback(
      (event: DragEvent<HTMLDivElement>) => {
        const files = collectImageFilesFromDataTransfer(event.dataTransfer);
        if (files.length === 0) return;
        event.preventDefault();
        void uploadImages(files).catch((error) => {
          if (onImageError) onImageError(getErrorMessage(error));
          else showToast(getErrorMessage(error));
        });
      },
      [uploadImages, onImageError],
    );

    const handleFileInputChange = useCallback(
      (event: React.ChangeEvent<HTMLInputElement>) => {
        const files = Array.from(event.target.files ?? []);
        event.target.value = "";
        if (files.length === 0) return;
        void uploadImages(files).catch((error) => {
          if (onImageError) onImageError(getErrorMessage(error));
          else showToast(getErrorMessage(error));
        });
      },
      [uploadImages, onImageError],
    );

    const handleInsertImageClick = useCallback(() => {
      fileInputRef.current?.click();
    }, []);

    const handleTriggerWikiLink = useCallback(() => {
      if (!editor) return;
      editor.chain().focus().insertContent("[[").run();
    }, [editor]);

    const editorDomStyle = useMemo(
      () =>
        ({
          fontSize: `${fontSize}px`,
          fontFamily: "var(--editor-font-family)",
          lineHeight: "var(--editor-line-height)",
        }) as React.CSSProperties,
      [fontSize],
    );

    return (
      <div className="flex flex-col min-h-0 flex-1">
        <WysiwygToolbar
          editor={editor}
          t={t}
          hidden={hidden}
          onInsertImageClick={handleInsertImageClick}
          onTriggerWikiLink={handleTriggerWikiLink}
        />
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          aria-hidden="true"
          tabIndex={-1}
          onChange={handleFileInputChange}
        />
        <div
          ref={effectiveScrollRef}
          data-testid="wysiwyg-scroll-container"
          onPaste={handlePaste}
          onDrop={handleDrop}
          onDragOver={(event) => {
            if (collectImageFilesFromDataTransfer(event.dataTransfer).length > 0) {
              event.preventDefault();
            }
          }}
          className="flex-1 overflow-y-auto px-5 pb-4"
          onBlur={onBlur}
        >
          <div
            className="floral-wysiwyg-editor w-full"
            style={{
              ...editorDomStyle,
              maxWidth: "var(--editor-max-width)",
              margin: "0 auto",
            }}
            data-note-transition-key={noteTransitionKey}
          >
            <EditorContent editor={editor} />
          </div>
        </div>
        <WysiwygBubbleMenu editor={editor} containerRef={effectiveScrollRef} t={t} />
      </div>
    );
  },
);

export default WysiwygEditor;

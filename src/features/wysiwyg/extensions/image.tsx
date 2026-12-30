/**
 * image 节点（行内原子）。
 *
 * 铁律：`src` / `raw` 永远是 Markdown 原文（如 `images/{noteId}/xxx.webp`），
 * NodeView 的 `<img src>` 经 `resolveMarkdownImageSrc` /
 * `resolveExternalRelativeImagePath` + `cacheExternalMarkdownImage` 解析，
 * convertFileSrc 的资产 URL **绝不写回** attrs（否则 `indexOf(images/...)`
 * 的引用清理会误删文件）。
 *
 * 完全复用 `src/features/markdown/imageSrc.ts` 与 `MarkdownPreview` 同语义，
 * 不修改 `imageSrc.ts` / `MarkdownPreview.tsx`。
 */

import { Node, mergeAttributes } from "@tiptap/core";
import type { ChainedCommands, NodeViewProps } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer } from "@tiptap/react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { convertFileSrc as tauriConvertFileSrc } from "@tauri-apps/api/core";

import { cacheExternalMarkdownImage } from "../../notes/api";
import { resolveExternalRelativeImagePath, resolveMarkdownImageSrc } from "../../markdown/imageSrc";
import type { ImageAttrs } from "../types";

export interface ImageExtensionOptions {
  /** 笔记内图片根目录（`images/` 前缀解析用）；undefined 时原样走浏览器。 */
  imageBaseDir?: string;
  /** 外部文件所在目录（外部相对路径解析用）。 */
  externalImageBaseDir?: string;
  /** 外部文件完整路径（缓存键，与 MarkdownPreview 同语义）。 */
  externalFilePath?: string;
  /** convertFileSrc 注入点（Tauri 环境默认用真实实现；测试可注入假实现）。 */
  convertFileSrc?: (path: string) => string;
}

/**
 * 默认 convertFileSrc：直接用 Tauri 真实实现（本地 images/{noteId}/... 与外部缓存图
 * 在真机 WebView2 靠它转 asset:// 才能出图）。无 Tauri 运行时（vitest node / 浏览器预览）
 * import 本身安全（@tauri-apps/api/core 在非 Tauri 环境只是普通 JS 模块），
 * 构造 URL 失败时 try/catch 回退恒等函数，绝不把 asset URL 写回 src/raw。
 */
function defaultConvertFileSrc(path: string): string {
  try {
    return tauriConvertFileSrc(path);
  } catch {
    return path;
  }
}

function rebuildRaw(src: string, alt: string, title: string | null): string {
  const safeSrc = /[\s()]/.test(src) ? `<${src}>` : src;
  const titlePart = title ? ` "${title.replace(/"/g, '\\"')}"` : "";
  return `![${alt}](${safeSrc}${titlePart})`;
}

function ImageView(props: NodeViewProps) {
  const { node, editor } = props;
  const { t } = useTranslation();
  const attrs = node.attrs as unknown as ImageAttrs;
  const options = (editor.extensionManager.extensions.find((e) => e.name === "image")?.options ??
    {}) as ImageExtensionOptions;
  const convertFileSrc = options.convertFileSrc ?? defaultConvertFileSrc;
  const { src, alt } = attrs;

  const [resolvedSrc, setResolvedSrc] = useState<string | null>(() =>
    options.externalImageBaseDir && options.externalFilePath
      ? null
      : resolveMarkdownImageSrc(src, options.imageBaseDir, convertFileSrc),
  );

  useEffect(() => {
    let cancelled = false;
    if (options.externalImageBaseDir && options.externalFilePath && src) {
      const externalPath = resolveExternalRelativeImagePath(options.externalImageBaseDir, src);
      if (!externalPath) {
        setResolvedSrc("");
        return () => {
          cancelled = true;
        };
      }
      setResolvedSrc(null);
      cacheExternalMarkdownImage(options.externalFilePath, externalPath)
        .then((cachedPath) => {
          if (!cancelled) setResolvedSrc(convertFileSrc(cachedPath));
        })
        .catch(() => {
          if (!cancelled) setResolvedSrc("");
        });
      return () => {
        cancelled = true;
      };
    }
    setResolvedSrc(resolveMarkdownImageSrc(src, options.imageBaseDir, convertFileSrc));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.externalFilePath, options.externalImageBaseDir, options.imageBaseDir, src]);

  const isSelected = Boolean((props as { selected?: boolean }).selected);

  return (
    <NodeViewWrapper
      as="span"
      className={`image-node${isSelected ? " selected" : ""}`}
      contentEditable={false}
      data-image-src={src}
    >
      {resolvedSrc === null ? (
        <span className="markdown-image-loading">
          {t("main.wysiwyg.image.loading", { defaultValue: "正在加载本地图片" })}
        </span>
      ) : resolvedSrc === "" ? (
        <span className="markdown-image-blocked">
          {t("main.wysiwyg.image.blocked", { defaultValue: "已阻止或无法加载图片" })}
        </span>
      ) : (
        <img
          src={resolvedSrc}
          alt={alt ?? ""}
          loading="eager"
          decoding="async"
          className="wysiwyg-image"
          draggable={false}
        />
      )}
    </NodeViewWrapper>
  );
}

export const WysiwygImage = Node.create<ImageExtensionOptions>({
  name: "image",

  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  draggable: true,

  addOptions() {
    return {};
  },

  addAttributes() {
    return {
      src: { default: "" },
      alt: { default: "" },
      title: { default: null },
      raw: {
        default: "",
        parseHTML: () => null,
        renderHTML: () => ({}),
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: "span[data-image-src]",
        getAttrs: (element) => {
          const el = element as HTMLElement;
          const src = el.getAttribute("data-image-src") ?? "";
          const img = el.querySelector("img");
          const alt = img?.getAttribute("alt") ?? "";
          const title = img?.getAttribute("title") ?? null;
          return { src, alt, title, raw: rebuildRaw(src, alt, title) };
        },
      },
      {
        tag: "img",
        getAttrs: (element) => {
          const el = element as HTMLImageElement;
          const src = el.getAttribute("src") ?? "";
          const alt = el.getAttribute("alt") ?? "";
          const title = el.getAttribute("title") ?? null;
          return { src, alt, title, raw: rebuildRaw(src, alt, title) };
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const attrs = node.attrs as unknown as ImageAttrs;
    return [
      "span",
      mergeAttributes(HTMLAttributes, {
        "data-image-src": attrs.src,
        class: "image-node",
        contenteditable: "false",
      }),
      [
        "img",
        {
          src: attrs.src,
          alt: attrs.alt ?? "",
          ...(attrs.title ? { title: attrs.title } : {}),
        },
      ],
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(ImageView);
  },

  addCommands() {
    return {
      insertImage:
        (src: string, alt?: string, title?: string | null) =>
        ({ chain }: { chain: () => ChainedCommands }) =>
          chain()
            .focus()
            .insertContent({
              type: "image",
              attrs: {
                src,
                alt: alt ?? "",
                title: title ?? null,
                raw: rebuildRaw(src, alt ?? "", title ?? null),
              },
            })
            .run(),
    } as never;
  },
});

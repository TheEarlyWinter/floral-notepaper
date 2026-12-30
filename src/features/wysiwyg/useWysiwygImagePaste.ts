import type { TFunction } from "i18next";
import { processImageFile } from "../images/useImagePaste";

// 与 useImagePaste.ts 中 MIME_TO_EXT 保持一致（该常量未导出，这里复制一份小表，
// 避免改动 useImagePaste.ts 影响 NotePad 的现有链路）。
const IMAGE_MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
};

function collectImageFilesFromItems(
  items: DataTransferItemList | readonly DataTransferItem[] | null | undefined,
): File[] {
  if (!items) return [];
  const list: readonly DataTransferItem[] = Array.isArray(items)
    ? items
    : Array.from({ length: items.length }, (_, index) => items[index]);
  const files: File[] = [];
  for (const item of list) {
    if (item && item.kind === "file" && item.type in IMAGE_MIME_TO_EXT) {
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  return files;
}

/** 从粘贴/拖拽的 DataTransfer 中收集图片文件（仅 items 通道，与 textarea 版 getImageFiles 同语义）。 */
export function collectImageFilesFromDataTransfer(
  dataTransfer: DataTransfer | null | undefined,
): File[] {
  return collectImageFilesFromItems(dataTransfer?.items ?? null);
}

/** 从剪贴板 DataTransferItemList（或数组形态）中收集图片文件。 */
export function collectImageFilesFromClipboard(
  items: DataTransferItemList | readonly DataTransferItem[] | null | undefined,
): File[] {
  return collectImageFilesFromItems(items);
}

export interface UploadPastedImagesForWysiwygOptions {
  files: readonly File[];
  /** 发起粘贴时的笔记 ID（空笔记须由调用方先 ensureNoteSaved 再传入非空值）。 */
  noteId: string | null;
  /** 外部文件禁止内置图片上传（与 textarea 版 disabled:isExternal 同语义）。 */
  isExternal?: boolean;
  /** 返回当前笔记 ID；保存完成后、插入前校验仍等于发起时的 noteId，防止切笔记后插错。 */
  getCurrentNoteId?: () => string | null;
  compressWebp?: boolean;
  compressQuality?: number;
  /** 插入成功一个图片调用一次，参数为原始相对路径（如 images/{noteId}/xxx.webp），绝不是 convertFileSrc URL。 */
  onInsertImage: (relativePath: string) => void;
  onError?: (message: string) => void;
  t?: TFunction;
}

/**
 * 逐个压缩并保存粘贴/拖入的图片，保存完成后立即校验当前笔记仍是发起笔记，
 * 校验通过才通过 onInsertImage 插入（返回实际插入的相对路径列表，顺序与 files 一致）。
 * 处理失败（过大等）经 onError 提示后停止后续文件；已插入的不回滚。
 */
export async function uploadPastedImagesForWysiwyg(
  options: UploadPastedImagesForWysiwygOptions,
): Promise<string[]> {
  const {
    files,
    noteId,
    isExternal = false,
    getCurrentNoteId,
    compressWebp = true,
    compressQuality = 0.85,
    onInsertImage,
    onError,
    t,
  } = options;

  const inserted: string[] = [];
  if (files.length === 0) return inserted;

  if (isExternal) {
    onError?.(
      t?.("main.wysiwyg.image.externalBlocked", {
        defaultValue: "外部文件不支持粘贴/拖入图片，请先将笔记导入应用后再插入图片",
      }) ?? "外部文件不支持粘贴/拖入图片，请先将笔记导入应用后再插入图片",
    );
    return inserted;
  }

  if (!noteId) {
    onError?.(t?.("errors.imagePasteFailed", { defaultValue: "图片粘贴失败" }) ?? "图片粘贴失败");
    return inserted;
  }

  const originNoteId = noteId;
  const stillOnOriginNote = () => !getCurrentNoteId || getCurrentNoteId() === originNoteId;

  try {
    for (const file of files) {
      if (!stillOnOriginNote()) break;
      const relativePath = await processImageFile(
        file,
        originNoteId,
        t,
        compressWebp,
        compressQuality,
      );
      if (!relativePath) continue;
      if (!stillOnOriginNote()) break;
      onInsertImage(relativePath);
      inserted.push(relativePath);
    }
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : (t?.("errors.imagePasteFailed", { defaultValue: "图片粘贴失败" }) ?? "图片粘贴失败");
    onError?.(message);
  }

  return inserted;
}

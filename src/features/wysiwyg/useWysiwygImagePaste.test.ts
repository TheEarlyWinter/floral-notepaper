import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  collectImageFilesFromClipboard,
  collectImageFilesFromDataTransfer,
  uploadPastedImagesForWysiwyg,
} from "./useWysiwygImagePaste";
import { processImageFile } from "../images/useImagePaste";

vi.mock("../images/useImagePaste", () => ({
  processImageFile: vi.fn(),
}));

const mockedProcessImageFile = vi.mocked(processImageFile);

function makeFile(name: string, type: string): File {
  return new File([new Uint8Array(10)], name, { type });
}

function makeDataTransfer(items: DataTransferItem[]): DataTransfer {
  return {
    items,
    files: [],
    types: [],
    effectAllowed: "none",
    dropEffect: "none",
    clearData: vi.fn(),
    getData: vi.fn(() => ""),
    setData: vi.fn(),
    setDragImage: vi.fn(),
  } as unknown as DataTransfer;
}

function makeItem(file: File | null, kind: string, type: string): DataTransferItem {
  return {
    kind,
    type,
    getAsFile: () => file,
    getAsString: vi.fn(),
  } as unknown as DataTransferItem;
}

describe("collectImageFilesFromDataTransfer / clipboard", () => {
  test("collects only supported image files, skipping text items and null files", () => {
    const png = makeFile("a.png", "image/png");
    const txt = makeFile("b.txt", "text/plain");
    const dt = makeDataTransfer([
      makeItem(png, "file", "image/png"),
      makeItem(txt, "file", "text/plain"),
      makeItem(null, "string", "text/plain"),
      makeItem(null, "file", "image/gif"),
    ]);

    const fromDt = collectImageFilesFromDataTransfer(dt);
    expect(fromDt).toEqual([png]);

    const fromClipboard = collectImageFilesFromClipboard(dt.items);
    expect(fromClipboard).toEqual([png]);
  });

  test("returns empty array for null/undefined input", () => {
    expect(collectImageFilesFromDataTransfer(null)).toEqual([]);
    expect(collectImageFilesFromDataTransfer(undefined)).toEqual([]);
    expect(collectImageFilesFromClipboard(null)).toEqual([]);
    expect(collectImageFilesFromClipboard(undefined)).toEqual([]);
  });

  test("accepts a plain array of clipboard items", () => {
    const webp = makeFile("c.webp", "image/webp");
    const items = [makeItem(webp, "file", "image/webp")];
    expect(collectImageFilesFromClipboard(items)).toEqual([webp]);
  });
});

describe("uploadPastedImagesForWysiwyg", () => {
  beforeEach(() => {
    mockedProcessImageFile.mockReset();
    mockedProcessImageFile.mockImplementation(async (file, noteId) => {
      const ext = file.type === "image/png" ? "webp" : "jpg";
      return `images/${noteId}/saved-${file.name}.${ext}`;
    });
  });

  test("blocks external files without saving or inserting", async () => {
    const onInsertImage = vi.fn();
    const onError = vi.fn();
    const inserted = await uploadPastedImagesForWysiwyg({
      files: [makeFile("a.png", "image/png")],
      noteId: "note-external",
      isExternal: true,
      onInsertImage,
      onError,
    });

    expect(inserted).toEqual([]);
    expect(mockedProcessImageFile).not.toHaveBeenCalled();
    expect(onInsertImage).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
    expect(String(onError.mock.calls[0][0])).toContain("外部文件");
  });

  test("inserts each saved relative path in order and never a convertFileSrc URL", async () => {
    const onInsertImage = vi.fn();
    const onError = vi.fn();
    const inserted = await uploadPastedImagesForWysiwyg({
      files: [makeFile("a.png", "image/png"), makeFile("b.jpg", "image/jpeg")],
      noteId: "note-1",
      getCurrentNoteId: () => "note-1",
      compressWebp: true,
      compressQuality: 0.78,
      onInsertImage,
      onError,
    });

    expect(inserted).toEqual(["images/note-1/saved-a.png.webp", "images/note-1/saved-b.jpg.jpg"]);
    expect(onInsertImage.mock.calls.map((call) => call[0])).toEqual(inserted);
    for (const path of inserted) {
      expect(path.startsWith("images/")).toBe(true);
      expect(path).not.toContain("asset://");
      expect(path).not.toContain("convertFileSrc");
    }
    expect(onError).not.toHaveBeenCalled();
    expect(mockedProcessImageFile).toHaveBeenCalledTimes(2);
  });

  test("does not insert when the user switched to another note during save", async () => {
    let currentNoteId: string | null = "note-1";
    mockedProcessImageFile.mockImplementation(async (_file, noteId) => {
      currentNoteId = "note-2";
      return `images/${noteId}/saved-late.webp`;
    });

    const onInsertImage = vi.fn();
    const inserted = await uploadPastedImagesForWysiwyg({
      files: [makeFile("late.png", "image/png")],
      noteId: "note-1",
      getCurrentNoteId: () => currentNoteId,
      onInsertImage,
    });

    expect(inserted).toEqual([]);
    expect(onInsertImage).not.toHaveBeenCalled();
  });

  test("reports failure via onError and keeps already-inserted images", async () => {
    mockedProcessImageFile
      .mockResolvedValueOnce("images/note-1/first.webp")
      .mockRejectedValueOnce(new Error("图片文件过大（上限 20 MB）"));

    const onInsertImage = vi.fn();
    const onError = vi.fn();
    const inserted = await uploadPastedImagesForWysiwyg({
      files: [makeFile("a.png", "image/png"), makeFile("big.png", "image/png")],
      noteId: "note-1",
      onInsertImage,
      onError,
    });

    expect(inserted).toEqual(["images/note-1/first.webp"]);
    expect(onInsertImage).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith("图片文件过大（上限 20 MB）");
  });

  test("skips unsupported files that processImageFile returns null for", async () => {
    mockedProcessImageFile.mockResolvedValue(null);
    const onInsertImage = vi.fn();
    const inserted = await uploadPastedImagesForWysiwyg({
      files: [makeFile("mystery.bin", "application/octet-stream")],
      noteId: "note-1",
      onInsertImage,
    });

    expect(inserted).toEqual([]);
    expect(onInsertImage).not.toHaveBeenCalled();
  });
});

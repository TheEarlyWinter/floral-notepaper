import { describe, expect, test, vi } from "vitest";
import { createNoteHistoryRequestGuard } from "../../components/NoteHistoryPanel";
import type { SaveState } from "./types";
import { isSaveBusyForRefresh, resolveSaveSettleState } from "./useNoteSaveQueue";
import {
  flushBeforeExternalFileLoad,
  insertDroppedImages,
  pollExternalFileChange,
  resolveConfigChangedViewMode,
  shouldApplyExternalFileRefresh,
  type ExternalFilePollOptions,
} from "./useMainWindowSync";
import { resolveRestoreApplyDecision } from "./useNoteOperations";
import { resolveNoteLoadApplyDecision } from "./useNoteState";

describe("resolveSaveSettleState", () => {
  test("keeps 'saving' while nothing changed during an in-flight save", () => {
    expect(resolveSaveSettleState("saving", 3, 3, true)).toBe("saving");
  });

  test("settles to saved / error when revision did not move", () => {
    expect(resolveSaveSettleState("saved", 3, 3, true)).toBe("saved");
    expect(resolveSaveSettleState("error", 3, 3, true)).toBe("error");
  });

  test("stays dirty when a newer edit arrived while saving (even if the write succeeded)", () => {
    expect(resolveSaveSettleState("saved", 3, 4, true)).toBe("dirty");
    expect(resolveSaveSettleState("error", 3, 4, true)).toBe("dirty");
  });

  test("returns null and never touches the current note state after switching away", () => {
    expect(resolveSaveSettleState("saved", 3, 3, false)).toBeNull();
    expect(resolveSaveSettleState("error", 3, 4, false)).toBeNull();
  });
});

describe("isSaveBusyForRefresh", () => {
  test("blocks refresh for dirty / saving / error", () => {
    expect(isSaveBusyForRefresh("dirty")).toBe(true);
    expect(isSaveBusyForRefresh("saving")).toBe(true);
    expect(isSaveBusyForRefresh("error")).toBe(true);
  });

  test("allows refresh when saved or idle", () => {
    expect(isSaveBusyForRefresh("saved")).toBe(false);
    expect(isSaveBusyForRefresh("idle")).toBe(false);
  });
});

describe("native dropped image insertion", () => {
  test("inserts into the origin note and marks dirty through markDirty (bumps editRevision)", async () => {
    const editRevision = { current: 0 };
    let saveState: SaveState = "saved";
    const markDirty = vi.fn(() => {
      editRevision.current += 1;
      saveState = "dirty";
    });
    const insertIntoTextarea = vi.fn(() => true);

    const outcome = await insertDroppedImages({
      originNoteId: "note-a",
      saveImages: async () => ["images/note-a/drop.png"],
      isStillTarget: (id) => id === "note-a" && !false,
      insertIntoTextarea,
      markDirty,
    });

    expect(outcome).toBe("inserted");
    expect(insertIntoTextarea).toHaveBeenCalledWith("![](images/note-a/drop.png)");
    expect(markDirty).toHaveBeenCalledTimes(1);
    expect(editRevision.current).toBe(1);
    expect(saveState).toBe("dirty");
  });

  test("discards the drop when the user switched notes while the image was being copied", async () => {
    let selectedId = "note-a";
    let resolveImages!: (rels: string[]) => void;
    const saveImages = vi.fn(
      () =>
        new Promise<string[]>((resolve) => {
          resolveImages = resolve;
        }),
    );
    const insertIntoTextarea = vi.fn(() => true);
    const onInsertDroppedImage = vi.fn(() => true);
    const markDirty = vi.fn();

    const pending = insertDroppedImages({
      originNoteId: "note-a",
      saveImages,
      isStillTarget: (id) => selectedId === id,
      onInsertDroppedImage,
      insertIntoTextarea,
      markDirty,
    });

    selectedId = "note-b";
    resolveImages(["images/note-a/drop.png"]);
    const outcome = await pending;

    expect(outcome).toBe("discarded");
    expect(onInsertDroppedImage).not.toHaveBeenCalled();
    expect(insertIntoTextarea).not.toHaveBeenCalled();
    expect(markDirty).not.toHaveBeenCalled();
  });

  test("discards the drop when the note became an external file during the async copy", async () => {
    const insertIntoTextarea = vi.fn(() => true);
    const markDirty = vi.fn();
    const outcome = await insertDroppedImages({
      originNoteId: "note-a",
      saveImages: async () => ["images/note-a/drop.png"],
      isStillTarget: () => false,
      insertIntoTextarea,
      markDirty,
    });
    expect(outcome).toBe("discarded");
    expect(insertIntoTextarea).not.toHaveBeenCalled();
    expect(markDirty).not.toHaveBeenCalled();
  });

  test("lets onInsertDroppedImage (WYSIWYG) take over without double-marking dirty", async () => {
    const onInsertDroppedImage = vi.fn(() => true);
    const insertIntoTextarea = vi.fn(() => true);
    const markDirty = vi.fn();

    const outcome = await insertDroppedImages({
      originNoteId: "note-a",
      saveImages: async () => ["images/note-a/a.png", "images/note-a/b.png"],
      isStillTarget: () => true,
      onInsertDroppedImage,
      insertIntoTextarea,
      markDirty,
    });

    expect(outcome).toBe("handled");
    expect(onInsertDroppedImage).toHaveBeenCalledWith(
      "![](images/note-a/a.png)\n![](images/note-a/b.png)",
      "note-a",
      ["images/note-a/a.png", "images/note-a/b.png"],
    );
    expect(insertIntoTextarea).not.toHaveBeenCalled();
    // 编辑器插入节点触发 onUpdate 已精准标脏一次，这里绝不再额外 markDirty。
    expect(markDirty).not.toHaveBeenCalled();
  });

  test("two native dropped images reach the WYSIWYG handler as two clean relative paths with a single dirty", async () => {
    const relativePathsSeen: Array<string[] | undefined> = [];
    let dirtyCount = 0;
    const onInsertDroppedImage = vi.fn(
      (_markdownImage: string, targetNoteId: string, relativePaths?: string[]): boolean => {
        relativePathsSeen.push(relativePaths);
        // 模拟 WYSIWYG 编辑器接管：逐张生成 image 节点 → onUpdate 标脏一次
        if (targetNoteId === "note-a" && relativePaths && relativePaths.length === 2) {
          dirtyCount += 1;
          return true;
        }
        return false;
      },
    );
    const markDirty = vi.fn(() => {
      dirtyCount += 1;
    });

    const outcome = await insertDroppedImages({
      originNoteId: "note-a",
      saveImages: async () => ["images/note-a/shot-1.png", "images/note-a/shot-2.png"],
      isStillTarget: () => true,
      onInsertDroppedImage,
      insertIntoTextarea: vi.fn(() => true),
      markDirty,
    });

    expect(outcome).toBe("handled");
    expect(onInsertDroppedImage).toHaveBeenCalledTimes(1);
    expect(relativePathsSeen).toEqual([["images/note-a/shot-1.png", "images/note-a/shot-2.png"]]);
    // 两条路径都是独立干净的相对路径，绝不含换行拼进单个 src
    for (const rel of relativePathsSeen[0] ?? []) {
      expect(rel).not.toContain("\n");
      expect(rel.startsWith("images/note-a/")).toBe(true);
    }
    expect(markDirty).not.toHaveBeenCalled();
    expect(dirtyCount).toBe(1);
  });

  test("falls back to the textarea path with the full multi-image markdown when WYSIWYG refuses", async () => {
    const onInsertDroppedImage = vi.fn(() => false);
    const insertIntoTextarea = vi.fn(() => true);
    const markDirty = vi.fn();

    const outcome = await insertDroppedImages({
      originNoteId: "note-a",
      saveImages: async () => ["images/note-a/a.png", "images/note-a/b.png"],
      isStillTarget: () => true,
      onInsertDroppedImage,
      insertIntoTextarea,
      markDirty,
    });

    expect(outcome).toBe("inserted");
    expect(insertIntoTextarea).toHaveBeenCalledWith(
      "![](images/note-a/a.png)\n![](images/note-a/b.png)",
    );
    expect(markDirty).toHaveBeenCalledTimes(1);
  });

  test("falls back to the textarea path when the handler returns false", async () => {
    const onInsertDroppedImage = vi.fn(() => false);
    const insertIntoTextarea = vi.fn(() => true);
    const markDirty = vi.fn();

    const outcome = await insertDroppedImages({
      originNoteId: "note-a",
      saveImages: async () => ["images/note-a/a.png"],
      isStillTarget: () => true,
      onInsertDroppedImage,
      insertIntoTextarea,
      markDirty,
    });

    expect(outcome).toBe("inserted");
    expect(onInsertDroppedImage).toHaveBeenCalledTimes(1);
    expect(insertIntoTextarea).toHaveBeenCalledWith("![](images/note-a/a.png)");
    expect(markDirty).toHaveBeenCalledTimes(1);
  });

  test("does not mark dirty when there is no editor surface to insert into", async () => {
    const markDirty = vi.fn();
    const outcome = await insertDroppedImages({
      originNoteId: "note-a",
      saveImages: async () => ["images/note-a/a.png"],
      isStillTarget: () => true,
      insertIntoTextarea: () => false,
      markDirty,
    });
    expect(outcome).toBe("no-target");
    expect(markDirty).not.toHaveBeenCalled();
  });

  test("reports error without marking dirty when saving the image fails", async () => {
    const markDirty = vi.fn();
    const onError = vi.fn();
    const insertIntoTextarea = vi.fn(() => true);
    const outcome = await insertDroppedImages({
      originNoteId: "note-a",
      saveImages: async () => {
        throw new Error("disk full");
      },
      isStillTarget: () => true,
      insertIntoTextarea,
      markDirty,
      onError,
    });
    expect(outcome).toBe("error");
    expect(onError).toHaveBeenCalledTimes(1);
    expect(insertIntoTextarea).not.toHaveBeenCalled();
    expect(markDirty).not.toHaveBeenCalled();
  });
});

describe("config-changed defaultViewMode handling", () => {
  test("does not switch view mode when defaultViewMode is unchanged", () => {
    expect(resolveConfigChangedViewMode("edit", "edit")).toBeNull();
    expect(resolveConfigChangedViewMode("wysiwyg", "wysiwyg")).toBeNull();
    expect(resolveConfigChangedViewMode("split", "split")).toBeNull();
  });

  test("applies on first initialization when no mode was applied yet", () => {
    expect(resolveConfigChangedViewMode(null, "edit")).toBe("edit");
    expect(resolveConfigChangedViewMode(null, "wysiwyg")).toBe("wysiwyg");
  });

  test("switches when defaultViewMode actually changed", () => {
    expect(resolveConfigChangedViewMode("edit", "wysiwyg")).toBe("wysiwyg");
    expect(resolveConfigChangedViewMode("edit", "preview")).toBe("preview");
    expect(resolveConfigChangedViewMode("preview", "edit")).toBe("edit");
  });

  test("normalizes unknown values and ignores missing payloads", () => {
    expect(resolveConfigChangedViewMode("edit", "bogus-mode")).toBe("wysiwyg");
    expect(resolveConfigChangedViewMode("edit", undefined)).toBeNull();
    expect(resolveConfigChangedViewMode("edit", null)).toBeNull();
  });
});

interface PollHarnessState {
  selectedId: string | null;
  saveState: SaveState;
  revision: number;
  content: string;
  mtime: number;
}

function createPollHarness() {
  const state: PollHarnessState = {
    selectedId: "file-a",
    saveState: "saved",
    revision: 5,
    content: "local content",
    mtime: 100,
  };
  const getFileModifiedTime = vi.fn(async () => 200);
  const readExternalFile = vi.fn(async () => "remote content");
  const applyExternalContent = vi.fn((content: string) => {
    state.content = content;
    state.revision += 1;
  });
  const options: ExternalFilePollOptions = {
    target: { id: "file-a", filePath: "/tmp/file-a.md" },
    getSelectedId: () => state.selectedId,
    getSaveState: () => state.saveState,
    getEditRevision: () => state.revision,
    getContent: () => state.content,
    getKnownMtime: () => state.mtime,
    setKnownMtime: (mtime) => {
      state.mtime = mtime;
    },
    getFileModifiedTime,
    readExternalFile,
    applyExternalContent,
  };
  return { state, options, getFileModifiedTime, readExternalFile, applyExternalContent };
}

describe("external file polling", () => {
  test("does not advance mtime when reading fails, so the same mtime is retried next round", async () => {
    const harness = createPollHarness();
    harness.readExternalFile.mockRejectedValueOnce(new Error("file busy"));

    const first = await pollExternalFileChange(harness.options);
    expect(first).toBe("ignored");
    expect(harness.state.mtime).toBe(100);
    expect(harness.applyExternalContent).not.toHaveBeenCalled();

    // 同一个 mtime（200）下一轮仍会重读并成功应用
    const second = await pollExternalFileChange(harness.options);
    expect(second).toBe("applied");
    expect(harness.readExternalFile).toHaveBeenCalledTimes(2);
    expect(harness.state.mtime).toBe(200);
    expect(harness.state.content).toBe("remote content");
    expect(harness.applyExternalContent).toHaveBeenCalledWith("remote content");
  });

  test("applies new content when path, revision and saved state are unchanged", async () => {
    const harness = createPollHarness();
    const outcome = await pollExternalFileChange(harness.options);
    expect(outcome).toBe("applied");
    expect(harness.state.mtime).toBe(200);
    expect(harness.applyExternalContent).toHaveBeenCalledTimes(1);
  });

  test("does not re-read when mtime is unchanged", async () => {
    const harness = createPollHarness();
    harness.state.mtime = 200;
    const outcome = await pollExternalFileChange(harness.options);
    expect(outcome).toBe("unchanged");
    expect(harness.readExternalFile).not.toHaveBeenCalled();
    expect(harness.applyExternalContent).not.toHaveBeenCalled();
  });

  test("skips the probe entirely while the editor is dirty / saving / failed", async () => {
    for (const saveState of ["dirty", "saving", "error"] as SaveState[]) {
      const harness = createPollHarness();
      harness.state.saveState = saveState;
      const outcome = await pollExternalFileChange(harness.options);
      expect(outcome).toBe("ignored");
      expect(harness.getFileModifiedTime).not.toHaveBeenCalled();
      expect(harness.applyExternalContent).not.toHaveBeenCalled();
    }
  });

  test("does not apply when the user edits during the slow read (revision moved)", async () => {
    const harness = createPollHarness();
    harness.readExternalFile.mockImplementationOnce(async () => {
      harness.state.revision += 1;
      harness.state.saveState = "dirty";
      return "remote content";
    });
    const outcome = await pollExternalFileChange(harness.options);
    expect(outcome).toBe("stale");
    expect(harness.applyExternalContent).not.toHaveBeenCalled();
    expect(harness.state.content).toBe("local content");
  });

  test("does not apply when save state turned busy during the read", async () => {
    const harness = createPollHarness();
    harness.readExternalFile.mockImplementationOnce(async () => {
      harness.state.saveState = "error";
      return "remote content";
    });
    const outcome = await pollExternalFileChange(harness.options);
    expect(outcome).toBe("stale");
    expect(harness.applyExternalContent).not.toHaveBeenCalled();
  });

  test("does not apply or advance mtime when the active note switched during the read", async () => {
    const harness = createPollHarness();
    harness.readExternalFile.mockImplementationOnce(async () => {
      harness.state.selectedId = "file-b";
      return "remote content";
    });
    const outcome = await pollExternalFileChange(harness.options);
    expect(outcome).toBe("ignored");
    expect(harness.state.mtime).toBe(100);
    expect(harness.applyExternalContent).not.toHaveBeenCalled();
  });

  test("only records mtime when disk content equals editor content", async () => {
    const harness = createPollHarness();
    harness.state.content = "remote content";
    const outcome = await pollExternalFileChange(harness.options);
    expect(outcome).toBe("same-content");
    expect(harness.state.mtime).toBe(200);
    expect(harness.applyExternalContent).not.toHaveBeenCalled();
  });

  test("shouldApplyExternalFileRefresh guards target, revision and save state", () => {
    const base = {
      targetId: "file-a",
      selectedId: "file-a",
      editRevisionAtReadStart: 5,
      editRevisionNow: 5,
      saveState: "saved" as SaveState,
    };
    expect(shouldApplyExternalFileRefresh(base)).toBe(true);
    expect(shouldApplyExternalFileRefresh({ ...base, selectedId: "file-b" })).toBe(false);
    expect(shouldApplyExternalFileRefresh({ ...base, editRevisionNow: 6 })).toBe(false);
    expect(shouldApplyExternalFileRefresh({ ...base, saveState: "dirty" })).toBe(false);
    expect(shouldApplyExternalFileRefresh({ ...base, saveState: "saving" })).toBe(false);
    expect(shouldApplyExternalFileRefresh({ ...base, saveState: "error" })).toBe(false);
  });
});

describe("flush before loading external files", () => {
  test("flushes the dirty note through saveCurrentNote before opening an external file", async () => {
    let saveState: SaveState = "dirty";
    const saveCurrentNote = vi.fn(async () => {
      saveState = "saved";
      return true;
    });
    const waitForQueue = vi.fn(async () => undefined);

    const result = await flushBeforeExternalFileLoad({
      saveCurrentNote,
      waitForQueue,
      getSaveState: () => saveState,
    });

    expect(result).toBe("ready");
    expect(saveCurrentNote).toHaveBeenCalledTimes(1);
    expect(waitForQueue).toHaveBeenCalledTimes(1);
  });

  test("blocks the external load when saving the current note fails", async () => {
    const saveCurrentNote = vi.fn(async () => false);
    const result = await flushBeforeExternalFileLoad({
      saveCurrentNote,
      waitForQueue: async () => undefined,
      getSaveState: () => "error",
    });
    expect(result).toBe("save-failed");
  });

  test("blocks when no save callback is available and the note is still dirty", async () => {
    const result = await flushBeforeExternalFileLoad({
      waitForQueue: async () => undefined,
      getSaveState: () => "dirty",
    });
    expect(result).toBe("unsaved");
  });

  test("falls back to the registered save-queue barrier when saveCurrentNote is not wired", async () => {
    let saveState: SaveState = "dirty";
    const flushRegistered = vi.fn(async () => {
      saveState = "saved";
      return true;
    });
    const result = await flushBeforeExternalFileLoad({
      flushRegistered,
      waitForQueue: async () => undefined,
      getSaveState: () => saveState,
    });
    expect(result).toBe("ready");
    expect(flushRegistered).toHaveBeenCalledTimes(1);
  });

  test("waits for the in-flight save queue before reporting ready", async () => {
    let releaseQueue!: () => void;
    let saveState: SaveState = "saving";
    const waitForQueue = () =>
      new Promise<void>((resolve) => {
        releaseQueue = () => {
          saveState = "saved";
          resolve();
        };
      });
    let settled = false;
    const promise = flushBeforeExternalFileLoad({
      waitForQueue,
      getSaveState: () => saveState,
    }).then((result) => {
      settled = true;
      return result;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    releaseQueue();
    await expect(promise).resolves.toBe("ready");
  });
});

describe("history restore race guards", () => {
  test("resolveRestoreApplyDecision applies only when still on the target note with the same revision", () => {
    expect(
      resolveRestoreApplyDecision({
        targetNoteId: "note-a",
        selectedId: "note-a",
        epochCurrent: true,
        editRevisionAtStart: 7,
        editRevisionNow: 7,
      }),
    ).toBe("apply");
  });

  test("discards the restore when the user switched to another note", () => {
    expect(
      resolveRestoreApplyDecision({
        targetNoteId: "note-a",
        selectedId: "note-b",
        epochCurrent: true,
        editRevisionAtStart: 7,
        editRevisionNow: 7,
      }),
    ).toBe("switched");
  });

  test("discards the restore when the load epoch moved (switched away and back)", () => {
    expect(
      resolveRestoreApplyDecision({
        targetNoteId: "note-a",
        selectedId: "note-a",
        epochCurrent: false,
        editRevisionAtStart: 7,
        editRevisionNow: 7,
      }),
    ).toBe("switched");
  });

  test("keeps newer user input when the note was edited during the restore", () => {
    expect(
      resolveRestoreApplyDecision({
        targetNoteId: "note-a",
        selectedId: "note-a",
        epochCurrent: true,
        editRevisionAtStart: 7,
        editRevisionNow: 8,
      }),
    ).toBe("edited");
  });

  test("version-list request guard drops stale responses after switching notes", () => {
    const guard = createNoteHistoryRequestGuard();
    const tokenA = guard.begin("note-a");
    expect(guard.isCurrent(tokenA, "note-a")).toBe(true);

    // 切到 note-b：旧请求 tokenA 过期，即便晚到也不能覆盖新列表
    const tokenB = guard.begin("note-b");
    expect(guard.isCurrent(tokenA, "note-a")).toBe(false);
    expect(guard.isCurrent(tokenA, "note-b")).toBe(false);
    expect(guard.isCurrent(tokenB, "note-b")).toBe(true);

    // 切笔记清理（cancel）后，在途响应同样过期
    guard.cancel();
    expect(guard.isCurrent(tokenB, "note-b")).toBe(false);
  });
});

describe("note switch read race guards (loadNote / handleSelectExternalFile)", () => {
  test("applies the loaded note when nothing changed during the read", () => {
    expect(
      resolveNoteLoadApplyDecision({
        originNoteId: "note-a",
        selectedId: "note-a",
        epochCurrent: true,
        editRevisionAtLoadStart: 4,
        editRevisionNow: 4,
      }),
    ).toBe("apply");
  });

  test("读 B 期间继续输入 A：放弃切换，不丢字（保留 A 的新输入与 dirty 状态）", () => {
    // 模拟真实时序：正在读 B（A 仍可编辑），读盘期间用户在 A 里继续打字
    const state = {
      selectedId: "note-a" as string | null,
      content: "A 原文",
      saveState: "saved" as SaveState,
      editRevision: 0,
    };
    // loadNote / handleSelectExternalFile 读盘前快照
    const originNoteId = state.selectedId;
    const editRevisionAtLoadStart = state.editRevision;

    // 读盘期间用户在 A 继续输入 → revision 递增、进入 dirty
    state.content = "A 原文 + 读盘期间的新输入";
    state.editRevision += 1;
    state.saveState = "dirty";

    // 异步读盘返回 B 的内容
    const loadedNoteB = { id: "note-b", content: "B 内容" };
    const decision = resolveNoteLoadApplyDecision({
      originNoteId,
      selectedId: state.selectedId,
      epochCurrent: true,
      editRevisionAtLoadStart,
      editRevisionNow: state.editRevision,
    });
    expect(decision).toBe("edited");
    // 调用方在 "edited" 时不得 applyNote（不覆盖 A）
    if (decision === "apply") {
      state.selectedId = loadedNoteB.id;
      state.content = loadedNoteB.content;
      state.saveState = "saved";
    }
    expect(state.selectedId).toBe("note-a");
    expect(state.content).toBe("A 原文 + 读盘期间的新输入");
    expect(state.saveState).toBe("dirty");
  });

  test("discards the load when the user switched notes during the read (epoch stale)", () => {
    expect(
      resolveNoteLoadApplyDecision({
        originNoteId: "note-a",
        selectedId: "note-c",
        epochCurrent: false,
        editRevisionAtLoadStart: 4,
        editRevisionNow: 4,
      }),
    ).toBe("stale");
  });

  test("still applies when edits belong to a different revision before the read started", () => {
    expect(
      resolveNoteLoadApplyDecision({
        originNoteId: "note-a",
        selectedId: "note-a",
        epochCurrent: true,
        editRevisionAtLoadStart: 9,
        editRevisionNow: 9,
      }),
    ).toBe("apply");
  });

  test("applies the first load when there was no original note (originNoteId null)", () => {
    expect(
      resolveNoteLoadApplyDecision({
        originNoteId: null,
        selectedId: null,
        epochCurrent: true,
        editRevisionAtLoadStart: 0,
        editRevisionNow: 1,
      }),
    ).toBe("apply");
  });
});

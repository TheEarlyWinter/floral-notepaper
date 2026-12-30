/**
 * 选中文本悬浮条（WYSIWYG）纯逻辑单测：
 * - `shouldShowBubbleMenu` 的全部隐藏 / 显示分支（无头 @tiptap/core Editor，node 环境）。
 * - `computeBubbleMenuPosition` 在顶部贴边（flip 到底部）、左右贴边（shift 钳制）、
 *   窄容器（size 钳制 maxWidth 后重算贴边）、偏移边界与非原点边界下的防溢出坐标。
 */
import { Editor as CoreEditor } from "@tiptap/core";
import { TaskItem } from "@tiptap/extension-task-item";
import { TaskList } from "@tiptap/extension-task-list";
import StarterKit from "@tiptap/starter-kit";
import { NodeSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it } from "vitest";

import {
  BUBBLE_MENU_OFFSET,
  BUBBLE_MENU_PADDING,
  computeBubbleMenuPosition,
  shouldShowBubbleMenu,
  type BubbleMenuRect,
} from "./toolbarState";

/* ------------------------------------------------------------------ */
/* fixture                                                              */
/* ------------------------------------------------------------------ */

const DOC_JSON = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [{ type: "text", text: "hello selectable world" }],
    },
    {
      type: "paragraph",
      content: [{ type: "text", text: "   " }],
    },
    {
      type: "codeBlock",
      content: [{ type: "text", text: "const selected = 1;" }],
    },
  ],
};

const createdEditors: CoreEditor[] = [];

function createEditor(): CoreEditor {
  const editor = new CoreEditor({
    element: null,
    extensions: [
      StarterKit.configure({ underline: false }),
      TaskList,
      TaskItem.configure({ nested: false }),
    ],
    content: DOC_JSON,
  });
  createdEditors.push(editor);
  return editor;
}

afterEach(() => {
  while (createdEditors.length > 0) {
    const editor = createdEditors.pop();
    editor?.destroy();
  }
});

function findTextRange(editor: CoreEditor, needle: string): { from: number; to: number } {
  let found: { from: number; to: number } | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (found || !node.isText || !node.text) return;
    const index = node.text.indexOf(needle);
    if (index >= 0) found = { from: pos + index, to: pos + index + needle.length };
  });
  if (!found) throw new Error(`fixture text not found: ${needle}`);
  return found;
}

function select(editor: CoreEditor, needle: string) {
  editor.commands.setTextSelection(findTextRange(editor, needle));
}

/* ------------------------------------------------------------------ */
/* shouldShowBubbleMenu                                                 */
/* ------------------------------------------------------------------ */

describe("shouldShowBubbleMenu", () => {
  it("returns false for null / destroyed editor", () => {
    expect(shouldShowBubbleMenu(null, false)).toBe(false);

    const editor = createEditor();
    select(editor, "selectable");
    editor.destroy();
    expect(shouldShowBubbleMenu(editor, false)).toBe(false);
  });

  it("returns false for a collapsed selection (caret only)", () => {
    const editor = createEditor();
    editor.commands.setTextSelection(findTextRange(editor, "hello").from);
    expect(shouldShowBubbleMenu(editor, false)).toBe(false);
  });

  it("returns true for a non-empty text selection", () => {
    const editor = createEditor();
    select(editor, "selectable");
    expect(shouldShowBubbleMenu(editor, false)).toBe(true);
  });

  it("returns false while the pointer is dragging a selection", () => {
    const editor = createEditor();
    select(editor, "selectable");
    expect(shouldShowBubbleMenu(editor, true)).toBe(false);
  });

  it("returns false when the editor is read-only", () => {
    const editor = createEditor();
    select(editor, "selectable");
    expect(shouldShowBubbleMenu(editor, false)).toBe(true);
    editor.setEditable(false);
    expect(shouldShowBubbleMenu(editor, false)).toBe(false);
  });

  it("returns false for a NodeSelection (atom / block node selected)", () => {
    const editor = createEditor();
    select(editor, "selectable");
    // 选中首个段落块（NodeSelection）
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, 0)));
    expect(editor.state.selection).toBeInstanceOf(NodeSelection);
    expect(shouldShowBubbleMenu(editor, false)).toBe(false);
  });

  it("returns false inside a code block", () => {
    const editor = createEditor();
    select(editor, "selected");
    expect(editor.isActive("codeBlock")).toBe(true);
    expect(shouldShowBubbleMenu(editor, false)).toBe(false);
  });

  it("returns false for a whitespace-only selection", () => {
    const editor = createEditor();
    const spaces = findTextRange(editor, "   ");
    editor.commands.setTextSelection(spaces);
    expect(editor.state.doc.textBetween(spaces.from, spaces.to, " ")).toBe("   ");
    expect(shouldShowBubbleMenu(editor, false)).toBe(false);
  });

  it("ignores selection state when editor selection is empty even if editable", () => {
    const editor = createEditor();
    expect(editor.isEditable).toBe(true);
    expect(shouldShowBubbleMenu(editor, false)).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* computeBubbleMenuPosition                                            */
/* ------------------------------------------------------------------ */

function rect(x: number, y: number, width: number, height: number): BubbleMenuRect {
  return { x, y, width, height };
}

describe("computeBubbleMenuPosition", () => {
  it("places above the selection, centered horizontally, with offset 8", async () => {
    const pos = await computeBubbleMenuPosition(
      rect(100, 300, 200, 20),
      { width: 200, height: 36 },
      rect(0, 0, 800, 600),
    );
    expect(pos.placement).toBe("top");
    expect(pos.x).toBe(100); // 100 + 200/2 - 200/2
    expect(pos.y).toBe(300 - BUBBLE_MENU_OFFSET - 36);
    expect(pos.maxWidth).toBe(200);
  });

  it("flips to the bottom when there is not enough room above", async () => {
    const pos = await computeBubbleMenuPosition(
      rect(100, 20, 200, 20),
      { width: 200, height: 36 },
      rect(0, 0, 800, 600),
    );
    expect(pos.placement).toBe("bottom");
    expect(pos.x).toBe(100);
    expect(pos.y).toBe(20 + 20 + BUBBLE_MENU_OFFSET);
    expect(pos.maxWidth).toBe(200);
  });

  it("keeps top placement when the selection is just far enough from the top", async () => {
    const pos = await computeBubbleMenuPosition(
      rect(100, 210, 200, 20),
      { width: 200, height: 36 },
      rect(0, 0, 800, 600),
    );
    expect(pos.placement).toBe("top");
    expect(pos.y).toBe(210 - BUBBLE_MENU_OFFSET - 36);
  });

  it("clamps against the left and right boundary edges", async () => {
    const left = await computeBubbleMenuPosition(
      rect(10, 200, 60, 20),
      { width: 200, height: 36 },
      rect(0, 0, 800, 600),
    );
    expect(left.x).toBe(BUBBLE_MENU_PADDING);
    expect(left.placement).toBe("top");

    const right = await computeBubbleMenuPosition(
      rect(750, 200, 40, 20),
      { width: 200, height: 36 },
      rect(0, 0, 800, 600),
    );
    expect(right.x).toBe(800 - BUBBLE_MENU_PADDING - 200);
  });

  it("shrinks maxWidth to the narrow boundary and re-clamps x inside it", async () => {
    const boundary = rect(0, 0, 320, 600);
    const pos = await computeBubbleMenuPosition(
      rect(100, 200, 200, 20),
      { width: 420, height: 36 },
      boundary,
    );
    expect(pos.maxWidth).toBe(boundary.width - 2 * BUBBLE_MENU_PADDING); // 304
    expect(pos.x).toBe(boundary.x + BUBBLE_MENU_PADDING); // 8
    expect(pos.x + pos.maxWidth).toBeLessThanOrEqual(
      boundary.x + boundary.width - BUBBLE_MENU_PADDING,
    );
    expect(pos.placement).toBe("top");

    // 选区靠右贴边：钳制后的宽度下仍然不溢出右边界
    const nearRight = await computeBubbleMenuPosition(
      rect(280, 200, 40, 20),
      { width: 420, height: 36 },
      boundary,
    );
    expect(nearRight.maxWidth).toBe(304);
    expect(nearRight.x).toBe(8);
    expect(nearRight.x + nearRight.maxWidth).toBeLessThanOrEqual(312);
  });

  it("respects a boundary whose origin is not (0, 0)", async () => {
    const boundary = rect(40, 60, 500, 400);

    const centered = await computeBubbleMenuPosition(
      rect(250, 300, 100, 20),
      { width: 180, height: 36 },
      boundary,
    );
    expect(centered.placement).toBe("top");
    expect(centered.x).toBe(210); // 250 + 50 - 90
    expect(centered.y).toBe(300 - BUBBLE_MENU_OFFSET - 36);

    const leftEdge = await computeBubbleMenuPosition(
      rect(45, 300, 20, 20),
      { width: 180, height: 36 },
      boundary,
    );
    expect(leftEdge.x).toBe(boundary.x + BUBBLE_MENU_PADDING); // 48

    const rightEdge = await computeBubbleMenuPosition(
      rect(530, 300, 10, 20),
      { width: 180, height: 36 },
      boundary,
    );
    expect(rightEdge.x).toBe(boundary.x + boundary.width - BUBBLE_MENU_PADDING - 180); // 352
  });

  it("flips up to the bottom near the boundary's top edge (offset boundary)", async () => {
    const boundary = rect(40, 60, 500, 400);
    const pos = await computeBubbleMenuPosition(
      rect(200, 70, 100, 20),
      { width: 180, height: 36 },
      boundary,
    );
    expect(pos.placement).toBe("bottom");
    expect(pos.y).toBe(70 + 20 + BUBBLE_MENU_OFFSET); // 98
    expect(pos.y).toBeGreaterThanOrEqual(boundary.y + BUBBLE_MENU_PADDING);
  });

  it("clamps vertically when neither top nor bottom fits in a very short boundary", async () => {
    const boundary = rect(0, 0, 800, 70);
    const pos = await computeBubbleMenuPosition(
      rect(300, 40, 100, 20),
      { width: 200, height: 36 },
      boundary,
    );
    expect(pos.y).toBeGreaterThanOrEqual(boundary.y + BUBBLE_MENU_PADDING);
    expect(pos.y + 36).toBeLessThanOrEqual(boundary.y + boundary.height - BUBBLE_MENU_PADDING);
    // 任何情况下都不越出边界
    expect(pos.x).toBeGreaterThanOrEqual(boundary.x + BUBBLE_MENU_PADDING);
    expect(pos.x + pos.maxWidth).toBeLessThanOrEqual(
      boundary.x + boundary.width - BUBBLE_MENU_PADDING,
    );
  });

  it("never overflows the boundary across a grid of narrow / edge cases", async () => {
    const boundaries = [rect(0, 0, 300, 500), rect(24, 48, 260, 360)];
    const references = [
      rect(0, 0, 40, 18),
      rect(120, 4, 120, 18),
      rect(250, 200, 40, 18),
      rect(10, 300, 80, 18),
      rect(130, 340, 90, 18),
    ];
    const sizes = [
      { width: 260, height: 34 },
      { width: 420, height: 34 },
    ];
    for (const boundary of boundaries) {
      for (const reference of references) {
        for (const floating of sizes) {
          const pos = await computeBubbleMenuPosition(reference, floating, boundary);
          expect(pos.x).toBeGreaterThanOrEqual(boundary.x + BUBBLE_MENU_PADDING);
          expect(pos.x + pos.maxWidth).toBeLessThanOrEqual(
            boundary.x + boundary.width - BUBBLE_MENU_PADDING,
          );
          expect(pos.maxWidth).toBeGreaterThan(0);
          expect(pos.maxWidth).toBeLessThanOrEqual(floating.width);
          expect(["top", "bottom"]).toContain(pos.placement);
          expect(pos.y).toBeGreaterThanOrEqual(boundary.y + BUBBLE_MENU_PADDING - 0.001);
          expect(pos.y + floating.height).toBeLessThanOrEqual(
            boundary.y + boundary.height - BUBBLE_MENU_PADDING + 0.001,
          );
        }
      }
    }
  });
});

import { describe, expect, test, vi } from "vitest";
import {
  applyTaskListFormat,
  computeListContinuation,
  handleListEnterKeyDown,
} from "./listContinuation";

describe("computeListContinuation", () => {
  test("continues unchecked and checked task lines with an unchecked task", () => {
    const unchecked = "- [ ] 买菜";
    expect(computeListContinuation(unchecked, unchecked.length, unchecked.length)).toEqual({
      replaceStart: unchecked.length,
      replaceEnd: unchecked.length,
      insertText: "\n- [ ] ",
      cursorStart: unchecked.length + 7,
      cursorEnd: unchecked.length + 7,
    });

    const checked = "  - [x] 已完成任务";
    expect(computeListContinuation(checked, checked.length, checked.length)).toEqual({
      replaceStart: checked.length,
      replaceEnd: checked.length,
      insertText: "\n  - [ ] ",
      cursorStart: checked.length + 9,
      cursorEnd: checked.length + 9,
    });

    // 大写 X 的已勾选任务续行同样恒为未勾选；有序任务序号递增。
    const upperChecked = "- [X] 任务";
    expect(
      computeListContinuation(upperChecked, upperChecked.length, upperChecked.length)?.insertText,
    ).toBe("\n- [ ] ");

    const orderedTask = "1. [ ] 第一项";
    expect(
      computeListContinuation(orderedTask, orderedTask.length, orderedTask.length)?.insertText,
    ).toBe("\n2. [ ] ");
  });

  test("exits list when pressing Enter on an empty task, unordered, or ordered item", () => {
    const emptyTask = "  - [ ] ";
    expect(computeListContinuation(emptyTask, emptyTask.length, emptyTask.length)).toEqual({
      replaceStart: 0,
      replaceEnd: emptyTask.length,
      insertText: "",
      cursorStart: 0,
      cursorEnd: 0,
    });

    const emptyBullet = "首行\n- ";
    expect(computeListContinuation(emptyBullet, emptyBullet.length, emptyBullet.length)).toEqual({
      replaceStart: 3,
      replaceEnd: emptyBullet.length,
      insertText: "",
      cursorStart: 3,
      cursorEnd: 3,
    });

    const emptyOrdered = "1. ";
    expect(computeListContinuation(emptyOrdered, emptyOrdered.length, emptyOrdered.length)).toEqual(
      {
        replaceStart: 0,
        replaceEnd: emptyOrdered.length,
        insertText: "",
        cursorStart: 0,
        cursorEnd: 0,
      },
    );
  });

  test("continues unordered and ordered lists and ignores horizontal rules or mid-prefix cursors", () => {
    const ul = "  * 列表项";
    expect(computeListContinuation(ul, ul.length, ul.length)?.insertText).toBe("\n  * ");

    const plus = "+ 项目";
    expect(computeListContinuation(plus, plus.length, plus.length)?.insertText).toBe("\n+ ");

    const dash = "- 项目";
    expect(computeListContinuation(dash, dash.length, dash.length)?.insertText).toBe("\n- ");

    const ol = "2) 第二步";
    expect(computeListContinuation(ol, ol.length, ol.length)?.insertText).toBe("\n3) ");

    const olDot = "1. 第一步";
    expect(computeListContinuation(olDot, olDot.length, olDot.length)?.insertText).toBe("\n2. ");

    expect(computeListContinuation("---", 3, 3)).toBeNull();
    expect(computeListContinuation("***", 3, 3)).toBeNull();
    expect(computeListContinuation("- [ ] 任务", 2, 2)).toBeNull();
    expect(computeListContinuation("- [ ] 任务", 6, 8)).toBeNull();
  });

  test("does not continue lists inside fenced code blocks (incl. pseudo-close and blockquote fences)", () => {
    const tildeFenced = "~~~\n- a";
    expect(computeListContinuation(tildeFenced, tildeFenced.length, tildeFenced.length)).toBeNull();

    // `~~~abc` 不是闭合围栏，光标行仍在围栏内部。
    const pseudoClosed = "~~~\n~~~abc\n- a";
    expect(
      computeListContinuation(pseudoClosed, pseudoClosed.length, pseudoClosed.length),
    ).toBeNull();

    const backtickFenced = "```\n- a";
    expect(
      computeListContinuation(backtickFenced, backtickFenced.length, backtickFenced.length),
    ).toBeNull();

    const quotedFenced = "> ~~~\n> - a";
    expect(
      computeListContinuation(quotedFenced, quotedFenced.length, quotedFenced.length),
    ).toBeNull();

    // 真闭合之后恢复正常续行。
    const afterClose = "~~~\ncode\n~~~\n- a";
    expect(
      computeListContinuation(afterClose, afterClose.length, afterClose.length)?.insertText,
    ).toBe("\n- ");

    // 列表内围栏（markdown-it 块解析）：围栏内不续行，围栏外恢复。
    const inList = "- ~~~\n  - code\n  ~~~\n- a";
    expect(
      computeListContinuation(inList, inList.indexOf("code"), inList.indexOf("code")),
    ).toBeNull();
    expect(computeListContinuation(inList, inList.length, inList.length)?.insertText).toBe("\n- ");

    // 引用隐式退出后恢复续行。
    const implicitExit = "> ~~~\n> code\n- a";
    expect(
      computeListContinuation(implicitExit, implicitExit.length, implicitExit.length)?.insertText,
    ).toBe("\n- ");
  });

  test("stops ordered continuation at the nine-digit CommonMark limit", () => {
    const atLimit = "999999999. a";
    expect(computeListContinuation(atLimit, atLimit.length, atLimit.length)).toBeNull();

    const atLimitDelim = "999999999) a";
    expect(
      computeListContinuation(atLimitDelim, atLimitDelim.length, atLimitDelim.length),
    ).toBeNull();

    const orderedTaskAtLimit = "999999999. [ ] a";
    expect(
      computeListContinuation(
        orderedTaskAtLimit,
        orderedTaskAtLimit.length,
        orderedTaskAtLimit.length,
      ),
    ).toBeNull();

    const justBelowLimit = "999999998. a";
    expect(
      computeListContinuation(justBelowLimit, justBelowLimit.length, justBelowLimit.length)
        ?.insertText,
    ).toBe("\n999999999. ");
  });

  test("ordered markers with 10+ digits are not lists at all (CommonMark \\d{1,9})", () => {
    // 识别阶段就不是有序列表：不续行，空行也不退出/不误删。
    for (const value of [
      "0000000001. a",
      "1234567890. ",
      "1234567890. a",
      "1000000000. [ ] ",
      "1000000000. [ ] a",
      "1000000000) a",
    ]) {
      expect(computeListContinuation(value, value.length, value.length), value).toBeNull();
    }
    // 9 位含前导零仍是合法有序列表并正常递增。
    const leadingZeros = "000000001. a";
    expect(
      computeListContinuation(leadingZeros, leadingZeros.length, leadingZeros.length)?.insertText,
    ).toBe("\n2. ");
  });
});

describe("applyTaskListFormat", () => {
  test("inserts placeholder on empty line, prepends/upgrades/toggles on non-empty lines", () => {
    expect(applyTaskListFormat("", 0, 0, "待办事项")).toEqual({
      result: "- [ ] 待办事项",
      cursorStart: 6,
      cursorEnd: 10,
    });

    expect(applyTaskListFormat("  整理思路", 6, 6, "待办事项")).toEqual({
      result: "  - [ ] 整理思路",
      cursorStart: 12,
      cursorEnd: 12,
    });

    expect(applyTaskListFormat("- 普通列表", 6, 6, "待办事项")).toEqual({
      result: "- [ ] 普通列表",
      cursorStart: 10,
      cursorEnd: 10,
    });

    expect(applyTaskListFormat("- [ ] 已有任务", 10, 10, "待办事项")).toEqual({
      result: "已有任务",
      cursorStart: 4,
      cursorEnd: 4,
    });
  });

  test("wraps a single-line selection as a task item", () => {
    expect(applyTaskListFormat("hello world", 0, 5, "待办事项")).toEqual({
      result: "- [ ] hello world",
      cursorStart: 6,
      cursorEnd: 11,
    });
  });

  test("handles multi-line selections and toggles all-task selections off", () => {
    const multi = "第一条\n- 第二条\n\n第三条";
    expect(applyTaskListFormat(multi, 0, multi.length, "待办事项").result).toBe(
      "- [ ] 第一条\n- [ ] 第二条\n\n- [ ] 第三条",
    );

    const allTasks = "- [ ] A\n- [x] B";
    expect(applyTaskListFormat(allTasks, 0, allTasks.length, "待办事项").result).toBe("A\nB");
  });
});

describe("handleListEnterKeyDown", () => {
  test("ignores IME composing events and modifier keys", () => {
    const preventDefault = vi.fn();
    const onChange = vi.fn();
    const textarea = {
      value: "- [ ] 拼音",
      selectionStart: 8,
      selectionEnd: 8,
      disabled: false,
      scrollTop: 0,
      focus: vi.fn(),
      setSelectionRange: vi.fn(),
    } as unknown as HTMLTextAreaElement;

    expect(
      handleListEnterKeyDown(
        {
          key: "Enter",
          shiftKey: false,
          ctrlKey: false,
          altKey: false,
          metaKey: false,
          nativeEvent: { isComposing: true },
          preventDefault,
        },
        textarea,
        onChange,
      ),
    ).toBe(false);
    expect(
      handleListEnterKeyDown(
        {
          key: "Enter",
          shiftKey: false,
          ctrlKey: false,
          altKey: false,
          metaKey: false,
          nativeEvent: { isComposing: false, keyCode: 229 },
          preventDefault,
        },
        textarea,
        onChange,
      ),
    ).toBe(false);
    expect(
      handleListEnterKeyDown(
        {
          key: "Enter",
          shiftKey: true,
          ctrlKey: false,
          altKey: false,
          metaKey: false,
          nativeEvent: { isComposing: false },
          preventDefault,
        },
        textarea,
        onChange,
      ),
    ).toBe(false);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  test("continues a task list on a plain Enter keydown", () => {
    const preventDefault = vi.fn();
    const onChange = vi.fn();
    const value = "- [ ] 买菜";
    const textarea = {
      value,
      selectionStart: value.length,
      selectionEnd: value.length,
      disabled: false,
      scrollTop: 0,
      focus: vi.fn(),
      setSelectionRange: vi.fn(),
    } as unknown as HTMLTextAreaElement;

    expect(
      handleListEnterKeyDown(
        {
          key: "Enter",
          shiftKey: false,
          ctrlKey: false,
          altKey: false,
          metaKey: false,
          nativeEvent: { isComposing: false },
          preventDefault,
        },
        textarea,
        onChange,
      ),
    ).toBe(true);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledWith("- [ ] 买菜\n- [ ] ");
  });
});

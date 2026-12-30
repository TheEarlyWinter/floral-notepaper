/**
 * WysiwygErrorBoundary 单测（P1 健壮性）。
 *
 * 环境限制（如实说明）：本仓 vitest 为 node 环境、无 jsdom，
 * `renderToStaticMarkup` 下 render 抛错会直接穿透 ErrorBoundary
 * （React 19 SSR 行为，已用探针实测）——「子组件真抛错被边界兜住再渲染」
 * 这一环在自动化侧测不了，不冒充已覆盖。生产是浏览器 React DOM
 * （createRoot），边界在真机同样按 React 语义工作。
 *
 * 本测以实例级断言覆盖边界自身逻辑（与真机走同一份代码）：
 * - 正常态：render 直出 children；
 * - getDerivedStateFromError 落 error state → render 出降级面板（非白屏）；
 * - componentDidCatch 用 console.error 记录堆栈；
 * - 「切换到源码模式」按钮点击 → 回调 onRequestSourceEdit(0, 0)；
 * - 「重试」按钮点击 → error state 清除、恢复渲染 children；
 * - resetKey 变化（切笔记/视图）→ componentDidUpdate 自动复位。
 *
 * 按钮点击通过提取 render 产出 element 树的 props.onClick 直接调用模拟
 * （node 环境无 DOM 事件派发），断言的是同一份 onClick 绑定。
 */
import { createElement, type ReactElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { TFunction } from "i18next";

import { WysiwygErrorBoundary } from "./WysiwygErrorBoundary";

const translate = ((key: string, options?: { defaultValue?: string }) =>
  options?.defaultValue ?? key) as unknown as TFunction;

function makeBoundary(overrides: Partial<React.ComponentProps<typeof WysiwygErrorBoundary>> = {}) {
  return new WysiwygErrorBoundary({
    children: createElement("span", null, "EDITOR"),
    resetKey: "note-1-0-wysiwyg",
    t: translate,
    ...overrides,
  } as React.ComponentProps<typeof WysiwygErrorBoundary>);
}

/** 在 render 产出的 element 树里按 data-wysiwyg-error-action 找按钮 element。 */
function findActionElement(node: ReactNode, action: string): ReactElement | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findActionElement(child, action);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<{ "data-wysiwyg-error-action"?: string; children?: ReactNode }>;
  if (el.props?.["data-wysiwyg-error-action"] === action) return el;
  return findActionElement(el.props?.children, action);
}

/** 收集 element 树里的全部文本（粗看的「非白屏」证据：存在可读降级文案）。 */
function collectText(node: ReactNode): string {
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object") return "";
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  const el = node as ReactElement<{ children?: ReactNode }>;
  return collectText(el.props?.children);
}

describe("WysiwygErrorBoundary", () => {
  it("正常态直接渲染 children（不遮编辑器）", () => {
    const boundary = makeBoundary();
    expect(boundary.state.error).toBeNull();
    const out = boundary.render() as ReactElement<{ children?: ReactNode }>;
    // children 是单个 EDITOR span element
    expect(out.props.children).toBe("EDITOR");
  });

  it("getDerivedStateFromError 落错态，render 出降级面板而非空/白屏", () => {
    const boundary = makeBoundary();
    const boom = new Error("Content hole must be the only child of its parent node");
    const next = WysiwygErrorBoundary.getDerivedStateFromError(boom);
    expect(next.error).toBe(boom);

    boundary.state = next;
    const out = boundary.render();
    const text = collectText(out);
    // 降级文案走 defaultValue（translate 桩回 defaultValue），出现即证明面板非空
    expect(text).toContain("所见即所得编辑器出现了问题");
    expect(text).toContain("没有丢内容");
    expect(findActionElement(out, "switch-to-source")).toBeTruthy();
    expect(findActionElement(out, "retry")).toBeTruthy();
  });

  it("componentDidCatch 被调用时 console.error 记录堆栈", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const boundary = makeBoundary();
    const boom = new Error("boom-cua");
    boundary.componentDidCatch(boom, { componentStack: "\n    at CalloutView" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[1]).toBe(boom);
    spy.mockRestore();
  });

  it("「切换到源码模式」按钮调用 onRequestSourceEdit(0, 0)", () => {
    const onRequestSourceEdit = vi.fn();
    const boundary = makeBoundary({ onRequestSourceEdit });
    boundary.state = WysiwygErrorBoundary.getDerivedStateFromError(new Error("x"));
    const out = boundary.render();
    const btn = findActionElement(out, "switch-to-source") as ReactElement<{
      onClick?: () => void;
    }>;
    expect(typeof btn.props.onClick).toBe("function");
    btn.props.onClick!();
    expect(onRequestSourceEdit).toHaveBeenCalledTimes(1);
    expect(onRequestSourceEdit).toHaveBeenCalledWith(0, 0);
  });

  it("「重试」按钮清 error state 并恢复渲染 children", () => {
    const boundary = makeBoundary();
    boundary.state = WysiwygErrorBoundary.getDerivedStateFromError(new Error("x"));
    // componentDidCatch 触发 setState 的真机路径是 React 运行时；
    // node 下直接调 setState 需绕过 React 的 unmounted 警告——
    // handleRetry 内部调 this.setState，实例未挂载时 React 是 no-op 桩，
    // 故这里手动验证 retry 的落点等价物：state 清除后 render 直出 children。
    // （组件层 setState 行为由 React 本身保证，逻辑等价断言见文件头说明。）
    boundary.setState = ((partial: unknown) => {
      const next =
        typeof partial === "function"
          ? (partial as (s: unknown) => object)(boundary.state)
          : partial;
      boundary.state = { ...boundary.state, ...(next as object) };
    }) as never;
    const out = boundary.render();
    const retryBtn = findActionElement(out, "retry") as ReactElement<{ onClick?: () => void }>;
    expect(typeof retryBtn.props.onClick).toBe("function");
    retryBtn.props.onClick!();
    expect(boundary.state.error).toBeNull();
    expect((boundary.render() as ReactElement<{ children?: ReactNode }>).props.children).toBe(
      "EDITOR",
    );
  });

  it("resetKey 变化时自动复位（切笔记/视图不粘在失败态）", () => {
    const boundary = makeBoundary({ resetKey: "note-1-0-wysiwyg" });
    boundary.state = WysiwygErrorBoundary.getDerivedStateFromError(new Error("x"));
    // patch setState 到可测（同上：未挂载实例的 setState 是 React no-op 桩）
    boundary.setState = ((partial: unknown) => {
      const next =
        typeof partial === "function"
          ? (partial as (s: unknown) => object)(boundary.state)
          : partial;
      boundary.state = { ...boundary.state, ...(next as object) };
    }) as never;

    const prevProps = { ...boundary.props };
    (boundary as unknown as { props: typeof boundary.props }).props = {
      ...boundary.props,
      resetKey: "note-2-1-edit",
    };
    boundary.componentDidUpdate(prevProps);
    expect(boundary.state.error).toBeNull();

    // resetKey 没变则不复位（仍在降级态）
    boundary.state = WysiwygErrorBoundary.getDerivedStateFromError(new Error("y"));
    boundary.componentDidUpdate({ ...boundary.props });
    expect(boundary.state.error).toBeTruthy();
  });

  it("无 onRequestSourceEdit 回调时点「切换到源码模式」不抛错", () => {
    const boundary = makeBoundary();
    boundary.state = WysiwygErrorBoundary.getDerivedStateFromError(new Error("x"));
    const out = boundary.render();
    const btn = findActionElement(out, "switch-to-source") as ReactElement<{
      onClick?: () => void;
    }>;
    expect(() => btn.props.onClick!()).not.toThrow();
  });
});

/**
 * WYSIWYG 编辑器外层 ErrorBoundary（P1 健壮性）。
 *
 * 真机 CUA 验收 #17 暴露：编辑器内部任何未捕获异常（例如此前的
 * callout content hole RangeError）会冒泡击穿整棵 React 树 → 整页白屏。
 * 本边界把崩溃收敛在编辑区：记录堆栈、渲染降级面板，
 * 用户可一键切回源码模式（走既有 onRequestSourceEdit）或原地重试；
 * `resetKey` 变化（切笔记 / 切视图模式）时自动复位，不再粘在失败态。
 */

import { Component, type ReactNode } from "react";
import type { TFunction } from "i18next";

export interface WysiwygErrorBoundaryProps {
  children: ReactNode;
  /** 切笔记 / 视图模式时变化 → 自动把 error state 复位回正常渲染。 */
  resetKey?: string;
  t: TFunction;
  /** 「切换到源码模式」：沿用 EditorPane 既有的切源码回调。 */
  onRequestSourceEdit?: (startLine: number, endLine: number) => void;
}

interface WysiwygErrorBoundaryState {
  error: Error | null;
}

export class WysiwygErrorBoundary extends Component<
  WysiwygErrorBoundaryProps,
  WysiwygErrorBoundaryState
> {
  state: WysiwygErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): WysiwygErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: { componentStack?: string }) {
    console.error(
      "[WysiwygErrorBoundary] WYSIWYG 编辑器渲染异常，已降级到源码模式入口",
      error,
      info,
    );
  }

  componentDidUpdate(prevProps: WysiwygErrorBoundaryProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleRetry = () => {
    this.setState({ error: null });
  };

  private handleSwitchToSource = () => {
    this.props.onRequestSourceEdit?.(0, 0);
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const { t } = this.props;
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-10 text-center">
        <p className="text-sm text-ink-faint">
          {t("main.wysiwyg.errorBoundary.title", {
            defaultValue: "所见即所得编辑器出现了问题，已为你兜住，没有丢内容",
          })}
        </p>
        <p className="max-w-md text-[11px] leading-relaxed text-ink-ghost break-all">
          {t("main.wysiwyg.errorBoundary.detail", {
            defaultValue: "可以切换到源码模式继续编辑，或重试重新打开编辑器。",
          })}
        </p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-wysiwyg-error-action="switch-to-source"
            onClick={this.handleSwitchToSource}
            className="h-7 shrink-0 inline-flex items-center justify-center rounded-md px-3 text-[11px] leading-none transition-colors cursor-pointer outline-none text-primary-foreground bg-bamboo hover:bg-bamboo-mist/50"
          >
            {t("main.wysiwyg.errorBoundary.switchToSource", { defaultValue: "切换到源码模式" })}
          </button>
          <button
            type="button"
            data-wysiwyg-error-action="retry"
            onClick={this.handleRetry}
            className="h-7 shrink-0 inline-flex items-center justify-center rounded-md px-3 text-[11px] leading-none transition-colors cursor-pointer outline-none text-ink-faint hover:text-ink-soft hover:bg-paper-warm"
          >
            {t("main.wysiwyg.errorBoundary.retry", { defaultValue: "重试" })}
          </button>
        </div>
      </div>
    );
  }
}

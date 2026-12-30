import { useEffect, useRef, type RefObject } from "react";

// 与设置面板字号滑块（8–30）保持一致，避免滚轮缩放与滑块范围互相打架。
export const EDITOR_FONT_SIZE_MIN = 8;
export const EDITOR_FONT_SIZE_MAX = 30;
export const WHEEL_ZOOM_THRESHOLD = 100;
const WHEEL_ZOOM_RESET_MS = 300;

export function clampEditorFontSize(value: number): number {
  if (!Number.isFinite(value)) return EDITOR_FONT_SIZE_MIN;
  return Math.min(EDITOR_FONT_SIZE_MAX, Math.max(EDITOR_FONT_SIZE_MIN, Math.round(value)));
}

export function zoomDirectionFromWheelDelta(accumulatedDelta: number): -1 | 0 | 1 {
  if (accumulatedDelta <= -WHEEL_ZOOM_THRESHOLD) return 1;
  if (accumulatedDelta >= WHEEL_ZOOM_THRESHOLD) return -1;
  return 0;
}

function normalizeZoomWheelDelta(delta: number, deltaMode: number): number {
  if (deltaMode === 1) return delta * 16;
  if (deltaMode === 2) return delta * window.innerHeight;
  return delta;
}

/**
 * 按住 Ctrl（macOS 也接受 Cmd）+滚轮调整编辑器字号。
 * 通过累积阈值过滤触控板的小幅滚动，鼠标滚轮一格稳定缩放一级；
 * 300ms 内无新事件则清零累积量，避免两段独立滚动被错误合并。
 *
 * 功能开关关闭（enabled=false）时仍 preventDefault 拦截 Ctrl+滚轮，
 * 防止 WebView 整页缩放接管——只是不再改字号。
 * remountKey 在目标元素被重建（如视图模式切换、WYSIWYG 按笔记重挂）时变化，
 * 触发 effect 重新绑定到新的 DOM 元素上。
 */
export function useCtrlWheelZoom<T extends HTMLElement>(
  targetRef: RefObject<T | null>,
  active: boolean,
  enabled: boolean,
  onZoom: (direction: 1 | -1) => void,
  remountKey: unknown = null,
) {
  const onZoomRef = useRef(onZoom);
  onZoomRef.current = onZoom;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  useEffect(() => {
    if (!active) return undefined;
    const target = targetRef.current;
    if (!target) return undefined;

    let accumulated = 0;
    let resetTimer: number | undefined;

    const handleWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!enabledRef.current) return;

      if (event.deltaY === 0) return;
      accumulated += normalizeZoomWheelDelta(event.deltaY, event.deltaMode);

      if (resetTimer !== undefined) window.clearTimeout(resetTimer);
      resetTimer = window.setTimeout(() => {
        accumulated = 0;
        resetTimer = undefined;
      }, WHEEL_ZOOM_RESET_MS);

      const direction = zoomDirectionFromWheelDelta(accumulated);
      if (direction !== 0) {
        accumulated = 0;
        onZoomRef.current(direction);
      }
    };

    target.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      target.removeEventListener("wheel", handleWheel);
      if (resetTimer !== undefined) window.clearTimeout(resetTimer);
    };
  }, [active, remountKey, targetRef]);
}

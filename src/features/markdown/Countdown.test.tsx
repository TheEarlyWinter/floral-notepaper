import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Countdown } from "./Countdown";

afterEach(() => {
  vi.useRealTimers();
});

describe("Countdown", () => {
  test("renders remaining time and marks overdue time with theme-aware state classes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 20, 21, 17, 0));

    const remaining = renderToStaticMarkup(<Countdown target="2026-12-20 23:59" />);
    expect(remaining).toContain('role="timer"');
    expect(remaining).toContain('data-countdown-state="remaining"');
    expect(remaining).toContain("markdown-countdown");
    expect(remaining).not.toContain("markdown-countdown-overdue");
    expect(remaining).toContain("02h 42m");

    vi.setSystemTime(new Date(2026, 11, 21, 2, 14, 0));
    const overdue = renderToStaticMarkup(<Countdown target="2026-12-20 23:59" />);
    expect(overdue).toContain('data-countdown-state="overdue"');
    expect(overdue).toContain("markdown-countdown-overdue");
    expect(overdue).toContain("-02h 15m");
  });

  test("supports compact targets and exact deadline state", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 20, 21, 17, 0));

    const compact = renderToStaticMarkup(<Countdown target="20261220 2359" />);
    expect(compact).toContain("02h 42m");

    vi.setSystemTime(new Date(2026, 11, 20, 23, 59, 0));
    const deadline = renderToStaticMarkup(<Countdown target="2026-12-20 23:59" />);
    expect(deadline).toContain("0h 00m");
    expect(deadline).toContain('data-countdown-state="overdue"');
  });

  test("falls back to the marker text or a custom fallback for invalid targets", () => {
    expect(renderToStaticMarkup(<Countdown target="2026-02-30 23:59" />)).toContain(
      "{{countdown:2026-02-30 23:59}}",
    );
    expect(
      renderToStaticMarkup(<Countdown target="tomorrow" fallback="invalid target" />),
    ).toContain("invalid target");
  });
});

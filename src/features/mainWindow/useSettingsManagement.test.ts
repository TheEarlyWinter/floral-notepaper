/**
 * 设置防抖合并单测（R3 P1：300ms 定时器旧快照回滚便签字号）。
 *
 * 本仓 vitest 为 node 环境（无 jsdom/renderHook），故以与
 * useSettingsManagement 内 ref 队列完全同口径的纯逻辑组合模拟
 * 「主窗口本地变更 → 外部 config-changed 合入最新配置 → 定时器到期合并提交」
 * 的 Astra 配置专项探针；hook 本体即调用同一组 compute/merge 函数。
 */
import { describe, expect, test } from "vitest";

import type { AppConfig } from "../settings/types";
import { computeSettingsPatch, mergeSettingsPatch } from "./useSettingsManagement";

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    fontSize: 14,
    surfaceFontSize: 14,
    defaultViewMode: "wysiwyg",
    dataDir: "/data",
    tileColor: "#112233",
    ...overrides,
  } as unknown as AppConfig;
}

/** 与 hook 内 pendingPatchRef/latestConfigRef 运算同口径的本地模拟器。 */
function createPatchStore(initial: AppConfig) {
  let latest: AppConfig | null = initial;
  let pending: Partial<AppConfig> = {};
  return {
    /** handleSettingsChange：算补丁并入队，最新镜像同步为 next。 */
    change(next: AppConfig): void {
      const patch = computeSettingsPatch(latest, next);
      pending = { ...pending, ...patch };
      latest = next;
    },
    /** config-changed 外部合并：只并入 definedFields 到最新镜像（同步钩子同口径）。 */
    applyExternal(payload: Partial<AppConfig>): void {
      const defined = Object.fromEntries(
        Object.entries(payload).filter(([, v]) => v !== undefined),
      ) as Partial<AppConfig>;
      latest = latest ? { ...latest, ...defined } : (payload as AppConfig);
    },
    /** 定时器到期：提取补丁并清空，以最新配置为底合并提交。 */
    drain(): AppConfig {
      const toSave = pending;
      pending = {};
      return mergeSettingsPatch(latest, toSave);
    },
    getPending: () => pending,
    getLatest: () => latest,
  };
}

describe("computeSettingsPatch / mergeSettingsPatch", () => {
  test("只收集实际变化字段，无变化返回空补丁", () => {
    const prev = makeConfig();
    expect(computeSettingsPatch(prev, { ...prev, fontSize: 16 })).toEqual({ fontSize: 16 });
    expect(computeSettingsPatch(prev, prev)).toEqual({});
    expect(computeSettingsPatch(prev, { ...prev })).toEqual({});
  });

  test("Astra 探针：主窗改 fontSize 14→16，便签广播 surfaceFontSize=18，持久化零回滚合并", () => {
    const store = createPatchStore(makeConfig());
    // 主窗口改自身字号（handleSettingsChange 同口径）
    store.change({ ...store.getLatest()!, fontSize: 16 });
    // 300ms 内便签广播 surfaceFontSize: 18（config-changed 合入最新镜像）
    store.applyExternal({ surfaceFontSize: 18 });
    // 补丁里不能带 surfaceFontSize（带它，就会把 18 按旧快照写回）
    expect(store.getPending()).toEqual({ fontSize: 16 });
    // 定时器到期提交：最新配置 + 补丁
    const merged = store.drain();
    expect(merged.fontSize).toBe(16);
    expect(merged.surfaceFontSize).toBe(18);
    expect(store.getPending()).toEqual({});
  });

  test("保存期间的新改动只留新补丁：落盘结果叠加新字段不丢", () => {
    const store = createPatchStore(makeConfig());
    store.change({ ...store.getLatest()!, fontSize: 16 });
    store.applyExternal({ surfaceFontSize: 18 });
    // drain 提取本批补丁后、saveConfig 返回前又有一次本地变更（theme）
    const firstDrain = store.drain();
    expect(firstDrain).toMatchObject({ fontSize: 16, surfaceFontSize: 18 });
    store.change({ ...store.getLatest()!, theme: "dark" } as AppConfig);
    // hook 结算口径：settled = { ...savedConfig, ...pendingPatch }
    const settled = { ...firstDrain, ...store.getPending() };
    expect(settled).toMatchObject({ fontSize: 16, surfaceFontSize: 18, theme: "dark" });
  });

  test("外部合并过滤 undefined 字段，不清空最新配置已有值", () => {
    const store = createPatchStore(makeConfig({ surfaceFontSize: 15 }));
    store.applyExternal({ surfaceFontSize: undefined, fontSize: 18 });
    expect(store.getLatest()).toMatchObject({ fontSize: 18, surfaceFontSize: 15 });
  });
});

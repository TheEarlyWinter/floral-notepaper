import { useCallback, useEffect, useMemo, useRef, type MutableRefObject } from "react";
import type { TFunction } from "i18next";
import { emit } from "@tauri-apps/api/event";
import { showToast } from "../../components/Toast";
import { getErrorMessage } from "../notes/api";
import type { NoteMetadata } from "../notes/types";
import { INBOX_CATEGORY } from "../notes/insights";
import {
  chooseDataDirectory,
  getConfig,
  migrateDataDir,
  normalizeViewMode,
  saveConfig,
} from "../settings/api";
import {
  DEFAULT_SIDEBAR_ACTION_ORDER,
  moveOrderItem,
  normalizeOrder,
  type SidebarActionId,
} from "../settings/sidebarOrder";
import { normalizeTileColor } from "../settings/tileColor";
import type { AppConfig, ViewMode } from "../settings/types";

/**
 * 计算主窗口本次设置变更相对上一版最新配置实际变化的字段（增量补丁）。
 * 防抖持久化只提交补丁叠加最新配置，避免定时器闭包捕获的旧整份快照
 * 把期间便签 `config-changed` 广播的新字段（如 surfaceFontSize）写回滚（R3 P1）。
 */
export function computeSettingsPatch(prev: AppConfig | null, next: AppConfig): Partial<AppConfig> {
  if (!prev) return { ...next };
  const patch: Partial<AppConfig> = {};
  for (const key of Object.keys(next) as Array<keyof AppConfig>) {
    if (!Object.is(next[key], prev[key])) {
      (patch as Record<string, unknown>)[key] = next[key];
    }
  }
  return patch;
}

/** 在此刻最新配置之上叠加待落盘补丁，构成本次持久化提交的整份配置。 */
export function mergeSettingsPatch(latest: AppConfig | null, patch: Partial<AppConfig>): AppConfig {
  return { ...latest, ...patch } as AppConfig;
}

interface UseSettingsManagementOptions {
  t: TFunction;
  settingsOpen: boolean;
  setSettingsOpen: (open: boolean) => void;
  settingsConfig: AppConfig | null;
  setSettingsConfig: (config: AppConfig | null) => void;
  savedDataDir: string | null;
  setSavedDataDir: (dir: string | null) => void;
  categories: string[];
  editRevisionRef: MutableRefObject<number>;
  setViewMode: (mode: ViewMode) => void;
  setIsLoading: (loading: boolean) => void;
  saveCurrentNote: (force?: boolean) => Promise<boolean>;
  refreshImageBaseDir: () => void;
  refreshNotes: () => Promise<NoteMetadata[]>;
  loadNote: (id: string) => Promise<boolean>;
  clearCurrentNote: () => void;
  closeAllSidePanels: () => void;
  setAboutOpen: (open: boolean) => void;
}

export function useSettingsManagement({
  t,
  settingsOpen,
  setSettingsOpen,
  settingsConfig,
  setSettingsConfig,
  savedDataDir,
  setSavedDataDir,
  categories,
  editRevisionRef,
  setViewMode,
  setIsLoading,
  saveCurrentNote,
  refreshImageBaseDir,
  refreshNotes,
  loadNote,
  clearCurrentNote,
  closeAllSidePanels,
  setAboutOpen,
}: UseSettingsManagementOptions) {
  const settingsSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 最新配置镜像：由 settingsConfig 状态（effect）与每次本地变更/外部合并
  // （同步写入）实时更新；防抖到期时以它为底叠加 pendingPatch 提交，绝不回滚
  // 期间 config-changed 合进来的字段，零循环 emit。
  const latestConfigRef = useRef<AppConfig | null>(null);
  // 主窗口尚未落盘的局部变更补丁（字段级），定时器到期提取并清空。
  const pendingPatchRef = useRef<Partial<AppConfig>>({});
  // 上一次已落盘配置（getConfig 成功/迁移/保存成功时更新），供 viewMode/dataDir 变更判定。
  const persistedConfigRef = useRef<AppConfig | null>(null);
  const savedDataDirRef = useRef<string | null>(savedDataDir);
  // 本批待落盘补丁修改 defaultViewMode 之前的值（仅记录本批首次变更）。
  const pendingPrevViewModeRef = useRef<string | null>(null);

  useEffect(() => {
    if (settingsConfig) {
      latestConfigRef.current = settingsConfig;
      // 启动引导（useMainWindowSync 的 getConfig）落入此处时以磁盘配置为已落盘基线。
      if (!persistedConfigRef.current) persistedConfigRef.current = settingsConfig;
    }
  }, [settingsConfig]);

  useEffect(() => {
    savedDataDirRef.current = savedDataDir;
  }, [savedDataDir]);

  const sidebarActionOrder = useMemo(
    () => normalizeOrder(settingsConfig?.sidebarItemOrder, DEFAULT_SIDEBAR_ACTION_ORDER),
    [settingsConfig?.sidebarItemOrder],
  );
  const sidebarCategoryOrder = useMemo(
    () =>
      normalizeOrder(
        settingsConfig?.sidebarCategoryOrder,
        categories.filter((category) => category !== INBOX_CATEGORY),
      ),
    [categories, settingsConfig?.sidebarCategoryOrder],
  );

  const handleOpenSettings = async () => {
    if (settingsOpen) {
      setSettingsOpen(false);
      return;
    }
    setSettingsOpen(true);
    setAboutOpen(false);
    if (settingsConfig) return;
    try {
      const config = await getConfig();
      latestConfigRef.current = config;
      persistedConfigRef.current = config;
      savedDataDirRef.current = config.dataDir;
      setSettingsConfig(config);
      setSavedDataDir(config.dataDir);
      setViewMode(normalizeViewMode(config.defaultViewMode));
    } catch (error) {
      showToast(getErrorMessage(error));
    }
  };

  const handleCloseSettings = useCallback(() => {
    setSettingsOpen(false);
  }, []);

  const openSettingsFromPalette = () => {
    closeAllSidePanels();
    setSettingsOpen(true);
    if (settingsConfig) return;
    void getConfig()
      .then((config) => {
        latestConfigRef.current = config;
        persistedConfigRef.current = config;
        savedDataDirRef.current = config.dataDir;
        setSettingsConfig(config);
        setSavedDataDir(config.dataDir);
        setViewMode(normalizeViewMode(config.defaultViewMode));
      })
      .catch((error) => {
        showToast(getErrorMessage(error));
      });
  };

  const handleMigrateDataDir = async () => {
    if (!settingsConfig) return;
    try {
      const dir = await chooseDataDirectory();
      if (!dir) return;
      // 后端会在所选目录下创建 floral 子目录存放数据；先告知用户，
      // 避免其在文件管理器打开所选目录看到"空文件夹"而误判数据丢失
      const confirmed = window.confirm(
        t("settings.dataDir.confirmSubdir", {
          dir,
          defaultValue: "数据将存放在「{{dir}}」下的 floral 子文件夹中，是否继续？",
        }),
      );
      if (!confirmed) return;

      // 迁移会切换后端数据目录并立即重载笔记；先把当前编辑内容落盘，
      // 否则迁移后的 loadNote 会直接覆盖尚未保存的内存状态。
      const saved = await saveCurrentNote(true);
      if (!saved) return;
      const revisionAfterSave = editRevisionRef.current;

      setIsLoading(true);
      try {
        const savedConfig = await migrateDataDir(dir);
        const editedDuringMigration = editRevisionRef.current !== revisionAfterSave;
        latestConfigRef.current = savedConfig;
        persistedConfigRef.current = savedConfig;
        savedDataDirRef.current = savedConfig.dataDir;
        setSettingsConfig(savedConfig);
        setSavedDataDir(savedConfig.dataDir);
        // 数据目录已变：刷新图片基准目录，否则已有笔记图片仍指向旧路径
        refreshImageBaseDir();

        if (editedDuringMigration) {
          // 后端已经切到新目录，必须把迁移期间的新输入写入新目录；此时重载会
          // 覆盖编辑器内的最新内容，所以只刷新侧栏元数据。
          await saveCurrentNote(true);
          // 保存失败也刷新侧栏，让列表与后端新目录一致，避免点旧列表报错。
          await refreshNotes();
          return;
        }

        const loadedNotes = await refreshNotes();
        if (loadedNotes[0]) {
          await loadNote(loadedNotes[0].id);
        } else {
          clearCurrentNote();
        }
      } finally {
        setIsLoading(false);
      }
    } catch (error) {
      showToast(getErrorMessage(error));
    }
  };

  // 300ms 防抖持久化：到期时以最新配置为底只叠加尚未落盘的字段补丁提交，
  // 避免定时器闭包里的旧整份快照把期间收到的外部字段变更（如便签改的
  // surfaceFontSize=18）按旧值写回回滚（R3 P1）。
  const persistSettings = useCallback(() => {
    if (settingsSaveTimer.current) {
      clearTimeout(settingsSaveTimer.current);
    }
    settingsSaveTimer.current = setTimeout(async () => {
      // 先提取并清空本批补丁：saveConfig 期间的新改动只进新队列，不被本次提交吞掉。
      const patchToSave = pendingPatchRef.current;
      pendingPatchRef.current = {};
      const prevViewModeForBatch = pendingPrevViewModeRef.current;
      pendingPrevViewModeRef.current = null;
      const mergedConfig = mergeSettingsPatch(latestConfigRef.current, patchToSave);
      const previousDataDir =
        persistedConfigRef.current?.dataDir ?? savedDataDirRef.current ?? mergedConfig.dataDir;
      const previousViewMode =
        prevViewModeForBatch ??
        persistedConfigRef.current?.defaultViewMode ??
        mergedConfig.defaultViewMode;
      const normalizedConfig = {
        ...mergedConfig,
        defaultViewMode: normalizeViewMode(mergedConfig.defaultViewMode),
        tileColor: normalizeTileColor(mergedConfig.tileColor),
      };
      try {
        const savedConfig = await saveConfig(normalizedConfig);
        persistedConfigRef.current = savedConfig;
        savedDataDirRef.current = savedConfig.dataDir;
        // 保存期间又有本地新改动时，本地状态以新补丁叠加在落盘结果之上，不丢字段。
        const settledConfig =
          Object.keys(pendingPatchRef.current).length > 0
            ? { ...savedConfig, ...pendingPatchRef.current }
            : savedConfig;
        latestConfigRef.current = settledConfig;
        setSettingsConfig(settledConfig);
        setSavedDataDir(savedConfig.dataDir);
        // 只有默认视图模式本身发生变化时才切换当前视图；
        // 否则在源码模式下改字号等其它设置也会被弹回默认视图。
        if (savedConfig.defaultViewMode !== previousViewMode) {
          setViewMode(normalizeViewMode(savedConfig.defaultViewMode));
        }

        if (savedConfig.dataDir !== previousDataDir) {
          const loadedNotes = await refreshNotes();
          if (loadedNotes[0]) {
            await loadNote(loadedNotes[0].id);
          } else {
            clearCurrentNote();
          }
        }
      } catch (error) {
        // 保存失败：把本批补丁还回队列（不覆盖期间的新字段），等下一次变更重试合并。
        pendingPatchRef.current = { ...patchToSave, ...pendingPatchRef.current };
        if (pendingPrevViewModeRef.current === null) {
          pendingPrevViewModeRef.current = prevViewModeForBatch;
        }
        showToast(getErrorMessage(error));
      }
    }, 300);
  }, [refreshNotes, loadNote, clearCurrentNote, setViewMode]);

  const handleSettingsChange = useCallback(
    (nextConfig: AppConfig) => {
      const prevLatest = latestConfigRef.current;
      const patch = computeSettingsPatch(prevLatest, nextConfig);
      if (Object.keys(patch).length > 0) {
        if ("defaultViewMode" in patch && pendingPrevViewModeRef.current === null) {
          pendingPrevViewModeRef.current =
            prevLatest?.defaultViewMode ?? nextConfig.defaultViewMode;
        }
        pendingPatchRef.current = { ...pendingPatchRef.current, ...patch };
      }
      latestConfigRef.current = nextConfig;
      setSettingsConfig(nextConfig);
      void emit("config-changed", nextConfig);
      persistSettings();
    },
    [persistSettings],
  );

  const reorderSidebarAction = useCallback(
    (source: SidebarActionId, target: SidebarActionId) => {
      if (source === target || !settingsConfig) return;
      const nextOrder = moveOrderItem(sidebarActionOrder, source, target);
      handleSettingsChange({ ...settingsConfig, sidebarItemOrder: nextOrder });
    },
    [handleSettingsChange, settingsConfig, sidebarActionOrder],
  );

  const reorderSidebarCategory = useCallback(
    (source: string, target: string) => {
      if (source === target || !settingsConfig) return;
      const nextOrder = moveOrderItem(sidebarCategoryOrder, source, target);
      handleSettingsChange({ ...settingsConfig, sidebarCategoryOrder: nextOrder });
    },
    [handleSettingsChange, settingsConfig, sidebarCategoryOrder],
  );

  return {
    sidebarActionOrder,
    sidebarCategoryOrder,
    /** 最新配置引用：供 useMainWindowSync 的 config-changed 同步写入同一镜像。 */
    latestSettingsConfigRef: latestConfigRef,
    handleOpenSettings,
    handleCloseSettings,
    openSettingsFromPalette,
    handleMigrateDataDir,
    handleSettingsChange,
    reorderSidebarAction,
    reorderSidebarCategory,
  };
}

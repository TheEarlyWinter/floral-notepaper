import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  checkGlobalShortcut,
  chooseDataDirectory,
  getConfig,
  normalizeViewMode,
  saveConfig,
  updateSurfaceFontSize,
} from "./api";
import type { AppConfig } from "./types";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));

const mockedInvoke = vi.mocked(invoke);
const mockedOpen = vi.mocked(open);

describe("settings api", () => {
  beforeEach(() => {
    mockedInvoke.mockReset();
    mockedOpen.mockReset();
  });

  test("gets config through Rust", async () => {
    const config: AppConfig = {
      locale: "zh-CN",
      dataDir: "D:\\notes",
      globalShortcut: "Ctrl+Space",
      closeToTray: true,
      closeTabShortcut: "Ctrl+W",
      autostart: false,
      defaultViewMode: "split",
      noteAutoSave: true,
      noteSurfaceAutoSave: true,
      tileColor: "#f6f3ec",
      tileColorMode: "system",
      theme: "light",
      fontSize: 14,
      surfaceFontSize: 14,
      tabIndentSize: 2,
      externalFileAutoSave: true,
      rememberSurfaceSize: true,
      tileCtrlClose: true,
      tileDoubleClickToEdit: false,
      tileSaveReturnsToPin: false,
      toggleVisibilityShortcut: "",
      quickCaptureShortcut: "Alt+Shift+Space",
      tileRenderMarkdown: false,
      tileDesktopOnly: false,
      renderHtmlMarkdown: false,
      splitScrollSync: true,
      openAtCursor: true,
      presetTheme: "default",
      accentColor: "",
      codeTheme: "light",
      editorFontFamily: "",
      editorLineHeight: 1.8,
      editorParagraphSpacing: 0,
      preserveBlankLines: false,
      editorWidth: "normal",
      sidebarPosition: "left",
      windowOpacity: 1,
      rememberWindowSize: false,
      showOutline: false,
      codeLineNumbers: false,
      linkPreview: true,
      customCss: "",
      templates: [],
    };
    mockedInvoke.mockResolvedValue(config);

    await expect(getConfig()).resolves.toBe(config);

    expect(invoke).toHaveBeenCalledWith("config_get");
  });

  test("saves config through Rust", async () => {
    const config: AppConfig = {
      locale: "zh-CN",
      dataDir: "D:\\notes",
      globalShortcut: "Alt+Space",
      closeToTray: false,
      closeTabShortcut: "Alt+F4",
      autostart: true,
      defaultViewMode: "preview",
      noteAutoSave: false,
      noteSurfaceAutoSave: false,
      tileColor: "#efe8dc",
      tileColorMode: "custom",
      theme: "dark",
      fontSize: 16,
      surfaceFontSize: 16,
      tabIndentSize: 4,
      externalFileAutoSave: true,
      rememberSurfaceSize: true,
      tileCtrlClose: true,
      tileDoubleClickToEdit: true,
      tileSaveReturnsToPin: true,
      toggleVisibilityShortcut: "",
      quickCaptureShortcut: "Alt+Shift+Space",
      tileRenderMarkdown: false,
      tileDesktopOnly: true,
      renderHtmlMarkdown: false,
      splitScrollSync: true,
      openAtCursor: true,
      presetTheme: "paper",
      accentColor: "",
      codeTheme: "dark",
      editorFontFamily: "",
      editorLineHeight: 1.8,
      editorParagraphSpacing: 0,
      preserveBlankLines: false,
      editorWidth: "normal",
      sidebarPosition: "left",
      windowOpacity: 1,
      rememberWindowSize: false,
      showOutline: false,
      codeLineNumbers: false,
      linkPreview: true,
      customCss: "",
      templates: [],
    };
    mockedInvoke.mockResolvedValue(config);

    await expect(saveConfig(config)).resolves.toBe(config);

    expect(invoke).toHaveBeenCalledWith("config_save", { config });
  });

  test("updates only the surface font size through the partial Rust command", async () => {
    const config = { surfaceFontSize: 18 } as AppConfig;
    mockedInvoke.mockResolvedValue(config);

    await expect(updateSurfaceFontSize(18)).resolves.toBe(config);

    expect(invoke).toHaveBeenCalledWith("config_update_surface_font_size", {
      surfaceFontSize: 18,
    });
  });

  test("checks global shortcut availability through Rust", async () => {
    const result = {
      available: false,
      conflictType: "system",
      message: "与 macOS 系统快捷键冲突",
    };
    mockedInvoke.mockResolvedValue(result);

    await expect(checkGlobalShortcut("Command+Space")).resolves.toBe(result);

    expect(invoke).toHaveBeenCalledWith("global_shortcut_check", {
      shortcut: "Command+Space",
    });
  });

  test("normalizes supported view modes and falls back to wysiwyg", () => {
    expect(normalizeViewMode("wysiwyg")).toBe("wysiwyg");
    expect(normalizeViewMode("edit")).toBe("edit");
    expect(normalizeViewMode("split")).toBe("split");
    expect(normalizeViewMode("preview")).toBe("preview");
    expect(normalizeViewMode("unknown")).toBe("wysiwyg");
    expect(normalizeViewMode("")).toBe("wysiwyg");
    expect(normalizeViewMode("WYSIWYG")).toBe("wysiwyg");
  });

  test("chooses a data directory through the folder picker", async () => {
    mockedOpen.mockResolvedValue("D:\\notes");

    await expect(chooseDataDirectory()).resolves.toBe("D:\\notes");

    expect(open).toHaveBeenCalledWith({
      directory: true,
      multiple: false,
    });
  });

  test("returns null when choosing a data directory is cancelled", async () => {
    mockedOpen.mockResolvedValue(null);

    await expect(chooseDataDirectory()).resolves.toBeNull();
  });
});

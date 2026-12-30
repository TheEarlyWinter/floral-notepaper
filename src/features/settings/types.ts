export type ViewMode = "wysiwyg" | "edit" | "split" | "preview";

export type ThemeOption = "light" | "dark" | "system";

export type TileColorMode = "system" | "custom";
export type BackgroundFit = "cover" | "contain" | "repeat";

/** 预设主题名："default" 表示不使用预设（使用自定义主题色） */
export type PresetTheme = "default" | "paper" | "cherry" | "pine" | "ocean" | "lavender" | "sunset";

export type CodeTheme = "light" | "dark";

export type EditorWidth = "narrow" | "normal" | "wide";

export type SidebarPosition = "left" | "right";

export type SyncProvider = "none" | "webdav" | "git";

export interface NoteTemplate {
  id: string;
  name: string;
  content: string;
}

export interface AppConfig {
  locale: string;
  dataDir: string;
  globalShortcut: string;
  closeToTray: boolean;
  closeTabShortcut: string;
  commandPaletteShortcut?: string;
  autostart: boolean;
  defaultViewMode: string;
  noteAutoSave: boolean;
  noteSurfaceAutoSave: boolean;
  tileColor: string;
  tileColorMode: TileColorMode;
  theme: ThemeOption;
  fontSize: number;
  surfaceFontSize: number;
  tabIndentSize: number;
  externalFileAutoSave: boolean;
  rememberSurfaceSize: boolean;
  tileCtrlClose: boolean;
  tileDoubleClickToEdit: boolean;
  tileSaveReturnsToPin: boolean;
  tileRenderMarkdown: boolean;
  /** Keep pinned tiles below normal windows so they are visible on the desktop only. */
  tileDesktopOnly: boolean;
  renderHtmlMarkdown: boolean;
  splitScrollSync: boolean;
  /** Ctrl+滚轮缩放编辑器字号（默认开启；关闭时仍拦截整页缩放）。旧配置缺省时按开启处理。 */
  ctrlWheelZoom?: boolean;
  /** 编辑器/窗口失焦时自动保存当前笔记（默认关闭，严格 opt-in）。 */
  autoSaveOnFocusChange?: boolean;
  /** 保存时删除行尾空白（默认关闭；围栏代码块内部行受保护）。 */
  trimTrailingWhitespace?: boolean;
  /** 保存时为空文档外补齐末尾换行（默认关闭）。 */
  insertFinalNewline?: boolean;
  surfaceWidth?: number;
  surfaceHeight?: number;
  toggleVisibilityShortcut: string;
  quickCaptureShortcut: string;
  openAtCursor: boolean;
  backgroundImagePath?: string;
  backgroundFit?: BackgroundFit;
  backgroundDim?: number;
  backgroundBlur?: number;
  backgroundScale?: number;
  backgroundPositionX?: number;
  backgroundPositionY?: number;
  // ── 主题系统升级 ──
  presetTheme: PresetTheme;
  accentColor: string;
  codeTheme: CodeTheme;
  // ── 排版定制 ──
  editorFontFamily: string;
  editorLineHeight: number;
  editorParagraphSpacing: number;
  preserveBlankLines: boolean;
  editorWidth: EditorWidth;
  // ── 布局定制 ──
  sidebarPosition: SidebarPosition;
  windowOpacity: number;
  rememberWindowSize: boolean;
  /** Ordered fixed actions displayed at the top of the sidebar. */
  sidebarItemOrder?: string[];
  /** Ordered category names displayed below the fixed sidebar actions. */
  sidebarCategoryOrder?: string[];
  // ── Markdown 渲染 ──
  showOutline: boolean;
  codeLineNumbers: boolean;
  linkPreview: boolean;
  // ── 自定义 CSS ──
  customCss: string;
  templates: NoteTemplate[];
  // ── 图片压缩 ──
  imageCompressWebp?: boolean;
  imageCompressQuality?: number;

  // ── 云同步（默认关闭，严格 opt-in） ──
  syncProvider?: SyncProvider;
  syncAutoIntervalMinutes?: number;
  syncWebdavUrl?: string;
  syncWebdavUsername?: string;
  syncWebdavRemoteDir?: string;
  syncGitRemoteUrl?: string;
  syncGitBranch?: string;
  syncGitUsername?: string;
}

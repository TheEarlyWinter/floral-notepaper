use super::{
    config::{default_close_tab_shortcut, default_command_palette_shortcut, resolve_data_dir},
    migration::{invalidate_data_dir_reconciliation, known_data_migration_candidates_for},
    store::title_from_content,
    AppConfig, MergeNotesRequest, MetadataFile, NoteMetadata, NoteStore, NoteTemplate,
    SaveNoteRequest,
};
use crate::json_io::write_json_atomic;
use chrono::Utc;
use std::{
    fs,
    path::{Path, PathBuf},
};
use uuid::Uuid;

fn test_root(name: &str) -> PathBuf {
    let base = std::env::var_os("FLORAL_NOTEPAPER_TEST_TEMP_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("floral-notepaper-rust-tests"));
    let root = base.join(name);
    if root.exists() {
        fs::remove_dir_all(&root).expect("remove stale test root");
    }
    fs::create_dir_all(&root).expect("create test root");
    root
}

fn test_store(name: &str) -> NoteStore {
    let root = test_root(name);
    let store = NoteStore::new(root.clone(), root);
    // 先写入独立配置，避免测试在开发机上误迁移用户的真实旧数据目录。
    write_json_atomic(&store.config_path(), &store.default_config())
        .expect("write isolated test config");
    store
}

fn save_request(title: &str, content: &str) -> SaveNoteRequest {
    SaveNoteRequest {
        title: title.into(),
        content: content.into(),
        category: String::new(),
        tags: Some(Vec::new()),
        pinned: Some(false),
    }
}

// 自动取名之前留下的笔记：没有标题，文件名只有 ID
fn bare_id_note(id: &str, category: &str) -> NoteMetadata {
    NoteMetadata {
        id: id.into(),
        title: String::new(),
        file_name: format!("{id}.md"),
        category: category.into(),
        created_at: Utc::now(),
        updated_at: Utc::now(),
        word_count: 0,
        preview: String::new(),
        tags: Vec::new(),
        pinned: false,
    }
}

#[test]
fn creates_updates_reads_and_deletes_markdown_notes() {
    let store = test_store("crud");

    let created = store
        .create_note(SaveNoteRequest {
            title: "A/B:Test".into(),
            content: "hello\nworld".into(),
            category: String::new(),
            tags: Some(vec!["work".into(), "urgent".into()]),
            pinned: Some(true),
        })
        .expect("create note");

    assert_eq!(created.title, "A/B:Test");
    assert_eq!(created.tags, ["work", "urgent"]);
    assert!(created.pinned);
    assert_eq!(created.content, "hello\nworld");
    assert_eq!(created.word_count, 10);
    assert!(created.file_name.ends_with(".md"));
    assert!(created.file_name.contains("A_B_Test"));

    let loaded = store.read_note(&created.id).expect("read note");
    assert_eq!(loaded, created);

    let listed = store.list_notes().expect("list notes");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, created.id);
    assert_eq!(listed[0].preview, "hello world");

    let updated = store
        .update_note(
            &created.id,
            SaveNoteRequest {
                title: "".into(),
                content: "# 新标题\nsecond line".into(),
                category: String::new(),
                tags: Some(vec!["archive".into()]),
                pinned: Some(false),
            },
        )
        .expect("update note");

    assert_eq!(updated.title, "");
    assert_eq!(updated.tags, ["archive"]);
    assert!(!updated.pinned);
    assert_eq!(updated.content, "# 新标题\nsecond line");
    // 已取名的无标题笔记继续编辑首行不自动改名，避免同步产生高频 rename
    assert_eq!(updated.file_name, created.file_name);

    store.delete_note(&created.id).expect("delete note");
    assert!(store.read_note(&created.id).is_err());
    assert!(store.list_notes().expect("list after delete").is_empty());
}

#[test]
fn rejects_unsafe_note_paths_and_recovers_unsafe_metadata() {
    let store = test_store("unsafe-paths");
    assert!(store
        .create_note(SaveNoteRequest {
            title: "越界分类".into(),
            content: "不应写入分类目录外".into(),
            category: "../outside".into(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .is_err());
    assert!(store.create_category(".").is_err());

    let note = store
        .create_note(SaveNoteRequest {
            title: "安全笔记".into(),
            content: "正文".into(),
            category: String::new(),
            tags: Some(vec!["保留".into()]),
            pinned: Some(true),
        })
        .expect("create note");
    let metadata_path = store.metadata_path();
    let metadata = fs::read_to_string(&metadata_path).expect("read metadata");
    fs::write(
        &metadata_path,
        metadata.replace(&note.file_name, "../escape.md"),
    )
    .expect("write unsafe metadata");

    let recovered = store.list_notes().expect("recover unsafe metadata");
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].id, note.id);
    assert!(
        store.data_dir().join("metadata.corrupt-").exists()
            || fs::read_dir(store.data_dir())
                .expect("read data directory")
                .filter_map(|entry| entry.ok())
                .any(|entry| {
                    entry
                        .file_name()
                        .to_string_lossy()
                        .starts_with("metadata.corrupt-")
                })
    );
}

#[test]
fn merges_notes_preserving_target_history_and_combining_tags() {
    let store = test_store("merge-notes");
    let target = store
        .create_note(SaveNoteRequest {
            title: "目标笔记".into(),
            content: "目标内容".into(),
            category: "学习".into(),
            tags: Some(vec!["机械".into()]),
            pinned: Some(true),
        })
        .expect("create target");
    let source = store
        .create_note(SaveNoteRequest {
            title: "来源笔记".into(),
            content: "来源内容".into(),
            category: "收件箱".into(),
            tags: Some(vec!["机械".into(), "待整理".into()]),
            pinned: Some(false),
        })
        .expect("create source");

    let merged = store
        .merge_notes(MergeNotesRequest {
            target_id: target.id.clone(),
            source_id: source.id.clone(),
        })
        .expect("merge notes");

    assert!(merged.content.contains("目标内容"));
    assert!(merged.content.contains("## 合并自：来源笔记"));
    assert!(merged.content.contains("来源内容"));
    assert_eq!(merged.category, "学习");
    assert!(merged.pinned);
    assert_eq!(merged.tags, ["机械", "待整理"]);
    assert!(store.read_note(&source.id).is_err());
    assert_eq!(store.list_notes().expect("list notes").len(), 1);
    assert_eq!(
        store.list_note_versions(&target.id).expect("history").len(),
        1
    );
    assert!(store
        .merge_notes(MergeNotesRequest {
            target_id: target.id.clone(),
            source_id: target.id,
        })
        .is_err());
}

#[test]
fn serializes_concurrent_note_creations_without_losing_metadata() {
    let store = std::sync::Arc::new(test_store("concurrent-create"));
    let mut workers = Vec::new();
    for index in 0..2 {
        let store = store.clone();
        workers.push(std::thread::spawn(move || {
            store.create_note(SaveNoteRequest {
                title: format!("并发笔记 {index}"),
                content: format!("正文 {index}"),
                category: String::new(),
                tags: Some(Vec::new()),
                pinned: Some(false),
            })
        }));
    }
    for worker in workers {
        worker.join().expect("join worker").expect("create note");
    }

    let notes = store.list_notes().expect("list concurrent notes");
    assert_eq!(notes.len(), 2);
}

#[test]
fn keeps_note_versions_and_restores_a_previous_content_snapshot() {
    let store = test_store("history");
    let created = store
        .create_note(SaveNoteRequest {
            title: "历史测试".into(),
            content: "第一版".into(),
            category: String::new(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create note");

    store
        .update_note(
            &created.id,
            SaveNoteRequest {
                title: "历史测试".into(),
                content: "第二版".into(),
                category: String::new(),
                tags: Some(Vec::new()),
                pinned: Some(false),
            },
        )
        .expect("update note");

    let versions = store
        .list_note_versions(&created.id)
        .expect("list versions");
    assert_eq!(versions.len(), 1);
    assert_eq!(versions[0].preview, "第一版");

    let restored = store
        .restore_note_version(&created.id, &versions[0].id)
        .expect("restore version");
    assert_eq!(restored.content, "第一版");
    // 恢复前的第二版也会被保留为可再次恢复的快照。
    assert_eq!(
        store
            .list_note_versions(&created.id)
            .expect("list restored history")
            .len(),
        2
    );
}

#[test]
fn keeps_at_most_twenty_note_versions() {
    let store = test_store("history-limit");
    let created = store
        .create_note(SaveNoteRequest {
            title: "历史上限".into(),
            content: "版本 0".into(),
            category: String::new(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create note");

    for index in 1..=25 {
        store
            .update_note(
                &created.id,
                SaveNoteRequest {
                    title: "历史上限".into(),
                    content: format!("版本 {index}"),
                    category: String::new(),
                    tags: Some(Vec::new()),
                    pinned: Some(false),
                },
            )
            .expect("update note");
    }

    assert_eq!(
        store
            .list_note_versions(&created.id)
            .expect("list versions")
            .len(),
        20
    );
}

#[test]
fn opens_the_same_daily_note_for_the_same_day() {
    let store = test_store("daily-note");
    let first = store.open_daily_note().expect("open first daily note");
    let second = store.open_daily_note().expect("open second daily note");

    assert_eq!(first.id, second.id);
    assert!(first.tags.iter().any(|tag| tag == "daily"));
    assert_eq!(store.list_notes().expect("list daily note").len(), 1);
}

#[test]
fn rebuilds_metadata_when_metadata_json_is_corrupt() {
    let store = test_store("repair");
    let first = store
        .create_note(SaveNoteRequest {
            title: "第一条".into(),
            content: "# 第一条\n正文".into(),
            category: String::new(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create first");
    let second = store
        .create_note(SaveNoteRequest {
            title: "第二条".into(),
            content: "第二条正文".into(),
            category: String::new(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create second");

    fs::write(store.metadata_path(), "{ broken json").expect("corrupt metadata");

    let repaired = store.list_notes().expect("repair metadata");
    let ids: Vec<_> = repaired.iter().map(|note| note.id.as_str()).collect();

    assert_eq!(repaired.len(), 2);
    assert!(ids.contains(&first.id.as_str()));
    assert!(ids.contains(&second.id.as_str()));

    // 损坏文件被备份保留，供事后取证分析
    let corrupt_backup = fs::read_dir(store.data_dir())
        .expect("read data dir")
        .filter_map(|entry| entry.ok())
        .any(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("metadata.corrupt-")
        });
    assert!(corrupt_backup, "corrupt metadata should be backed up");
}

#[test]
fn reads_and_writes_config_json() {
    let store = test_store("config");
    fs::create_dir_all(store.config_dir.as_path()).expect("create config dir");
    write_json_atomic(&store.config_path(), &store.default_config()).expect("write default config");

    let default_config = store.load_config().expect("load default config");
    #[cfg(target_os = "macos")]
    assert_eq!(default_config.global_shortcut, "Command+Option+N");
    #[cfg(not(target_os = "macos"))]
    assert_eq!(default_config.global_shortcut, "Ctrl+Space");
    assert!(default_config.note_auto_save);
    assert!(default_config.note_surface_auto_save);
    assert_eq!(default_config.tile_color, "#f6f3ec");
    assert_eq!(default_config.tile_color_mode, "system");
    assert!(!default_config.tile_double_click_to_edit);
    assert!(!default_config.tile_save_returns_to_pin);
    assert!(!default_config.tile_desktop_only);
    assert_eq!(default_config.theme, "system");
    assert_eq!(default_config.quick_capture_shortcut, "Alt+Shift+Space");
    assert_eq!(default_config.preset_theme, "default");
    assert_eq!(default_config.code_theme, "light");
    assert_eq!(default_config.editor_line_height, 1.8);
    assert!(!default_config.preserve_blank_lines);
    assert_eq!(default_config.window_opacity, 1.0);
    assert!(default_config.link_preview);
    assert!(default_config.templates.is_empty());
    assert_eq!(default_config.locale, "zh-CN");
    assert!(default_config.image_compress_webp);
    assert_eq!(default_config.image_compress_quality, 0.85);
    assert!(default_config.ctrl_wheel_zoom);
    assert!(!default_config.auto_save_on_focus_change);
    assert!(!default_config.trim_trailing_whitespace);
    assert!(!default_config.insert_final_newline);
    assert_eq!(
        default_config.data_dir.as_deref(),
        Some(store.data_dir().to_string_lossy().as_ref())
    );

    let mut saved = AppConfig {
        locale: "en-US".into(),
        data_dir: None,
        global_shortcut: "Alt+Space".into(),
        close_to_tray: false,
        close_tab_shortcut: default_close_tab_shortcut(),
        command_palette_shortcut: default_command_palette_shortcut(),
        autostart: true,
        default_view_mode: "preview".into(),
        note_auto_save: false,
        note_surface_auto_save: false,
        tile_color: "#efe8dc".into(),
        tile_color_mode: "custom".into(),
        theme: "dark".into(),
        font_size: 16,
        surface_font_size: 16,
        tab_indent_size: 2,
        external_file_auto_save: true,
        background_image_path: String::new(),
        background_fit: "cover".into(),
        background_dim: 0.25,
        background_blur: 0.0,
        background_scale: 1.0,
        background_position_x: 50.0,
        background_position_y: 50.0,
        remember_surface_size: true,
        tile_ctrl_close: true,
        tile_double_click_to_edit: true,
        tile_save_returns_to_pin: true,
        tile_render_markdown: false,
        tile_desktop_only: true,
        render_html_markdown: false,
        split_scroll_sync: true,
        ctrl_wheel_zoom: false,
        auto_save_on_focus_change: true,
        trim_trailing_whitespace: true,
        insert_final_newline: true,
        surface_width: None,
        surface_height: None,
        toggle_visibility_shortcut: String::new(),
        quick_capture_shortcut: "Ctrl+Alt+Space".into(),
        preset_theme: "paper".into(),
        accent_color: "#7a5b32".into(),
        code_theme: "dark".into(),
        editor_font_family: "Source Han Serif SC".into(),
        editor_line_height: 2.0,
        editor_paragraph_spacing: 12,
        preserve_blank_lines: true,
        editor_width: "wide".into(),
        sidebar_position: "right".into(),
        window_opacity: 0.85,
        remember_window_size: true,
        sidebar_item_order: vec!["inbox".into(), "daily".into()],
        sidebar_category_order: vec!["学习".into(), "生活".into()],
        show_outline: true,
        code_line_numbers: true,
        link_preview: false,
        custom_css: ".note { color: red; }".into(),
        templates: vec![NoteTemplate {
            id: "study".into(),
            name: "学习笔记".into(),
            content: "# 标题\n".into(),
        }],
        sync_provider: "none".into(),
        sync_auto_interval_minutes: 0,
        sync_webdav_url: String::new(),
        sync_webdav_username: String::new(),
        sync_webdav_remote_dir: "floral-notepaper".into(),
        sync_git_remote_url: String::new(),
        sync_git_branch: "main".into(),
        sync_git_username: String::new(),
        notes_dir: None,
        last_known_base_dir: None,
        image_compress_webp: false,
        image_compress_quality: 0.72,
        open_at_cursor: true,
    };

    store.save_config(saved.clone()).expect("save config");

    let loaded = store.load_config().expect("reload config");
    saved.data_dir = Some(store.data_dir().to_string_lossy().to_string());
    assert_eq!(loaded, saved);
    assert_eq!(loaded.templates[0].name, "学习笔记");
}

#[test]
fn data_migration_candidates_include_legacy_chinese_dirs() {
    let candidates = known_data_migration_candidates_for(
        Some("/Users/alice".into()),
        Some(r"C:\Users\Alice".into()),
    );

    assert!(candidates.contains(&PathBuf::from("/Users/alice").join("Documents").join("花笺")));
    assert!(candidates.contains(
        &PathBuf::from("/Users/alice")
            .join("Library")
            .join("Application Support")
            .join("花笺")
    ));
    assert!(candidates.contains(
        &PathBuf::from(r"C:\Users\Alice")
            .join("Documents")
            .join("花笺")
    ));
}

#[test]
fn loads_legacy_config_with_note_surface_auto_save_enabled() {
    let store = test_store("legacy-config");
    let notes_dir = store.data_dir().join("notes");
    fs::create_dir_all(&notes_dir).expect("create notes dir");
    fs::write(
        store.config_path(),
        format!(
            r#"{{
  "notesDir": "{}",
  "globalShortcut": "Ctrl+Space",
  "closeToTray": true,
  "autostart": false,
  "defaultViewMode": "split"
}}"#,
            notes_dir.to_string_lossy().replace('\\', "\\\\")
        ),
    )
    .expect("write legacy config");

    let loaded = store.load_config().expect("load legacy config");

    assert!(loaded.note_auto_save);
    assert!(loaded.note_surface_auto_save);
    assert_eq!(loaded.tile_color, "#f6f3ec");
    assert_eq!(loaded.tile_color_mode, "system");
    assert!(!loaded.tile_double_click_to_edit);
    assert!(!loaded.tile_save_returns_to_pin);
    assert_eq!(loaded.theme, "system");
    assert_eq!(loaded.preset_theme, "default");
    assert_eq!(loaded.code_theme, "light");
    assert_eq!(loaded.editor_line_height, 1.8);
    assert!(!loaded.preserve_blank_lines);
    assert_eq!(loaded.window_opacity, 1.0);
    assert!(loaded.link_preview);
    assert_eq!(loaded.locale, "zh-CN");
    assert_eq!(loaded.font_size, 14);
    assert_eq!(loaded.surface_font_size, 14);
    assert_eq!(loaded.quick_capture_shortcut, "Alt+Shift+Space");
    assert!(loaded.ctrl_wheel_zoom);
    assert!(!loaded.auto_save_on_focus_change);
    assert!(!loaded.trim_trailing_whitespace);
    assert!(!loaded.insert_final_newline);
}

#[test]
fn app_config_deserialization_defaults_missing_quick_capture_shortcut_and_preserves_empty() {
    let missing_json = r#"{
  "globalShortcut": "Ctrl+Space",
  "closeToTray": true,
  "autostart": false,
  "defaultViewMode": "split"
}"#;
    let parsed_missing: AppConfig = serde_json::from_str(missing_json)
        .expect("deserialize config without quickCaptureShortcut");
    assert_eq!(parsed_missing.quick_capture_shortcut, "Alt+Shift+Space");

    let empty_json = r#"{
  "globalShortcut": "Ctrl+Space",
  "closeToTray": true,
  "autostart": false,
  "defaultViewMode": "split",
  "quickCaptureShortcut": ""
}"#;
    let parsed_empty: AppConfig = serde_json::from_str(empty_json)
        .expect("deserialize config with empty quickCaptureShortcut");
    assert_eq!(parsed_empty.quick_capture_shortcut, "");
    assert!(parsed_empty.image_compress_webp);
    assert_eq!(parsed_empty.image_compress_quality, 0.85);
}

#[test]
fn app_config_clamps_image_compress_quality_on_load_and_save() {
    let store = test_store("image-compress-quality-clamp");
    fs::create_dir_all(store.config_dir.as_path()).expect("create config dir");
    fs::write(
        store.config_path(),
        r#"{
  "globalShortcut": "Ctrl+Space",
  "closeToTray": true,
  "autostart": false,
  "defaultViewMode": "split",
  "imageCompressWebp": false,
  "imageCompressQuality": 0.2
}"#,
    )
    .expect("write config with low quality");

    let loaded = store.load_config().expect("load config");
    assert!(!loaded.image_compress_webp);
    assert_eq!(loaded.image_compress_quality, 0.60);

    let mut high = loaded;
    high.image_compress_quality = 1.5;
    let saved = store
        .save_config(high)
        .expect("save config with high quality");
    assert_eq!(saved.image_compress_quality, 0.95);
}

fn legacy_config_json(notes_dir: &Path, background_image_path: &str) -> String {
    format!(
        r#"{{
  "notesDir": "{}",
  "globalShortcut": "Ctrl+Space",
  "closeToTray": true,
  "autostart": false,
  "defaultViewMode": "split",
  "backgroundImagePath": "{}"
}}"#,
        notes_dir.to_string_lossy().replace('\\', "\\\\"),
        background_image_path.replace('\\', "\\\\")
    )
}

#[test]
fn migrates_legacy_aux_data_when_notes_dir_was_customized() {
    let root = test_root("legacy-aux-migration");
    let old_dir = root.join("old-base");
    let custom_dir = root.join("custom");
    let custom_notes = custom_dir.join("notes");
    fs::create_dir_all(&custom_notes).expect("create custom notes dir");
    fs::write(custom_notes.join("id-1_笔记.md"), "# 标题\n内容").expect("write note");

    fs::create_dir_all(old_dir.join("images").join("id-1")).expect("create images dir");
    fs::write(old_dir.join("images").join("id-1").join("p.png"), b"png").expect("write image");
    fs::create_dir_all(old_dir.join("backgrounds")).expect("create backgrounds dir");
    fs::write(old_dir.join("backgrounds").join("bg-1.png"), b"bg").expect("write background");
    fs::write(old_dir.join("metadata.json"), r#"{"notes":[]}"#).expect("write metadata");
    let old_background = old_dir.join("backgrounds").join("bg-1.png");
    fs::write(
        old_dir.join("config.json"),
        legacy_config_json(&custom_notes, &old_background.to_string_lossy()),
    )
    .expect("write legacy config");

    let store = NoteStore::new(root.join("appdata"), custom_dir.clone());
    store
        .migrate_config_from_candidates(std::slice::from_ref(&old_dir))
        .expect("migrate legacy config");

    assert!(custom_dir.join("metadata.json").exists());
    assert!(custom_dir
        .join("images")
        .join("id-1")
        .join("p.png")
        .exists());
    assert!(custom_dir.join("backgrounds").join("bg-1.png").exists());
    assert!(!old_dir.join("metadata.json").exists());
    assert!(!old_dir.join("images").exists());
    assert!(!old_dir.join("backgrounds").exists());

    let migrated: AppConfig =
        serde_json::from_str(&fs::read_to_string(store.config_path()).expect("read config"))
            .expect("parse migrated config");
    assert_eq!(
        migrated.data_dir.as_deref(),
        Some(custom_dir.to_string_lossy().as_ref())
    );
    assert_eq!(
        migrated.background_image_path,
        custom_dir
            .join("backgrounds")
            .join("bg-1.png")
            .to_string_lossy()
    );
}

#[test]
fn rescues_loose_notes_from_pre_suffix_custom_dir() {
    let root = test_root("legacy-loose-notes");
    let old_dir = root.join("old-base");
    // v1.0.0–v1.0.3 自定义目录不带 notes 后缀，笔记直接位于目录顶层
    let custom_dir = root.join("custom");
    fs::create_dir_all(custom_dir.join("工作")).expect("create category dir");
    fs::write(custom_dir.join("id-1_第一篇.md"), "# 第一篇").expect("write loose note");
    fs::write(custom_dir.join("工作").join("id-2_第二篇.md"), "# 第二篇")
        .expect("write category note");
    fs::write(custom_dir.join("无关文件.md"), "未被跟踪").expect("write untracked file");

    fs::create_dir_all(&old_dir).expect("create old base");
    fs::write(
        old_dir.join("metadata.json"),
        r#"{"notes":[
  {"id":"id-1","title":"第一篇","fileName":"id-1_第一篇.md","category":"","createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-02T00:00:00Z","wordCount":3,"preview":"第一篇"},
  {"id":"id-2","title":"第二篇","fileName":"id-2_第二篇.md","category":"工作","createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-01T00:00:00Z","wordCount":3,"preview":"第二篇"}
]}"#,
    )
    .expect("write legacy metadata");
    fs::write(
        old_dir.join("config.json"),
        legacy_config_json(&custom_dir, ""),
    )
    .expect("write legacy config");

    let store = NoteStore::new(root.join("appdata"), custom_dir.clone());
    store
        .migrate_config_from_candidates(std::slice::from_ref(&old_dir))
        .expect("migrate legacy config");

    assert!(custom_dir.join("notes").join("id-1_第一篇.md").exists());
    assert!(custom_dir
        .join("notes")
        .join("工作")
        .join("id-2_第二篇.md")
        .exists());
    assert!(!custom_dir.join("id-1_第一篇.md").exists());
    // metadata 未跟踪的文件留在原处
    assert!(custom_dir.join("无关文件.md").exists());
    // metadata.json 一并迁入新数据目录，created_at 不丢失
    assert!(custom_dir.join("metadata.json").exists());

    let notes = store.list_notes().expect("list notes after migration");
    assert_eq!(notes.len(), 2);
    let first = notes
        .iter()
        .find(|note| note.id == "id-1")
        .expect("find first note");
    assert_eq!(first.created_at.to_rfc3339(), "2026-01-01T00:00:00+00:00");
}

#[test]
fn rescues_loose_notes_by_scanning_when_metadata_missing() {
    let root = test_root("legacy-loose-notes-scan");
    let old_dir = root.join("old-base");
    let custom_dir = root.join("custom");
    fs::create_dir_all(custom_dir.join("分类")).expect("create category dir");
    fs::write(custom_dir.join("id-1_散落.md"), "# 散落").expect("write loose note");
    fs::write(custom_dir.join("分类").join("id-2_归类.md"), "# 归类").expect("write category note");

    fs::create_dir_all(&old_dir).expect("create old base");
    fs::write(
        old_dir.join("config.json"),
        legacy_config_json(&custom_dir, ""),
    )
    .expect("write legacy config");

    let store = NoteStore::new(root.join("appdata"), custom_dir.clone());
    store
        .migrate_config_from_candidates(std::slice::from_ref(&old_dir))
        .expect("migrate legacy config");

    assert!(custom_dir.join("notes").join("id-1_散落.md").exists());
    assert!(custom_dir
        .join("notes")
        .join("分类")
        .join("id-2_归类.md")
        .exists());
}

// 模拟 FLORAL_NOTEPAPER_DATA_DIR 改向新空目录：旧位置数据应自动迁移过来
#[test]
fn relocates_data_when_target_dir_is_empty() {
    let root = test_root("relocate-empty");
    let config_dir = root.join("config");
    let old_data = root.join("old");
    let new_data = root.join("new");

    // 在旧位置创建一条笔记，并把 config 持久化为指向旧位置
    let old_store = NoteStore::new(config_dir.clone(), old_data.clone());
    let created = old_store
        .create_note(SaveNoteRequest {
            title: "重定位".into(),
            content: "# 重定位\n正文".into(),
            category: String::new(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create note in old dir");
    old_store.load_config().expect("persist old config");

    // 新 store 共享同一 config 目录，但 data_dir 指向新空目录
    let new_store = NoteStore::new(config_dir.clone(), new_data.clone());
    let notes = new_store.list_notes().expect("list after relocate");

    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].id, created.id);
    assert!(new_data.join("metadata.json").exists());
    assert!(!old_data.join("metadata.json").exists());

    let config: AppConfig =
        serde_json::from_str(&fs::read_to_string(new_store.config_path()).expect("read config"))
            .expect("parse config");
    assert_eq!(
        config.data_dir.as_deref(),
        Some(new_data.to_string_lossy().as_ref())
    );
}

// 新位置已有用户数据时绝不合并，保留两边，防止交叉污染
#[test]
fn does_not_merge_relocated_data_into_non_empty_target() {
    let root = test_root("relocate-non-empty");
    let config_dir = root.join("config");
    let old_data = root.join("old");
    let new_data = root.join("new");

    let old_store = NoteStore::new(config_dir.clone(), old_data.clone());
    old_store
        .create_note(SaveNoteRequest {
            title: "旧数据".into(),
            content: "旧正文".into(),
            category: String::new(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create old note");
    old_store.load_config().expect("persist old config");

    // 新位置已有独立笔记
    let seed_store = NoteStore::new(root.join("seed-config"), new_data.clone());
    let kept = seed_store
        .create_note(SaveNoteRequest {
            title: "新数据".into(),
            content: "新正文".into(),
            category: String::new(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create new note");

    let new_store = NoteStore::new(config_dir.clone(), new_data.clone());
    let notes = new_store.list_notes().expect("list after relocate");

    // 只保留新位置原有数据，旧数据未被搬入合并
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].id, kept.id);
    // 旧数据原地保留，未丢失
    assert!(old_data.join("metadata.json").exists());
}

#[test]
fn migrate_data_to_moves_items_and_updates_config() {
    let root = test_root("migrate-data-dir");
    let config_dir = root.join("config");
    let data_dir = root.join("data");
    let store = NoteStore::new(config_dir.clone(), data_dir.clone());
    fs::create_dir_all(&config_dir).expect("create config dir");
    write_json_atomic(&store.config_path(), &store.default_config()).expect("write default config");
    let note = store
        .create_note(SaveNoteRequest {
            title: "迁移测试".into(),
            content: "# 迁移测试\n正文".into(),
            category: String::new(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create note");

    let target = root.join("target");
    let new_store = store.migrate_data_to(&target).expect("migrate data dir");

    assert_eq!(new_store.data_dir(), target.as_path());
    assert!(target.join("metadata.json").exists());
    assert!(target.join("notes").exists());
    assert!(!data_dir.join("metadata.json").exists());
    assert!(!data_dir.join("notes").exists());

    let notes = new_store.list_notes().expect("list notes after migration");
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].id, note.id);

    let config: AppConfig =
        serde_json::from_str(&fs::read_to_string(store.config_path()).expect("read config"))
            .expect("parse config");
    assert_eq!(
        config.data_dir.as_deref(),
        Some(target.to_string_lossy().as_ref())
    );
}

#[test]
fn migrate_data_to_rejects_target_inside_current_data_dir() {
    let root = test_root("migrate-nested-reject");
    let config_dir = root.join("config");
    let data_dir = root.join("data");
    let store = NoteStore::new(config_dir.clone(), data_dir.clone());
    fs::create_dir_all(&config_dir).expect("create config dir");
    write_json_atomic(&store.config_path(), &store.default_config()).expect("write default config");
    store
        .create_note(SaveNoteRequest {
            title: "防护测试".into(),
            content: "正文".into(),
            category: String::new(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create note");

    let error = store
        .migrate_data_to(&data_dir.join("notes").join("floral"))
        .expect_err("target inside data dir must be rejected");
    assert_eq!(error.code, "unsafePath");

    // 数据未被破坏，配置仍指向原目录
    assert!(data_dir.join("notes").exists());
    assert!(data_dir.join("metadata.json").exists());
    let config: AppConfig =
        serde_json::from_str(&fs::read_to_string(store.config_path()).expect("read config"))
            .expect("parse config");
    assert_eq!(
        config.data_dir.as_deref(),
        Some(data_dir.to_string_lossy().as_ref())
    );
}

#[cfg(target_os = "macos")]
#[test]
fn migrates_legacy_macos_shortcut_default_once() {
    let store = test_store("legacy-macos-shortcut");
    let notes_dir = store.data_dir().join("notes");
    fs::create_dir_all(store.data_dir()).expect("create base dir");
    fs::create_dir_all(&notes_dir).expect("create notes dir");
    fs::write(
        store.config_path(),
        format!(
            r#"{{
  "notesDir": "{}",
  "globalShortcut": "Option+Space",
  "closeToTray": true,
  "autostart": false,
  "defaultViewMode": "split"
}}"#,
            notes_dir.to_string_lossy().replace('\\', "\\\\")
        ),
    )
    .expect("write legacy config");

    let migrated = store.load_config().expect("load legacy config");

    assert_eq!(migrated.global_shortcut, "Command+Option+N");
    assert!(store.macos_shortcut_migration_path().exists());

    let mut manual = migrated;
    manual.global_shortcut = "Option+Space".into();
    store
        .save_config(manual.clone())
        .expect("save manual config");

    let loaded = store.load_config().expect("reload manual config");
    assert_eq!(loaded.global_shortcut, "Option+Space");
}

#[cfg(target_os = "macos")]
#[test]
fn migrates_previous_macos_shortcut_default() {
    let store = test_store("previous-macos-shortcut");
    let notes_dir = store.data_dir().join("notes");
    fs::create_dir_all(store.data_dir()).expect("create base dir");
    fs::create_dir_all(&notes_dir).expect("create notes dir");
    fs::write(
        store.config_path(),
        format!(
            r#"{{
  "notesDir": "{}",
  "globalShortcut": "Ctrl+Option+Space",
  "closeToTray": true,
  "autostart": false,
  "defaultViewMode": "split"
}}"#,
            notes_dir.to_string_lossy().replace('\\', "\\\\")
        ),
    )
    .expect("write previous config");

    let migrated = store.load_config().expect("load previous config");

    assert_eq!(migrated.global_shortcut, "Command+Option+N");
    assert!(store.macos_shortcut_migration_path().exists());
}

#[cfg(target_os = "macos")]
#[test]
fn leaves_custom_macos_shortcut_unchanged() {
    let store = test_store("custom-macos-shortcut");
    let notes_dir = store.data_dir().join("notes");
    fs::create_dir_all(store.data_dir()).expect("create base dir");
    fs::create_dir_all(&notes_dir).expect("create notes dir");
    fs::write(
        store.config_path(),
        format!(
            r#"{{
  "notesDir": "{}",
  "globalShortcut": "Command+K",
  "closeToTray": true,
  "autostart": false,
  "defaultViewMode": "split"
}}"#,
            notes_dir.to_string_lossy().replace('\\', "\\\\")
        ),
    )
    .expect("write custom config");

    let loaded = store.load_config().expect("load custom config");

    assert_eq!(loaded.global_shortcut, "Command+K");
    assert!(store.macos_shortcut_migration_path().exists());
}

#[test]
fn imports_markdown_heading_title_without_stripping_content() {
    let root = test_root("import-heading-title");
    let source_path = root.join("外部文件.md");
    let source_content = "# 导入标题\n正文第一行\n正文第二行";
    fs::write(&source_path, source_content).expect("write source markdown");
    let store_path = root.join("store");
    let store = NoteStore::new(store_path.clone(), store_path);

    let imported = store
        .import_markdown_file(&source_path, "")
        .expect("import markdown");

    assert_eq!(imported.title, "导入标题");
    assert_eq!(imported.content, source_content);
    assert_eq!(
        store
            .read_note(&imported.id)
            .expect("read imported")
            .content,
        source_content
    );
}

#[test]
fn imports_markdown_title_from_file_name_without_heading() {
    let root = test_root("import-file-title");
    let source_path = root.join("会议记录.md");
    let source_content = "正文第一行\n# 不是第一行标题";
    fs::write(&source_path, source_content).expect("write source markdown");
    let store_path = root.join("store");
    let store = NoteStore::new(store_path.clone(), store_path);

    let imported = store
        .import_markdown_file(&source_path, "")
        .expect("import markdown");

    assert_eq!(imported.title, "会议记录");
    assert_eq!(imported.content, source_content);
}

#[test]
fn exports_markdown_file_without_rewriting_content() {
    let root = test_root("export-markdown");
    let store_path = root.join("store");
    let store = NoteStore::new(store_path.clone(), store_path);
    let content = "# 原始标题\n正文\n- 列表";
    let note = store
        .create_note(SaveNoteRequest {
            title: "导出标题".into(),
            content: content.into(),
            category: String::new(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create note");
    let export_path = root.join("exports").join("导出.md");

    store
        .export_markdown_file(&note.id, &export_path)
        .expect("export markdown");

    assert_eq!(
        fs::read_to_string(export_path).expect("read exported markdown"),
        content
    );
}

#[test]
fn reconciles_an_orphan_markdown_file_without_losing_existing_metadata() {
    let store = test_store("orphan-markdown-recovery");
    let existing = store
        .create_note(SaveNoteRequest {
            title: "已有笔记".into(),
            content: "已有内容".into(),
            category: String::new(),
            tags: Some(vec!["kept".into()]),
            pinned: Some(true),
        })
        .expect("create existing note");
    let orphan_id = Uuid::new_v4().to_string();
    let orphan_file = format!("{orphan_id}_崩溃后留下的笔记.md");
    fs::write(
        store.notes_dir().join(&orphan_file),
        "# 崩溃恢复\n这篇文件写入后 metadata 尚未来得及提交。",
    )
    .expect("write orphan markdown");

    invalidate_data_dir_reconciliation(store.data_dir());
    let notes = store.list_notes().expect("reconcile orphan note");
    assert_eq!(notes.len(), 2);
    assert!(notes.iter().any(|note| note.id == orphan_id));
    let kept = notes
        .iter()
        .find(|note| note.id == existing.id)
        .expect("existing note");
    assert_eq!(kept.tags, ["kept"]);
    assert!(kept.pinned);
}

#[test]
fn rebuilds_fts_for_existing_json_notes_when_derived_state_is_missing() {
    let store = test_store("fts-initial-migration");
    let first = store
        .create_note(SaveNoteRequest {
            title: "旧笔记一".into(),
            content: "水稻田里的第一条旧记录".into(),
            category: String::new(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create first note");
    let second = store
        .create_note(SaveNoteRequest {
            title: "旧笔记二".into(),
            content: "水稻田里的第二条旧记录".into(),
            category: String::new(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create second note");

    crate::services::db::reset_derived_data(store.data_dir()).expect("clear derived state");
    let results = store
        .search_content("水稻田")
        .expect("search after migration");
    let ids = results
        .iter()
        .map(|item| item.note_id.as_str())
        .collect::<Vec<_>>();
    assert_eq!(results.len(), 2);
    assert!(ids.contains(&first.id.as_str()));
    assert!(ids.contains(&second.id.as_str()));
}

#[test]
fn rebuilds_fts_when_markdown_changes_outside_the_app() {
    let store = test_store("fts-external-edit");
    let note = store
        .create_note(SaveNoteRequest {
            title: "外部编辑".into(),
            content: "外部旧内容".into(),
            category: String::new(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create note");

    fs::write(
        store
            .note_path_in_category(&note.file_name, &note.category)
            .expect("note path"),
        "外部新内容",
    )
    .expect("edit markdown externally");

    let new_results = store
        .search_content("外部新内容")
        .expect("search new content");
    assert_eq!(new_results.len(), 1);
    assert_eq!(new_results[0].note_id, note.id);
    assert!(store
        .search_content("外部旧内容")
        .expect("search old content")
        .is_empty());
}

#[test]
fn restore_backup_rebuilds_metadata_and_fts_from_restored_files() {
    let store = test_store("restore-rebuilds-derived-indexes");
    let restored = store
        .create_note(SaveNoteRequest {
            title: "备份中的笔记".into(),
            content: "恢复后应该能搜索到水稻田".into(),
            category: String::new(),
            tags: Some(vec!["backup".into()]),
            pinned: Some(false),
        })
        .expect("create backup note");
    let backup = store.data_dir().join("restore-source.zip");
    store.create_backup(&backup).expect("create backup");

    store.delete_note(&restored.id).expect("delete backup note");
    let current = store
        .create_note(SaveNoteRequest {
            title: "恢复前的当前笔记".into(),
            content: "这篇不应留在恢复结果中".into(),
            category: String::new(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create current note");

    store.restore_backup(&backup).expect("restore backup");
    let notes = store.list_notes().expect("list restored notes");
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].id, restored.id);
    assert_ne!(notes[0].id, current.id);

    let results = store
        .search_content("水稻田")
        .expect("search restored notes");
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].note_id, restored.id);
}

#[test]
fn explicit_data_migration_rebuilds_fts_without_copying_live_sqlite() {
    let root = test_root("migrate-rebuilds-derived-indexes");
    let data_dir = root.join("source");
    let target_dir = root.join("target");
    let store = NoteStore::new(root.join("config"), data_dir.clone());
    fs::create_dir_all(store.config_dir()).expect("create config dir");
    write_json_atomic(&store.config_path(), &store.default_config()).expect("write config");
    let note = store
        .create_note(SaveNoteRequest {
            title: "迁移索引".into(),
            content: "迁移后也能搜索水稻田".into(),
            category: String::new(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create note");

    let migrated = store.migrate_data_to(&target_dir).expect("migrate data");
    assert!(
        !data_dir.join("floral.db").exists(),
        "old derived database should be cleaned"
    );
    assert!(
        target_dir.join("floral.db").exists(),
        "new database should be rebuilt"
    );
    let results = migrated
        .search_content("水稻田")
        .expect("search migrated data");
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].note_id, note.id);
}

#[test]
fn resolves_data_dir_without_scanning_legacy_when_config_already_exists() {
    let root = test_root("isolated-env-resolve");
    let config_dir = root.join("config");
    let data_dir = root.join("data");
    let store = NoteStore::new(config_dir.clone(), data_dir.clone());
    let config = store.load_config().expect("create fresh isolated config");
    assert_eq!(
        config.data_dir.as_deref(),
        Some(data_dir.to_string_lossy().as_ref())
    );
    assert_eq!(
        resolve_data_dir(&config_dir).expect("resolve data dir"),
        data_dir
    );
}

#[test]
fn config_store_reads_and_writes_config_without_initializing_sqlite() {
    struct EnvRestore {
        config_dir: Option<std::ffi::OsString>,
        data_dir: Option<std::ffi::OsString>,
    }
    impl Drop for EnvRestore {
        fn drop(&mut self) {
            match &self.config_dir {
                Some(v) => std::env::set_var("FLORAL_NOTEPAPER_CONFIG_DIR", v),
                None => std::env::remove_var("FLORAL_NOTEPAPER_CONFIG_DIR"),
            }
            match &self.data_dir {
                Some(v) => std::env::set_var("FLORAL_NOTEPAPER_DATA_DIR", v),
                None => std::env::remove_var("FLORAL_NOTEPAPER_DATA_DIR"),
            }
        }
    }

    let root = test_root("config-store-no-db");
    let config_dir = root.join("config");
    let data_dir = root.join("data");
    let _restore = EnvRestore {
        config_dir: std::env::var_os("FLORAL_NOTEPAPER_CONFIG_DIR"),
        data_dir: std::env::var_os("FLORAL_NOTEPAPER_DATA_DIR"),
    };
    std::env::set_var("FLORAL_NOTEPAPER_CONFIG_DIR", &config_dir);
    std::env::set_var("FLORAL_NOTEPAPER_DATA_DIR", &data_dir);

    let store = super::config_store().expect("create config_store");
    let mut cfg = store.load_config().expect("load config");
    cfg.surface_width = Some(420);
    cfg.surface_height = Some(360);
    store.save_config(cfg).expect("save config");

    let reloaded = super::config_store()
        .expect("recreate config_store")
        .load_config()
        .expect("reload config");
    assert_eq!(reloaded.surface_width, Some(420));
    assert_eq!(reloaded.surface_height, Some(360));
    assert!(
        !data_dir.join("floral.db").exists(),
        "config_store must not initialize floral.db"
    );
}

#[test]
fn default_config_uses_wysiwyg_view_mode() {
    let store = test_store("default-view-mode");
    let config = store.default_config();
    assert_eq!(config.default_view_mode, super::config::default_view_mode());
    assert_eq!(config.default_view_mode, "wysiwyg");
}

#[test]
fn app_config_deserialization_defaults_missing_view_mode_to_wysiwyg() {
    let json = r#"{
  "globalShortcut": "Ctrl+Space",
  "closeToTray": true,
  "autostart": false
}"#;
    let parsed: AppConfig =
        serde_json::from_str(json).expect("deserialize config without defaultViewMode");
    assert_eq!(parsed.default_view_mode, "wysiwyg");
}

#[test]
fn load_config_preserves_legacy_view_modes() {
    for legacy in ["edit", "split", "preview"] {
        let store = test_store(&format!("legacy-view-mode-{legacy}"));
        fs::create_dir_all(store.config_dir.as_path()).expect("create config dir");
        fs::write(
            store.config_path(),
            format!(
                r#"{{
  "globalShortcut": "Ctrl+Space",
  "closeToTray": true,
  "autostart": false,
  "defaultViewMode": "{legacy}"
}}"#
            ),
        )
        .expect("write legacy view mode config");

        let loaded = store.load_config().expect("load legacy view mode config");
        assert_eq!(loaded.default_view_mode, legacy);

        let reloaded = store.load_config().expect("reload legacy view mode config");
        assert_eq!(
            reloaded.default_view_mode, legacy,
            "legal legacy view mode must be kept as-is on disk"
        );
    }
}

#[test]
fn normalizes_invalid_or_empty_view_mode_to_wysiwyg() {
    for invalid in ["", "foo", "WYSIWYG", " split "] {
        let store = test_store(&format!(
            "invalid-view-mode-{}",
            invalid.trim().to_lowercase().replace(' ', "_")
        ));
        fs::create_dir_all(store.config_dir.as_path()).expect("create config dir");
        fs::write(
            store.config_path(),
            format!(
                r#"{{
  "globalShortcut": "Ctrl+Space",
  "closeToTray": true,
  "autostart": false,
  "defaultViewMode": "{invalid}"
}}"#
            ),
        )
        .expect("write invalid view mode config");

        let loaded = store.load_config().expect("load invalid view mode config");
        assert_eq!(
            loaded.default_view_mode, "wysiwyg",
            "invalid view mode {invalid:?} should normalize to wysiwyg"
        );
    }

    let store = test_store("normalize-view-mode-on-save");
    let mut config = store.default_config();
    config.default_view_mode = "something-else".into();
    let saved = store.save_config(config).expect("save invalid view mode");
    assert_eq!(saved.default_view_mode, "wysiwyg");
    let reloaded = store.load_config().expect("reload normalized config");
    assert_eq!(reloaded.default_view_mode, "wysiwyg");

    let mut config = store.default_config();
    config.default_view_mode = "edit".into();
    let saved = store.save_config(config).expect("save legal edit mode");
    assert_eq!(saved.default_view_mode, "edit");
    let reloaded = store.load_config().expect("reload legal edit mode");
    assert_eq!(reloaded.default_view_mode, "edit");
}

#[test]
fn title_from_content_keeps_only_the_words_of_the_first_line() {
    let cases = [
        ("# 会议纪要\n正文", "会议纪要"),
        ("## 二级标题", "二级标题"),
        ("\n\n  隔了两行才出现\n后续", "隔了两行才出现"),
        ("\u{feff}# 带 BOM 的标题", "带 BOM 的标题"),
        (" > 引用里的标题", "引用里的标题"),
        ("- 列表项", "列表项"),
        ("* 星号列表", "星号列表"),
        ("1. 有序列表", "有序列表"),
        ("2) 括号列表", "括号列表"),
        ("- [x] 已完成的任务", "已完成的任务"),
        ("- [ ]", ""),
        ("> - **嵌套** 标记", "嵌套 标记"),
        ("**加粗标题**", "加粗标题"),
        ("*斜体标题*", "斜体标题"),
        ("行内 `code` 标题", "行内 code 标题"),
        ("~~作废~~ 的标题", "作废 的标题"),
        ("[花笺](https://example.com) 链接", "花笺 链接"),
        ("![图片说明](a.png)", "图片说明"),
        ("<!-- 网页注释 -->", ""),
        ("<span>行内</span> 标签", "行内 标签"),
        ("# 标题 ##", "标题"),
        ("# C#", "C#"),
        ("# 😀", "😀"),
        ("- - -", ""),
        ("CORPORATION_CREDIT_CODE 表", "CORPORATION_CREDIT_CODE 表"),
        ("__init__ 方法", "__init__ 方法"),
        ("", ""),
        ("   \n \n", ""),
        ("---\ntitle: x\n---\n正文", ""),
        ("---", ""),
        ("# !!!", ""),
        ("！！！", ""),
        ("。", ""),
    ];

    for (content, expected) in cases {
        assert_eq!(
            title_from_content(content),
            expected,
            "content: {content:?}"
        );
    }
}

#[test]
fn untitled_note_is_named_after_its_first_line() {
    let store = test_store("untitled-first-line");
    let note = store
        .create_note(save_request("", "买菜清单\n- 土豆"))
        .expect("create note");

    assert_eq!(note.file_name, format!("{}_买菜清单.md", note.id));
    assert!(store.notes_dir().join(&note.file_name).exists());
}

#[test]
fn untitled_note_does_not_follow_its_first_line_on_later_saves() {
    let store = test_store("untitled-stable-name");
    let note = store
        .create_note(save_request("", "初稿\n正文"))
        .expect("create note");
    let initial_file_name = format!("{}_初稿.md", note.id);
    let initial_path = store.notes_dir().join(&initial_file_name);
    assert_eq!(note.file_name, initial_file_name);

    let saved = store
        .update_note(&note.id, save_request("", "改名后的第一行\n正文"))
        .expect("update note");

    assert_eq!(saved.file_name, initial_file_name);
    assert!(initial_path.exists());
    assert!(!store
        .notes_dir()
        .join(format!("{}_改名后的第一行.md", note.id))
        .exists());
    let listed = store.list_notes().expect("list notes");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].file_name, initial_file_name);
    assert_eq!(listed[0].title, "");
    assert_eq!(
        store.read_note(&note.id).expect("read note").content,
        "改名后的第一行\n正文"
    );
    // 自动命名不绕过本地历史版本快照
    assert_eq!(
        store.list_note_versions(&note.id).expect("versions").len(),
        1
    );
}

#[test]
fn bare_untitled_note_is_named_once_when_first_usable_line_appears() {
    let store = test_store("bare-untitled-first-line");
    let note = store
        .create_note(save_request("", "---\n正文"))
        .expect("create note");
    let bare_file_name = format!("{}.md", note.id);
    assert_eq!(note.file_name, bare_file_name);
    let bare_path = store.notes_dir().join(&bare_file_name);

    let saved = store
        .update_note(&note.id, save_request("", "# 真正的第一行\n正文"))
        .expect("first usable line");
    let named_file_name = format!("{}_真正的第一行.md", note.id);
    assert_eq!(saved.file_name, named_file_name);
    assert!(!bare_path.exists());
    assert!(store.notes_dir().join(&named_file_name).exists());
    assert_eq!(
        store.list_note_versions(&note.id).expect("versions").len(),
        1
    );

    let again = store
        .update_note(&note.id, save_request("", "后来改的第一行\n正文"))
        .expect("later edit");
    assert_eq!(again.file_name, named_file_name);
    assert!(store.notes_dir().join(&named_file_name).exists());
    let listed = store.list_notes().expect("list notes");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].file_name, named_file_name);
    assert_eq!(
        fs::read_dir(store.notes_dir()).expect("notes dir").count(),
        1
    );
}

#[test]
fn titled_note_keeps_its_title_file_name() {
    let store = test_store("titled-keeps-file-name");
    let note = store
        .create_note(save_request("固定标题", "第一行正文"))
        .expect("create note");

    let saved = store
        .update_note(&note.id, save_request("固定标题", "换掉的第一行"))
        .expect("update note");

    assert_eq!(saved.file_name, format!("{}_固定标题.md", note.id));
}

#[test]
fn explicit_title_change_still_renames_note() {
    let store = test_store("explicit-title-rename");
    let note = store
        .create_note(save_request("旧标题", "正文"))
        .expect("create note");
    let old_path = store.notes_dir().join(&note.file_name);

    let saved = store
        .update_note(&note.id, save_request("新标题", "正文"))
        .expect("update note");

    assert_eq!(saved.file_name, format!("{}_新标题.md", note.id));
    assert!(!old_path.exists());
    assert_eq!(
        store.read_note(&note.id).expect("read note").file_name,
        saved.file_name
    );
}

#[test]
fn blank_title_counts_as_untitled() {
    let store = test_store("blank-title");
    let note = store
        .create_note(save_request("   ", "标题是空格"))
        .expect("create note");

    assert_eq!(note.file_name, format!("{}_标题是空格.md", note.id));
}

#[test]
fn note_without_usable_text_keeps_bare_id_file_name() {
    let store = test_store("no-usable-text");

    for content in ["", "---\ntitle: x\n---\n正文", "# !!!"] {
        let note = store
            .create_note(save_request("", content))
            .expect("create note");
        assert_eq!(
            note.file_name,
            format!("{}.md", note.id),
            "content: {content:?}"
        );
    }
}

#[test]
fn inferred_file_name_stays_short_and_writable() {
    let store = test_store("inferred-name-limits");

    let long = store
        .create_note(save_request("", &format!("# {}", "长".repeat(500))))
        .expect("create note");
    let emoji = store
        .create_note(save_request("", &format!("# {}", "😀".repeat(60))))
        .expect("create note");
    let unsafe_chars = store
        .create_note(save_request("", "a:b *c*? \"d\""))
        .expect("create note");

    for note in [&long, &emoji] {
        let stem = note
            .file_name
            .strip_prefix(note.id.as_str())
            .expect("file name starts with id")
            .trim_start_matches('_')
            .trim_end_matches(".md");
        assert_eq!(stem.chars().count(), 48, "note: {}", note.id);
    }
    assert_eq!(
        unsafe_chars.file_name,
        format!("{}_a_b_c_d.md", unsafe_chars.id)
    );
    for note in [&long, &emoji, &unsafe_chars] {
        assert!(store.notes_dir().join(&note.file_name).exists());
        assert!(store.read_note(&note.id).is_ok());
    }
}

#[test]
fn notes_sharing_a_first_line_do_not_overwrite_each_other() {
    let store = test_store("same-first-line");
    let first = store
        .create_note(save_request("", "同一个开头\n第一篇"))
        .expect("create first");
    let second = store
        .create_note(save_request("", "同一个开头\n第二篇"))
        .expect("create second");

    assert_ne!(first.file_name, second.file_name);
    assert_eq!(
        store.read_note(&first.id).expect("read first").content,
        "同一个开头\n第一篇"
    );
    assert_eq!(
        store.read_note(&second.id).expect("read second").content,
        "同一个开头\n第二篇"
    );
}

#[test]
fn bare_id_notes_are_renamed_from_their_first_line() {
    let store = test_store("rename-bare-id-notes");
    let bare = bare_id_note("11111111-1111-4111-8111-111111111111", "");
    let filed = bare_id_note("22222222-2222-4222-8222-222222222222", "工作");
    let titled = NoteMetadata {
        title: "固定标题".into(),
        file_name: "33333333-3333-4333-8333-333333333333_固定标题.md".into(),
        ..bare_id_note("33333333-3333-4333-8333-333333333333", "")
    };
    // 有标题的笔记哪怕文件名只有 ID，也不跟着正文改名
    let titled_bare = NoteMetadata {
        title: "手填的标题".into(),
        ..bare_id_note("99999999-9999-4999-8999-999999999999", "")
    };
    write_json_atomic(
        &store.metadata_path(),
        &MetadataFile {
            notes: vec![
                bare.clone(),
                filed.clone(),
                titled.clone(),
                titled_bare.clone(),
            ],
        },
    )
    .expect("write metadata");
    fs::create_dir_all(store.notes_dir()).expect("create notes dir");
    fs::create_dir_all(store.notes_dir().join("工作")).expect("create category dir");
    fs::write(
        store.notes_dir().join(&bare.file_name),
        "旧笔记的第一行\n正文",
    )
    .expect("write bare");
    fs::write(
        store.notes_dir().join("工作").join(&filed.file_name),
        "分类里的第一行",
    )
    .expect("write filed");
    fs::write(
        store.notes_dir().join(&titled.file_name),
        "不该被改的第一行",
    )
    .expect("write titled");
    fs::write(
        store.notes_dir().join(&titled_bare.file_name),
        "不该被改的第一行",
    )
    .expect("write titled bare");

    let listed = store.list_notes().expect("list notes");

    let by_id = |id: &str| listed.iter().find(|note| note.id == id).expect("listed");
    assert_eq!(
        by_id(&bare.id).file_name,
        "11111111-1111-4111-8111-111111111111_旧笔记的第一行.md"
    );
    assert_eq!(
        by_id(&filed.id).file_name,
        "22222222-2222-4222-8222-222222222222_分类里的第一行.md"
    );
    assert_eq!(by_id(&titled.id).file_name, titled.file_name);
    assert_eq!(
        by_id(&titled_bare.id).file_name,
        "99999999-9999-4999-8999-999999999999.md"
    );
    assert!(!store.notes_dir().join(&bare.file_name).exists());
    assert!(!store
        .notes_dir()
        .join("工作")
        .join(&filed.file_name)
        .exists());
    assert!(store.notes_dir().join(&titled.file_name).exists());
    assert_eq!(
        store.read_note(&bare.id).expect("read bare").content,
        "旧笔记的第一行\n正文"
    );
    assert_eq!(
        store.read_note(&filed.id).expect("read filed").category,
        "工作"
    );
    let results = store
        .search_content("旧笔记")
        .expect("search migrated notes");
    assert!(results.iter().any(|result| result.note_id == bare.id));
}

#[test]
fn renaming_bare_id_notes_happens_once() {
    let store = test_store("rename-bare-id-happens-once");
    let note = bare_id_note("44444444-4444-4444-8444-444444444444", "");
    write_json_atomic(
        &store.metadata_path(),
        &MetadataFile {
            notes: vec![note.clone()],
        },
    )
    .expect("write metadata");
    fs::create_dir_all(store.notes_dir()).expect("create notes dir");
    fs::write(store.notes_dir().join(&note.file_name), "旧笔记的第一行").expect("write note");

    let first = store.list_notes().expect("first list");
    let second = store.list_notes().expect("second list");

    assert_eq!(
        first[0].file_name,
        "44444444-4444-4444-8444-444444444444_旧笔记的第一行.md"
    );
    assert_eq!(second[0].file_name, first[0].file_name);
    assert_eq!(
        fs::read_dir(store.notes_dir()).expect("read dir").count(),
        1
    );
}

#[test]
fn interrupted_bare_id_rename_resumes_when_target_content_matches() {
    let store = test_store("bare-id-rename-resume-same-content");
    let note = bare_id_note("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "");
    let target_name = format!("{}_中断后的第一行.md", note.id);
    let content = "中断后的第一行\n正文";
    write_json_atomic(
        &store.metadata_path(),
        &MetadataFile {
            notes: vec![note.clone()],
        },
    )
    .expect("write metadata");
    fs::create_dir_all(store.notes_dir()).expect("create notes dir");
    fs::write(store.notes_dir().join(&note.file_name), content).expect("write bare");
    // 模拟上次迁移已写入新文件，但 metadata 还没提交就中断
    fs::write(store.notes_dir().join(&target_name), content).expect("write leftover");

    let listed = store.list_notes().expect("resume rename");

    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].file_name, target_name);
    assert!(!store.notes_dir().join(&note.file_name).exists());
    assert_eq!(
        fs::read_to_string(store.notes_dir().join(&target_name)).expect("read migrated file"),
        content
    );
    assert_eq!(
        store.read_note(&note.id).expect("read note").content,
        content
    );
}

#[test]
fn bare_id_rename_skips_when_target_content_differs() {
    let store = test_store("bare-id-rename-skip-different-content");
    let note = bare_id_note("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "");
    let target_name = format!("{}_中断后的第一行.md", note.id);
    let old_content = "中断后的第一行\n旧正文";
    let target_content = "同步回来的另一设备新版正文";
    write_json_atomic(
        &store.metadata_path(),
        &MetadataFile {
            notes: vec![note.clone()],
        },
    )
    .expect("write metadata");
    fs::create_dir_all(store.notes_dir()).expect("create notes dir");
    fs::write(store.notes_dir().join(&note.file_name), old_content).expect("write bare");
    fs::write(store.notes_dir().join(&target_name), target_content).expect("write target");

    let listed = store
        .list_notes()
        .expect("list notes with conflicting target");

    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].file_name, note.file_name);
    let old_path = store.notes_dir().join(&note.file_name);
    let target_path = store.notes_dir().join(&target_name);
    assert!(old_path.exists(), "old bare file must be kept");
    assert_eq!(
        fs::read_to_string(&old_path).expect("read old bare file"),
        old_content
    );
    assert!(target_path.exists(), "existing target file must be kept");
    assert_eq!(
        fs::read_to_string(&target_path).expect("read existing target file"),
        target_content
    );
    assert_eq!(
        store.read_note(&note.id).expect("read note").content,
        old_content
    );
}

#[test]
fn bare_id_note_without_usable_text_is_left_alone() {
    let store = test_store("bare-id-no-text");
    let empty = bare_id_note("55555555-5555-4555-8555-555555555555", "");
    let rule = bare_id_note("66666666-6666-4666-8666-666666666666", "");
    write_json_atomic(
        &store.metadata_path(),
        &MetadataFile {
            notes: vec![empty.clone(), rule.clone()],
        },
    )
    .expect("write metadata");
    fs::create_dir_all(store.notes_dir()).expect("create notes dir");
    fs::write(store.notes_dir().join(&empty.file_name), "").expect("write empty note");
    fs::write(store.notes_dir().join(&rule.file_name), "---").expect("write rule note");

    let listed = store.list_notes().expect("list notes");

    assert_eq!(listed.len(), 2);
    for note in &listed {
        assert_eq!(note.file_name, format!("{}.md", note.id));
        assert!(store.read_note(&note.id).is_ok(), "note: {}", note.id);
    }
}

#[test]
fn bare_id_note_whose_file_is_missing_is_skipped() {
    let store = test_store("bare-id-file-missing");
    let note = bare_id_note("77777777-7777-4777-8777-777777777777", "");
    write_json_atomic(
        &store.metadata_path(),
        &MetadataFile {
            notes: vec![note.clone()],
        },
    )
    .expect("write metadata");

    let listed = store.list_notes().expect("list notes");

    assert!(listed.is_empty());
}

#[test]
fn bare_id_note_that_cannot_be_renamed_keeps_its_file() {
    let store = test_store("bare-id-rename-blocked");
    let note = bare_id_note("88888888-8888-4888-8888-888888888888", "");
    write_json_atomic(
        &store.metadata_path(),
        &MetadataFile {
            notes: vec![note.clone()],
        },
    )
    .expect("write metadata");
    fs::create_dir_all(store.notes_dir()).expect("create notes dir");
    fs::write(store.notes_dir().join(&note.file_name), "第一行").expect("write note");
    fs::create_dir_all(
        store
            .notes_dir()
            .join("88888888-8888-4888-8888-888888888888_第一行.md"),
    )
    .expect("block target name");

    let listed = store.list_notes().expect("list notes");

    assert_eq!(listed.len(), 1);
    assert_eq!(
        listed[0].file_name,
        "88888888-8888-4888-8888-888888888888.md"
    );
    assert_eq!(
        store.read_note(&note.id).expect("read note").content,
        "第一行"
    );
}

#[test]
fn concurrent_list_migration_and_update_note_do_not_lose_data_or_deadlock() {
    use std::sync::{mpsc, Arc, Barrier};
    use std::time::Duration;

    for iteration in 0..6 {
        let store = test_store(&format!("concurrent-migration-update-{iteration}"));
        let note = bare_id_note("cccccccc-cccc-4ccc-8ccc-cccccccccccc", "");
        write_json_atomic(
            &store.metadata_path(),
            &MetadataFile {
                notes: vec![note.clone()],
            },
        )
        .expect("write metadata");
        fs::create_dir_all(store.notes_dir()).expect("create notes dir");
        fs::write(
            store.notes_dir().join(&note.file_name),
            "旧正文第一行\n旧内容",
        )
        .expect("write bare note");

        let list_store = NoteStore::new(
            store.config_dir().to_path_buf(),
            store.data_dir().to_path_buf(),
        );
        let update_store = NoteStore::new(
            store.config_dir().to_path_buf(),
            store.data_dir().to_path_buf(),
        );
        let barrier = Arc::new(Barrier::new(2));
        let (tx, rx) = mpsc::channel();

        let list_barrier = Arc::clone(&barrier);
        let list_tx = tx.clone();
        let list_handle = std::thread::spawn(move || {
            list_barrier.wait();
            let _ = list_tx.send(list_store.list_notes().map(|_| ()));
        });
        let update_barrier = Arc::clone(&barrier);
        let update_tx = tx.clone();
        let update_id = note.id.clone();
        let update_handle = std::thread::spawn(move || {
            update_barrier.wait();
            let result = update_store.update_note(
                &update_id,
                SaveNoteRequest {
                    title: String::new(),
                    content: "新正文第一行\n新内容".into(),
                    category: String::new(),
                    tags: Some(vec!["并发标签".into()]),
                    pinned: Some(true),
                },
            );
            let _ = update_tx.send(result.map(|_| ()));
        });
        drop(tx);

        let mut received = 0;
        let timeout = Duration::from_secs(10);
        while received < 2 {
            match rx.recv_timeout(timeout) {
                Ok(Ok(_)) => received += 1,
                Ok(Err(error)) => {
                    panic!("worker failed in iteration {iteration}: {error}")
                }
                Err(error) => {
                    panic!("worker deadlocked or timed out in iteration {iteration}: {error}")
                }
            }
        }
        list_handle.join().expect("join list worker");
        update_handle.join().expect("join update worker");

        let reloaded = store.read_note(&note.id).expect("read updated note");
        assert_eq!(reloaded.content, "新正文第一行\n新内容");
        assert_eq!(reloaded.tags, ["并发标签"]);
        assert!(reloaded.pinned);
        assert!(!store.notes_dir().join(&note.file_name).exists());
        let listed = store.list_notes().expect("list after concurrent work");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].tags, ["并发标签"]);
        assert!(listed[0].pinned);
    }
}

#[test]
fn migration_does_not_mark_incomplete_fts_index_as_current() {
    let store = test_store("fts-migration-incomplete-index");
    let normal = store
        .create_note(SaveNoteRequest {
            title: "正常笔记".into(),
            content: "共享关键词出现在正常笔记".into(),
            category: String::new(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create normal note");
    let mut metadata_notes = store.list_notes().expect("list initial notes");
    let bare = bare_id_note("dddddddd-dddd-4ddd-8ddd-dddddddddddd", "");
    metadata_notes.push(bare.clone());
    write_json_atomic(
        &store.metadata_path(),
        &MetadataFile {
            notes: metadata_notes,
        },
    )
    .expect("write metadata with bare note");
    fs::write(
        store.notes_dir().join(&bare.file_name),
        "共享关键词出现在裸文件笔记",
    )
    .expect("write bare note");

    // 模拟 SQLite 派生库被删除后重建
    crate::services::db::close_db(store.data_dir());
    for file_name in ["floral.db", "floral.db-wal", "floral.db-shm"] {
        let path = store.data_dir().join(file_name);
        if path.exists() {
            fs::remove_file(path).expect("remove derived database");
        }
    }

    let listed = store.list_notes().expect("migrate bare note");
    let migrated = listed
        .iter()
        .find(|note| note.id == bare.id)
        .expect("bare note listed");
    assert_ne!(migrated.file_name, bare.file_name);

    let results = store
        .search_content("共享关键词")
        .expect("search after migration");
    let ids = results
        .iter()
        .map(|result| result.note_id.as_str())
        .collect::<Vec<_>>();
    assert!(
        ids.contains(&normal.id.as_str()),
        "normal note missing from results: {ids:?}"
    );
    assert!(
        ids.contains(&bare.id.as_str()),
        "migrated bare note missing from results: {ids:?}"
    );
}

#[test]
fn update_note_preserves_tags_and_pinned_when_omitted() {
    let store = test_store("optional-tags-pinned");
    let created = store
        .create_note(SaveNoteRequest {
            title: "可选字段".into(),
            content: "第一版".into(),
            category: String::new(),
            tags: Some(vec!["保留标签".into()]),
            pinned: Some(true),
        })
        .expect("create note");
    let updated = store
        .update_note(
            &created.id,
            SaveNoteRequest {
                title: "可选字段".into(),
                content: "第二版".into(),
                category: String::new(),
                tags: None,
                pinned: None,
            },
        )
        .expect("update with omitted optional fields");
    assert_eq!(updated.tags, ["保留标签"]);
    assert!(updated.pinned);
    let reloaded = store.read_note(&created.id).expect("reload note");
    assert_eq!(reloaded.tags, ["保留标签"]);
    assert!(reloaded.pinned);
    assert_eq!(reloaded.content, "第二版");

    let cleared = store
        .update_note(
            &created.id,
            SaveNoteRequest {
                title: "可选字段".into(),
                content: "第三版".into(),
                category: String::new(),
                tags: Some(vec![]),
                pinned: Some(false),
            },
        )
        .expect("clear optional fields");
    assert!(cleared.tags.is_empty());
    assert!(!cleared.pinned);
    let reloaded = store.read_note(&created.id).expect("reload cleared note");
    assert!(reloaded.tags.is_empty());
    assert!(!reloaded.pinned);
    assert_eq!(reloaded.content, "第三版");

    let omitted: SaveNoteRequest =
        serde_json::from_str(r#"{"title":"","content":"x"}"#).expect("deserialize omitted fields");
    assert_eq!(omitted.tags, None);
    assert_eq!(omitted.pinned, None);
}

#[test]
fn update_surface_font_size_only_changes_font_size_and_clamps() {
    let store = test_store("update-surface-font-size");
    let mut config = store.load_config().expect("load default config");
    config.theme = "dark".into();
    config.global_shortcut = "Ctrl+Alt+N".into();
    config.font_size = 19;
    config.surface_font_size = 12;
    let saved = store.save_config(config).expect("save customized config");

    let updated = store
        .update_surface_font_size(18)
        .expect("update font size");
    let mut expected = saved.clone();
    expected.surface_font_size = 18;
    assert_eq!(updated, expected);
    assert_eq!(updated.theme, "dark");
    assert_eq!(updated.global_shortcut, "Ctrl+Alt+N");
    assert_eq!(updated.font_size, 19);
    assert_eq!(updated.surface_font_size, 18);

    let reloaded = store.load_config().expect("reload config");
    assert_eq!(reloaded, expected);

    assert_eq!(
        store
            .update_surface_font_size(1)
            .expect("clamp low")
            .surface_font_size,
        8
    );
    assert_eq!(
        store
            .update_surface_font_size(99)
            .expect("clamp high")
            .surface_font_size,
        30
    );
    let reloaded = store.load_config().expect("reload clamped config");
    assert_eq!(reloaded.surface_font_size, 30);
    assert_eq!(reloaded.theme, "dark");
    assert_eq!(reloaded.global_shortcut, "Ctrl+Alt+N");
}

#[test]
fn auto_rename_conflict_keeps_bare_file_on_next_update() {
    let store = test_store("auto-rename-conflict-update");
    let note = bare_id_note("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", "");
    let conflict_name = format!("{}_Hello.md", note.id);
    let bare_path = store.notes_dir().join(&note.file_name);
    let conflict_path = store.notes_dir().join(&conflict_name);
    write_json_atomic(
        &store.metadata_path(),
        &MetadataFile {
            notes: vec![note.clone()],
        },
    )
    .expect("write metadata");
    fs::create_dir_all(store.notes_dir()).expect("create notes dir");
    fs::write(&bare_path, "Hello\nold body").expect("write bare");
    fs::write(&conflict_path, "Hello\nconflict body").expect("write conflict target");

    // list_notes 发现目标已被占用，跳过自动迁移
    let listed = store.list_notes().expect("list notes");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].file_name, note.file_name);
    assert_eq!(
        fs::read_to_string(&conflict_path).expect("conflict target"),
        "Hello\nconflict body"
    );

    // 再次保存新正文：不能覆盖 {id}_Hello.md，必须原位写回裸文件
    let saved = store
        .update_note(&note.id, save_request("", "Hello\nnew body"))
        .expect("update bare note");
    assert_eq!(saved.file_name, note.file_name);
    assert_eq!(
        fs::read_to_string(&bare_path).expect("bare file"),
        "Hello\nnew body"
    );
    assert_eq!(
        fs::read_to_string(&conflict_path).expect("conflict target unchanged"),
        "Hello\nconflict body"
    );
    assert_eq!(
        store.read_note(&note.id).expect("read note").content,
        "Hello\nnew body"
    );
}

#[test]
fn same_content_non_uuid_notes_are_not_merged_by_migration() {
    let store = test_store("non-uuid-same-content");
    let bare = bare_id_note("abc", "");
    let existing = NoteMetadata {
        id: "abc_Hello".into(),
        title: "Hello".into(),
        file_name: "abc_Hello.md".into(),
        ..bare_id_note("abc_Hello", "")
    };
    write_json_atomic(
        &store.metadata_path(),
        &MetadataFile {
            notes: vec![bare.clone(), existing.clone()],
        },
    )
    .expect("write metadata");
    fs::create_dir_all(store.notes_dir()).expect("create notes dir");
    fs::write(store.notes_dir().join("abc.md"), "Hello").expect("write abc");
    fs::write(store.notes_dir().join("abc_Hello.md"), "Hello").expect("write abc_Hello");

    let listed = store.list_notes().expect("list notes");
    assert_eq!(listed.len(), 2);
    let bare_listed = listed
        .iter()
        .find(|item| item.id == "abc")
        .expect("abc listed");
    let existing_listed = listed
        .iter()
        .find(|item| item.id == "abc_Hello")
        .expect("abc_Hello listed");
    assert_eq!(bare_listed.file_name, "abc.md");
    assert_eq!(existing_listed.file_name, "abc_Hello.md");
    assert!(store.notes_dir().join("abc.md").is_file());
    assert!(store.notes_dir().join("abc_Hello.md").is_file());
    assert_eq!(store.read_note("abc").expect("read abc").content, "Hello");
    assert_eq!(
        store
            .read_note("abc_Hello")
            .expect("read abc_Hello")
            .content,
        "Hello"
    );
}

#[test]
fn atomic_no_overwrite_publish_leaves_no_temp_files() {
    let store = test_store("atomic-publish-temp");
    let dir = store.notes_dir();
    fs::create_dir_all(&dir).expect("create notes dir");
    let target = dir.join("target.md");

    assert_eq!(
        super::store::publish_file_atomically_no_overwrite(&target, b"first").expect("publish"),
        super::store::PublishOutcome::Published
    );
    assert_eq!(fs::read(&target).expect("read target"), b"first");
    assert_eq!(
        super::store::publish_file_atomically_no_overwrite(&target, b"second")
            .expect("already exists"),
        super::store::PublishOutcome::AlreadyExists
    );
    assert_eq!(fs::read(&target).expect("read target unchanged"), b"first");

    let leftovers = fs::read_dir(&dir)
        .expect("read notes dir")
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .filter(|name| name.starts_with(".tmp-"))
        .collect::<Vec<_>>();
    assert!(leftovers.is_empty(), "unexpected temp files: {leftovers:?}");
}

#[test]
fn migration_then_update_keeps_fts_searchable_for_existing_note() {
    let store = test_store("fts-migration-then-update");
    let normal = store
        .create_note(SaveNoteRequest {
            title: "正常笔记".into(),
            content: "共享关键词出现在正常笔记".into(),
            category: String::new(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create normal note");
    let mut metadata_notes = store.list_notes().expect("list initial notes");
    let bare = bare_id_note("ffffffff-ffff-4fff-8fff-ffffffffffff", "");
    metadata_notes.push(bare.clone());
    write_json_atomic(
        &store.metadata_path(),
        &MetadataFile {
            notes: metadata_notes,
        },
    )
    .expect("write metadata with bare note");
    fs::write(
        store.notes_dir().join(&bare.file_name),
        "共享关键词出现在裸文件笔记",
    )
    .expect("write bare note");

    // 删除 SQLite 派生库后触发迁移，再立刻普通保存该笔记
    crate::services::db::close_db(store.data_dir());
    for file_name in ["floral.db", "floral.db-wal", "floral.db-shm"] {
        let path = store.data_dir().join(file_name);
        if path.exists() {
            fs::remove_file(path).expect("remove derived database");
        }
    }

    let listed = store.list_notes().expect("migrate bare note");
    let migrated = listed
        .iter()
        .find(|note| note.id == bare.id)
        .expect("bare note listed");
    assert_ne!(migrated.file_name, bare.file_name);

    store
        .update_note(
            &bare.id,
            save_request("", "共享关键词出现在更新后的裸文件笔记"),
        )
        .expect("update migrated note");

    let results = store
        .search_content("共享关键词")
        .expect("search after migration and update");
    let ids = results
        .iter()
        .map(|result| result.note_id.as_str())
        .collect::<Vec<_>>();
    assert!(
        ids.contains(&normal.id.as_str()),
        "normal note missing from results: {ids:?}"
    );
    assert!(
        ids.contains(&bare.id.as_str()),
        "updated bare note missing from results: {ids:?}"
    );
}

#[test]
fn sync_metadata_lock_serializes_with_note_store_reads_and_writes() {
    use std::sync::mpsc;
    use std::time::Duration;

    let store = test_store("sync-metadata-lock-serializes");
    let note = store
        .create_note(save_request("锁测试", "初始正文"))
        .expect("create note");
    let data_dir = store.data_dir().to_path_buf();
    let (locked_tx, locked_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let holder = std::thread::spawn(move || {
        let guard = super::lock_metadata_mutation_for_dir(&data_dir).expect("acquire sync lock");
        locked_tx.send(()).expect("signal lock acquired");
        release_rx.recv().expect("wait release");
        drop(guard);
    });
    locked_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("sync lock acquired");

    let (started_tx, started_rx) = mpsc::channel();
    let (done_tx, done_rx) = mpsc::channel();
    let worker_store = NoteStore::new(
        store.config_dir().to_path_buf(),
        store.data_dir().to_path_buf(),
    );
    let note_id = note.id.clone();
    let worker = std::thread::spawn(move || {
        started_tx.send(()).expect("signal worker started");
        let updated = worker_store.update_note(
            &note_id,
            SaveNoteRequest {
                title: "锁测试".into(),
                content: "并发更新后的正文".into(),
                category: String::new(),
                tags: Some(vec!["sync".into()]),
                pinned: Some(false),
            },
        );
        let listed = worker_store.list_notes();
        done_tx
            .send((updated.map(|_| ()), listed.map(|_| ())))
            .expect("send worker result");
    });
    started_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("worker started");
    std::thread::sleep(Duration::from_millis(150));
    assert!(
        done_rx.try_recv().is_err(),
        "note store update/list must wait for the metadata lock"
    );

    release_tx.send(()).expect("release sync lock");
    holder.join().expect("join lock holder");
    let (updated, listed) = done_rx
        .recv_timeout(Duration::from_secs(10))
        .expect("worker finished without deadlock");
    updated.expect("update note");
    listed.expect("list notes");
    worker.join().expect("join worker");

    let reloaded = store.read_note(&note.id).expect("read updated note");
    assert_eq!(reloaded.content, "并发更新后的正文");
    assert_eq!(reloaded.tags, ["sync"]);
}

#[cfg(any(windows, target_os = "macos"))]
#[test]
fn windows_case_alias_bare_note_migration_refuses_to_merge_into_existing_file() {
    let store = test_store("case-alias-bare-migration");
    let bare = bare_id_note("abc", "");
    let existing = NoteMetadata {
        id: "abc_hello".into(),
        title: "Hello".into(),
        file_name: "abc_hello.md".into(),
        ..bare_id_note("abc_hello", "")
    };
    write_json_atomic(
        &store.metadata_path(),
        &MetadataFile {
            notes: vec![bare.clone(), existing.clone()],
        },
    )
    .expect("write metadata");
    fs::create_dir_all(store.notes_dir()).expect("create notes dir");
    fs::write(store.notes_dir().join("abc.md"), "Hello").expect("write abc");
    fs::write(store.notes_dir().join("abc_hello.md"), "Hello").expect("write existing");

    let listed = store.list_notes().expect("list notes");
    assert_eq!(listed.len(), 2);
    let bare_listed = listed
        .iter()
        .find(|item| item.id == "abc")
        .expect("bare note listed");
    let existing_listed = listed
        .iter()
        .find(|item| item.id == "abc_hello")
        .expect("existing note listed");
    assert_eq!(bare_listed.file_name, "abc.md");
    assert_eq!(existing_listed.file_name, "abc_hello.md");
    assert_eq!(store.read_note("abc").expect("read bare").content, "Hello");
    assert_eq!(
        store.read_note("abc_hello").expect("read existing").content,
        "Hello"
    );
}

#[cfg(any(windows, target_os = "macos"))]
#[test]
fn same_note_title_case_only_change_saves_without_self_conflict() {
    let store = test_store("case-only-title-rename");
    let created = store
        .create_note(SaveNoteRequest {
            title: "foo".into(),
            content: "正文一".into(),
            category: String::new(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create note");
    assert!(
        created.file_name.ends_with("_foo.md"),
        "unexpected file name: {}",
        created.file_name
    );

    let updated = store
        .update_note(
            &created.id,
            SaveNoteRequest {
                title: "Foo".into(),
                content: "正文二".into(),
                category: String::new(),
                tags: Some(Vec::new()),
                pinned: Some(false),
            },
        )
        .expect("case-only rename should succeed");
    assert!(
        updated.file_name.ends_with("_Foo.md"),
        "unexpected renamed file: {}",
        updated.file_name
    );
    assert_ne!(updated.file_name, created.file_name);

    let read = store.read_note(&created.id).expect("read updated note");
    assert_eq!(read.title, "Foo");
    assert_eq!(read.file_name, updated.file_name);
    assert_eq!(read.content, "正文二");
    let leftovers = fs::read_dir(store.notes_dir())
        .expect("read notes dir")
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .filter(|name| name.starts_with(".tmp-") || name.starts_with(".bak-"))
        .collect::<Vec<_>>();
    assert!(leftovers.is_empty(), "unexpected temp files: {leftovers:?}");
}

#[test]
fn delete_category_refuses_to_overwrite_existing_root_file() {
    let store = test_store("delete-category-conflict");
    let note = store
        .create_note(SaveNoteRequest {
            title: "分类笔记".into(),
            content: "分类里的原正文".into(),
            category: "工作".into(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create note in category");
    let category_path = store.notes_dir().join("工作").join(&note.file_name);
    let root_path = store.notes_dir().join(&note.file_name);
    fs::create_dir_all(store.notes_dir()).expect("ensure root notes dir");
    fs::write(&root_path, "根目录已有未登记文件").expect("write root file");

    let error = store
        .delete_category("工作")
        .expect_err("must reject overwriting existing root file");
    assert_eq!(error.code, "noteFileConflict");
    assert_eq!(
        fs::read_to_string(&category_path).expect("category file"),
        "分类里的原正文"
    );
    assert_eq!(
        fs::read_to_string(&root_path).expect("root file"),
        "根目录已有未登记文件"
    );
    let listed = store.list_notes().expect("list notes");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, note.id);
    assert_eq!(listed[0].category, "工作");
    assert_eq!(
        store.read_note(&note.id).expect("read note").content,
        "分类里的原正文"
    );
}

#[test]
fn move_note_to_category_refuses_to_overwrite_unregistered_target() {
    let store = test_store("move-to-category-conflict");
    let note = store
        .create_note(save_request("移动笔记", "原分类正文"))
        .expect("create note");
    store.create_category("归档").expect("create category");
    let old_path = store.notes_dir().join(&note.file_name);
    let new_path = store.notes_dir().join("归档").join(&note.file_name);
    fs::write(&new_path, "目标目录已有未登记文件").expect("write unregistered target");

    let error = store
        .move_note_to_category(&note.id, "归档")
        .expect_err("must reject overwriting unregistered target");
    assert_eq!(error.code, "noteFileConflict");
    assert_eq!(
        fs::read_to_string(&old_path).expect("old file"),
        "原分类正文"
    );
    assert_eq!(
        fs::read_to_string(&new_path).expect("target file"),
        "目标目录已有未登记文件"
    );
    let listed = store.list_notes().expect("list notes");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].category, "");
    assert_eq!(
        store.read_note(&note.id).expect("read note").content,
        "原分类正文"
    );
}

#[test]
fn legacy_v1_fts_fingerprint_triggers_full_rebuild() {
    let store = test_store("fts-v1-upgrade");
    let note = store
        .create_note(SaveNoteRequest {
            title: "旧版索引".into(),
            content: "旧版指纹升级后应重建并搜到水稻田".into(),
            category: String::new(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
        .expect("create note");
    // 模拟升级前残留的旧版指纹与缺失的 FTS 行
    crate::services::db::db_fts_delete(store.data_dir(), &note.id).expect("remove fts row");
    crate::services::db::db_set_fts_fingerprint(store.data_dir(), "legacy-v1-fingerprint")
        .expect("set legacy fingerprint");
    assert!(
        crate::services::db::db_fts_is_current(store.data_dir(), "legacy-v1-fingerprint")
            .expect("check legacy fingerprint")
    );

    let results = store
        .search_content("水稻田")
        .expect("search after fingerprint upgrade");
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].note_id, note.id);
    assert!(
        !crate::services::db::db_fts_is_current(store.data_dir(), "legacy-v1-fingerprint")
            .expect("legacy fingerprint replaced")
    );
}

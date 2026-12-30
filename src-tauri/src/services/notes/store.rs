use super::migration::{
    data_dir_needs_reconciliation, invalidate_data_dir_reconciliation, mark_data_dir_reconciled,
};
use super::types::{
    canonical_note_path_key, validate_category_name, validate_metadata, validate_note_file_name,
    validate_note_id, AppError, MergeNotesRequest, MetadataFile, Note, NoteMetadata,
    SaveNoteRequest,
};
use crate::json_io::write_json_atomic;
use chrono::Utc;
use fs4::fs_std::FileExt;
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard, OnceLock},
};
use uuid::Uuid;

const CORRUPT_METADATA_BACKUP_KEEP: usize = 5;

// default_store() 会为每个命令创建一个新的 NoteStore；这把进程内锁覆盖完整
// 读-改-写区间，避免多个窗口用旧 metadata.json 覆盖彼此的更新。
static METADATA_MUTATION_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
thread_local! {
    static METADATA_LOCK_DEPTH: std::cell::Cell<usize> = std::cell::Cell::new(0);
}

/// 元数据写锁的持有凭证：进程内互斥 + 跨进程文件锁，析构时自动释放。
pub(crate) struct MetadataLockGuard {
    _process: MutexGuard<'static, ()>,
    _files: Vec<fs::File>,
}

impl Drop for MetadataLockGuard {
    fn drop(&mut self) {
        METADATA_LOCK_DEPTH.with(|depth| depth.set(depth.get().saturating_sub(1)));
    }
}

/// 当前线程是否已持有元数据写锁（用于避免在已持锁路径内再次加锁自锁）。
pub(crate) fn current_thread_holds_metadata_lock() -> bool {
    METADATA_LOCK_DEPTH.with(|depth| depth.get() > 0)
}

/// 同时获取多个数据目录的元数据写锁（例如数据目录迁移的源目录与目标目录）。
/// 按规范化路径字典序固定顺序获取文件锁，避免跨进程 AB-BA 死锁。
pub(crate) fn lock_metadata_mutation_for_dirs(
    data_dirs: &[&Path],
) -> Result<MetadataLockGuard, AppError> {
    let process = METADATA_MUTATION_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|_| AppError::new("metadataLock", "笔记存储锁已中毒，请重启应用后重试"))?;
    let mut unique: Vec<(String, PathBuf)> = Vec::new();
    for dir in data_dirs {
        let key = dir.to_string_lossy().to_lowercase();
        if !unique.iter().any(|(existing, _)| existing == &key) {
            unique.push((key, dir.to_path_buf()));
        }
    }
    unique.sort_by(|left, right| left.0.cmp(&right.0));
    let mut files = Vec::with_capacity(unique.len());
    for (_, dir) in unique {
        fs::create_dir_all(&dir)?;
        let lock_path = dir.join("metadata.json.lock");
        let file = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .open(&lock_path)
            .map_err(|error| {
                AppError::new("metadataLock", format!("无法打开存储锁文件: {error}"))
            })?;
        file.lock_exclusive()
            .map_err(|error| AppError::new("metadataLock", format!("获取存储锁失败: {error}")))?;
        files.push(file);
    }
    METADATA_LOCK_DEPTH.with(|depth| depth.set(depth.get() + 1));
    Ok(MetadataLockGuard {
        _process: process,
        _files: files,
    })
}

/// 供非 NoteStore 的本地落盘路径（WebDAV/Git 同步）复用同一把元数据写锁。
/// 始终在 `.sync-run.lock` 之后获取，绝不在已持本锁时反向获取同步运行锁或重入。
pub(crate) fn lock_metadata_mutation_for_dir(
    data_dir: &Path,
) -> Result<MetadataLockGuard, AppError> {
    lock_metadata_mutation_for_dirs(&[data_dir])
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum PublishOutcome {
    Published,
    AlreadyExists,
}

fn is_hard_link_unsupported(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::Unsupported
        // Windows ERROR_NOT_SUPPORTED / ERROR_INVALID_FUNCTION，Linux EPERM
        || matches!(error.raw_os_error(), Some(50) | Some(1))
}

/// Windows 上文件系统不支持硬链接（FAT/exFAT）时的原子无覆盖降级：
/// 将已经写完并 fsync 的同目录临时文件整体重命名到目标路径（不带
/// MOVEFILE_REPLACE_EXISTING），目标已存在时返回 AlreadyExists，绝不半写目标。
#[cfg(windows)]
fn move_file_atomically_no_overwrite(source: &Path, target: &Path) -> io::Result<PublishOutcome> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{ERROR_ALREADY_EXISTS, ERROR_FILE_EXISTS};
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    let source = wide(source);
    let target = wide(target);
    let moved = unsafe { MoveFileExW(source.as_ptr(), target.as_ptr(), 0) };
    if moved != 0 {
        return Ok(PublishOutcome::Published);
    }
    let error = io::Error::last_os_error();
    if matches!(
        error.raw_os_error(),
        Some(code)
            if code == ERROR_ALREADY_EXISTS as i32 || code == ERROR_FILE_EXISTS as i32
    ) {
        Ok(PublishOutcome::AlreadyExists)
    } else {
        Err(error)
    }
}

/// 同目录临时文件落盘（write_all + sync_all）后原子无覆盖发布到目标路径。
/// 任何结果下临时文件都会被清理；目标已存在时返回 AlreadyExists 且不动原文件。
pub(super) fn publish_file_atomically_no_overwrite(
    target_path: &Path,
    bytes: &[u8],
) -> io::Result<PublishOutcome> {
    let parent = target_path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let tmp_path = parent.join(format!(".tmp-{}", Uuid::new_v4()));
    let result = (|| -> io::Result<PublishOutcome> {
        {
            let mut temp_file = fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&tmp_path)?;
            temp_file.write_all(bytes)?;
            temp_file.sync_all()?;
        }
        match fs::hard_link(&tmp_path, target_path) {
            Ok(()) => Ok(PublishOutcome::Published),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                Ok(PublishOutcome::AlreadyExists)
            }
            Err(error) if is_hard_link_unsupported(&error) => {
                #[cfg(windows)]
                {
                    // 文件系统不支持硬链接（如 FAT/exFAT）：原子移动已完成 fsync 的
                    // 同目录临时文件，目标已存在则返回 AlreadyExists，避免半写风险。
                    move_file_atomically_no_overwrite(&tmp_path, target_path)
                }
                #[cfg(not(windows))]
                {
                    // 退回到 create_new 排他创建，写完 fsync；中途失败时只清理本次
                    // 新建的未完成目标文件。
                    match fs::OpenOptions::new()
                        .create_new(true)
                        .write(true)
                        .open(target_path)
                    {
                        Ok(mut file) => {
                            if let Err(error) = file.write_all(bytes).and_then(|_| file.sync_all())
                            {
                                drop(file);
                                let _ = fs::remove_file(target_path);
                                return Err(error);
                            }
                            Ok(PublishOutcome::Published)
                        }
                        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                            Ok(PublishOutcome::AlreadyExists)
                        }
                        Err(error) => Err(error),
                    }
                }
            }
            Err(error) => Err(error),
        }
    })();
    let _ = fs::remove_file(&tmp_path);
    result
}

fn other_note_owns_file(
    notes: &[NoteMetadata],
    note_id: &str,
    category: &str,
    file_name: &str,
) -> bool {
    let target_key = canonical_note_path_key(category, file_name);
    notes.iter().any(|other| {
        other.id != note_id
            && canonical_note_path_key(&other.category, &other.file_name) == target_key
    })
}

/// 同一笔记仅大小写改名（如 `id_foo.md` → `id_Foo.md`）：同目录两步安全改名。
/// 写临时文件并 fsync → 旧文件改名为备份 → 临时文件改名为新路径；返回备份路径，
/// metadata 提交成功后由调用方删除备份，失败则可用备份原样回滚。
fn stage_case_only_rename(old_path: &Path, new_path: &Path, bytes: &[u8]) -> io::Result<PathBuf> {
    let parent = new_path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let tmp_path = parent.join(format!(".tmp-{}", Uuid::new_v4()));
    let backup_path = parent.join(format!(".bak-{}", Uuid::new_v4()));
    let result = (|| -> io::Result<()> {
        {
            let mut temp_file = fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&tmp_path)?;
            temp_file.write_all(bytes)?;
            temp_file.sync_all()?;
        }
        fs::rename(old_path, &backup_path)?;
        if let Err(error) = fs::rename(&tmp_path, new_path) {
            let _ = fs::rename(&backup_path, old_path);
            return Err(error);
        }
        Ok(())
    })();
    match result {
        Ok(()) => Ok(backup_path),
        Err(error) => {
            let _ = fs::remove_file(&tmp_path);
            Err(error)
        }
    }
}

fn find_metadata_in(metadata: &MetadataFile, id: &str) -> Result<NoteMetadata, AppError> {
    validate_note_id(id)?;
    metadata
        .notes
        .iter()
        .find(|note| note.id == id)
        .cloned()
        .ok_or_else(|| AppError::note_not_found(id))
}

#[derive(Debug, Clone)]
pub struct NoteStore {
    pub(super) config_dir: PathBuf,
    pub(super) data_dir: PathBuf,
}

impl NoteStore {
    pub fn new(config_dir: PathBuf, data_dir: PathBuf) -> Self {
        Self {
            config_dir,
            data_dir,
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn config_dir(&self) -> &Path {
        &self.config_dir
    }

    pub fn metadata_path(&self) -> PathBuf {
        self.data_dir.join("metadata.json")
    }

    pub fn config_path(&self) -> PathBuf {
        self.config_dir.join("config.json")
    }

    pub fn list_notes(&self) -> Result<Vec<NoteMetadata>, AppError> {
        self.ensure_storage()?;
        let mut metadata = self.load_metadata_for_read()?.notes;
        metadata.retain(|note| {
            self.note_path_in_category(&note.file_name, &note.category)
                .map(|path| path.exists())
                .unwrap_or(false)
        });
        metadata.sort_by_key(|note| std::cmp::Reverse(note.updated_at));
        Ok(metadata)
    }

    pub fn read_note(&self, id: &str) -> Result<Note, AppError> {
        validate_note_id(id)?;
        self.ensure_storage()?;
        let metadata = self.load_metadata_for_read()?;
        let note_metadata = find_metadata_in(&metadata, id)?;
        match self.read_note_file(&note_metadata) {
            Ok(note) => Ok(note),
            Err(error) if error.code == "io" => {
                // 文件在锁外短暂缺失/被替换时，在锁内重读一次一致的元数据与文件
                self.load_config()?;
                let _lock = self.lock_metadata_mutation()?;
                self.ensure_storage_locked()?;
                self.read_note_unlocked(id)
            }
            Err(error) => Err(error),
        }
    }

    fn read_note_file(&self, metadata: &NoteMetadata) -> Result<Note, AppError> {
        let content = fs::read_to_string(
            self.note_path_in_category(&metadata.file_name, &metadata.category)?,
        )?;
        Ok(Note {
            id: metadata.id.clone(),
            title: metadata.title.clone(),
            file_name: metadata.file_name.clone(),
            category: metadata.category.clone(),
            created_at: metadata.created_at,
            updated_at: metadata.updated_at,
            word_count: metadata.word_count,
            content,
            tags: metadata.tags.clone(),
            pinned: metadata.pinned,
        })
    }

    /// 调用方必须已经持有元数据写锁。
    pub(super) fn read_note_unlocked(&self, id: &str) -> Result<Note, AppError> {
        let metadata = self.load_metadata_locked()?;
        let note_metadata = find_metadata_in(&metadata, id)?;
        self.read_note_file(&note_metadata)
    }

    pub fn create_note(&self, request: SaveNoteRequest) -> Result<Note, AppError> {
        self.load_config()?;
        let _lock = self.lock_metadata_mutation()?;
        self.create_note_unlocked(request)
    }

    fn create_note_unlocked(&self, request: SaveNoteRequest) -> Result<Note, AppError> {
        self.ensure_storage_locked()?;
        let mut metadata_file = self.load_metadata_locked()?;
        let fts_was_current = self.fts_is_current_for_metadata(&metadata_file);
        let id = Uuid::new_v4().to_string();
        let now = Utc::now();
        let file_name = file_name_for(&id, &request.title, &request.content);
        let word_count = count_words(&request.content);
        let category = request.category.clone();
        let tags = request.tags.clone().unwrap_or_default();
        let pinned = request.pinned.unwrap_or(false);
        let note_path = self.note_path_in_category(&file_name, &category)?;
        if let Some(parent) = note_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let metadata = NoteMetadata {
            id: id.clone(),
            title: request.title,
            file_name: file_name.clone(),
            category: category.clone(),
            created_at: now,
            updated_at: now,
            word_count,
            preview: preview(&request.content),
            tags: tags.clone(),
            pinned,
        };

        fs::write(&note_path, &request.content)?;
        metadata_file.notes.push(metadata.clone());
        self.save_metadata(&metadata_file)?;

        let created = Note {
            id,
            title: metadata.title,
            file_name,
            category,
            created_at: now,
            updated_at: now,
            word_count,
            content: request.content,
            tags: metadata.tags,
            pinned: metadata.pinned,
        };
        let _ = crate::services::library::ensure_daily_backup(&self.data_dir);
        if fts_was_current {
            self.update_fts_after_mutation(&metadata_file, &[&created], &[]);
        }
        Ok(created)
    }

    pub fn update_note(&self, id: &str, request: SaveNoteRequest) -> Result<Note, AppError> {
        self.load_config()?;
        let _lock = self.lock_metadata_mutation()?;
        self.update_note_unlocked(id, request)
    }

    pub(super) fn update_note_unlocked(
        &self,
        id: &str,
        request: SaveNoteRequest,
    ) -> Result<Note, AppError> {
        validate_note_id(id)?;
        self.ensure_storage_locked()?;
        let mut metadata_file = self.load_metadata_locked()?;
        let fts_was_current = self.fts_is_current_for_metadata(&metadata_file);
        let note_index = metadata_file
            .notes
            .iter()
            .position(|note| note.id == id)
            .ok_or_else(|| AppError::note_not_found(id))?;

        let old_file_name = metadata_file.notes[note_index].file_name.clone();
        let old_category = metadata_file.notes[note_index].category.clone();
        let untitled = request.title.trim().is_empty();
        // 无标题笔记只在新建时、或文件名仍是裸 `{id}.md` 且正文首次出现有效首行时
        // 自动取名。后续继续编辑首行保持现有文件名，避免 WebDAV/Git 同步高频 rename。
        let auto_name_from_bare = untitled && old_file_name == format!("{id}.md");
        let new_file_name = if untitled && !auto_name_from_bare {
            old_file_name.clone()
        } else {
            file_name_for(id, &request.title, &request.content)
        };
        let auto_renamed_from_bare = auto_name_from_bare && new_file_name != old_file_name;
        let new_category = request.category.clone();
        let now = Utc::now();
        let word_count = count_words(&request.content);

        let new_path = self.note_path_in_category(&new_file_name, &new_category)?;
        if let Some(parent) = new_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let old_path = self.note_path_in_category(&old_file_name, &old_category)?;
        let old_content = if old_path.exists() {
            let content = fs::read_to_string(&old_path)?;
            if content != request.content {
                self.save_note_version(id, &content)?;
            }
            Some(content)
        } else {
            None
        };

        let case_only_rename = old_category == new_category
            && old_file_name != new_file_name
            && canonical_note_path_key(&old_category, &old_file_name)
                == canonical_note_path_key(&new_category, &new_file_name)
            && old_path.exists();
        let mut effective_file_name = new_file_name.clone();
        let mut effective_category = new_category.clone();
        let mut effective_path = new_path.clone();
        let mut published_new_path = false;
        let mut case_rename_backup: Option<PathBuf> = None;

        if new_path != old_path {
            if auto_renamed_from_bare {
                // P0-A：自动命名目标只要已被其他笔记 metadata 占有，或磁盘上已有同名文件
                // （无论内容是否相同），都绝不覆盖：保持原裸文件名原位保存新正文。
                let mut blocked =
                    other_note_owns_file(&metadata_file.notes, id, &new_category, &new_file_name);
                if !blocked {
                    match publish_file_atomically_no_overwrite(
                        &new_path,
                        request.content.as_bytes(),
                    )? {
                        PublishOutcome::Published => published_new_path = true,
                        PublishOutcome::AlreadyExists => blocked = true,
                    }
                }
                if blocked {
                    eprintln!(
                        "[花笺] 自动命名目标已被占用，保留原文件名保存新正文: {}",
                        new_path.display()
                    );
                    effective_file_name = old_file_name.clone();
                    effective_category = old_category.clone();
                    effective_path = old_path.clone();
                }
            } else if case_only_rename {
                if other_note_owns_file(&metadata_file.notes, id, &new_category, &new_file_name) {
                    return Err(AppError::new(
                        "noteFileConflict",
                        format!("目标笔记文件已被另一篇笔记占用: {new_file_name}"),
                    ));
                }
                case_rename_backup = Some(stage_case_only_rename(
                    &old_path,
                    &new_path,
                    request.content.as_bytes(),
                )?);
            } else {
                if other_note_owns_file(&metadata_file.notes, id, &new_category, &new_file_name) {
                    return Err(AppError::new(
                        "noteFileConflict",
                        format!("目标笔记文件已被另一篇笔记占用: {new_file_name}"),
                    ));
                }
                match publish_file_atomically_no_overwrite(&new_path, request.content.as_bytes())? {
                    PublishOutcome::Published => published_new_path = true,
                    PublishOutcome::AlreadyExists => {
                        return Err(AppError::new(
                            "noteFileConflict",
                            format!("目标笔记文件已存在，拒绝覆盖: {new_file_name}"),
                        ));
                    }
                }
            }
        }

        if effective_path == old_path {
            // 原位保存（包括自动命名冲突兜底回退到原裸文件名）
            fs::write(&old_path, &request.content)?;
        }

        let note = &mut metadata_file.notes[note_index];
        note.title = request.title;
        note.file_name = effective_file_name.clone();
        note.category = effective_category.clone();
        note.updated_at = now;
        note.word_count = word_count;
        note.preview = preview(&request.content);
        if let Some(tags) = request.tags {
            note.tags = tags;
        }
        if let Some(pinned) = request.pinned {
            note.pinned = pinned;
        }

        let result = Note {
            id: note.id.clone(),
            title: note.title.clone(),
            file_name: effective_file_name.clone(),
            category: effective_category.clone(),
            created_at: note.created_at,
            updated_at: note.updated_at,
            word_count: note.word_count,
            content: request.content,
            tags: note.tags.clone(),
            pinned: note.pinned,
        };

        self.save_metadata(&metadata_file).map_err(|error| {
            // 元数据提交失败时回滚刚写入的正文，避免"新正文配旧标题"的
            // 不一致状态；只清理本次原子发布新建的文件，绝不删除原本已存在的目标。
            if let Some(backup) = case_rename_backup.as_ref() {
                let _ = fs::remove_file(&effective_path);
                let _ = fs::rename(backup, &old_path);
            } else if published_new_path && effective_path != old_path {
                let _ = fs::remove_file(&effective_path);
            } else if effective_path == old_path {
                if let Some(content) = old_content.as_ref() {
                    let _ = fs::write(&old_path, content);
                }
            }
            error
        })?;
        if let Some(backup) = case_rename_backup.as_ref() {
            if let Err(error) = fs::remove_file(backup) {
                eprintln!(
                    "[花笺] 大小写改名后未能清理备份文件 {}: {error}",
                    backup.display()
                );
            }
        }
        // 元数据提交成功后才清理旧文件；清理失败只会留下冗余副本，不能让一次
        // 编辑因为回收站不可用而丢掉原笔记。
        if case_rename_backup.is_none()
            && (old_file_name != effective_file_name || old_category != effective_category)
            && old_path.exists()
            && old_path != effective_path
        {
            if auto_renamed_from_bare {
                // 自动命名替换的是同一篇笔记的旧裸文件名，直接删除，避免塞满回收站
                if let Err(error) = fs::remove_file(&old_path) {
                    eprintln!(
                        "[花笺] 自动命名后未能清理旧笔记文件 {}: {error}",
                        old_path.display()
                    );
                }
            } else if let Err(error) = trash::delete(&old_path) {
                eprintln!(
                    "[花笺] 新笔记已保存，但旧文件未能移入回收站 {}: {error}",
                    old_path.display()
                );
            }
        }
        let _ = crate::services::library::ensure_daily_backup(&self.data_dir);
        if fts_was_current {
            self.update_fts_after_mutation(&metadata_file, &[&result], &[]);
        }
        Ok(result)
    }

    pub fn merge_notes(&self, request: MergeNotesRequest) -> Result<Note, AppError> {
        if request.target_id == request.source_id {
            return Err(AppError::new("mergeSameNote", "不能合并同一篇笔记"));
        }

        self.load_config()?;
        let _lock = self.lock_metadata_mutation()?;
        self.ensure_storage_locked()?;
        let fts_was_current = self.fts_is_current_for_metadata(&self.load_metadata_locked()?);
        let target = self.read_note_unlocked(&request.target_id)?;
        let source = self.read_note_unlocked(&request.source_id)?;

        // Copy source images before touching either note. The merged Markdown must point to
        // the target note directory, otherwise deleting the source would leave broken images.
        let source_image_prefix = format!("images/{}/", source.id);
        let target_image_prefix = format!("images/{}/", target.id);
        if source.content.contains(&source_image_prefix) {
            let source_images = self.images_dir(&source.id)?;
            let target_images = self.images_dir(&target.id)?;
            if source_images.exists() {
                fs::create_dir_all(&target_images)?;
                for entry in fs::read_dir(source_images)? {
                    let entry = entry?;
                    if entry.path().is_file() {
                        fs::copy(entry.path(), target_images.join(entry.file_name()))?;
                    }
                }
            }
        }

        let source_title = source.title.trim();
        let source_heading = if source_title.is_empty() {
            "未命名笔记"
        } else {
            source_title
        };
        let source_content = source
            .content
            .replace(&source_image_prefix, &target_image_prefix);
        let separator = if target.content.trim().is_empty() {
            ""
        } else {
            "\n\n---\n\n"
        };
        let merged_content = format!(
            "{}{}## 合并自：{}\n\n{}",
            target.content, separator, source_heading, source_content
        );
        let mut merged_tags = target.tags.clone();
        for tag in source.tags {
            if !merged_tags.contains(&tag) {
                merged_tags.push(tag);
            }
        }

        let merged = self.update_note_unlocked(
            &target.id,
            SaveNoteRequest {
                title: target.title,
                content: merged_content,
                category: target.category,
                tags: Some(merged_tags),
                pinned: Some(target.pinned),
            },
        )?;

        let mut metadata_file = self.load_metadata_locked()?;
        let source_index = metadata_file
            .notes
            .iter()
            .position(|note| note.id == source.id)
            .ok_or_else(|| AppError::note_not_found(&source.id))?;
        let source_metadata = metadata_file.notes.remove(source_index);
        let source_path =
            self.note_path_in_category(&source_metadata.file_name, &source_metadata.category)?;
        // 先提交清单；若回收站失败则把元数据放回去，源笔记仍可正常访问。
        self.save_metadata(&metadata_file)?;
        if source_path.exists() {
            if let Err(error) = trash::delete(&source_path) {
                metadata_file.notes.insert(source_index, source_metadata);
                let _ = self.save_metadata(&metadata_file);
                return Err(AppError::new("trash", format!("移入回收站失败: {error}")));
            }
        }
        let _ = self.delete_note_images(&source.id);
        let _ =
            crate::services::library::move_note_attachments(&self.data_dir, &source.id, &target.id);
        let source_history = self.note_history_dir(&source.id)?;
        if source_history.exists() {
            let _ = fs::remove_dir_all(source_history);
        }
        let _ = crate::services::library::ensure_daily_backup(&self.data_dir);
        if fts_was_current {
            self.update_fts_after_mutation(&metadata_file, &[&merged], &[&source.id]);
        }

        Ok(merged)
    }

    pub fn delete_note(&self, id: &str) -> Result<(), AppError> {
        validate_note_id(id)?;
        self.load_config()?;
        let _lock = self.lock_metadata_mutation()?;
        self.ensure_storage_locked()?;
        let mut metadata_file = self.load_metadata_locked()?;
        let fts_was_current = self.fts_is_current_for_metadata(&metadata_file);
        let index = metadata_file
            .notes
            .iter()
            .position(|note| note.id == id)
            .ok_or_else(|| AppError::note_not_found(id))?;
        let metadata = metadata_file.notes.remove(index);
        let path = self.note_path_in_category(&metadata.file_name, &metadata.category)?;
        self.save_metadata(&metadata_file)?;
        if path.exists() {
            if let Err(error) = trash::delete(&path) {
                metadata_file.notes.insert(index, metadata);
                let _ = self.save_metadata(&metadata_file);
                return Err(AppError::new("trash", format!("移入回收站失败: {error}")));
            }
        }
        let _ = self.delete_note_images(id);
        let _ = crate::services::library::delete_note_attachments(&self.data_dir, id);
        let history_dir = self.note_history_dir(id)?;
        if history_dir.exists() {
            let _ = fs::remove_dir_all(history_dir);
        }
        let _ = crate::services::library::ensure_daily_backup(&self.data_dir);
        if fts_was_current {
            self.update_fts_after_mutation(&metadata_file, &[], &[id]);
        }
        Ok(())
    }

    pub fn images_dir(&self, note_id: &str) -> Result<PathBuf, AppError> {
        validate_note_id(note_id)?;
        Ok(self.data_dir.join("images").join(note_id))
    }

    pub fn save_image(
        &self,
        note_id: &str,
        data: &[u8],
        extension: &str,
    ) -> Result<String, AppError> {
        self.ensure_storage()?;
        self.find_metadata(note_id)?;

        const ALLOWED_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"];
        const MAX_IMAGE_BYTES: usize = 50 * 1024 * 1024;
        if data.len() > MAX_IMAGE_BYTES {
            return Err(AppError::new("imageTooLarge", "单张图片不能超过 50 MB"));
        }
        let ext = extension.to_ascii_lowercase();
        if !ALLOWED_EXTENSIONS.contains(&ext.as_str()) {
            return Err(AppError::new(
                "unsupportedImageFormat",
                format!("不支持的图片格式: {ext}"),
            ));
        }
        if !image_payload_matches_extension(data, &ext) {
            return Err(AppError::new("invalidImageData", "图片内容与扩展名不匹配"));
        }

        let dir = self.images_dir(note_id)?;
        fs::create_dir_all(&dir)?;

        let file_name = format!("{}.{}", Uuid::new_v4(), ext);
        fs::write(dir.join(&file_name), data)?;

        Ok(format!("images/{note_id}/{file_name}"))
    }

    pub fn open_daily_note(&self) -> Result<Note, AppError> {
        self.load_config()?;
        let _lock = self.lock_metadata_mutation()?;
        self.ensure_storage_locked()?;
        // 使用本地时区：东八区凌晨 0~8 点不应打开"昨天"的便笺
        let date = chrono::Local::now().format("%Y-%m-%d").to_string();
        let metadata = self.load_metadata_locked()?;
        if let Some(existing) = metadata
            .notes
            .iter()
            .find(|note| note.tags.iter().any(|tag| tag == "daily") && note.title == date)
        {
            return self.read_note_unlocked(&existing.id);
        }

        self.create_note_unlocked(SaveNoteRequest {
            title: date.clone(),
            content: format!("# {date}\n\n## 待办\n- [ ] \n\n## 随手记\n"),
            category: "每日便笺".into(),
            tags: Some(vec!["daily".into()]),
            pinned: Some(false),
        })
    }

    pub fn delete_note_images(&self, note_id: &str) -> Result<(), AppError> {
        let dir = self.images_dir(note_id)?;
        if dir.exists() {
            fs::remove_dir_all(&dir)?;
        }
        Ok(())
    }

    pub fn clean_unused_images(
        &self,
        note_id: &str,
        content: &str,
    ) -> Result<Vec<String>, AppError> {
        let dir = self.images_dir(note_id)?;
        if !dir.exists() {
            return Ok(Vec::new());
        }

        let mut removed = Vec::new();
        let mut remaining = 0usize;
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let file_name = entry.file_name().to_string_lossy().to_string();
            let relative = format!("images/{note_id}/{file_name}");
            if !content.contains(&relative) {
                fs::remove_file(&path)?;
                removed.push(file_name);
            } else {
                remaining += 1;
            }
        }

        if remaining == 0 {
            let _ = fs::remove_dir(&dir);
        }

        Ok(removed)
    }

    pub fn import_markdown_file(&self, path: &Path, category: &str) -> Result<Note, AppError> {
        if !is_markdown_path(path) {
            return Err(AppError::unsupported_file());
        }
        // 与外部文件读取保持一致的大小上限，防止超大文件拖垮编辑器
        if fs::metadata(path)?.len() > 25 * 1024 * 1024 {
            return Err(AppError::new(
                "importTooLarge",
                "导入的 Markdown 文件不能超过 25 MB",
            ));
        }
        let content = fs::read_to_string(path)?;
        let title = imported_markdown_title(path, &content);
        self.create_note(SaveNoteRequest {
            title,
            content,
            category: category.to_string(),
            tags: Some(Vec::new()),
            pinned: Some(false),
        })
    }

    pub fn export_markdown_file(&self, id: &str, path: &Path) -> Result<(), AppError> {
        let note = self.read_note(id)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(path, note.content)?;
        Ok(())
    }

    pub fn all_notes_for_index(&self) -> Result<Vec<Note>, AppError> {
        self.ensure_storage()?;
        let metadata = self.load_metadata_for_read()?;
        self.notes_for_metadata(&metadata)
    }

    /// 用户主动重建搜索索引时，同时重建 JSON 兼容索引和 SQLite FTS5。
    pub fn rebuild_search_index(&self) -> Result<(), AppError> {
        self.load_config()?;
        let _lock = self.lock_metadata_mutation()?;
        self.rebuild_search_index_locked()
    }

    fn rebuild_search_index_locked(&self) -> Result<(), AppError> {
        self.ensure_storage_locked()?;
        let metadata = self.load_metadata_locked()?;
        self.rebuild_derived_indexes(&metadata)
    }

    /// 远端同步落地变更后：持元数据锁重新对账笔记文件并全量重建派生索引（search-index.json + SQLite FTS5）。
    pub(crate) fn reload_indexes_after_sync(&self) -> Result<(), AppError> {
        self.load_config()?;
        let _lock = self.lock_metadata_mutation()?;
        invalidate_data_dir_reconciliation(&self.data_dir);
        self.ensure_storage_locked()?;
        let metadata = self.load_metadata_locked()?;
        self.rebuild_derived_indexes(&metadata)
    }

    pub fn search_content(
        &self,
        query: &str,
    ) -> Result<Vec<crate::services::library::SearchResult>, AppError> {
        self.ensure_storage()?;
        let mut metadata = self.load_metadata_for_read()?;
        // 搜索前确保索引新鲜：检测外部编辑器对 .md 的修改（指纹比对），
        // 需要时在元数据写锁内重读一致快照再重建。搜索是低频操作，全库指纹代价可接受。
        self.ensure_fts_current(&mut metadata)?;
        if crate::services::db::is_initialized(&self.data_dir) {
            match self.search_fts(query, &metadata) {
                Ok(results) if !results.is_empty() => return Ok(results),
                Ok(_) | Err(_) => {} // FTS 无结果或暂不可用时，权威 Markdown 回退搜索
            }
        }
        let notes = self.notes_for_metadata(&metadata)?;
        crate::services::library::search(&self.data_dir, query, &notes)
    }

    /// 使用 FTS5 全文搜索（trigram tokenizer）。摘要位置始终从原始 UTF-8 字符串
    /// 计算，不能复用 lowercase 后的字节偏移。
    fn search_fts(
        &self,
        query: &str,
        metadata: &MetadataFile,
    ) -> Result<Vec<crate::services::library::SearchResult>, AppError> {
        use crate::services::library::{safe_snippet, search_match_position, SearchResult};

        let ids = crate::services::db::db_search_fts(&self.data_dir, query)?;
        if ids.is_empty() {
            return Ok(Vec::new());
        }

        let normalized = query.trim().to_lowercase();
        let mut results = Vec::new();
        for id in &ids {
            let note = find_metadata_in(metadata, id).and_then(|m| self.read_note_file(&m));
            if let Ok(note) = note {
                let title = if note.title.trim().is_empty() {
                    "无标题笔记".into()
                } else {
                    note.title.clone()
                };
                let content_pos = search_match_position(&note.content, &normalized);
                let title_pos = search_match_position(&note.title, &normalized);
                let (source, match_pos, match_start, match_length, score) =
                    if let Some((position, matched_term)) = content_pos {
                        (
                            &note.content,
                            position,
                            crate::services::library::utf16_offset_at_byte_for_search(
                                &note.content,
                                position,
                            ),
                            matched_term.encode_utf16().count() as isize,
                            10 + title_pos.map(|_| 8).unwrap_or(0),
                        )
                    } else if let Some((position, _)) = title_pos {
                        (&note.title, position, -1, -1, 18)
                    } else {
                        // FTS 可处理 trigram 边界匹配；没有精确子串时给出安全的内容开头。
                        (&note.content, 0, -1, -1, 5)
                    };
                results.push(SearchResult {
                    note_id: note.id,
                    title,
                    category: note.category,
                    snippet: safe_snippet(source, match_pos, query),
                    match_start,
                    match_length,
                    score,
                });
            }
        }

        results.sort_by_key(|result| std::cmp::Reverse(result.score));
        results.truncate(80);
        Ok(results)
    }

    pub fn add_attachment(
        &self,
        note_id: &str,
        source: &Path,
    ) -> Result<crate::services::library::Attachment, AppError> {
        self.read_note(note_id)?;
        crate::services::library::add_attachment(&self.data_dir, note_id, source)
    }

    pub fn list_attachments(
        &self,
        note_id: &str,
    ) -> Result<Vec<crate::services::library::Attachment>, AppError> {
        self.read_note(note_id)?;
        crate::services::library::list_attachments(&self.data_dir, note_id)
    }

    pub fn delete_attachment(&self, note_id: &str, attachment_id: &str) -> Result<(), AppError> {
        crate::services::library::delete_attachment(&self.data_dir, note_id, attachment_id)
    }

    pub fn attachment_path(&self, note_id: &str, attachment_id: &str) -> Result<PathBuf, AppError> {
        let attachment = self
            .list_attachments(note_id)?
            .into_iter()
            .find(|item| item.id == attachment_id)
            .ok_or_else(|| AppError::new("attachmentNotFound", "找不到附件"))?;
        Ok(self
            .data_dir
            .join("attachments")
            .join(note_id)
            .join(attachment.file_name))
    }

    pub fn create_backup(&self, destination: &Path) -> Result<(), AppError> {
        // 手动备份持元数据锁：避免在 "先写 .md → 再写 metadata.json" 的
        // 空窗内打包出"新正文配旧元数据"的混合备份
        self.load_config()?;
        let _lock = self.lock_metadata_mutation()?;
        self.ensure_storage_locked()?;
        crate::services::library::create_manual_backup(&self.data_dir, destination)
    }

    pub fn ensure_daily_backup(
        &self,
    ) -> Result<Option<crate::services::library::BackupInfo>, AppError> {
        self.ensure_storage()?;
        crate::services::library::ensure_daily_backup(&self.data_dir)
    }

    pub fn list_backups(&self) -> Result<Vec<crate::services::library::BackupInfo>, AppError> {
        crate::services::library::list_backups(&self.data_dir)
    }

    pub fn restore_backup(&self, backup: &Path) -> Result<(), AppError> {
        self.load_config()?;
        let _lock = self.lock_metadata_mutation()?;
        // 恢复会整体替换 attachments.json / reminders.json：按固定顺序
        // （metadata → attachments → reminders）持有全部锁，避免与在途
        // 附件/提醒写入竞态；各写入路径只持单把锁，不会锁序颠倒
        crate::services::library::with_attachment_lock(|| {
            crate::services::reminders::with_lock(|| {
                crate::services::library::restore_backup(&self.data_dir, backup)
            })
        })?;
        invalidate_data_dir_reconciliation(&self.data_dir);
        // floral.db 不参与备份，恢复后的 JSON/Markdown 必须主动覆盖旧派生缓存。
        if let Err(error) = crate::services::db::reset_derived_data(&self.data_dir) {
            eprintln!("[花笺] 无法重置恢复前的 SQLite 缓存，将在后续访问时尝试重建: {error}");
        }
        self.ensure_storage_locked()?;
        self.rebuild_search_index_locked()
    }

    pub fn list_categories(&self) -> Result<Vec<String>, AppError> {
        let notes_dir = self.notes_dir();
        fs::create_dir_all(&notes_dir)?;
        let mut categories = Vec::new();
        for entry in fs::read_dir(&notes_dir)? {
            let entry = entry?;
            if entry.path().is_dir() {
                categories.push(entry.file_name().to_string_lossy().to_string());
            }
        }
        categories.sort();
        Ok(categories)
    }

    pub fn create_category(&self, name: &str) -> Result<(), AppError> {
        let name = name.trim();
        if name.is_empty() {
            return Err(AppError::category_name_empty());
        }
        validate_category_name(name)?;
        let notes_dir = self.notes_dir();
        let path = notes_dir.join(name);
        fs::create_dir_all(&path)?;
        Ok(())
    }

    pub fn rename_category(&self, old_name: &str, new_name: &str) -> Result<(), AppError> {
        validate_category_name(old_name)?;
        self.load_config()?;
        let _lock = self.lock_metadata_mutation()?;
        let new_name = new_name.trim();
        validate_category_name(new_name)?;
        let notes_dir = self.notes_dir();
        let old_path = notes_dir.join(old_name);
        let new_path = notes_dir.join(new_name);
        if !old_path.exists() {
            return Err(AppError::category_not_found(old_name));
        }
        if new_path.exists() {
            return Err(AppError::category_already_exists(new_name));
        }
        let mut metadata_file = self.load_metadata_locked()?;
        let fts_was_current = self.fts_is_current_for_metadata(&metadata_file);
        fs::rename(&old_path, &new_path)?;

        for note in &mut metadata_file.notes {
            if note.category == old_name {
                note.category = new_name.to_string();
            }
        }
        if let Err(error) = self.save_metadata(&metadata_file) {
            let _ = fs::rename(&new_path, &old_path);
            return Err(error);
        }
        if fts_was_current {
            self.update_fts_after_mutation(&metadata_file, &[], &[]);
        }
        Ok(())
    }

    pub fn delete_category(&self, name: &str) -> Result<(), AppError> {
        validate_category_name(name)?;
        self.load_config()?;
        let _lock = self.lock_metadata_mutation()?;
        let notes_dir = self.notes_dir();
        let category_path = notes_dir.join(name);
        let dir_exists = category_path.exists();
        let mut metadata_file = self.load_metadata_locked()?;
        let fts_was_current = self.fts_is_current_for_metadata(&metadata_file);

        if dir_exists {
            // Safety: ensure the category path is actually inside notes_dir
            let canon_notes = fs::canonicalize(&notes_dir).unwrap_or_else(|_| notes_dir.clone());
            let canon_cat =
                fs::canonicalize(&category_path).unwrap_or_else(|_| category_path.clone());
            if !canon_cat.starts_with(&canon_notes) || canon_cat == canon_notes {
                return Err(AppError::new(
                    "unsafePath",
                    format!(
                        "拒绝删除「{}」：路径不在数据目录内",
                        category_path.display()
                    ),
                ));
            }

            // 移动任何文件之前先做全量预检：目标根目录不能已有同名笔记元数据，
            // 也不能存在未登记的磁盘同名文件（含 Windows/macOS 大小写别名）。
            for note in &metadata_file.notes {
                if note.category != name {
                    continue;
                }
                if other_note_owns_file(&metadata_file.notes, &note.id, "", &note.file_name) {
                    return Err(AppError::new(
                        "noteFileConflict",
                        format!("目标根目录已存在同名笔记: {}", note.file_name),
                    ));
                }
                let new_path = notes_dir.join(&note.file_name);
                if new_path.exists() {
                    return Err(AppError::new(
                        "noteFileConflict",
                        format!("目标根目录已存在同名笔记文件，拒绝覆盖: {}", note.file_name),
                    ));
                }
            }

            // 逐笔原子无覆盖发布到根目录；任意一笔失败只回滚本次新发布的目标文件，
            // 绝不删除原分类目录里的原文件。
            let mut published_new_paths: Vec<PathBuf> = Vec::new();
            for note in &mut metadata_file.notes {
                if note.category != name {
                    continue;
                }
                let old_path = category_path.join(&note.file_name);
                let new_path = notes_dir.join(&note.file_name);
                if old_path.exists() {
                    let bytes = match fs::read(&old_path) {
                        Ok(bytes) => bytes,
                        Err(error) => {
                            for path in &published_new_paths {
                                let _ = fs::remove_file(path);
                            }
                            return Err(error.into());
                        }
                    };
                    match publish_file_atomically_no_overwrite(&new_path, &bytes) {
                        Ok(PublishOutcome::Published) => published_new_paths.push(new_path.clone()),
                        Ok(PublishOutcome::AlreadyExists) => {
                            for path in &published_new_paths {
                                let _ = fs::remove_file(path);
                            }
                            return Err(AppError::new(
                                "noteFileConflict",
                                format!(
                                    "目标根目录已存在同名笔记文件，拒绝覆盖: {}",
                                    note.file_name
                                ),
                            ));
                        }
                        Err(error) => {
                            for path in &published_new_paths {
                                let _ = fs::remove_file(path);
                            }
                            return Err(error.into());
                        }
                    }
                }
                note.category = String::new();
            }
            if let Err(error) = self.save_metadata(&metadata_file) {
                for path in &published_new_paths {
                    let _ = fs::remove_file(path);
                }
                return Err(error);
            }
            if fts_was_current {
                self.update_fts_after_mutation(&metadata_file, &[], &[]);
            }

            // Move to recycle bin instead of permanent deletion
            trash::delete(&category_path)
                .map_err(|e| AppError::new("trash", format!("移入回收站失败: {e}")))?;
        } else {
            // Directory already gone (manually deleted outside the app);
            // clean up any stale metadata references.
            let mut changed = false;
            for note in &mut metadata_file.notes {
                if note.category == name {
                    note.category = String::new();
                    changed = true;
                }
            }
            if changed {
                self.save_metadata(&metadata_file)?;
                if fts_was_current {
                    self.update_fts_after_mutation(&metadata_file, &[], &[]);
                }
            }
        }
        Ok(())
    }

    pub fn move_note_to_category(
        &self,
        id: &str,
        new_category: &str,
    ) -> Result<NoteMetadata, AppError> {
        validate_note_id(id)?;
        validate_category_name(new_category)?;
        self.load_config()?;
        let _lock = self.lock_metadata_mutation()?;
        self.ensure_storage_locked()?;
        let mut metadata_file = self.load_metadata_locked()?;
        let fts_was_current = self.fts_is_current_for_metadata(&metadata_file);
        let note_index = metadata_file
            .notes
            .iter()
            .position(|note| note.id == id)
            .ok_or_else(|| AppError::note_not_found(id))?;

        let old_category = metadata_file.notes[note_index].category.clone();
        if old_category == new_category {
            return Ok(metadata_file.notes[note_index].clone());
        }
        let file_name = metadata_file.notes[note_index].file_name.clone();
        if other_note_owns_file(&metadata_file.notes, id, new_category, &file_name) {
            return Err(AppError::new(
                "noteFileConflict",
                format!("目标分类已存在同名笔记文件: {file_name}"),
            ));
        }

        let old_path = self.note_path_in_category(&file_name, &old_category)?;
        let new_path = self.note_path_in_category(&file_name, new_category)?;
        if new_path.exists() {
            return Err(AppError::new(
                "noteFileConflict",
                format!("目标分类已存在同名笔记文件，拒绝覆盖: {file_name}"),
            ));
        }
        if let Some(parent) = new_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut published_new_path = false;
        if old_path.exists() {
            let bytes = fs::read(&old_path)?;
            match publish_file_atomically_no_overwrite(&new_path, &bytes)? {
                PublishOutcome::Published => published_new_path = true,
                PublishOutcome::AlreadyExists => {
                    return Err(AppError::new(
                        "noteFileConflict",
                        format!("目标分类已存在同名笔记文件，拒绝覆盖: {file_name}"),
                    ));
                }
            }
        }

        metadata_file.notes[note_index].category = new_category.to_string();
        let result = metadata_file.notes[note_index].clone();
        if let Err(error) = self.save_metadata(&metadata_file) {
            if published_new_path {
                let _ = fs::remove_file(&new_path);
            }
            return Err(error);
        }
        if published_new_path && old_path != new_path {
            if let Err(error) = fs::remove_file(&old_path) {
                eprintln!(
                    "[花笺] 移动笔记后未能清理旧文件 {}: {error}",
                    old_path.display()
                );
            }
        }
        if fts_was_current {
            self.update_fts_after_mutation(&metadata_file, &[], &[]);
        }
        Ok(result)
    }

    pub(super) fn lock_metadata_mutation(&self) -> Result<MetadataLockGuard, AppError> {
        // 跨进程互斥：CLI 与 GUI 同时写同一数据目录时，文件锁保证
        // 读-改-写区间串行，避免后写者覆盖先写者导致整批条目丢失
        lock_metadata_mutation_for_dir(&self.data_dir)
    }

    fn ensure_data_dir(&self) -> Result<(), AppError> {
        fs::create_dir_all(&self.data_dir)?;
        Ok(())
    }

    /// 未持锁入口使用：整个存储初始化/修复区间都必须在元数据写锁内完成，
    /// 避免自动命名迁移等写事务与并发 update_note 互相覆盖。
    pub(super) fn ensure_storage(&self) -> Result<(), AppError> {
        // 先在不持 metadata 锁时完成配置加载/目录重定位，避免 load_config
        // 在锁内再进入迁移路径造成自锁。
        self.load_config()?;
        let _lock = self.lock_metadata_mutation()?;
        self.ensure_storage_locked()
    }

    /// 已持 `lock_metadata_mutation()` 的入口使用；绝不能在内部再次加锁。
    pub(super) fn ensure_storage_locked(&self) -> Result<(), AppError> {
        self.ensure_data_dir()?;
        let _config = self.load_config()?;
        fs::create_dir_all(self.notes_dir())?;
        if let Err(error) = crate::services::db::init_db(&self.data_dir) {
            eprintln!("[花笺] SQLite 初始化失败，继续使用 Markdown/JSON: {error}");
        }

        let mut metadata = if !self.metadata_path().exists() {
            let rebuilt = self.rebuild_metadata()?;
            self.save_metadata(&rebuilt)?;
            rebuilt
        } else {
            let metadata = self.load_metadata_locked()?;
            if metadata.notes.is_empty() && self.notes_dir_has_md_files() {
                let rebuilt = self.rebuild_metadata()?;
                self.save_metadata(&rebuilt)?;
                rebuilt
            } else {
                metadata
            }
        };
        if data_dir_needs_reconciliation(&self.data_dir) {
            if self.reconcile_metadata_with_files(&mut metadata)? {
                self.save_metadata(&metadata)?;
            }
            mark_data_dir_reconciled(&self.data_dir);
        }
        if metadata.notes.iter().any(has_bare_file_name) {
            // 整理失败不影响使用笔记，下次调用会再试
            if let Err(error) = self.name_untitled_notes() {
                eprintln!("[花笺] 自动命名旧的无标题笔记失败: {error}");
            }
        }
        // 注意：不在每次 IPC 都调 ensure_fts_current（全库读 .md 算指纹代价高）；
        // 索引新鲜度由 mutation 路径增量更新 + 搜索前 ensure 保证
        Ok(())
    }

    // 给自动取名之前留下的纯 ID 笔记补上文件名，取法与保存时一致。
    // 先排他写入新文件，再保存索引并按需更新 FTS，最后才删旧文件：任何一步中断，
    // 索引指向的文件都在，下次调用会接着做完。目标文件已存在且内容不同（例如同步
    // 回来的另一设备新版正文）时绝不覆盖，保留双方文件并跳过该条。
    fn name_untitled_notes(&self) -> Result<(), AppError> {
        struct UntitledCandidate {
            index: usize,
            old_path: PathBuf,
            new_file_name: String,
            new_path: PathBuf,
            content: String,
        }

        let metadata = self.load_metadata_locked()?;
        // P2-C：先筛出真正可迁移的候选；若没有候选，直接返回，
        // 避免存在空白裸笔记时每次 ensure_storage 都全库读盘计算 FTS 指纹。
        let mut candidates = Vec::new();
        for (index, note) in metadata.notes.iter().enumerate() {
            if !has_bare_file_name(note) {
                continue;
            }
            let old_path = self.note_path_in_category(&note.file_name, &note.category)?;
            let Ok(content) = fs::read_to_string(&old_path) else {
                continue;
            };
            let new_file_name = file_name_for(&note.id, &note.title, &content);
            if new_file_name == note.file_name {
                continue;
            }
            // P0-B：目标 (category, file_name) 只要已被其他笔记 metadata 占有，
            // 哪怕正文完全相同也拒绝迁移/合并，防止两条元数据指向同一文件。
            if other_note_owns_file(&metadata.notes, &note.id, &note.category, &new_file_name) {
                eprintln!(
                    "[花笺] 跳过自动命名：目标路径已归属其他笔记 {}（{}）",
                    new_file_name, note.id
                );
                continue;
            }
            let new_path = self.note_path_in_category(&new_file_name, &note.category)?;
            if new_path == old_path {
                continue;
            }
            // P2-2：迁移前就排除“目标已存在且内容不同”的持续冲突项，避免这类
            // 永远无法迁移的笔记导致每次读取都全库计算 FTS 指纹。
            if new_path.exists() {
                match fs::read_to_string(&new_path) {
                    Ok(existing) if existing == content => {}
                    Ok(_) => {
                        eprintln!(
                            "[花笺] 跳过自动命名：目标文件已存在且内容不同，保留双方文件 {} 与 {}",
                            old_path.display(),
                            new_path.display()
                        );
                        continue;
                    }
                    Err(error) => {
                        eprintln!(
                            "[花笺] 跳过自动命名：无法读取已存在的目标文件 {}: {error}",
                            new_path.display()
                        );
                        continue;
                    }
                }
            }
            candidates.push(UntitledCandidate {
                index,
                old_path,
                new_file_name,
                new_path,
                content,
            });
        }
        if candidates.is_empty() {
            return Ok(());
        }
        // 迁移修改 metadata 前先记录旧指纹并判断 FTS 是否本就最新：
        // 派生库刚被删除/尚未全量建索引时，绝不能在这里写入全库新指纹，
        // 否则后续搜索会误以为残缺索引已是最新而跳过全量重建。
        let fts_was_current = self.fts_is_current_for_metadata(&metadata);
        let mut metadata = metadata;
        let mut replaced = Vec::new();
        let mut migrated_notes = Vec::new();
        for candidate in candidates {
            match publish_file_atomically_no_overwrite(
                &candidate.new_path,
                candidate.content.as_bytes(),
            ) {
                Ok(PublishOutcome::Published) => {}
                Ok(PublishOutcome::AlreadyExists) => {
                    match fs::read_to_string(&candidate.new_path) {
                        Ok(existing) if existing == candidate.content => {
                            // 上次迁移写完新文件后中断，内容一致，安全续迁
                        }
                        Ok(_) => {
                            eprintln!(
                                "[花笺] 跳过自动命名：目标文件已存在且内容不同，保留双方文件 {} 与 {}",
                                candidate.old_path.display(),
                                candidate.new_path.display()
                            );
                            continue;
                        }
                        Err(error) => {
                            eprintln!(
                                "[花笺] 跳过自动命名：无法读取已存在的目标文件 {}: {error}",
                                candidate.new_path.display()
                            );
                            continue;
                        }
                    }
                }
                Err(error) => {
                    eprintln!(
                        "[花笺] 跳过自动命名：无法创建目标文件 {}: {error}",
                        candidate.new_path.display()
                    );
                    continue;
                }
            }
            let note = &mut metadata.notes[candidate.index];
            note.file_name = candidate.new_file_name;
            migrated_notes.push(Note {
                id: note.id.clone(),
                title: note.title.clone(),
                file_name: note.file_name.clone(),
                category: note.category.clone(),
                created_at: note.created_at,
                updated_at: note.updated_at,
                word_count: note.word_count,
                content: candidate.content,
                tags: note.tags.clone(),
                pinned: note.pinned,
            });
            replaced.push(candidate.old_path);
        }
        if replaced.is_empty() {
            return Ok(());
        }
        self.save_metadata(&metadata)?;
        if fts_was_current {
            let upserts = migrated_notes.iter().collect::<Vec<_>>();
            self.update_fts_after_mutation(&metadata, &upserts, &[]);
        }
        for old_path in replaced {
            if let Err(error) = fs::remove_file(&old_path) {
                eprintln!(
                    "[花笺] 自动命名旧笔记后未能清理旧文件 {}: {error}",
                    old_path.display()
                );
            }
        }
        Ok(())
    }

    pub(super) fn notes_dir(&self) -> PathBuf {
        self.data_dir.join("notes")
    }

    pub(super) fn note_path_in_category(
        &self,
        file_name: &str,
        category: &str,
    ) -> Result<PathBuf, AppError> {
        validate_note_file_name(file_name)?;
        validate_category_name(category)?;
        let notes_dir = self.notes_dir();
        Ok(if category.is_empty() {
            notes_dir.join(file_name)
        } else {
            notes_dir.join(category).join(file_name)
        })
    }

    fn find_metadata(&self, id: &str) -> Result<NoteMetadata, AppError> {
        validate_note_id(id)?;
        let metadata = self.load_metadata_for_read()?;
        find_metadata_in(&metadata, id)
    }

    /// 纯只读解析并校验 metadata.json：绝不写盘、不备份、不重建。
    pub(super) fn load_metadata_readonly(&self) -> Result<MetadataFile, AppError> {
        let path = self.metadata_path();
        let raw = fs::read_to_string(&path)?;
        let metadata: MetadataFile = serde_json::from_str(&raw).map_err(|error| {
            AppError::new(
                "metadataInvalid",
                format!("metadata.json 解析失败: {error}"),
            )
        })?;
        validate_metadata(&metadata)?;
        Ok(metadata)
    }

    /// 未持锁的只读入口使用：先只读；仅在缺失/损坏时才临时持锁修复。
    fn load_metadata_for_read(&self) -> Result<MetadataFile, AppError> {
        match self.load_metadata_readonly() {
            Ok(metadata) => Ok(metadata),
            Err(_) => {
                self.load_config()?;
                let _lock = self.lock_metadata_mutation()?;
                self.load_metadata_locked()
            }
        }
    }

    /// 仅允许在已持 `lock_metadata_mutation()` 时调用：必要时备份损坏文件、重建并写盘。
    pub(super) fn load_metadata_locked(&self) -> Result<MetadataFile, AppError> {
        self.ensure_data_dir()?;
        self.fallback_load_from_json_or_rebuild()
    }

    /// JSON / 文件系统回退加载。metadata.json 不存在或损坏时，Markdown 文件是最后的
    /// 权威来源；损坏 JSON 会保留副本，便于用户事后取证。
    fn fallback_load_from_json_or_rebuild(&self) -> Result<MetadataFile, AppError> {
        let path = self.metadata_path();
        if !path.exists() {
            let rebuilt = self.rebuild_metadata()?;
            self.save_metadata(&rebuilt)?;
            return Ok(rebuilt);
        }
        match serde_json::from_str(&fs::read_to_string(&path)?) {
            Ok(metadata) => {
                if let Err(error) = validate_metadata(&metadata) {
                    eprintln!("[花笺] metadata.json 包含不安全路径，将保留副本并重建: {error}");
                    self.back_up_corrupt_metadata(&path);
                    let rebuilt = self.rebuild_metadata()?;
                    self.save_metadata(&rebuilt)?;
                    Ok(rebuilt)
                } else {
                    Ok(metadata)
                }
            }
            Err(_) => {
                self.back_up_corrupt_metadata(&path);
                let rebuilt = self.rebuild_metadata()?;
                self.save_metadata(&rebuilt)?;
                Ok(rebuilt)
            }
        }
    }

    fn back_up_corrupt_metadata(&self, path: &Path) {
        // 随机后缀：同一秒内两次损坏不会 rename 失败导致取证副本丢失
        let corrupt_name = format!(
            "metadata.corrupt-{}-{}.json",
            Utc::now().format("%Y%m%d%H%M%S"),
            &Uuid::new_v4().to_string()[..8]
        );
        if let Err(error) = fs::rename(path, self.data_dir.join(corrupt_name)) {
            eprintln!(
                "failed to back up corrupt metadata {}: {error}",
                path.display()
            );
            return;
        }
        let Ok(mut backups) = fs::read_dir(&self.data_dir).map(|entries| {
            entries
                .filter_map(|entry| entry.ok())
                .filter(|entry| {
                    entry
                        .file_name()
                        .to_string_lossy()
                        .starts_with("metadata.corrupt-")
                })
                .collect::<Vec<_>>()
        }) else {
            return;
        };
        backups.sort_by_key(|entry| std::cmp::Reverse(entry.file_name()));
        for entry in backups.into_iter().skip(CORRUPT_METADATA_BACKUP_KEEP) {
            if let Err(error) = fs::remove_file(entry.path()) {
                eprintln!(
                    "failed to prune corrupt metadata backup {}: {error}",
                    entry.path().display()
                );
            }
        }
    }

    /// 先提交权威 JSON；SQLite 镜像失败不会把一次已成功落盘的笔记伪装成保存失败。
    /// 后续 FTS 指纹校验会自动重建该镜像。
    fn save_metadata(&self, metadata: &MetadataFile) -> Result<(), AppError> {
        validate_metadata(metadata)?;
        self.ensure_data_dir()?;
        write_json_atomic(&self.metadata_path(), metadata)?;
        if crate::services::db::is_initialized(&self.data_dir) {
            if let Err(error) =
                crate::services::db::db_notes_replace_all(&self.data_dir, &metadata.notes)
            {
                eprintln!("[花笺] SQLite 元数据镜像失败，将在后续自动重建: {error}");
            }
        }
        Ok(())
    }

    fn fts_fingerprint(&self, metadata: &MetadataFile) -> Result<String, AppError> {
        let mut notes = metadata.notes.iter().collect::<Vec<_>>();
        notes.sort_by(|left, right| left.id.cmp(&right.id));
        let mut hasher = blake3::Hasher::new();
        // 指纹算法版本前缀：升级后旧版残留/残缺 FTS 缓存自动失效并完整重建一次。
        hasher.update(b"fts-v2\0");
        for note in notes {
            let updated_at = note.updated_at.to_rfc3339();
            for value in [
                note.id.as_str(),
                note.title.as_str(),
                note.file_name.as_str(),
                note.category.as_str(),
                updated_at.as_str(),
            ] {
                hasher.update(value.as_bytes());
                hasher.update(&[0]);
            }

            // Markdown 文件是正文权威来源。外部编辑不会更新 metadata.json，
            // 因此指纹必须包含正文内容，否则 SQLite FTS 会永久保留旧索引。
            let path = self.note_path_in_category(&note.file_name, &note.category)?;
            match fs::read(path) {
                Ok(content) => {
                    hasher.update(blake3::hash(&content).to_hex().as_bytes());
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    hasher.update(b"<missing>");
                }
                Err(error) => return Err(error.into()),
            }
            hasher.update(&[0]);
        }
        Ok(hasher.finalize().to_hex().to_string())
    }

    fn notes_for_metadata(&self, metadata: &MetadataFile) -> Result<Vec<Note>, AppError> {
        metadata
            .notes
            .iter()
            .filter_map(|note| {
                let path = self
                    .note_path_in_category(&note.file_name, &note.category)
                    .ok()?;
                path.is_file().then_some((note, path))
            })
            .map(|(metadata, path)| {
                let content = fs::read_to_string(path)?;
                Ok(Note {
                    id: metadata.id.clone(),
                    title: metadata.title.clone(),
                    file_name: metadata.file_name.clone(),
                    category: metadata.category.clone(),
                    created_at: metadata.created_at,
                    updated_at: metadata.updated_at,
                    word_count: metadata.word_count,
                    content,
                    tags: metadata.tags.clone(),
                    pinned: metadata.pinned,
                })
            })
            .collect()
    }

    pub(super) fn rebuild_derived_indexes(&self, metadata: &MetadataFile) -> Result<(), AppError> {
        let notes = self.notes_for_metadata(metadata)?;
        // 保留 JSON 索引文件以兼容已有备份；回退搜索不会再信任它作为权威来源。
        crate::services::library::rebuild_search_index(&self.data_dir, &notes)?;
        if crate::services::db::is_initialized(&self.data_dir) {
            let fingerprint = self.fts_fingerprint(metadata)?;
            crate::services::db::db_rebuild_from_notes(&self.data_dir, &notes, &fingerprint)?;
        }
        Ok(())
    }

    fn fts_is_current_for_metadata(&self, metadata: &MetadataFile) -> bool {
        if !crate::services::db::is_initialized(&self.data_dir) {
            return false;
        }
        let Ok(fingerprint) = self.fts_fingerprint(metadata) else {
            return false;
        };
        matches!(
            crate::services::db::db_fts_is_current(&self.data_dir, &fingerprint),
            Ok(true)
        )
    }

    fn ensure_fts_current(&self, metadata: &mut MetadataFile) -> Result<(), AppError> {
        if let Err(error) = crate::services::db::init_db(&self.data_dir) {
            eprintln!("[花笺] SQLite 初始化失败，改用本地回退搜索: {error}");
            return Ok(());
        }
        let fingerprint = self.fts_fingerprint(metadata)?;
        let needs_rebuild =
            match crate::services::db::db_fts_is_current(&self.data_dir, &fingerprint) {
                Ok(true) => false,
                Ok(false) => true,
                Err(error) => {
                    eprintln!("[花笺] FTS 状态读取失败，尝试重建: {error}");
                    true
                }
            };
        if !needs_rebuild {
            return Ok(());
        }
        // 需要重建时在元数据写锁内重读一致快照，避免与备份恢复 stash 窗口竞态。
        self.load_config()?;
        let _lock = self.lock_metadata_mutation()?;
        let fresh = self.load_metadata_locked()?;
        self.rebuild_derived_indexes(&fresh)?;
        *metadata = fresh;
        Ok(())
    }

    fn update_fts_after_mutation(
        &self,
        metadata: &MetadataFile,
        upserts: &[&Note],
        deletes: &[&str],
    ) {
        if !crate::services::db::is_initialized(&self.data_dir) {
            return;
        }
        let fingerprint = match self.fts_fingerprint(metadata) {
            Ok(fingerprint) => fingerprint,
            Err(error) => {
                eprintln!("[花笺] 无法计算 FTS 指纹，将在下次访问时重建: {error}");
                return;
            }
        };
        let result = (|| -> Result<(), AppError> {
            for id in deletes {
                crate::services::db::db_fts_delete(&self.data_dir, id)?;
            }
            for note in upserts {
                crate::services::db::db_fts_upsert(
                    &self.data_dir,
                    &note.id,
                    &note.title,
                    &note.content,
                )?;
            }
            crate::services::db::db_set_fts_fingerprint(&self.data_dir, &fingerprint)
        })();
        if let Err(error) = result {
            eprintln!("[花笺] FTS 增量更新失败，将在下次访问时自动重建: {error}");
        }
    }
}

fn safe_file_stem(title: &str) -> String {
    let mut stem = String::new();
    let mut last_was_separator = false;

    for ch in title.trim().chars() {
        let should_separate = ch.is_whitespace()
            || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
            || ch.is_control();

        if should_separate {
            if !stem.is_empty() && !last_was_separator {
                stem.push('_');
                last_was_separator = true;
            }
            continue;
        }

        stem.push(ch);
        last_was_separator = false;
        if stem.chars().count() >= 48 {
            break;
        }
    }

    stem.trim_matches('_').to_string()
}

/// 文件名固定以 ID 开头：同名笔记不会互相覆盖，按 ID 找笔记的引用也不会断。
/// 没填标题的笔记用正文第一行代替标题，在文件管理器里也认得出是哪篇。
pub(super) fn file_name_for(id: &str, title: &str, content: &str) -> String {
    let safe_title = if title.trim().is_empty() {
        safe_file_stem(&title_from_content(content))
    } else {
        safe_file_stem(title)
    };
    if safe_title.is_empty() {
        format!("{id}.md")
    } else {
        format!("{id}_{safe_title}.md")
    }
}

/// 自动取名之前留下的笔记：没有标题，文件名只有 ID。
fn has_bare_file_name(note: &NoteMetadata) -> bool {
    note.title.trim().is_empty() && note.file_name == format!("{}.md", note.id)
}

/// 标题为空的笔记用正文第一行当文件名，这里把那一行还原成纯文字。
/// 只剩标记、找不出任何文字时（空正文、分隔线、front matter）返回空串。
pub(super) fn title_from_content(content: &str) -> String {
    let Some(line) = content
        .lines()
        .map(|line| line.trim().trim_start_matches('\u{feff}').trim())
        .find(|line| !line.is_empty())
    else {
        return String::new();
    };

    let text = strip_inline_marks(&strip_block_prefixes(line));
    let text = text.trim();
    // 剥完只剩标点，说明这一行是分隔线之类的纯标记，没有可用的文字
    if is_punctuation_only(text) {
        String::new()
    } else {
        text.to_string()
    }
}

fn is_punctuation_only(text: &str) -> bool {
    text.chars()
        .filter(|ch| !ch.is_whitespace())
        .all(is_punctuation_char)
}

fn is_punctuation_char(ch: char) -> bool {
    ch.is_ascii_punctuation()
        || matches!(
            ch,
            '\u{2010}'..='\u{2027}'
                | '\u{2030}'..='\u{205E}'
                | '\u{3001}'..='\u{3003}'
                | '\u{3008}'..='\u{3011}'
                | '\u{3014}'..='\u{301F}'
                | '\u{FF01}'..='\u{FF0F}'
                | '\u{FF1A}'..='\u{FF20}'
                | '\u{FF3B}'..='\u{FF40}'
                | '\u{FF5B}'..='\u{FF65}'
                | '\u{FE10}'..='\u{FE19}'
                | '\u{FE30}'..='\u{FE4F}'
                | '\u{FE50}'..='\u{FE6B}'
        )
}

/// 去掉行首的标题、引用、列表、任务勾选框前缀，层层嵌套也逐层去掉。
fn strip_block_prefixes(line: &str) -> String {
    let mut text = line;
    loop {
        let is_heading = text.starts_with('#');
        let Some(stripped) = strip_heading(text)
            .or_else(|| strip_task_checkbox(text))
            .or_else(|| strip_list_marker(text))
            .or_else(|| text.strip_prefix('>').map(str::trim_start))
        else {
            break;
        };
        text = stripped;
        if is_heading {
            // 闭合井号要跟在空白后面才算，`# C#` 不受影响
            if let Some((head, tail)) = text.rsplit_once(' ') {
                if !tail.is_empty() && tail.chars().all(|ch| ch == '#') {
                    text = head;
                }
            }
        }
    }
    text.to_string()
}

fn strip_heading(text: &str) -> Option<&str> {
    let hashes = text.chars().take_while(|ch| *ch == '#').count();
    if !(1..=6).contains(&hashes) || !text[hashes..].starts_with(char::is_whitespace) {
        return None;
    }
    Some(text[hashes..].trim_start())
}

fn strip_task_checkbox(text: &str) -> Option<&str> {
    let bytes = text.as_bytes();
    let is_checkbox = bytes.len() >= 3
        && bytes[0] == b'['
        && matches!(bytes[1], b' ' | b'x' | b'X')
        && bytes[2] == b']'
        && (bytes.len() == 3 || text[3..].starts_with(char::is_whitespace));
    is_checkbox.then(|| text[3..].trim_start())
}

fn strip_list_marker(text: &str) -> Option<&str> {
    let marker_len = match text.chars().next() {
        Some('-' | '*' | '+') => 1,
        Some(_) => {
            let digits = text.chars().take_while(char::is_ascii_digit).count();
            if !(1..=9).contains(&digits) || !text[digits..].starts_with(['.', ')']) {
                return None;
            }
            digits + 1
        }
        None => return None,
    };
    let rest = &text[marker_len..];
    rest.starts_with(char::is_whitespace)
        .then(|| rest.trim_start())
}

/// 去掉加粗、斜体、删除线、代码、HTML 标签这些行内标记，链接和图片只留文字。
/// 下划线保留：`CORPORATION_CREDIT_CODE` 这样的标识符不能被拆开。
fn strip_inline_marks(text: &str) -> String {
    let mut output = String::with_capacity(text.len());
    let mut rest = text;
    while !rest.is_empty() {
        if let Some(after) = rest.strip_prefix('<') {
            if let Some(end) = after.find('>') {
                rest = &after[end + 1..];
                continue;
            }
        }
        let Some((link_text, after_link)) = strip_link(rest) else {
            let consumed = match rest.chars().next() {
                Some('*' | '`') => 1,
                Some('~') if rest.starts_with("~~") => 2,
                Some('~') => {
                    output.push('~');
                    1
                }
                Some(ch) => {
                    output.push(ch);
                    ch.len_utf8()
                }
                None => break,
            };
            rest = &rest[consumed..];
            continue;
        };
        output.push_str(link_text);
        rest = after_link;
    }
    output
}

/// `[文字](链接)` 和 `![说明](图片)`：配对完整才算，返回方括号里的文字和剩余部分。
fn strip_link(rest: &str) -> Option<(&str, &str)> {
    let open_len = if rest.starts_with("![") {
        2
    } else if rest.starts_with('[') {
        1
    } else {
        return None;
    };
    let mut depth = 1;
    let mut close_at = None;
    for (offset, ch) in rest[open_len..].char_indices() {
        match ch {
            '[' => depth += 1,
            ']' => {
                depth -= 1;
                if depth == 0 {
                    close_at = Some(open_len + offset);
                    break;
                }
            }
            _ => {}
        }
    }
    let close_at = close_at?;
    let url = rest[close_at + 1..].strip_prefix('(')?;
    let url_len = url.find(')')?;
    Some((&rest[open_len..close_at], &url[url_len + 1..]))
}

fn image_payload_matches_extension(data: &[u8], extension: &str) -> bool {
    match extension {
        "png" => data.starts_with(b"\x89PNG\r\n\x1a\n"),
        "jpg" | "jpeg" => data.starts_with(&[0xFF, 0xD8, 0xFF]),
        "gif" => data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a"),
        "webp" => data.len() >= 12 && &data[..4] == b"RIFF" && &data[8..12] == b"WEBP",
        "bmp" => data.starts_with(b"BM"),
        // SVG 是文本格式。它会作为 img 资源加载，仍限制为 SVG 根节点而非任意文本；
        // 同时拒绝内嵌 script（防止 render_html 开启时被当作 HTML 内联渲染的 XSS 面）
        "svg" => std::str::from_utf8(data)
            .ok()
            .map(|text| {
                let trimmed = text.trim_start_matches(['\u{feff}', ' ', '\t', '\r', '\n']);
                let has_script = text.to_ascii_lowercase().contains("<script");
                (trimmed.starts_with("<svg")
                    || (trimmed.starts_with("<?xml") && trimmed.contains("<svg")))
                    && !has_script
            })
            .unwrap_or(false),
        _ => false,
    }
}

pub(super) fn count_words(content: &str) -> usize {
    content.chars().filter(|ch| !ch.is_whitespace()).count()
}

pub(super) fn preview(content: &str) -> String {
    content
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(80)
        .collect()
}

fn is_markdown_path(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.eq_ignore_ascii_case("md"))
        .unwrap_or(false)
}

fn imported_markdown_title(path: &Path, content: &str) -> String {
    let first_line = content.lines().next().unwrap_or_default();
    let first_line = first_line.trim_start_matches('\u{feff}').trim_start();

    if let Some(title) = first_line
        .strip_prefix("# ")
        .map(str::trim)
        .filter(|title| !title.is_empty())
    {
        return title.to_string();
    }

    path.file_stem()
        .and_then(|file_stem| file_stem.to_str())
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .unwrap_or("导入笔记")
        .to_string()
}

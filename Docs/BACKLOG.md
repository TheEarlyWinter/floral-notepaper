# 花笺后续迭代 Backlog（v1.4.1 封版沉淀）

以下条目来源于 `v1.4.1` 发版前第四轮独立代码终审（基线 `a82117e`）中识别出的深层架构与极端边界场景。均属历史既有机制或极低频并发边界，留待 `v1.4.2+` / `v1.5.0` 按优先级迭代处理。

---

## 高优先级（建议下版优先）

1. **NotePad 初始化与跨窗口同步统一守卫**
   - 位置：`src/components/NotePad.tsx:346-384, 442-483, 1175-1179`、`src/features/notes/useExternalSync.ts:37-70`
   - 现象：
     - `bootstrap()` 在 `await Promise.all([getConfig(), refreshNotes()])` 之后才捕获 `epoch/revision/openSeq`，窗口启动极早期等待配置期间输入的新草稿可能被初始化 `getNote` 覆盖。
     - `notes-external-changed` 尚未与 `notes-changed` 共用刷新序号和版本复核，极端并发下可能出现 V4→V3 乱序回滚。
     - 点击「复制」后状态切为 `copied`，期间主窗口修改正文不会触发干净便签刷新（需将复制提示与草稿持久化状态解耦）。
   - 建议：在 `bootstrap()` 首次 `await` 前捕获会话快照；合并两套事件刷新序号；解耦复制提示状态。

2. **跨窗口正文保存乐观锁（`expectedUpdatedAt`）**
   - 位置：`src-tauri/src/services/notes/types.rs:168-177`、`src-tauri/src/services/notes/store.rs:399-449`、`src/components/NotePad.tsx:625-655`
   - 现象：主窗口与便签同时打开同一笔记时，若便签在收到更新事件与 `getNote` 返回的间隙开始编辑并提交，后端当前采用 last-write-wins（虽自动保存旧内容进版本历史，但会覆盖主窗口新正文）。
   - 建议：在 `SaveNoteRequest` 增加可选 `expectedUpdatedAt` 字段，在后端元数据锁内校验版本并在冲突时向前端提供明确冲突处理交互。

3. **Windows 分类大小写别名统一处理**
   - 位置：`src-tauri/src/services/notes/store.rs:1142-1216`、`src-tauri/src/cli.rs:934-954`
   - 现象：通过 CLI 创建 `--category work` 同时 UI 创建 `Work` 时，Windows 复用同一物理目录；删除 `Work` 时精确字符串匹配会跳过 `work` 笔记并将整目录移入回收站。
   - 建议：分类创建、重命名、预检与删除统一采用 `canonical_note_path_key` 语义，并在 `trash::delete` 前校验目录中无未搬迁 `.md` 文件。

4. **手动数据目录迁移与 WebDAV 同步互斥**
   - 位置：`src-tauri/src/lib.rs:930-943, 1130-1136`、`src-tauri/src/services/notes/config.rs:30-40, 449-455`、`src-tauri/src/services/sync/webdav.rs:27, 1007-1023`
   - 现象：手动数据目录迁移未持有 `.sync-run.lock` 且未清理旧目录 `.sync-webdav-manifest.json`，若与在途 WebDAV 同步精确撞车，旧目录可能被判为空库并触发 `DeleteRemote`。
   - 建议：数据目录迁移按 `sync-run → metadata` 顺序加锁，迁出时清理/失效旧目录同步基线，并在同步执行破坏性远端操作前校验当前生效数据目录。

---

## 中优先级（代码健壮性与一致性）

5. **主窗口设置保存迟到响应防回滚**
   - 位置：`src/features/mainWindow/useSettingsManagement.ts:249-258`
   - 现象：主窗口 `saveConfig` 在途期间若便签广播新 `surfaceFontSize`，旧保存响应返回会覆盖镜像 ref，导致下次提交回滚。
   - 建议：给设置保存响应增加代次序号，合并返回结果时保留请求发出后收到的外部字段更新。

6. **配置迁移锁覆盖与重读**
   - 位置：`src-tauri/src/services/notes/config.rs:256-293, 449-498`
   - 现象：手动迁移仅锁源目录；释放 `CONFIG_LOCK` 执行迁移后重取锁未重读最新 `config.json`；`ensure_storage_locked` 线程深度重入分支可能跳过目标目录锁。
   - 建议：迁移入口统一按目录排序锁定源/目标双目录，重取配置锁后重读最新配置再合并目标字段。

7. **提醒文件跨进程文件锁**
   - 位置：`src-tauri/src/services/reminders.rs:58-98`、`src-tauri/src/cli.rs:311-318, 1099-1121`
   - 现象：CLI 与 GUI 进程对 `reminders.json` 的互斥仅靠进程内 `Mutex`，缺少跨进程文件锁。
   - 建议：给 `reminders.json` 增加文件锁（或复用统一锁序）。

8. **特殊 Unicode 大小写改名保护**
   - 位置：`src-tauri/src/services/notes/store.rs:231-234, 451-497`
   - 现象：如开尔文符号 `K`（U+212A）小写为 `k` 但在 NTFS 上并非同一文件，第二次改名未禁止覆盖。
   - 建议：改名备份原文件后统一走禁止覆盖发布，失败恢复原文件。

9. **WYSIWYG 跨格式转义美元与双美元编辑回写一致性**
   - 位置：`src/features/wysiwyg/markdown/serialize.ts:362-538`、`src/features/wysiwyg/useWysiwygEditor.ts:1045-1058`
   - 现象：对 `\$x\$` 里的 `x` 单独加粗会输出 `$**x**$` 并在重新解析时变为公式；输入规则拒绝 `$$a\$$` 后，宿主 `onUpdate → serializeWithPrev → parseMarkdown` 仍可能拆出 `mathInline`。
   - 建议：在完整行内节点序列层面统一判定字面 `$` 边界并补充全链路回归测试。

---

## 低优先级（非阻断边角）

10. **围栏代码块 EOF 虚拟行容器上下文**
    - 位置：`src/features/mainWindow/contentNormalization.ts:73-98, 172-185`
    - 现象：`~~~\n> ~~~\n` 与 `- ~~~\n    ~~~\n` 两种极端嵌套 EOF 判定存在上下文偏差。
11. **非 Windows 无硬链接降级与原路径保存原子替换**
    - 位置：`src-tauri/src/services/notes/store.rs:169-192, 517-519`
    - 现象：非 Windows 无硬链接文件系统仍直接写入最终文件；原路径正文更新使用 `fs::write` 而非临时文件替换。

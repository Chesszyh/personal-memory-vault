# 本地更新与工作台

## 一键增量更新

在仓库根目录运行，显式指定自己的 vault 和账号范围：

```bash
bash scripts/update-chatgpt.sh /path/to/unpacked-export --date 2026-10-07 \
  --vault-root "$HOME/personal-memory-vault-data" --identity-scope my-chatgpt-account
bash scripts/update-chatgpt.sh /path/to/export.zip --date 2026-10-07 \
  --vault-root "$HOME/personal-memory-vault-data" --identity-scope my-chatgpt-account
```

不传目录时，选择 `--export-root` 下最新的日期目录，且目录必须包含 `conversations.json` 或 `conversations-*.json`。也可显式传 ZIP，支持根目录或单层包装目录中的官方导出；文件名为日期时可省略 `--date`。ZIP 解压结果保存在 vault 的 `evidence/zip/`，重复导入时重新计算 ZIP 的 SHA-256 内容摘要，并与带格式版本的来源标记及文件元数据核对后复用已有目录。内容变化或旧标记缺少摘要时，使用新的 `--source-id` 创建快照；已有解压目录不覆盖。默认路径与账号范围以 `src/personal_vault/update_export.py` 的 `main` 参数为准；默认账号范围为 `new-chatgpt-account`。旧账号使用 `--identity-scope legacy-chatgpt-account`，已有批次重跑时用 `--source-id` 保持其原名称。

增量导入后，vault 内解压的 ZIP 附件通过硬链接与附件库共享同一份内容。各快照保留原来的附件路径和引用。跨文件系统时保留独立副本。应将 vault 内的解压快照视为只读来源。

脚本显示来源清单、导出结构检查、增量导入、归档验收等阶段进度，并更新记忆候选。完成后报告新增、更新、未变和本次未出现的会话数量，具体会话清单写入 `*-changes.json`。本次未出现不等于删除。重跑相同导出返回 `no_op`，不重复创建快照或候选，不改变已有审核决定。相同日期有另一份导出时，放在独立目录，并用 `--date` 和 `--source-id` 指定独立快照名称。

默认只使用本地 Python 和 SQLite。配置模型后可用 `--synthesize` 启用验收后的增量记忆综合。大导出需要数分钟校验。归档失败可修正后重跑，综合失败可用相同命令继续处理。结束后刷新浏览器即可查看。 [自动记忆](automatic-memory.md)

报告保存在 vault 的 `derived/reports/updates/`，私人数据不写入实现仓库。

## 启动工作台

本机开发可在两个终端按需启动，不安装常驻服务。`--port 0` 自动选择空闲端口，避免占用已有 SSH 转发端口；实际地址由启动输出给出：

```bash
personal-vault read serve /path/to/vault --port 0
personal-vault memory serve /path/to/vault --port 0
```

通过 `127.0.0.1` 或 `localhost` 打开阅读器时，可以在会话附件或「文件库」选择「删除附件内容」。同一文件在 vault 内的所有附件副本会被移除，原始消息、附件引用和快照保留。以后导入相同内容时，已有删除记录会阻止原件重新进入附件库。另存的 ZIP、独立备份和 vault 外的来源仍按自己的保留策略管理。远程访问时可用 SSH 将阅读器端口转发到本机同一端口。

Linux 常驻服务见 [常驻部署](self-hosting.md)。以下脚本用于 Linux 会话中的临时后台服务：

```bash
PERSONAL_VAULT_ROOT="$HOME/personal-memory-vault-data" bash scripts/workbench.sh
```

此脚本需要 Linux 和 systemd 用户会话，并使用系统 `/usr/bin/python3`。它复用同名的已有服务；已有服务的 vault 路径由该服务配置决定，环境变量仅用于首次创建临时服务。

脚本首次创建临时服务时使用以下地址；复用已有服务时，以已有单元的端口配置为准：

- 阅读工作台：`http://127.0.0.1:8767/`。
- 记忆审核工作台：`http://127.0.0.1:8766/`。

浏览器使用上述本机地址访问；请求边界见 [本地 HTTP 服务](local-http-security.md)。

关闭浏览器不会停止服务；重启机器后重新运行脚本。运行状态可用 `systemctl --user status personal-vault-reader personal-vault-review` 查看。修改 Python 后端后，用 `systemctl --user restart personal-vault-reader personal-vault-review` 重载。

不使用 systemd 时，在两个终端分别运行：

```bash
personal-vault read serve "$HOME/personal-memory-vault-data" --port 8767
personal-vault memory serve "$HOME/personal-memory-vault-data" --port 8766
```

Linux 开机自启服务和 SSH 访问配置见 [常驻部署](self-hosting.md)。

## 阅读能力

默认“全部会话”跨账号、跨导出浏览，每个会话采用最后一次观察到的版本；未在新导出出现的旧会话仍保留。下拉菜单可选择账号合并视图或单份历史导出。支持月份、起止日期及 ChatGPT Projects 筛选，搜索覆盖标题和消息正文；具体日期语义与项目命名见 [会话浏览](reader-browsing.md)。

正文支持富组件、图表、网格与归档图片，格式和缺失文件的处理见 [阅读器渲染](reader-rendering.md)。支持标题、段落、强调、列表、引用、表格、代码块、链接与代码复制，提供用户消息气泡、深浅主题和手机布局。会话还保留替代分支、附件下载、来源定位、导出批次与统计洞察。群聊和洞察按单份导出查看。

工作台顶栏的「自动记忆」可以查看来源、修改和停用记忆。旧版候选、人工画像与迁移仍可按需使用。 [工作台](memory-review.md)

图片附件在正文中预览，支持已解析的 PNG、JPEG、GIF、WebP 和 AVIF；原件仍可下载。公式通过随包分发的 KaTeX 渲染为 MathML，支持 `$…$`、`$$…$$`、`\(…\)` 和 `\[…\]`；无效公式保留原文，代码块不作公式处理。

滚动位置自动保存，再次打开同一会话恢复；明确的消息引用优先于旧阅读位置。每条消息可“收藏”到自定专题，侧栏“收藏与专题”支持筛选和移除。“纠正”支持标记过时、引用材料、以后不使用、更正、恢复，以及适用日期、说明和替代消息 ID。这些操作只写独立标注库，不修改 ChatGPT 原始归档。

已有 Pi 会话的消息短链接仍可打开原文。阅读器不调用 ChatGPT 继续对话；原始 HTML 以文字呈现。

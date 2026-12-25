# Personal Memory Vault

这是一个厂商无关的个人对话证据与记忆工具集。支持 ChatGPT、Claude 和 DeepSeek 导出归档、跨来源阅读与搜索、自动综合记忆、CUH 活动日报、HTML/PDF、来源纠错与迁移。

项目采用 [MIT 许可证](LICENSE)。功能范围见 [开发范围](TODO.md)，检索与 Pi 回答对照见 [评测说明](docs/recall-evaluation.md)。

## 当前状态

| 能力 | 状态 | 边界 |
|---|---|---|
| Evidence Manifest（来源文件清单）创建与校验 | 已实现并有合成测试 | 清单证明指定目录在扫描时的文件集合、类型、大小和哈希；它不是签名或可信时间戳 |
| ChatGPT 官方导出 doctor/import | 已实现并有合成测试 | 支持 JSON 会话图、跨快照版本、Source Absence、group chat、附件 CAS 与 SQLite FTS5（全文检索）；代码存在不等于某份私人语料已经通过完整验收 |
| IndexedDB recovery/export | 暂缓 | 主机端编排和五文件只读扩展已有合成测试；真实备份因旧扩展 origin 与恢复扩展 ID 不一致而暂不进入主线 |
| 本地 Reading Archive | 已实现本地服务 | 支持普通会话的当前/替代分支与全文搜索，也可切换阅读和搜索 ChatGPT group chat；含网站与页面文档、文件库、分享记录、账号设置、附件及来源诊断；默认只监听 `127.0.0.1`，可显式开启局域网访问 |
| 静态 HTML、PDF | 已实现初版 | 可导出单个普通会话或整份快照的普通会话 HTML；HTML 复制已解析附件并保留替代分支；单会话 PDF 需要可选 Playwright 依赖和兼容 Chromium；尚无 group chat/年度/专题阅读合集 |
| 确定性分析 | 已实现初版 | 输出 JSON/Markdown；不使用 LLM、不回写画像，不把源缺席解释为删除 |
| 自动记忆 | 已实现第一版 | 增量综合历史消息、合并跨会话证据、按日期检索；直接使用，出现错误时可纠正、停用或恢复 |
| 个人画像与记忆审核 | 已实现交互式审核工作台 | 聊天和活动候选保留来源类型；支持编辑、审核、有效期、作用域、替代、冲突与撤销；画像只纳入查询日期适用的确认条目 |
| Pi 历史检索 | 按需检索与上下文读取 | 无需先审核；按会话取最后一次观察到的当前分支，返回角色、时间与来源；支持终端和 RPC |
| ChatGPT 迁移包 | 已实现初版 | 包含查询日期与作用域适用的确认记忆、来源引用、档案覆盖索引和回忆测试；待复审资料单列 |
| CUH 活动日报 | 已实现并有合成测试 | 只读导出与导入、版本化证据、全文检索和候选审核；区分模型总结、观察和外部未验证引用 |
| 多来源对话 | Claude 和 DeepSeek 已验证真实导出 | 支持独立解码、导入和混合浏览，范围见 [多来源对话导入](docs/provider-exports.md) |

重要：`archive_extension/` 是源码与测试夹具，包含会创建、删除合成数据库的 smoke harness，**绝不能直接加载到真实恢复 profile**。`extension_recovery.py` 和 `extension-recovery` CLI 只允许构建经过绑定的五文件 bundle。真实备份目前因 Chromium 扩展 origin 不一致而暂缓，保留证据但不继续进入主线。

在完整 Git checkout 中，领域词汇见 [`CONTEXT.md`](CONTEXT.md)，架构决定见 [`docs/adr/`](docs/adr/)，当前 SQLite 实现边界见 [`docs/schema-v1.md`](docs/schema-v1.md)。这些仓库文档不在 Python wheel/sdist 内。

## 数据与代码边界

私人数据保存在代码仓库之外，例如：

```text
~/personal-memory-vault-data/
```

这是示例路径。`personal-vault import ...` 的 `output` 是必填参数。Evidence root 与输出目录应保持分离；不要把输出目录设为 Evidence root 或其子目录。

Python 包包含 CLI（命令行接口）、数据库 schema、阅读器和审核界面的离线资源，以及随包第三方组件的许可证。完整文档、Pi 集成、辅助脚本和浏览器恢复扩展从 Git 仓库获取；打包范围由 `pyproject.toml` 和 `MANIFEST.in` 定义。

## 安装与快速开始

需要 Python 3.11 或更新版本，以及支持 FTS5 trigram（SQLite 全文检索）的 SQLite。先克隆仓库并创建虚拟环境：

```bash
git clone https://github.com/Chesszyh/personal-memory-vault-tools-release.git personal-memory-vault-tools
cd personal-memory-vault-tools
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -e .
personal-vault --help
```

导入已解压的 ChatGPT 官方导出，并启动阅读器：

```bash
bash scripts/update-chatgpt.sh /path/to/unpacked-export \
  --date 2026-10-07 \
  --vault-root "$HOME/personal-memory-vault-data" \
  --identity-scope my-chatgpt-account
personal-vault read serve "$HOME/personal-memory-vault-data"
```

打开 `http://127.0.0.1:8765/`。同一账号后续导出继续使用相同的 `--identity-scope`，不同账号使用不同值。

ZIP 导入、工作台后台运行和目录选择见 [本地更新与工作台](docs/local-workbench.md)。命令不依赖 RTK；测试与打包见 [贡献指南](CONTRIBUTING.md)。

## IndexedDB 双重重放恢复

恢复流程只接受经过 v2 Evidence Manifest 验证的 Recovery Working Copy，并要求显式列出不可触碰的 master 与日常 Chrome profile。它为两个 replay 分别创建全新 profile、只读五文件扩展 bundle 和专属输出目录：

```bash
personal-vault extension-recovery prepare \
  WORKING_COPY WORKING_COPY_MANIFEST NEW_REPLAY_ROOT \
  archive_extension/manifest.json \
  --chrome-binary /path/to/chrome-for-testing \
  --master-root IMMUTABLE_MASTER \
  --active-profile-root DAILY_CHROME_PROFILE
```

每个 replay 的阶段顺序固定为：

```text
launch -> confirm-preflight -> install -> launch -> validate
```

`launch` 只断开该临时 Chrome 的网络并等待窗口完全退出，不影响整机联网。第一次窗口只做“目标数据库不存在”预检。第二次窗口需要填写稳定 Snapshot ID，选择该 replay 的专属输出目录并导出。主机在 Chrome 成功退出且 profile 不再活动后记录此次启动。预检确认和安装会检查第一阶段的记录，验证和重放比较会检查导出阶段的记录。

旧版工作区若仍在等待预检，可以从第一次 `launch` 继续。已确认预检但缺少启动记录的旧版工作区，需用原 Recovery Working Copy 重新 `prepare` 到新目录。

两个 replay 均验证后执行：

```bash
personal-vault extension-recovery compare REPLAY_1 REPLAY_2
```

只有来源、浏览器、bundle、逐 store/row/binary 哈希和两次独立 challenge 全部闭合时，比较结果才会声明 `extraction_complete`。具体页面操作与安全边界见 [`archive_extension/README.md`](archive_extension/README.md)。

## Evidence Manifest

创建清单时，输出文件必须位于被扫描目录之外。`--captured-at` 接受 `YYYY-MM-DD`，也接受带时区的 ISO 8601 时间：

```bash
personal-vault manifest create SOURCE_ROOT MANIFEST_JSON \
  --source-id chatgpt-official-2026-07-15 \
  --source-kind chatgpt_official_export \
  --captured-at 2026-07-15

personal-vault manifest verify SOURCE_ROOT MANIFEST_JSON
```

`manifest verify` 只核对该清单描述的证据树，不解析聊天语义。

## ChatGPT 官方导出

先只读检查一个已经有 v2 Evidence Manifest 的快照：

```bash
personal-vault doctor chatgpt-official SOURCE_ROOT MANIFEST_JSON
```

再导入到单独的 vault。属于同一账号连续快照的 `--identity-scope` 必须保持相同，并建议按时间从旧到新导入：

```bash
personal-vault import chatgpt-official \
  SOURCE_ROOT \
  MANIFEST_JSON \
  VAULT_ROOT \
  --identity-scope legacy-chatgpt-account
```

导入器会在 `VAULT_ROOT` 下创建或复用：

```text
canonical/archive.sqlite
decoded/chatgpt-official/...
assets/sha256/...
```

日后处理一个新解压快照时，推荐使用高层增量命令，一次完成 Evidence Manifest、doctor、幂等导入、全库独立验收和元数据报告：

```bash
personal-vault update chatgpt-official \
  SOURCE_ROOT VAULT_ROOT \
  --identity-scope legacy-chatgpt-account \
  --source-id chatgpt-official-2026-08-11 \
  --captured-at 2026-08-11
```

默认 manifest 写到 `VAULT_ROOT/manifests/sources/SOURCE_ID/manifest.json`，更新报告写到 `VAULT_ROOT/derived/reports/updates/SOURCE_ID.json`。同一来源树再次运行会验证并复用 manifest；目录内容发生漂移时会在导入前拒绝。

重复导入相同快照会走 no-op 检查，但 CLI 返回 `no_op` 不能替代独立验收。完整验收还应覆盖 SQLite integrity/foreign keys、投影一致性、真实 FTS5 索引、NDJSON 哈希、CAS 文件集合及导入前后逻辑指纹。命令的普通 JSON 输出是计数和路径等元数据；验收脚本也不应打印消息正文或 `user.json` 内容。

DeepSeek、Claude 导入和独立解码见 [多来源对话导入](docs/provider-exports.md)。

## 本地归档阅读器

读取 vault 中已经存在的 canonical archive：

```bash
personal-vault read serve /path/to/personal-memory-vault
```

默认地址是 `http://127.0.0.1:8765/`。使用 `--port 0` 可让系统分配空闲端口。归档数据库以 SQLite `mode=ro` 和 `query_only` 打开，附件在返回前按 CAS SHA-256 校验；纠错、收藏与阅读位置的 POST 请求写入独立标注库。停止服务使用 `Ctrl-C`。临时工作台脚本与常驻单元使用不同端口，分别见 [工作台](docs/local-workbench.md)和[常驻部署](docs/self-hosting.md)。

账号合并、月份、日期范围及 ChatGPT Projects 筛选见 [会话浏览](docs/reader-browsing.md)，富组件和附件展示见 [阅读器渲染](docs/reader-rendering.md)。网站源码、页面历史、文件库、分享及账号详情见 [其他档案](docs/reader-collections.md)。

侧栏的“阅读 / 群聊与Dot / 洞察”用于切换普通会话、ChatGPT `group_chats.json` 的规范化线性消息记录和确定性统计。群聊附件继续显示 `resolved / unresolved / ambiguous / external`，不会把缺失二进制伪装成已恢复。

## 文字聊天包

在阅读器右上角选择「导出全部文字聊天包」，选择格式和来源后下载 ZIP。也可使用命令行：

```bash
personal-vault export text-chats VAULT_ROOT /path/to/chat-history.zip
```

每条会话对应一个 Markdown 文件，`index.json` 记录归档来源、标题和快照。同一归档来源下的重复会话保留最新版本，较早快照独有的会话也会收录。文字包包含当前分支、其他分支和群聊的消息正文，附件文件留在原归档中。可用 `--provider chatgpt` 等筛选来源，重复该参数可选择多个平台。

如果准备用 Gemini 的「导入聊天记录」迁移 ChatGPT，可以生成保留原始会话结构的 ZIP：

```bash
personal-vault export text-chats VAULT_ROOT /path/to/chatgpt-history.zip --format chatgpt
```

这个格式包含各 ChatGPT 账号的 `conversations.json`，有群聊时另含 `group_chats.json`。Gemini 对重新打包的 ZIP 和群聊的识别以实际导入结果为准。

## 单条对话导出

在阅读器打开一条对话，点击标题上方的「导出 Markdown」，即可下载当前快照的 `.md`。归档对话导出正文与其他分支，Pi 会话导出当前分支，Markdown 文件不包含附件。

### 静态 HTML 与 PDF

将单条会话导出为可搬运目录，附件从 CAS 校验后复制到局部 `assets/`：

```bash
personal-vault export conversation-html \
  VAULT_ROOT SNAPSHOT_ID CONVERSATION_IDENTITY_KEY OUTPUT_DIRECTORY
```

将一个快照的全部普通会话导出为带总索引的离线网页档案：

```bash
personal-vault export snapshot-html \
  VAULT_ROOT SNAPSHOT_ID OUTPUT_DIRECTORY

personal-vault export verify-snapshot-html OUTPUT_DIRECTORY
```

每个会话仍是独立可搬运目录，因此同一附件被多个会话引用时会在各目录分别复制；输出空间应按 manifest 中的 `asset_bytes` 预留。验证命令会重算根索引、逐会话页面和附件哈希，核对文件清单、CSP 与活动标签，并且不打印标题或正文。

PDF 使用同一份 HTML；安装可选依赖 `pip install -e '.[pdf]'`，并显式绑定 Chromium：

```bash
personal-vault export conversation-pdf \
  OUTPUT_DIRECTORY/index.html conversation.pdf \
  --chrome-binary /path/to/chrome-for-testing
```

PDF renderer 使用 Playwright 隔离 context，只允许 `file:`、`data:` 和 `blob:` 子资源。

## 接入 Pi

从完整 Git checkout 启动：

```bash
PERSONAL_VAULT_ROOT="$HOME/personal-memory-vault-data" bash integrations/pi/launch.sh
```

入口复用本机 Pi 的模型和认证配置，只加载本仓库的历史检索扩展。会话保存在 vault 的 `runtime/pi/sessions/`，可加 `--continue` 接续。通过 `PERSONAL_VAULT_ROOT` 指定其他 vault。

使用与效果测试、桌宠 RPC 接法见 [Pi 使用指南](docs/pi-recall.md)。检索直接使用对话证据，审核队列不阻塞使用；画像与迁移包遵循[日期与作用域规则](docs/memory-lifecycle.md)。

## 分析、记忆审核和迁移包

配置模型 API 后，`personal-vault memory synthesize` 从归档自动生成有原文出处的记忆。用 `memory recall` 或本地 HTTP 接口读取，导入时可启用增量综合。记错时可以从工作台的「自动记忆」纠正。命令和用法见 [自动记忆](docs/automatic-memory.md)。

确定性快照分析不会使用 LLM：

```bash
personal-vault analyze snapshot VAULT_ROOT SNAPSHOT_ID REPORT_DIRECTORY
```

记忆扫描只检查选中主线的 user 消息，命中结果全部为 pending：

```bash
personal-vault memory scan VAULT_ROOT --snapshot-id SNAPSHOT_ID
personal-vault memory review VAULT_ROOT
personal-vault memory decide VAULT_ROOT CANDIDATE_ID --status confirmed
personal-vault memory profile VAULT_ROOT
```

启动真正可写入的本地审核工作台：

```bash
personal-vault memory serve VAULT_ROOT
```

默认地址为 `http://127.0.0.1:8766/`。筛选、编辑、批量审核、键盘操作和来源关联见 [记忆审核工作台](docs/memory-review.md)。常驻部署与可选的局域网访问见 [部署说明](docs/self-hosting.md)。

聊天候选不是由模型生成的画像结论。聊天的确定性提取器只扫描指定快照中、`current_node` 选中主线上的 user 消息；正文至少 8 个字符，并命中“我是/我叫”“我喜欢/希望”“我打算/正在”“不要/不需要”等身份、偏好、计划或边界表达后才进入待审核队列。每条消息最多归入一个类型，固定初始置信度为 `0.55`；assistant/tool/system、未选中分支和未命中内容不会进入队列。置信度只表示“规则命中”，不表示事实正确。

审核时建议先看上下文，再把表述改成脱离原会话也能理解的一条记忆：来源支持且值得保留时接受；真实但已结束的计划用有效期保留历史。单次任务要求、误命中或证据不支持的内容可以拒绝；需要更多上下文或尚未判断时效/冲突时暂缓。拒绝只是不让它进入当前画像，不会删除原消息证据。

`memory review` 仍保留为脚本无关、只读的 HTML 快照。`profile.md` 和迁移包使用当前适用的确认条目，规则与 CLI 操作见 [记忆生命周期](docs/memory-lifecycle.md)。CUH 日报的导出、导入、检索和候选扫描见 [CUH 导入](docs/cuh-import.md)。

```bash
personal-vault migration chatgpt VAULT_ROOT OUTPUT_DIRECTORY
```

聊天来源适配器可先输出 `pmv.interchange-event.v1` JSONL，并通过：

```bash
personal-vault adapter validate-jsonl EVENTS.jsonl
```

契约见 [`docs/interchange-v1.md`](docs/interchange-v1.md)。

## 测试与打包

开发依赖和完整步骤见 [CONTRIBUTING.md](CONTRIBUTING.md)。

Python 测试只使用合成 fixture：

```bash
env PYTHONPATH=src python -W error::ResourceWarning \
  -m unittest discover -s tests -v
```

archive extension 的 Node 测试也不读取 vault：

```bash
node --test archive_extension/test/*.test.mjs
```

构建 Python wheel 和 source distribution：

```bash
python -m pip install build
python -m build
```

纯合成浏览器冒烟的范围和依赖见 [`archive_extension/README.md`](archive_extension/README.md)。它不是对真实 Recovery Working Copy 的验收。

## 完整性声明的解释

- `Source Complete` 只针对一个已经冻结并由清单覆盖的 Source Snapshot，不表示账号历史完整。
- `Extraction Complete` 必须明确解码范围；官方 JSON 导入与未来 IndexedDB 恢复不能共用未经限定的结论。
- `Reconciliation Complete` 需要独立的跨来源/跨快照报告，不能由“没有 unresolved warning”单独证明。
- `Account Complete` 永远不声明。

这些术语的规范定义以 [`CONTEXT.md`](CONTEXT.md) 为准。

## 许可证

项目代码和文档采用 [MIT](LICENSE)。随包分发的 Marked 和 KaTeX 保留各自 MIT 版权声明，见 [第三方组件](src/personal_vault/reader_static/vendor/README.md)。

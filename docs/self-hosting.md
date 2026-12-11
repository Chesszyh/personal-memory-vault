# 在 Linux 主机常驻运行

把源码放在 `~/Projects/personal-memory-vault-tools`，vault 放在 `~/.local/share/personal-memory-vault`。Python 版本要求见 [安装说明](../README.md#安装与快速开始)；系统 SQLite 需支持 FTS5 trigram。服务只使用 Python 标准库，语义检索的模型依赖按需安装。

## 安装服务

在服务端仓库根目录运行：

```bash
mkdir -p ~/.config/systemd/user
cp deploy/systemd/personal-vault-{reader,review}.service ~/.config/systemd/user/
systemd-analyze --user verify ~/.config/systemd/user/personal-vault-{reader,review}.service
systemctl --user daemon-reload
systemctl --user enable --now personal-vault-reader personal-vault-review
loginctl enable-linger "$USER"
```

两个服务由 systemd 用户服务管理，在开机后启动，异常退出后重启。单元文件使用上述默认路径和系统 `/usr/bin/python3`；使用其他路径时先修改单元文件。阅读器监听 `127.0.0.1:8779`，记忆审核监听 `127.0.0.1:18766`。

```bash
systemctl --user status personal-vault-reader personal-vault-review
journalctl --user -u personal-vault-reader -u personal-vault-review -n 50
```

更新源码后运行 `systemctl --user restart personal-vault-reader personal-vault-review`。

## 从电脑访问

在客户端建立 SSH 转发，将 `server` 换成服务端 SSH 名称：

```bash
ssh -N -o ExitOnForwardFailure=yes \
  -L 127.0.0.1:8779:127.0.0.1:8779 \
  -L 127.0.0.1:18766:127.0.0.1:18766 server
```

随后访问阅读器 `http://127.0.0.1:8779/` 和审核页 `http://127.0.0.1:18766/`。转发只传输请求，数据库、附件和服务进程均在服务端。请求边界沿用 [本地 HTTP 服务](local-http-security.md)。

## 局域网访问（可选）

CLI 默认只监听 `127.0.0.1`。显式指定 `--host 0.0.0.0` 后监听所有 IPv4 接口，也可只绑定某个本机 IPv4 地址：

```bash
personal-vault read serve /path/to/vault --host 0.0.0.0 --port 8779
personal-vault memory serve /path/to/vault --host 0.0.0.0 --port 18766
```

其他设备使用 `http://服务器IP:端口/` 访问，可以阅读归档及执行审核操作，无需本机 SSH 转发。服务没有额外登录步骤。`0.0.0.0` 是监听配置，不是浏览器访问地址；使用服务器自己的局域网或 Tailscale IPv4 地址。

常驻服务可通过覆盖配置启用。阅读器执行 `systemctl --user edit personal-vault-reader`，填写：

```ini
[Service]
ExecStart=
ExecStart=/usr/bin/python3 -m personal_vault read serve %h/.local/share/personal-memory-vault --host 0.0.0.0 --port 8779
```

审核服务执行 `systemctl --user edit personal-vault-review`，填写：

```ini
[Service]
ExecStart=
ExecStart=/usr/bin/python3 -m personal_vault memory serve %h/.local/share/personal-memory-vault --host 0.0.0.0 --port 18766
```

保存后运行 `systemctl --user daemon-reload` 和 `systemctl --user restart personal-vault-reader personal-vault-review`。改回 `--host 127.0.0.1` 可关闭局域网访问，现有 SSH 转发继续可用。Host 与 Origin 检查见 [请求边界](local-http-security.md)。

## 迁移已有 vault

复制整个 vault，包含 canonical、assets、decoded、manifests、memory、derived，以及已有的附件删除记录与活动证据目录。最后同步数据库前，停止来源端写入服务并完成 SQLite WAL 检查点，或使用 SQLite backup API 创建一致副本；不要只复制仍在写入的 `.sqlite` 主文件。

传输完成后比较文件内容，在服务端仓库根目录验收规范库：

```bash
PYTHONPATH=src python3 - <<'PYTHON'
from pathlib import Path
from personal_vault.archive_validation import validate_archive
result = validate_archive(Path.home() / '.local/share/personal-memory-vault')
print(result.as_dict())
raise SystemExit(0 if result.ok else 1)
PYTHON
```

活动库另用 `PYTHONPATH=src python3 -m personal_vault cuh verify /path/to/vault` 检查。确认会话、附件、标注和审核历史后再切换入口。迁移报告保存在 vault 外或其 `derived/reports` 中，不提交私人数据。

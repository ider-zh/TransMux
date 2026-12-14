# 本地部署

## v2 服务

需要 Python 3.11+ 和已安装、登录的 Codex CLI 或 CodeBuddy。在项目根目录按运行环境选择启动方式。

- **Linux 用户级 systemd**：运行 `bash scripts/deploy-local.sh`。脚本使用 `uv` 或 `pip` 安装到 `.venv`，保留安装时的 `PATH`，启动 `transmux-local.service` 并检查 `/api/health`。CLI 安装路径变更后可重跑部署脚本。CLI 就绪状态只检查可执行文件，模型和登录是否可用以实际任务为准。
- **前台运行**：创建 `.venv`，运行 `.venv/bin/python -m pip install -e .`，再运行 `bash scripts/run-local.sh`。也可从项目根目录运行虚拟环境中的 `transmux-v2`。

默认访问 <http://127.0.0.1:8765>，数据目录为 `data-v2/`。使用一个 worker，数据库和项目文件随数据目录持久化。打开地址即可进入工作台。基础依赖涵盖 v2 的文本任务，DOC 转换和 PDF 生成另需 LibreOffice。

请使用上述仓库内安装方式。当前 wheel 漏打包了[运行时词表指令](../transmux/skills/translate/glossary.md)，翻译批次命中已审核词表时会读取它。打包清单见 [pyproject.toml](../pyproject.toml)。

```bash
systemctl --user status transmux-local.service
journalctl --user -u transmux-local.service -n 100 --no-pager
systemctl --user restart transmux-local.service
systemctl --user disable --now transmux-local.service
```

服务随用户级 systemd 启动。未登录时随系统启动需要为该用户启用 lingering。要更改监听端口，可用 `systemctl --user edit transmux-local.service` 在 `[Service]` 段设置 `Environment=PORT=<端口>`，保存后重启服务。

## Codex 代理

将 [`.env.example`](../.env.example) 复制为仓库根目录下的 `.env`，取消所需行的注释，并填写当前部署的代理。Codex 使用 `TRANSMUX_CODEX_HTTP_PROXY` 和 `TRANSMUX_CODEX_HTTPS_PROXY`，也支持 `ALL_PROXY`、`NO_PROXY` 后缀。CodeBuddy 可用独立的 `TRANSMUX_CODEBUDDY_` 前缀。

[CLI 适配器](../transmux/agents.py) 每次启动子进程时读取该文件，将配置映射为对应的小写代理变量。进程环境中的 Agent 专用变量优先，未设置的代理变量由子进程继承。可在服务进程环境中设置 `TRANSMUX_ENV_FILE` 指定其他文件。项目根目录的 `.env` 已纳入 Git 忽略规则，文件更新从下一次 CLI 调用起生效。用户级 systemd 与终端环境独立，网页任务超时时可先核对服务使用的代理文件和 CLI 路径。

## 代码入口

- [部署脚本](../scripts/deploy-local.sh)、[服务启动脚本](../scripts/run-local.sh)、[v2 入口](../transmux/v2.py)
- [健康检查与数据目录锁](../transmux/app.py)、[代理环境测试](../tests/test_agent_environment.py)

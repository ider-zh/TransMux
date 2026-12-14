# TransMux

用 Codex CLI 或 CodeBuddy 翻译、审校和排版文档的工作区。FastAPI 提供 API、任务队列和 SSE 进度流，SQLite 保存工作区和任务记录，前端使用原生 HTML、CSS 和 JavaScript。

## 启动

准备 Python 3.11+，并安装、登录至少一个受支持的 CLI。使用用户级 systemd 的 Linux 可以在仓库根目录运行部署脚本。

```bash
bash scripts/deploy-local.sh
```

脚本启动 v2 并在健康检查通过后打印访问地址。首页介绍工作流程，点击「进入工作台」打开 `/workspace/`，选择或创建 Agent。前台启动、服务管理和 Codex 代理配置见[本地部署](docs/local-deployment.md)。

## 文档与代码入口

| 查找内容 | 文档 | 代码入口 |
| --- | --- | --- |
| v2 工作区、队列、任务与审核 | [工作区后端](docs/conversation-workspace-v2.md) | [v2 API 和任务入口](transmux/v2.py)、[公共 API](transmux/app.py)、[队列和工作流](transmux/jobs.py)、[工作区存储](transmux/store.py) |
| 对话界面、资源和用量 | [工作区界面](docs/agent-workspace.md) | [v2 前端](transmux/static_v2/app.js)、[用量与费用](transmux/usage.py) |
| CLI 调用、模型发现和代理环境 | [本地部署](docs/local-deployment.md) | [CLI 适配](transmux/agents.py)、[模型目录](transmux/model_catalog.py) |
| DOCX、引文与 PDF | [排版与导出](docs/layout-export.md) | [文档排版](transmux/layout.py)、[排版流程](transmux/semantic_layout.py)、[引文处理](transmux/citations.py)、[模板数据](transmux/templates/) |
| 旧版风格、术语、RAG 与段落对照 | [旧版工作流](docs/legacy-workflows.md) | [旧版前端](transmux/static/)、[工作流](transmux/jobs.py)、[风格提取](transmux/style_pipeline.py)、[RAG](transmux/rag.py) |
| Agent 任务指令 | [运行时说明](docs/conversation-workspace-v2.md) | [运行时提示词](transmux/skills/)、[提示词加载](transmux/v2.py) |

v2 默认使用 `data-v2/`。旧版入口为 `transmux`，默认使用独立的 `data/`。项目内任务按顺序执行，不同项目可并行。每个数据目录使用一个服务进程和一个 worker。

## 验证

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -e '.[dev]'
python -m pytest -q
node --check transmux/static_v2/app.js
```

pytest 使用受控测试数据和替身 Agent。浏览器流程与真实 CLI 检查分别见 [tests/](tests/) 中的 `browser_*.py` 和 [scripts/](scripts/) 中的 `test_live_*.py`。真实 CLI 检查需要已登录的 Agent 和可用模型。API 文档由应用提供，路径为 `/docs`。

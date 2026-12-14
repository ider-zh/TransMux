# 旧版工作流与共享组件

旧版入口 `transmux` 注册在 [pyproject.toml](../pyproject.toml)，使用 [FastAPI 路由](../transmux/app.py)、[旧版页面](../transmux/static/index.html)和默认数据目录 `data/`。v2 使用独立数据目录，复用章节规划、段落对齐和风格提取核心。会话、审核和词表的使用方式见 [v2 工作区](conversation-workspace-v2.md)。

## 启动旧版

准备 Python 3.11+ 和已登录的 Codex CLI 或 CodeBuddy。在项目根目录运行以下命令，使用本地向量模型。

```sh
python3 -m venv .venv
. .venv/bin/activate
pip install -e '.[local-rag]'
transmux
```

使用远程向量服务或只提交无需向量索引的任务时，安装基础依赖 `pip install -e .` 即可。浏览器访问启动日志显示的地址。可用 `TRANSMUX_DATA` 指定旧版数据目录。 [启动入口](../transmux/app.py)

## 旧版操作入口

- 创建项目时绑定 Agent 和目标语言（英语或简体中文，默认英语），之后可调整模型。任务开始时固定本次模型，保存 `agent.json` 和配置快照。旧版通过明确的会话 ID 恢复 CLI 上下文。 [项目设置界面](../transmux/static/app.js) · [Agent 适配](../transmux/agents.py)
- 在「参考语料」上传 PDF、DOCX、UTF-8 TXT 或 Markdown，单文件最大 25 MiB。点击「更新风格与术语」提取目标语言的风格和术语并同步索引。「测试召回」可检查来源、段落与相似度。 [文件与任务接口](../transmux/app.py)
- 上传待译文档后选择审校轮次上限及是否启用 RAG。RAG 默认开启，选择按项目保存。全部批次通过自动审校后生成 DOCX，未通过的任务标为「需处理」，草稿与反馈可从任务记录查看。普通对话生成的修改稿独立保存，不参与自动审校和段落对照。 [任务实现](../transmux/jobs.py)
- 「工作空间设置」要求输入完整名称才能删除。任务排队、运行或文件上传期间拒绝删除。删除范围为应用内的文件、配置、索引、历史、任务和独立发布快照。文件先移至暂存目录，数据库提交失败时恢复。 [数据存储](../transmux/store.py) · [删除测试](../tests/test_deletion.py)
- 同一项目内任务串行，不同项目可并行。服务重启后继续调度已排队任务，先前处于运行态的任务标为「已中断」，需检查工作区后重提。 [调度与恢复](../transmux/jobs.py) · [调度测试](../tests/test_scheduler.py)

## 章节与段落组

- 短章整体翻译，长章先拆子节再按正文窗口切分。前言独立处理，仅含标题的父级可并入第一个子节。DOCX 识别标题样式及显式或继承的大纲层级，表格内标题不参与章节划分。纯文本只识别明确章节或 Markdown 标题标记，并跳过代码围栏。 [章节规划](../transmux/sections.py) · [段落结构](../transmux/alignment.py) · [章节测试](../tests/test_sections.py)
- 默认软预算为 10,000 原文字符和 12,000 原文加预计输出 token，预留原文 token 估算的 1.5 倍给译文。超软预算的单段独立处理，超过 40,000 字符则要求先拆段。每批附带章节路径和只读邻文，每段邻文最多 800 字符。 [预算与上下文](../transmux/sections.py)
- 对齐以版本内稳定的 `p000001` 等 ID 表示。每个原文段落必须按顺序且仅覆盖一次，合并或拆分应解释理由。标题、列表、表格、题注、含字段或对象等受保护段落保持一对一，重组受空白段落和容器边界限制。连续正文窗口可暂留末组到下一批重判，衔接范围限于同一章节切分单元和正文片段。单段窗口使用可用的只读邻文。PDF 和纯文本的边界保护限于提取后可识别的结构。 [对齐与校验](../transmux/alignment.py) · [DOCX 导出](../transmux/documents.py) · [对齐测试](../tests/test_group_alignment.py)
- 旧版「对照」按组并排显示原文和译文，窄屏上下排列。「修改此组」可调整措辞或恢复原分段，审校通过后复制上一发布版并只替换所选组。同一版本链仅允许一个待完成的改组任务，提交须基于最新版。早期一对一记录可在原文批次快照与发布件齐备时恢复对齐。 [对照界面](../transmux/static/comparison.js) · [版本与发布](../transmux/store.py) · [修订测试](../tests/test_comparison.py)

## 风格提取与配置历史

- 逐份文档筛选目标语言，按约 10,000 输入 token 的启发式预算分批，每份文档最多抽 24 个段落作风格样本，优先选正文。PDF 清理限于明确的块内换行和重复边缘短行。提取校验引用出处，失败批次可自动修正一次，分层汇总至最多 12 条带证据的规则。语言识别、样本选择和预算均为保守估算。 [共用提取管线](../transmux/style_pipeline.py) · [语料语言识别](../transmux/languages.py) · [流水线测试](../tests/test_style_pipeline.py)
- 提取使用独立 Agent 会话。`style-cache/` 缓存预处理、成功批次及汇总，缓存键含内容、目标语言及阶段相关的版本、Agent 和模型设置。更改 CLI 的隐式默认模型时，可显式指定新模型区分缓存。任务目录 `runs/<job-id>/` 保留提取计划和规则证据。v2 的成功提取生成待人工审核的结构化风格规则，旧版继续检查整批术语和人名。 [提取和缓存实现](../transmux/style_pipeline.py) · [风格审核测试](../tests/test_style_rule_review.py)
- 旧版将人工要求保存在 `requirements.md`，翻译时优先于自动生成的 `style.md`。手动保存风格会同步保存为人工要求。自动提取以配置版本检查保护并发编辑，风格、术语、人名和语料完成标记一起保存，普通写入失败时回滚。删除语料后，后续提取会移除对应风格观察，已积累的术语、人名和历史仍保留。 [配置与历史实现](../transmux/store.py) · [历史测试](../tests/test_history.py) · [语料状态测试](../tests/test_corpus_style_status.py)
- 配置历史保存在 SQLite，可预览并恢复为一次新变更。保存和恢复需要匹配当前版本并通过语言校验。系统记录检测到的外部修改和任务修改，连续相同内容不新增快照。 [配置接口](../transmux/app.py) · [配置版本测试](../tests/test_history.py)
- 风格、要求和术语的说明字段使用项目目标语言，源术语和证据保留原文。语言检查会忽略引号内引用、行内代码、代码块及 Markdown 引用块，允许少量外语名称。语言判断在本地执行，自动提取会保留无法发布的风格候选或记录逐条跳过的术语。 [语言规则](../transmux/languages.py) · [语言规则测试](../tests/test_guidance_language.py)

## 旧版术语、人名和导入

- 「专业术语」「翻译对照」「人名」分别对应 `terms.json`、`mappings.json`、`people.json`。界面支持搜索、状态筛选、展开证据及历史恢复。自动收录需有一致性需求、理由、适用语境和原文证据。允许同词不同语境，自动冲突进入待确认，用户指定及停用、删除决策受保护。常规任务仅使用已生效条目。旧 `glossary.md` 保留原文，明确的双语表格迁入翻译对照并标记为用户指定。 [术语状态与迁移](../transmux/terminology.py) · [术语判定](../transmux/term_policy.py)
- 新出现且无可靠对应的跨语言人名保留原文，候选待确认。翻译对照和人名可与正文一道产出，须用同一段落组内的原译证据核实。审校以正文质量为准，正文错译、术语错误或人名错误须修订。整项翻译通过后才累积有效对照。 [证据验证](../transmux/alignment.py) · [自动审校](../transmux/jobs.py) · [映射测试](../tests/test_mapping_filter.py)
- 表格支持粘贴和 XLSX、UTF-8 CSV/TSV 文件，允许列匹配和预览修改。XLSX 仅取第一张工作表，公式单元格须先转成值。导入限制为 2 MiB、5,000 条、30 列，冲突默认跳过，替换须显式选择，并校验预览版本。 [表格界面](../transmux/static/term-tools.js) · [导入实现](../transmux/term_import.py) · [术语测试](../tests/test_term_redesign.py)
- 「按新标准重新筛选」只检查合格的自动条目并生成提案。用户选中应用后，才更新语境、停用或转为待确认人名，受三个文档的版本检查保护。 [筛选提案](../transmux/term_review.py) · [筛选测试](../tests/test_term_redesign.py)

## 旧版 RAG

- 索引存于 `rag/index.json`。它绑定项目目标语言、语料指纹、向量模型身份及格式版本，按余弦相似度召回目标语言片段。语料或向量设置变化、索引缺失或过期时按需重建。启用 RAG 但没有目标语言参考时，翻译使用通用目标语言风格。索引修复或召回失败时，可重试或关闭 RAG 后重提。 [向量与索引](../transmux/rag.py) · [索引重建与兜底](../transmux/jobs.py)
- 本地模式需事先准备模型目录或完整缓存，任务中按离线方式加载。`TRANSMUX_EMBEDDING_MODEL` 指定模型名或本地目录，默认 `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2`。远程模式设置 `TRANSMUX_EMBEDDING_URL` 为 API 基础地址，应用追加 `/embeddings`。按需设置 `TRANSMUX_EMBEDDING_MODEL` 为远端模型名，`TRANSMUX_EMBEDDING_KEY` 为 Bearer token。远端会收到检索文本和语料片段。 [向量配置](../transmux/rag.py)
- 120 秒限制用于等待本地推理锁，阶段超过 60 秒时界面显示等待提示。索引失败后可单独重试，已完成的风格与术语提取仍有效。 [本地模型加载](../transmux/rag.py) · [进度界面](../transmux/static/app.js) · [离线模型测试](../tests/test_embedding_offline.py)

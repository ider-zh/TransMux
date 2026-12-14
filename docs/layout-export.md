# 排版与导出

## 使用入口

| 版本 | 操作与约束 | 代码 |
| --- | --- | --- |
| v2 对话工作区 | 附加一份文档，选择「排版」和预设。上传的原稿可直接使用，翻译或其他受审核约束的产出须先通过人工审核，服务会核对文件摘要。对话中可打开 DOCX 阅读预览、PDF 预览和处理报告。 | [任务选项与校验](../transmux/static_v2/app.js) · [任务路由和 `WorkspaceWorker.typeset`](../transmux/v2.py) · [审核校验](../transmux/reviews.py) |
| v1 排版面板 | 从 DOCX 文件进入「排版与导出」，或上传独立 DOCX 文稿。面板提供 PDF 预览、模板结构修正、检查结果和导出历史。修正仅应用于本次生成，同一输入的历史版本可继续下载。 | [面板逻辑](../transmux/static/layout.js) · [面板结构](../transmux/static/index.html) · [文稿与导出路由](../transmux/app.py) |

v2 任务使用 `POST /api/projects/{pid}/messages`，提交 `kind: "layout"`、恰好一个 `file_ids` 元素和 `template`。任务产生独立的 DOCX、可用时的 PDF、检查记录 JSON 和期刊排版报告。DOCX、PDF、报告分别登记为待审核版本。产出命名采用「文档标题-模板-产出类型」，译文优先沿对照和审核版本链追溯原始上传标题。

v1 使用 `POST /api/projects/{pid}/files?kind=manuscript` 上传独立 DOCX，并通过 `POST /api/projects/{pid}/jobs` 提交 `kind: "layout"`、`file_id` 和 `template`。期刊预设须先用 `GET /api/projects/{pid}/files/{fid}/structure` 获取 `source_sha256`，提交时一并传入摘要和可选的 `roles` 段落类型覆盖表。导出历史在 `GET /api/projects/{pid}/files/{fid}/exports`，导出文件在 `GET /api/projects/{pid}/exports/{eid}/{format}`，PDF 可加 `?preview=true` 内嵌预览。模板和 PDF 渲染能力由 `GET /api/layout/capabilities` 返回。

## 模板与规则

| ID | 规则版本 | v2 引文样式 | 规则与提取脚本 |
| --- | --- | --- | --- |
| `original` | 1 | 沿用输入格式和引文 | [原格式导出](../transmux/layout.py) |
| `ieee-access` | `2024.04-r1` | 行内方括号数字 | [IEEE Access 投稿版](../transmux/templates/ieee-access.json) · [提取脚本](../scripts/extract_access_template.py) |
| `jcst` | `2022.06-r1` | 上标方括号数字 | [JCST 出版版](../transmux/templates/jcst.json) · [提取脚本](../scripts/extract_jcst_template.py) |
| `jcst-submit` | `2022.09-submit-r1` | 上标方括号数字 | [JCST 投稿版](../transmux/templates/jcst-submit.json) · [提取脚本](../scripts/extract_jcst_submit_template.py) |

v2 面板提供全部四种选择，v1 面板提供前三种。v1 API 也接受 `jcst-submit`，所有 v1 预设均保留原引文与文献编号。

原格式导出对 DOCX 逐字节复制。v2 如使用 PDF、TXT 等可提取文本的非 DOCX 输入，先生成 DOCX 稿件，再应用所选预设。

JSON 记录官方模板来源和 SHA-256，`rules` 定义段落角色、字体、字号和段落样式，`sections` 定义纸张、边距和分栏，`citations` 定义 v2 的引文规则。JCST 投稿版来自转换为 DOCX 的 Submit 模板，作者、机构、图题等附加角色沿用 Publish 样式。渲染直接使用仓库内规则，保留正文、现有对象与资源关系。缺失的前置信息、复杂对象和跨栏布局进入检查结果，由读者复核草稿。见 [OOXML 模板渲染与角色表](../transmux/presets.py)。

## v2 语义排版

- Agent 分批识别段落角色、已有文献字段和原文锚点。字段必须逐字来自参考条目。程序按源文件摘要、文档块和段落 ID、引用的出现位置及文献 ID 校验计划，遇到失配或重叠的引用改写停止发布。
- 引文锚点和方括号数字排除项各自使用段落 ID、原文片段及从 1 开始的出现序号。排除项只跳过指定位置，普通年份不参与排除。语义块和文献索引按序列化字符数计，上限分别为 16,000 和 65,000，超限时提示拆分。
- 引文和参考文献按正文首次引用统一编号，未引用的条目保留在末尾，并保持原相对顺序。无法唯一匹配的数字引文标记为 `[?原编号]`，有歧义的自然语言引文保留原文。论文标题、含其他说明的括号、Word 字段与复杂文献条目受保守保护。
- 程序按所选模板调整文献标点和字段顺序，可靠识别的出版物名称使用斜体。元数据缺失、无法覆盖原条目或存在复杂对象时，保留条目文字并仅更新编号。处理范围覆盖正文、题注和表格。元数据使用原稿信息，页眉页脚、脚注和尾注保留供人工复核。
- 任务目录保存 `semantic-plan.json` 和 `semantic-rendered.json`。输出 `layout-report.md` 记录编号映射、改写锚点、未引用文献和需复核项。见 [语义规划、渲染与报告](../transmux/semantic_layout.py) · [运行时排版指令](../transmux/skills/layout/SKILL.md)。

## 导出存储与 PDF

[导出实现](../transmux/layout.py)将导出快照保存到数据目录的 `exports/<project-id>/<export-id>/`，由 SQLite 的 `layout_exports` 索引。期刊预设另保存 `input.docx`。检查记录 `manifest.json` 包含模板版本、输入及输出摘要、PDF 渲染结果和检查结果。暂存完成后发布版本，登记异常时撤回目录。重试创建新版本。

PDF 由 LibreOffice 渲染，可通过 `TRANSMUX_LIBREOFFICE` 指定可执行文件。转换使用独立配置目录，超时为 120 秒，完成前检查 DOCX 摘要与 PDF 页数。宏、嵌入对象、外部资源或外部数据字段会阻止渲染。普通转换失败时仍可下载 DOCX。含检查项的期刊版式草稿和仅 DOCX 的导出会提示需处理。

期刊版式中，表格后紧接内嵌图片时，图片段落的绝对段前间距补足 1 磅，按行计的零间距补为 0.1 行，给表格下边线留出绘制空间。

验证入口：[版本与转换](../tests/test_layout.py) · [模板样式](../tests/test_presets.py) · [语义引文](../tests/test_semantic_layout.py) · [审核门槛](../tests/test_human_reviews.py) · [v2 预览](../tests/test_v2.py)。

## 真实 Agent 排版端到端验收

[用例与预期数据](../tests/fixtures/layout_e2e/manuscripts.json)生成三份 DOCX。每份稿件都使用 JCST 出版版、JCST 投稿版和 IEEE Access，每个组合默认在独立工作区运行两次。

| 稿件 | 覆盖点 |
| --- | --- |
| `numeric.docx` | 数字引文乱序、重复引文、未引用文献、二级标题 |
| `objects.docx` | 非引文数字向量、真实引文、表格单元格、嵌入图片、中英混排、图表题注 |
| `multipage.docx` | 作者年份引文、数字引文、40 个连续检查点、跨栏跨页、结论和参考文献 |

### 运行

安装项目依赖，准备已登录的 Codex 或 CodeBuddy CLI、LibreOffice Writer、Poppler 的 `pdftoppm` 和 `pdftotext`，并安装可显示英文和简体中文的字体。同一轮验收使用同一套 LibreOffice、Poppler 和字体环境。为模型对比指定 `--agent` 和 `--model`。

```bash
PYTHONPATH=. .venv/bin/python scripts/test_live_layout.py run \
  --agent codex --output "build/layout-e2e-$(date +%Y%m%d-%H%M%S)"
```

[测试入口](../scripts/test_live_layout.py)通过 v2 API 创建项目、上传稿件、提交排版任务、轮询结果、验证预览和下载产物。每次运行保存原稿、DOCX、PDF、产品清单、排版报告和待审核版本记录。重复传入 `--case` 或 `--template` 可选择矩阵的子集。`--repeat 1` 适合快速检查单次排版，稳定性记为 `not_measured`。`--workers` 控制并发。

### 数据与视觉验收

1. 查阅 `data-report.json` 和各组合的 `checks.json`。数据检查覆盖原稿与产物摘要、正文和资源保留、引文与参考文献、模板样式、字号、分节参数、审核状态、PDF 尺寸和文字坐标。图表样稿使用末行单元格定位下边线，要求检测区间的像素覆盖率至少为 95%。重复运行使用逐页 PNG 摘要比较实际页面。
2. 打开 `gallery.html` 并逐页放大检查。核对前置区和标题层级、双栏和跨页阅读顺序、图表边界和题注、行内及上标引文、参考文献斜体、中文字符、裁切和重叠。相同页图按摘要共用一条视觉记录，差异页分别检查。
3. 在 `visual-review.json` 填写 `reviewer`，并为每个页图填写 `status`（`passed` 或 `failed`）和 `notes`。执行下方命令生成 `acceptance.json`。数据、已测稳定性和视觉都通过时，综合验收返回 0。

```bash
PYTHONPATH=. .venv/bin/python scripts/test_live_layout.py review build/layout-e2e-本次目录
```

`recheck` 可从归档产物和该轮预期数据重新执行数据检查、重新生成页图和矩阵报告。页图摘要相同的视觉记录会保留。重新执行 `review` 生成综合结论。

### 扩展版式与样稿

在 v2 注册版式后，在用例文件的 `templates` 中加入相同 ID，独立填写规则版本、纸张、分节起始类型、栏数与栏间距、字体字号和引文样式预期。在 `cases` 维护逐段内容、引文改写、编号顺序、复核项和页数范围。使用 `--suite` 可加载另一份用例和预期文件。先运行新增组合，再运行完整矩阵。

"""Exercise the v2 manuscript-to-PDF workflow with a real Agent."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from html import escape
import json
from pathlib import Path
import re
import shutil
import subprocess
import time
from zipfile import ZipFile

from docx import Document
from docx.enum.section import WD_SECTION_START
from docx.oxml.ns import qn
from docx.shared import Inches
from docx.table import Table
from fastapi.testclient import TestClient
from lxml import etree

from transmux.layout import converter_command
from transmux.v2 import create_v2_app

FIXTURES = Path(__file__).resolve().parents[1] / "tests/fixtures/layout_e2e"
VISUAL_DPI = 120
STYLES = {"title": "Title", "heading1": "Heading 1", "heading2": "Heading 2",
          "reference_heading": "Heading 1", "caption": "Caption", "table_caption": "Caption"}


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def blocks(case):
    for role, value in case["paragraphs"]:
        if role == "checkpoints":
            for n in range(1, value + 1):
                yield "body", (
                    f"Checkpoint{n:02d} records the sequence at the start of a replay batch. "
                    "The recorder stores the worker identifier, event count, and observed queue depth. "
                    "The next worker reads the same sequence and verifies its ordering before saving the result."
                )
        else:
            yield role, value


def make_source(case, path):
    doc = Document()
    for role, value in blocks(case):
        if role == "table":
            table = doc.add_table(rows=len(value), cols=len(value[0]))
            table.style = "Table Grid"
            table.autofit = False
            for column in table.columns:
                column.width = Inches(1.1)
            for row, values in zip(table.rows, value, strict=True):
                for cell, text in zip(row.cells, values, strict=True):
                    cell.width = Inches(1.1)
                    cell.text = text
        elif role == "image":
            doc.add_picture(str(FIXTURES / "sensor.png"), width=Inches(2.2))
        else:
            doc.add_paragraph(value, STYLES.get(role))
    for label, text in case["references"]:
        doc.add_paragraph(f"[{label}] {text}")
    doc.save(path)


def require(response):
    if not response.is_success:
        raise RuntimeError(f"{response.request.method} {response.request.url.path}: "
                           f"{response.status_code} {response.text[:1000]}")
    return response


def download_case(client, args, case_id, template, source, dest):
    payload = {"name": f"Layout E2E {dest.name}", "agent": args.agent, "model": args.model}
    pid = require(client.post("/api/projects", json=payload)).json()["id"]
    base = f"/api/projects/{pid}"
    fid = require(client.post(base + "/attachments", files={
        "file": (source.name, source.read_bytes())
    })).json()["id"]
    jid = require(client.post(base + "/messages", json={
        "kind": "layout", "file_ids": [fid], "template": template,
        "message": "Apply the selected journal preset to the attached manuscript.",
    })).json()["id"]
    print(f"{dest.name} 排版中 · {jid}", flush=True)
    deadline = time.monotonic() + args.timeout
    while True:
        row = next(row for row in require(client.get(base + "/jobs")).json() if row["id"] == jid)
        if row["state"] not in {"queued", "running"}:
            break
        if time.monotonic() >= deadline:
            require(client.post(base + f"/jobs/{jid}/cancel"))
            raise TimeoutError(f"任务 {jid} 超过 {args.timeout} 秒")
        time.sleep(0.8)
    write_json(dest / "job.json", row)
    (dest / "source.docx").write_bytes(require(client.get(base + f"/files/{fid}/download")).content)
    reviews = [r for r in require(client.get(base + "/reviews")).json() if r["job"] == jid]
    write_json(dest / "reviews.json", reviews)
    try:
        result = json.loads(row["result"])
        artifacts = set(result["file_ids"])
    except (ValueError, TypeError, KeyError) as exc:
        raise RuntimeError(f"{row['state']} · {row['result']}") from exc
    files = require(client.get(base + "/files")).json()
    for artifact in files:
        if artifact["id"] not in artifacts:
            continue
        path = dest / artifact["name"].removeprefix(f"{case_id}-{template}-")
        path.write_bytes(require(client.get(base + f"/files/{artifact['id']}/download")).content)
        preview = require(client.get(base + f"/files/{artifact['id']}/preview")).json()
        if path.name == "document.pdf":
            if preview.get("type") != "pdf":
                raise ValueError("PDF 预览类型错误")
            inline = require(client.get(preview["url"]))
            if inline.headers.get("content-type") != "application/pdf" or inline.content != path.read_bytes():
                raise ValueError("PDF 预览与下载文件不一致")
        if path.name == "document.docx" and preview.get("type") != "document":
            raise ValueError("DOCX 预览类型错误")


def validate_docx(dest, source, case, expected, check):
    output = dest / "document.docx"
    doc = Document(output)
    rewrites = {original: (new, markers) for original, new, markers in case["rewrites"]}
    expected_paragraphs = [
        (role, rewrites.get(text, (text, [])))
        for role, text in blocks(case) if role not in {"table", "image"}
    ]
    paragraphs = [p for p in doc.paragraphs if p.text]
    body_count = len(expected_paragraphs)
    check([p.text for p in paragraphs[:body_count]] ==
          [value[0] for _, value in expected_paragraphs], "正文、顺序及引文改写")
    actual_blocks = []
    for element in doc.iter_inner_content():
        if isinstance(element, Table):
            actual_blocks.append("table")
        elif element._p.xpath(".//w:drawing"):
            actual_blocks.append("image")
        elif element.text:
            actual_blocks.append("paragraph")
    check(actual_blocks == [role if role in {"table", "image"} else "paragraph" for role, _ in blocks(case)]
          + ["paragraph"] * len(case["references"]), "段落、图与表在文档流中的相对位置")
    for p, (role, (value, markers)) in zip(paragraphs, expected_paragraphs):
        check(p.style.name.endswith(" " + role), f"段落样式 {role} · {value[:45]}")
        if role in {"title", "body"}:
            props = p.style.element.find(qn("w:rPr"))
            font = props.find(qn("w:rFonts")) if props is not None else None
            size = props.find(qn("w:sz")) if props is not None else None
            font_attribute = expected.get(f"{role}_font_attribute", "ascii")
            check(font is not None and font.get(qn(f"w:{font_attribute}")) == expected[f"{role}_font"] and
                  size is not None and int(size.get(qn("w:val"))) == expected[f"{role}_half_points"],
                  f"字体与字号 · {value[:45]}")
            check(all(run.font.size is not None and run.font.size.pt * 2 == expected[f"{role}_half_points"]
                      for run in p.runs if run.text), f"实际文字字号 · {value[:45]}")
        if markers:
            citation_runs = [r for r in p.runs if r.text in markers]
            check([r.text for r in citation_runs] == markers and
                  all(r.font.superscript is expected["superscript"] for r in citation_runs),
                  f"引文标记和上标 · {value[:45]}")
    refs = paragraphs[body_count:]
    check(len(refs) == len(case["order"]), "参考文献条数")
    for number, (p, label) in enumerate(zip(refs, case["order"]), 1):
        raw = dict(case["references"])[label]
        check(p.text.startswith(f"[{number}] ") and p.style.name.endswith(" reference"), f"文献编号与条目样式 [{number}]")
        rendered = p.text.split(" ", 1)[-1]
        if "reference_prefixes" in expected:
            rendered = re.sub(expected["reference_prefixes"], "", rendered)
        check(Counter(re.findall(r"\w+", rendered)) == Counter(re.findall(r"\w+", raw)),
              f"参考文献原有字段 [{number}]")
        check(any(r.italic and r.text == case["reference_container"] for r in p.runs) and
              bool(re.search(expected["reference_pattern"], p.text)),
              f"参考文献标点、出版物斜体与版式 [{number}]")

    columns = [section._sectPr.find(qn("w:cols")) for section in doc.sections]
    check([int(col.get(qn("w:num"), "1")) if col is not None else 1 for col in columns] ==
          expected.get("columns", [1, 2]), "各分节栏数")
    if expected.get("column_gap_twips") is not None:
        last_columns = columns[-1] if columns else None
        check(last_columns is not None and int(last_columns.get(qn("w:space"), "0")) ==
              expected["column_gap_twips"], "正文栏间距")
    check(all([section.page_width.twips, section.page_height.twips] == expected["paper_twips"]
              for section in doc.sections), "纸张尺寸")
    for n, section in enumerate(doc.sections):
        margins = [getattr(section, f"{edge}_margin").twips for edge in ("top", "right", "bottom", "left")]
        check(n < len(expected["margins_twips"]) and margins == expected["margins_twips"][n], "分节版心边距")
    section_starts = [section.start_type.name for section in list(doc.sections)[1:]]
    check(section_starts == expected.get("section_starts", [WD_SECTION_START.CONTINUOUS.name]), "分节起始类型")
    tables = [[[cell.text for cell in row.cells] for row in table.rows] for table in doc.tables]
    check(tables == [value for role, value in blocks(case) if role == "table"], "表格行列与单元格数据")
    check(len(doc.inline_shapes) == sum(role == "image" for role, _ in blocks(case)), "内嵌图数量")
    with ZipFile(source) as original, ZipFile(output) as rendered:
        untouched = set(original.namelist()) - {"word/document.xml", "word/styles.xml"}
        check(set(original.namelist()) == set(rendered.namelist()) and
              all(original.read(name) == rendered.read(name) for name in untouched), "DOCX 资源及关系原样保留")


def bottom_border_coverage(pdf, pages, cell_labels):
    """Measure the darkest horizontal rule below the fixture's last two cells."""
    matches = []
    for number, page in enumerate(pages, 1):
        words = page.xpath(".//*[local-name()='word']")
        cells = [[word for word in words if word.text == label] for label in cell_labels]
        if all(len(cell) == 1 for cell in cells):
            left, right = (cell[0] for cell in cells)
            matches.append((number, left, right))
    if len(matches) != 1:
        return 0
    page, left, right = matches[0]
    if abs(float(left.get("yMin")) - float(right.get("yMin"))) > 1:
        return 0
    # Sample the same raster scale as the gallery, starting just below the cells.
    pixels_per_point = VISUAL_DPI / 72
    x = int(pixels_per_point * float(left.get("xMin")))
    y = int(pixels_per_point * max(float(cell.get("yMax")) for cell in (left, right)))
    width = int(pixels_per_point * float(right.get("xMax"))) - x
    height = 12
    if width <= 0:
        return 0
    pgm = subprocess.run(
        ["pdftoppm", "-gray", "-r", str(VISUAL_DPI), "-f", str(page), "-l", str(page), "-singlefile",
         "-x", str(x), "-y", str(y), "-W", str(width), "-H", str(height), str(pdf)],
        check=True, capture_output=True, timeout=90).stdout
    magic, dimensions, max_value, pixels = pgm.split(b"\n", 3)
    if magic != b"P5" or dimensions.split() != [str(width).encode(), str(height).encode()] or max_value != b"255":
        raise ValueError("表格边线检测区域的灰度页图格式无效")
    return max(sum(pixel < 160 for pixel in pixels[row:row + width])
               for row in range(0, len(pixels), width)) / width


def validate_pdf(dest, case, expected, manifest, result, check):
    pdf = dest / "document.pdf"
    subprocess.run(["pdftoppm", "-r", str(VISUAL_DPI), "-png", str(pdf), str(dest / "page")],
                   check=True, capture_output=True, timeout=90)
    pages = sorted(dest.glob("page-*.png"), key=lambda path: int(path.stem.split("-")[-1]))
    result["pages"] = [{"file": page.name, "sha256": digest(page)} for page in pages]
    layout = subprocess.run(["pdftotext", "-bbox-layout", str(pdf), "-"],
                            check=True, capture_output=True, timeout=90).stdout
    xml = etree.fromstring(layout, etree.XMLParser(no_network=True, load_dtd=False, resolve_entities=False))
    pdf_pages = xml.xpath("//*[local-name()='page']")
    count = len(pdf_pages)
    check(case["pages"][0] <= count <= case["pages"][1], f"PDF 页数 {count}")
    check(count == len(pages) == manifest["renderer"]["pages"], "PDF、渲染清单与视觉页数一致")
    if "bottom_border_cells" in case:
        coverage = bottom_border_coverage(pdf, pdf_pages, case["bottom_border_cells"])
        result["table_bottom_border_coverage"] = round(coverage, 3)
        check(coverage >= 0.95, f"PDF 表格下边线连续 · 覆盖率 {coverage:.1%}")
    width, height = (size / 20 for size in expected["paper_twips"])
    checkpoints = []
    for n, page in enumerate(pdf_pages, 1):
        w, h = float(page.get("width")), float(page.get("height"))
        check(abs(w - width) <= 1 and abs(h - height) <= 1, f"PDF 版面尺寸 · 第 {n} 页")
        words = page.xpath(".//*[local-name()='word']")
        check(bool(words), f"无空白页 · 第 {n} 页")
        check(all(1 <= float(word.get("xMin")) <= float(word.get("xMax")) <= w - 1 and
                  1 <= float(word.get("yMin")) <= float(word.get("yMax")) <= h - 1 for word in words),
              f"文字位于页面内 · 第 {n} 页")
        markers = [(float(word.get("xMin")) > w / 2, float(word.get("yMin")), word.text)
                   for word in words if word.text and re.fullmatch(r"Checkpoint\d+", word.text)]
        checkpoints.extend(sorted(markers))
    raw_text = subprocess.run(["pdftotext", "-raw", str(pdf), "-"],
                              check=True, capture_output=True, timeout=90).stdout.decode("utf-8")
    compact = "".join(raw_text.split())
    rewrites = {old: new for old, new, _ in case["rewrites"]}
    for role, value in blocks(case):
        if role == "image":
            continue
        fragments = [cell for row in value for cell in row] if role == "table" else [rewrites.get(value, value)]
        for fragment in fragments:
            visible = fragment.upper() if role in expected.get("uppercase_roles", []) else fragment
            needle = "".join(visible.split())
            check(needle in compact, f"PDF 内容 · {fragment[:52]}")
    expected_labels = [text.split()[0] for role, text in blocks(case)
                       if role == "body" and text.startswith("Checkpoint")]
    if expected_labels:
        check([word for _, _, word in checkpoints] == expected_labels, "PDF 检查点按页面和栏顺序排列")
        if expected.get("columns", [1, 2])[-1] == 2:
            check({right for right, _, _ in checkpoints} == {False, True}, "PDF 正文在左右两栏实际呈现")


def verify(dest, source, case, template, expected, row, reviews, result):
    def check(condition, label):
        if not condition:
            result["failures"].append(label)

    artifacts = ("document.docx", "document.pdf", "manifest.json", "layout-report.md")
    check(digest(dest / "source.docx") == digest(source), "原稿下载与上传逐字节一致")
    missing = [name for name in artifacts if not (dest / name).is_file()]
    if missing:
        raise ValueError(f"导出产物缺失 {missing} · {row['result']}")
    check(sorted((r["kind"], r["status"]) for r in reviews) ==
          [("layout", "pending"), ("layout", "pending"), ("layout_report", "pending")],
          "DOCX、PDF 与排版报告各有待审核版本")
    manifest = load(dest / "manifest.json")
    result["findings"] = [finding.get("code") for finding in manifest["findings"]]
    check(manifest["template"]["id"] == template and manifest["template"]["version"] == expected["version"],
          "模板 ID 与规则版本")
    for field, path in (("source_sha256", source), ("docx_sha256", dest / "document.docx"),
                        ("pdf_sha256", dest / "document.pdf")):
        check(manifest.get(field) == digest(path), f"清单摘要 · {field}")
    check(manifest.get("pdf") and manifest.get("renderer", {}).get("engine") == "LibreOffice", "LibreOffice 真实 PDF")
    check({item["id"] for item in manifest["checks"] if item["passed"]} ==
          {"content_preserved", "template_rules"}, "产品内容及规则检查")
    expected_findings = set(case.get("expected_findings", {}).get(template, []))
    check(set(result["findings"]) == expected_findings, f"排版复核项 · {result['findings']}")
    check((row["state"], manifest["status"]) ==
          (("needs_attention", "draft") if expected_findings else ("succeeded", "ready")), "任务与发布状态")
    plan = manifest["semantic_layout"]
    labels = {ref["id"]: ref["label"] for ref in plan["references"]}
    check([labels[rid] for rid in plan["order"]] == case["order"], "引文按首次出现顺序编号")
    check([labels[rid] for rid in plan["uncited"]] == case["uncited"] and plan["unresolved"] == [],
          "未引用条目与未匹配锚点")
    report = (dest / "layout-report.md").read_text()
    check(all(f"新编号 [{n}] ← 原编号 {label}" in report for n, label in enumerate(case["order"], 1)) and
          f"未找到锚点的参考文献：{len(case['uncited'])}" in report, "处理报告与预期编号一致")
    # Generate page evidence even when an OOXML validation fails.
    validate_pdf(dest, case, expected, manifest, result, check)
    validate_docx(dest, source, case, expected, check)


def execute_case(client, args, root, item):
    case_id, case, template, expected, repeat = item
    key = f"{case_id}-{template}-r{repeat:02}"
    dest = root / "runs" / key
    dest.mkdir(parents=True)
    source = root / "sources" / f"{case_id}.docx"
    result = {"case": case_id, "template": template, "repeat": repeat, "directory": key,
              "failures": [], "pages": []}
    try:
        download_case(client, args, case_id, template, source, dest)
    except (RuntimeError, ValueError, OSError, KeyError, StopIteration) as exc:
        result["collection_error"] = f"{type(exc).__name__} · {exc}"
    evaluate_case(root, result, case, expected)
    print(f"{key} · {len(result['pages'])} 页 · {len(result['failures'])} 项失败", flush=True)
    return result


def evaluate_case(root, result, case, expected):
    dest = root / "runs" / result["directory"]
    source = root / "sources" / f"{result['case']}.docx"
    result["failures"], result["pages"] = [], []
    if result.get("collection_error"):
        result["failures"].append(result["collection_error"])
    else:
        try:
            for page in dest.glob("page-*.png"):
                page.unlink()
            verify(dest, source, case, result["template"], expected,
                   load(dest / "job.json"), load(dest / "reviews.json"), result)
        except (ValueError, OSError, KeyError, etree.XMLSyntaxError, subprocess.SubprocessError) as exc:
            result["failures"].append(f"{type(exc).__name__} · {exc}")
    write_json(dest / "checks.json", result)


def visual_gallery(root, results):
    sections = []
    for result in results:
        key = result["directory"]
        images = "".join(
            f'<a href="runs/{key}/{page["file"]}"><img loading="lazy" src="runs/{key}/{page["file"]}" '
            f'alt="{escape(key)} · 第 {number} 页"></a>'
            for number, page in enumerate(result["pages"], 1)
        )
        sections.append(f'<section><h2>{escape(key)}</h2><p><a href="runs/{key}/document.pdf">PDF</a> · '
                        f'<a href="runs/{key}/checks.json">数据检查</a></p><div>{images}</div></section>')
    (root / "gallery.html").write_text(
        '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>排版视觉检查</title>'
        '<style>body{font:16px system-ui;background:#edf1f5;margin:2rem;color:#182334}'
        'section{border-top:1px solid #bac6d4;margin:1.5rem 0}h2{font:600 18px system-ui}'
        'section div{display:flex;flex-wrap:wrap;gap:12px}img{width:min(400px,85vw);border:1px solid #bac6d4}</style>'
        '<h1>排版视觉检查</h1>' + "".join(sections), encoding="utf-8")


def run(args):
    suite = load(args.suite)
    cases = args.case or list(suite["cases"])
    templates = args.template or list(suite["templates"])
    matrix = [(case, suite["cases"][case], template, suite["templates"][template], repeat)
              for case in dict.fromkeys(cases) for template in dict.fromkeys(templates)
              for repeat in range(1, args.repeat + 1)]
    converter = converter_command()
    if not converter or any(not shutil.which(tool) for tool in ("pdftoppm", "pdftotext")):
        raise SystemExit("请安装 LibreOffice Writer 和 Poppler（pdftoppm、pdftotext）。")
    root = args.output.resolve()
    root.mkdir(parents=True, exist_ok=False)
    (root / "sources").mkdir()
    shutil.copyfile(args.suite, root / "expectations.json")
    for case in set(cases):
        make_source(suite["cases"][case], root / "sources" / f"{case}.docx")
    with TestClient(create_v2_app(root / "workspace")) as client:
        agents = require(client.get("/api/health")).json()["agents"]
        if not any(agent["id"] == args.agent and agent["available"] for agent in agents):
            raise SystemExit(f"请配置 {args.agent} CLI。")
        with ThreadPoolExecutor(max_workers=args.workers) as pool:
            tasks = [pool.submit(execute_case, client, args, root, item) for item in matrix]
            results = [task.result() for task in tasks]
    report = {"agent": args.agent, "model": args.model, "repeat": args.repeat,
              "libreoffice": subprocess.check_output([converter, "--version"], text=True).strip()}
    return summarize(root, report, results)


def summarize(root, report, results):
    stability = []
    for result in results:
        if result["repeat"] != 1:
            continue
        group = [r for r in results if (r["case"], r["template"]) == (result["case"], result["template"])]
        hashes = [[page["sha256"] for page in r["pages"]] for r in group]
        stable = len(group) > 1 and all(hashes) and all(row == hashes[0] for row in hashes[1:])
        stability.append({"case": result["case"], "template": result["template"], "identical_pages": stable,
                          "status": ("not_measured" if len(group) == 1 else "passed" if stable else "failed")})
    passed = all(not r["failures"] for r in results) and all(s["status"] != "failed" for s in stability)
    report.update(data_status="passed" if passed else "failed", runs=results, stability=stability)
    write_json(root / "data-report.json", report)
    visual_gallery(root, results)
    pages = {}
    for result in results:
        for page in result["pages"]:
            pages.setdefault(page["sha256"], {"file": f"runs/{result['directory']}/{page['file']}",
                                               "status": "pending", "notes": ""})
    review_path = root / "visual-review.json"
    previous = load(review_path) if review_path.is_file() else {"reviewer": "", "pages": {}}
    for page_hash, entry in pages.items():
        prior = previous["pages"].get(page_hash)
        if prior:
            entry.update(status=prior["status"], notes=prior["notes"])
    write_json(review_path, {"reviewer": previous["reviewer"], "pages": pages})
    (root / "acceptance.json").unlink(missing_ok=True)
    print(root / "data-report.json", flush=True)
    return 0 if passed else 1


def recheck(root):
    report, suite = load(root / "data-report.json"), load(root / "expectations.json")
    for result in report["runs"]:
        evaluate_case(root, result, suite["cases"][result["case"]], suite["templates"][result["template"]])
    return summarize(root, report, report["runs"])


def review(root):
    data = load(root / "data-report.json")
    visual = load(root / "visual-review.json")
    expected = {page["sha256"] for result in data["runs"] for page in result["pages"]}
    inspected = visual["pages"]
    complete = bool(visual["reviewer"].strip() and all(result["pages"] for result in data["runs"]) and
                    set(inspected) == expected and
                    all(entry["status"] in {"passed", "failed"} and entry["notes"].strip() and
                        digest(root / entry["file"]) == page_hash for page_hash, entry in inspected.items()))
    if not complete:
        status = "pending"
    else:
        status = "passed" if all(entry["status"] == "passed" for entry in inspected.values()) else "failed"
    final = {"data_status": data["data_status"], "visual_status": status, "reviewer": visual["reviewer"],
             "data_runs": len(data["runs"]), "data_runs_passed": sum(not result["failures"] for result in data["runs"]),
             "unique_pages": len(expected),
             "visual_pages_passed": sum(entry["status"] == "passed" for entry in inspected.values()) if complete else 0,
             "visual_pages_failed": sum(entry["status"] == "failed" for entry in inspected.values()) if complete else 0,
             "stability": data["stability"]}
    final["status"] = ("failed" if "failed" in (final["data_status"], status) else status)
    write_json(root / "acceptance.json", final)
    print(root / "acceptance.json")
    return 0 if final["status"] == "passed" else 1


def positive(value):
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("请输入正整数")
    return number


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    runner = commands.add_parser("run")
    runner.add_argument("--output", type=Path, required=True)
    runner.add_argument("--suite", type=Path, default=FIXTURES / "manuscripts.json")
    runner.add_argument("--agent", choices=["codex", "codebuddy"], default="codex")
    runner.add_argument("--model")
    runner.add_argument("--case", action="append")
    runner.add_argument("--template", action="append")
    runner.add_argument("--repeat", type=positive, default=2)
    runner.add_argument("--workers", type=positive, default=3)
    runner.add_argument("--timeout", type=positive, default=900)
    for action in ("recheck", "review"):
        commands.add_parser(action).add_argument("output", type=Path)
    args = parser.parse_args()
    if args.command == "run":
        return run(args)
    return (recheck if args.command == "recheck" else review)(args.output.resolve())


if __name__ == "__main__":
    raise SystemExit(main())

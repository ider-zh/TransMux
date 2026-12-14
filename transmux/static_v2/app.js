const $ = (id) => document.getElementById(id);
const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const state = {
  pid: null,
  projects: [],
  files: [],
  artifacts: [],
  reviews: [],
  reviewTarget: null,
  jobs: [],
  events: [],
  selected: new Map(),
  kind: "chat",
  stream: null,
  preview: null,
  templates: [],
  busy: false,
  generation: 0,
  reads: new AbortController(),
  refreshRequest: 0,
  previewRequest: 0,
  uploads: new Map(),
  usage: null,
  connected: false,
};
const labels = {
  style: "学习风格",
  glossary: "上传专有名词表",
  translate: "翻译文档",
  layout: "文档排版",
  factcheck: "事实核查",
  consistency: "一致性检查",
  factfix: "修订核查结果",
  chat: "对话",
};
const statuses = {
  queued: "排队等待",
  running: "Agent 正在工作",
  succeeded: "Agent 已完成",
  failed: "执行失败",
  needs_attention: "需处理",
  cancelled: "已停止",
  interrupted: "已中断",
  retried: "已重新提交",
  discarded: "已放弃",
};
const configs = {
  style: "翻译风格.md",
  requirements: "用户要求.md",
  terms: "术语规范.json",
  mappings: "翻译对照.json",
  people: "人名规范.json",
};
const terminal = new Set([
  "succeeded",
  "failed",
  "needs_attention",
  "cancelled",
  "interrupted",
  "retried",
  "discarded",
]);
function reportError(error) {
  if (error.name !== "AbortError") toast(error.message);
}
function toast(message) {
  $("toast").textContent = message;
  $("toast").hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => ($("toast").hidden = true), 6500);
}
async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      ...(options.body instanceof FormData
        ? {}
        : { "Content-Type": "application/json" }),
      ...options.headers,
    },
  });
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("服务器响应解析失败");
  }
  if (!response.ok)
    throw new Error(
      typeof data.detail === "string"
        ? data.detail
        : JSON.stringify(data.detail),
    );
  return data;
}
const base = () => `/api/projects/${state.pid}`;
function listen(id, event, fn) {
  $(id).addEventListener(event, async (e) => {
    try {
      await fn(e);
    } catch (error) {
      reportError(error);
    }
  });
}
function md(text) {
  return esc(text)
    .split("\n")
    .map((line) => {
      let content = line
        .replace(
          /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
          '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
        )
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/`([^`]+)`/g, "<code>$1</code>");
      if (/^### /.test(line)) return `<h3>${content.slice(4)}</h3>`;
      if (/^## /.test(line)) return `<h2>${content.slice(3)}</h2>`;
      if (/^# /.test(line)) return `<h1>${content.slice(2)}</h1>`;
      if (line.startsWith("&gt; "))
        return `<blockquote>${content.slice(5)}</blockquote>`;
      return `<div>${content || "<br>"}</div>`;
    })
    .join("");
}
function project() {
  return state.projects.find((p) => p.id === state.pid);
}
const libraryElement = $("agentLibrary");
async function loadProjects() {
  state.projects = await api("/api/projects");
  libraryElement.remove();
  $("workspaces").innerHTML = state.projects
    .map(
      (p) =>
        `<section class="agent-group" data-agent="${p.id}"><button data-project="${p.id}" class="${p.id === state.pid ? "active" : ""}" aria-expanded="${p.id === state.pid}">◻ &nbsp;${esc(p.name)}</button><div class="agent-children" data-library-host="${p.id}" hidden></div></section>`,
    )
    .join("");
  mountAgentLibrary();
  $("workspaces")
    .querySelectorAll("[data-project]")
    .forEach(
      (el) =>
        (el.onclick = () =>
          selectProject(el.dataset.project).catch((e) => reportError(e))),
    );
}
function mountAgentLibrary() {
  const host = document.querySelector(`[data-library-host="${state.pid}"]`);
  document.querySelectorAll("[data-library-host]").forEach(el => el.hidden = el !== host);
  document.querySelectorAll("[data-project]").forEach(el => {
    el.classList.toggle("active", el.dataset.project === state.pid);
    el.setAttribute("aria-expanded", String(el.dataset.project === state.pid));
  });
  if (host) host.append(libraryElement);
  else $("workspaces").after(libraryElement);
  libraryElement.hidden = !host;
}
async function selectProject(pid) {
  if (state.preview?.dirty && !confirm("放弃未保存的编辑？")) return;
  $("libraryDialog").close();
  $("styleRulesDialog").close();
  const generation = ++state.generation;
  state.reads.abort();
  state.reads = new AbortController();
  clearTimeout(refreshTimer);
  refreshTimer = null;
  refreshNeeded = false;
  state.stream?.close();
  state.pid = pid;
  document.body.removeAttribute("data-awaiting-agent");
  state.selected.clear();
  state.events = [];
  state.reviewEvents = [];
  state.jobs = [];
  state.files = [];
  state.artifacts = [];
  state.reviews = [];
  state.reviewTarget = null;
  state.usage = null;
  state.connected = false;
  renderAgentStatus();
  $("consistencySource").value = "";
  state.busy = false;
  closePreview(true);
  document.querySelectorAll("dialog[open]").forEach((el) => el.close());
  $("feed").innerHTML = '<p class="hint">正在加载工作空间…</p>';
  $("tree").innerHTML = "";
  $("resources").innerHTML = "";
  $("outputs").innerHTML = "";
  $("agentLibrary").hidden = false;
  $("referenceHint").hidden = true;
  $("toast").hidden = true;
  setTask("chat");
  renderAttachments();
  renderUploads();
  localStorage.setItem("transmux-v2-workspace", pid);
  if (!project()) await loadProjects();
  if (generation !== state.generation) return;
  document
    .querySelectorAll("[data-project]")
    .forEach((el) => el.classList.toggle("active", el.dataset.project === pid));
  mountAgentLibrary();
  const p = project();
  $("workspaceName").textContent = p.name;
  const info = `${p.target_language === "en" ? "English" : "简体中文"} · 单一对话`;
  $("workspaceInfo").textContent = info;
  $("agentLabel").textContent = p.agent;
  $("model").innerHTML =
    `<option value="${esc(p.model || "")}">${esc(p.model || "Agent 默认模型")}</option>`;
  $("model").disabled = true;
  api(`/api/agents/${p.agent}/models?refresh=true`, { signal: state.reads.signal })
    .then((data) => {
      if (generation !== state.generation) return;
      const models = [
        ...new Set([...(data.models || []), ...(p.model ? [p.model] : [])]),
      ];
      $("model").innerHTML =
        '<option value="">Agent 默认模型</option>' +
        models
          .map((m) => `<option value="${esc(m)}">${esc(m)}</option>`)
          .join("");
      $("model").value = p.model || "";
      $("model").title = data.warning || "已从 Agent 获取模型列表";
      if (data.warning) toast(data.warning);
    })
    .catch(reportError)
    .finally(() => {
      if (generation === state.generation) $("model").disabled = false;
    });
  const history = api(base() + "/events?tail=true", {
    signal: state.reads.signal,
  });
  const [, events, reviewEvents] = await Promise.all([refresh(), history,
    api(base() + "/events?tail=true&kind=translation_review", {signal: state.reads.signal}),
  ]);
  if (generation !== state.generation) return;
  state.events = events;
  state.reviewEvents = [...new Map([...reviewEvents, ...events.filter((e) => e.kind === "translation_review")]
    .map((event) => [event.id, event])).values()].sort((a, b) => a.id - b.id);
  renderFeed();
  state.stream = new EventSource(
    base() + "/stream?after=" + (events.at(-1)?.id || 0),
  );
  state.stream.onmessage = (e) => {
    if (generation !== state.generation) return;
    const event = JSON.parse(e.data);
    if (state.events.some((x) => x.id === event.id)) return;
    state.events.push(event);
    state.events = state.events.slice(-600);
    if (event.kind === "translation_review" && !state.reviewEvents.some((x) => x.id === event.id)) {
      state.reviewEvents.push(event);
    }
    const job = state.jobs.find((j) => j.id === event.job);
    if (job && event.kind === "phase") job.progress = event.text;
    if (event.kind === "agent" || (job && event.kind === "phase")) {
      scheduleRefresh(false);
    } else scheduleRefresh(true);
  };
  state.stream.onopen = () => {
    if (generation === state.generation) { state.connected = true; renderAgentStatus(); $("workspaceInfo").textContent = info; }
  };
  state.stream.onerror = () => {
    if (generation === state.generation) { state.connected = false; renderAgentStatus(); $("workspaceInfo").textContent = "连接正在恢复 · 已保存的任务继续执行"; }
  };
}
let refreshTimer;
let refreshNeeded = false;
function scheduleRefresh(fetchData = true) {
  refreshNeeded ||= fetchData;
  if (refreshTimer) return;
  const generation = state.generation;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (generation !== state.generation) return;
    const needed = refreshNeeded;
    refreshNeeded = false;
    if (needed) refresh().catch(reportError);
    else renderFeed();
  }, 300);
}
async function refresh() {
  if (!state.pid) return;
  const generation = state.generation;
  const request = ++state.refreshRequest;
  const options = { signal: state.reads.signal };
  const [jobs, files, reviews, usage] = await Promise.all([
    api(base() + "/jobs", options),
    api(base() + "/files", options),
    api(base() + "/reviews", options),
    api(base() + "/usage", options),
  ]);
  if (generation !== state.generation || request !== state.refreshRequest)
    return;
  state.jobs = jobs;
  state.files = files;
  state.reviews = reviews;
  state.usage = usage;
  if ($("settingsDialog").open) renderAgentUsage();
  renderConsistencySource();
  renderStyleChoice();
  renderFeed();
  renderTree();
  renderTaskSummary();
  updateScope();
  $("referenceHint").hidden = files.some((f) => f.is_reference);
  if ($("guideDialog").open) renderGuide();
}
function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
function detailsText(event) {
  if (event.kind === "phase") {
    const p = parse(event.text);
    return p ? `${p.title} · ${p.detail}` : event.text;
  }
  if (event.kind === "agent") {
    const a = parse(event.text);
    if (!a) return event.text;
    if (a.type === "stream_event")
      return a.event?.delta?.text || a.event?.content_block?.text || "";
    const item = a.item || {};
    if (item.text) return item.text;
    if (item.command)
      return `$ ${item.command}\n${item.aggregated_output || ""}`;
    if (a.message?.content)
      return a.message.content
        .map(
          (x) =>
            x.text || [x.type, x.name, JSON.stringify(x.input || {})].join(" "),
        )
        .join("\n");
    if (a.type === "result")
      return a.is_error ? String(a.errors || a.result) : "Agent 返回结果";
    return a.type + (item.type ? " · " + item.type : "");
  }
  return event.text;
}
function paragraphProblem(job) {
  return job.kind === "translate" && /Cannot restructure protected blocks or cross structural boundaries|Keep one translated paragraph per original paragraph/.test(job.result || "");
}
function translationReviewCard(events, jobId, expanded, recoverable) {
  const rounds = events.filter((e) => e.job === jobId && e.kind === "translation_review")
    .map((e) => ({id: e.id, ...parse(e.text)})).filter((round) => Array.isArray(round.open));
  if (!rounds.length) return "";
  return `<section class="translation-review-card" aria-label="审校记录"><h3>审校记录</h3>${rounds.map((round) =>
    `<details class="review-round" data-review-round="${round.id}" ${expanded.has(String(round.id)) ? "open" : ""}><summary>${esc(round.document)} · 第 ${round.batch} 批 · 第 ${round.round} 轮 · ${round.passed ? "通过" : "待修订"} · 新增 ${round.added.length} · 已修复 ${round.resolved.length} · 待修 ${round.open.length}</summary>
      ${[...round.open.map((row) => [row, round.added.some((added) => added.id === row.id) ? "发现问题" : "继续复核"]),
         ...round.resolved.map((row) => [row, "已修复"])].map(([row, status]) => `<div class="review-finding">
        <strong>${esc(row.paragraph)} · ${status}</strong>
        <p>${esc(row.reason)}</p><p>验收条件 · ${esc(row.acceptance)}</p>
        <blockquote>原文 · ${esc(row.source_quote)}</blockquote>
        ${row.draft_quote ? `<blockquote>发现时译文 · ${esc(row.draft_quote)}</blockquote>` : ""}
        ${recoverable && round === rounds.at(-1) && status !== "已修复"
          ? `<button data-retry-revision="${jobId}" data-review-paragraph="${esc(row.paragraph)}">补充修订意见</button>` : ""}
      </div>`).join("")}
      ${round.issues.map((issue) => `<p>整批问题 · ${esc(issue)}</p>`).join("")}
      ${round.suggestions.map((suggestion) => `<p>建议 · ${esc(suggestion)}</p>`).join("")}
    </details>`).join("")}</section>`;
}
function resultText(job) {
  const data = parse(job.result);
  if (paragraphProblem(job)) {
    const batch = job.result.match(/第 (\d+) 批/)?.[1];
    return `${batch ? `第 ${batch} 批 · ` : ""}译文的分段与原文结构冲突。查看冲突段落后，可添加意见并按原结构重试。`;
  }
  if (!data) return job.result || "";
  return (
    data.message ||
    data.answer ||
    (job.kind === "translate"
      ? "翻译与审校完成"
      : JSON.stringify(data, null, 2))
  );
}
function renderFeed() {
  renderAgentStatus();
  if (!state.jobs.length) {
    $("feed").innerHTML =
      '<div class="welcome"><div class="mark">T</div><h1>上传文档，选择任务</h1></div>';
    $("feed").insertAdjacentHTML("beforeend", state.reviews.map(historyReview).join(""));
    bindReviewActions($("feed"));
    renderReviewCards();
    return;
  }
  const feed = $("feed"),
    bottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 120;
  const opened = new Set(
    [...feed.querySelectorAll("details[open][data-job]")].map((el) => el.dataset.job),
  );
  const positions = new Map(
    [...feed.querySelectorAll(".steps")].map((el) => [
      el.dataset.steps,
      el.scrollTop,
    ]),
  );
  const expandedReviews = new Set([...feed.querySelectorAll("[data-review-round][open]")].map((el) => el.dataset.reviewRound));
  feed.innerHTML = [...state.jobs]
    .reverse()
    .map((job) => {
      const payload = parse(job.payload) || {},
        progress = parse(job.progress) || {};
      const events = state.events
        .filter(
          (e) => e.job === job.id && !["user", "succeeded", "translation_review"].includes(e.kind),
        )
        .slice(-100);
      const summary =
        job.state === "running"
          ? progress.title || "Agent 正在工作"
          : statuses[job.state];
      const isActive = !terminal.has(job.state);
      const styleRevision = job.kind === "chat" && job.state === "needs_attention" &&
        state.reviews.some((review) => review.id === payload.review_id && review.kind === "style");
      const recoverable = ["needs_attention", "failed", "interrupted"].includes(job.state) &&
        ["chat", "translate", "style", "glossary", "layout", "consistency", "factcheck", "factfix"].includes(job.kind);
      const reviewDecision = job.kind === "translate" && job.state === "needs_attention" && !paragraphProblem(job) &&
        /仍未通过审校|修订未产生变化|未提供可执行问题/.test(job.result || "");
      const recovery = recoverable
        ? `<div class="revision-recovery">${reviewDecision
          ? `<button class="primary" data-retry-revision="${job.id}" data-continue-review>继续审校</button>${state.templates.some((template) => template.id === "translate" && template.keep_full_translation)
            ? `<button data-keep-translation="${job.id}">保留当前译文</button>` : ""}` : ""}
          <button ${reviewDecision ? "" : 'class="primary"'} data-retry-revision="${job.id}">${styleRevision
          ? "重新修订" : paragraphProblem(job) ? "查看段落并重试" : job.kind === "translate" ? "添加意见并重试" : "重新提交"}</button><button data-discard-revision="${job.id}">${styleRevision ? "放弃" : "忽略并结束"}</button></div>`
        : "";
      return `<article class="message user">${esc(payload.message || labels[job.kind])}${payload._style_name ? `<div class="hint">使用风格：${esc(payload._style_name)}</div>` : ""}${payload._glossary_name ? `<div class="hint">使用词表：${esc(payload._glossary_name)}</div>` : ""}${(payload.file_ids || []).map((id) => `<div class="hint">▤ ${esc(state.files.find((f) => f.id === id)?.name || "附件")}</div>`).join("")}</article><article class="message assistant"><div class="assistant-label">${esc(project()?.agent || "Agent")} · ${esc(labels[job.kind] || job.kind)}</div><details class="work-status ${job.state}" data-job="${job.id}" ${opened.has(job.id) ? "open" : ""}><summary><span class="dot"></span>${esc(summary)}<span class="elapsed" data-start="${job.created}" data-active="${isActive}">${isActive ? Math.max(0, Math.floor(Date.now() / 1000 - job.created)) + "s" : ""}</span></summary><div class="steps" data-steps="${job.id}">${progress.detail ? `<div class="step">${esc(progress.detail)}</div>` : ""}${events
        .filter((e) => detailsText(e))
        .map(
          (e) =>
            `<div class="step">${esc(detailsText(e).slice(0, 4000))}</div>`,
        )
        .join(
          "",
        )}${isActive ? `<button data-cancel="${job.id}">停止任务</button>` : ""}</div></details>${translationReviewCard(state.reviewEvents, job.id, expandedReviews, recoverable)}${job.result ? `<div class="result">${esc(resultText(job))}</div>` : ""}${recovery}${terminal.has(job.state) ? usageLine(job.id) : ""}${state.reviews.filter(r => r.job === job.id).map(historyReview).join("")}${job.kind === "factcheck" && job.state === "succeeded" && state.jobs[0].id === job.id ? `<button class="primary" data-accept="${job.id}">是，生成修订副本</button>` : ""}</article>`;
    })
    .join("");
  feed.querySelectorAll("[data-cancel]").forEach(
    (el) =>
      (el.onclick = () =>
        api(base() + `/jobs/${el.dataset.cancel}/cancel`, { method: "POST" })
          .then(refresh)
          .catch((e) => reportError(e))),
  );
  feed.querySelectorAll("[data-retry-revision]").forEach((button) => {
    button.onclick = async () => {
      const job = state.jobs.find((row) => row.id === button.dataset.retryRevision);
      if (!job) return;
      const generation = state.generation;
      const continueReview = button.hasAttribute("data-continue-review");
      $("revisionRetryForm").dataset.job = job.id;
      $("revisionRetryForm").dataset.action = continueReview ? "continue_review" : "retry";
      $("extraReviewRoundsLabel").hidden = !continueReview;
      $("extraReviewRounds").disabled = !continueReview;
      $("extraReviewRounds").value = "2";
      $("revisionRetryTitle").textContent = continueReview ? "继续审校" : job.kind === "translate" ? "修订并重新审校"
        : button.textContent === "重新修订" ? "重新修订风格" : `重新提交 · ${labels[job.kind]}`;
      $("revisionRetryMessage").value = parse(job.payload)?.message || "";
      if (button.dataset.reviewParagraph) {
        $("revisionRetryMessage").value += `\n针对 ${button.dataset.reviewParagraph} 的修订意见：`;
      }
      $("revisionRetryMessage").required = job.kind === "chat";
      $("revisionPreserveLabel").hidden = job.kind !== "translate" || continueReview;
      $("revisionPreserveParagraphs").checked = paragraphProblem(job) || !!parse(job.payload)?.preserve_paragraphs;
      const problem = $("revisionProblem");
      problem.hidden = !job.result;
      problem.textContent = resultText(job);
      $("revisionRetryError").textContent = "";
      $("confirmRevisionRetry").disabled = false;
      $("cancelRevisionRetry").disabled = false;
      $("revisionRetryDialog").showModal();
      if (paragraphProblem(job)) {
        try {
          const { structure } = await api(base() + `/jobs/${job.id}/recovery`);
          if (generation !== state.generation || !$("revisionRetryDialog").open ||
              $("revisionRetryForm").dataset.job !== job.id || !structure?.groups.length) return;
          problem.innerHTML = `<p>${esc(structure.file || "")} · 第 ${structure.batch} 批</p>` +
            structure.groups.map((group) => `<details open><summary>原文 ${group.source_count} 段 → 草稿 ${group.draft_count} 段</summary>
              <div class="recovery-comparison">
                <div>${group.source.map((row) => `<p><strong>原文第 ${row.position} 段${row.kind === "heading" ? " · 标题" : ""}</strong><br>${esc(row.text)}</p>`).join("")}</div>
                <div>${group.draft.map((text, index) => `<p><strong>草稿段落 ${index + 1}</strong><br>${esc(text)}</p>`).join("")}</div>
              </div></details>`).join("");
        } catch (error) {
          if (generation === state.generation && $("revisionRetryDialog").open &&
              $("revisionRetryForm").dataset.job === job.id) reportError(error);
        }
      }
    };
  });
  feed.querySelectorAll("[data-keep-translation]").forEach((button) => {
    button.onclick = async () => {
      if (!confirm("保留当前批次的译文并继续翻译剩余内容。全文翻译完成后生成待审核 DOCX。")) return;
      const generation = state.generation;
      button.disabled = true;
      try {
        await resolveRevision(button.dataset.keepTranslation, {action: "keep_draft"});
        if (generation === state.generation) await refresh();
      } catch (error) {
        if (generation === state.generation) reportError(error);
        button.disabled = false;
      }
    };
  });
  feed.querySelectorAll("[data-discard-revision]").forEach((button) => {
    button.onclick = async () => {
      const generation = state.generation;
      button.disabled = true;
      try {
        await resolveRevision(button.dataset.discardRevision, { action: "discard" });
        if (generation === state.generation) await refresh();
      } catch (error) {
        reportError(error);
        button.disabled = false;
      }
    };
  });
  feed
    .querySelectorAll("[data-preview]")
    .forEach(
      (el) =>
        (el.onclick = () =>
          openFile(el.dataset.preview).catch((e) => reportError(e))),
    );
  feed
    .querySelectorAll("[data-config]")
    .forEach(
      (el) =>
        (el.onclick = () =>
          openConfig(el.dataset.config).catch((e) => reportError(e))),
    );
  feed.querySelectorAll("[data-accept]").forEach(
    (el) =>
      (el.onclick = async () => {
        el.disabled = true;
        try {
          await api(base() + "/messages", {
            method: "POST",
            body: JSON.stringify({
              message: "是",
              report_job: el.dataset.accept,
            }),
          });
          await refresh();
        } catch (e) {
          toast(e.message);
          el.disabled = false;
        }
      }),
  );
  feed.insertAdjacentHTML("beforeend", state.reviews.filter(r => !state.jobs.some(j => j.id === r.job)).map(historyReview).join(""));
  bindReviewActions(feed);
  for (const el of feed.querySelectorAll(".steps"))
    el.scrollTop = positions.get(el.dataset.steps) || 0;
  renderReviewCards();
  if (bottom) feed.scrollTop = feed.scrollHeight;
}
function resolveRevision(id, body) {
  return api(base() + `/jobs/${id}/resolve`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}
listen("revisionRetryForm", "submit", async (event) => {
  event.preventDefault();
  const generation = state.generation;
  const message = $("revisionRetryMessage").value.trim();
  if (!message && $("revisionRetryMessage").required) {
    $("revisionRetryError").textContent = "请输入修改要求";
    $("revisionRetryMessage").focus();
    return;
  }
  const button = $("confirmRevisionRetry");
  if (button.disabled) return;
  button.disabled = true;
  $("cancelRevisionRetry").disabled = true;
  $("revisionRetryError").textContent = "";
  try {
    await resolveRevision(event.currentTarget.dataset.job, {
      action: event.currentTarget.dataset.action || "retry", message,
      preserve_paragraphs: $("revisionPreserveParagraphs").checked,
      rounds: $("extraReviewRounds").valueAsNumber,
    });
    if (generation !== state.generation) return;
    $("revisionRetryDialog").close();
    await refresh();
    $("feed").scrollTop = $("feed").scrollHeight;
  } catch (error) {
    if (generation === state.generation) {
      if ($("revisionRetryDialog").open) $("revisionRetryError").textContent = error.message;
      else reportError(error);
    }
  } finally {
    if (generation === state.generation) {
      button.disabled = false;
      $("cancelRevisionRetry").disabled = false;
    }
  }
});
listen("revisionRetryDialog", "cancel", (event) => {
  if ($("confirmRevisionRetry").disabled) event.preventDefault();
});
function renderGlossaryChoice() {
  const choices = state.reviews.filter(
    (r) =>
      r.kind === "glossary" &&
      r.status === "approved" &&
      !state.reviews.some(
        (n) =>
          n.root === r.root && n.status === "approved" && n.version > r.version,
      ),
  );
  const previous = $("glossaryChoice").value;
  $("glossaryChoiceLabel").hidden =
    state.kind !== "translate" || !choices.length;
  $("glossaryChoice").innerHTML = choices.length
    ? (choices.length > 1
        ? '<option value="">请选择已审核对照词表</option>'
        : "") +
      choices
        .map(
          (r) =>
            `<option value="${r.id}">${esc(r.name)} · v${r.version}</option>`,
        )
        .join("")
    : '<option value="">不使用对照词表</option>';
  if (choices.some((r) => r.id === previous))
    $("glossaryChoice").value = previous;
  $("glossaryChoice").disabled = choices.length <= 1;
}
function renderStyleChoice() {
  renderGlossaryChoice();
  const choices = state.reviews.filter(
    (r) =>
      r.kind === "style" &&
      r.status === "approved" &&
      !state.reviews.some(
        (n) =>
          n.root === r.root && n.status === "approved" && n.version > r.version,
      ),
  );
  const previous = $("styleChoice").value;
  $("styleChoiceLabel").hidden = state.kind !== "translate";
  $("styleChoice").innerHTML = choices.length
    ? (choices.length > 1 ? '<option value="">请选择已审核风格</option>' : "") +
      choices
        .map(
          (r) =>
            `<option value="${r.id}">${esc(r.name)} · v${r.version}</option>`,
        )
        .join("")
    : '<option value="generic">通用翻译风格（系统默认）</option>';
  if (choices.some((r) => r.id === previous)) $("styleChoice").value = previous;
  $("styleChoice").disabled = choices.length <= 1;
}
const reviewKinds = {style: "学习风格产出", translation: "翻译产出", layout: "排版产出", layout_report: "排版与引文处理报告", consistency: "一致性核查报告", glossary: "专有名词表", report: "其他报告"};
const reviewStatuses = {pending: "待审核", approved: "已通过", ignored: "已忽略"};
function historyReview(r) {
  const name = `${r.name} · v${r.version}`;
  return `<section class="history-review ${r.status}" data-history-review="${r.id}" aria-label="${esc(reviewKinds[r.kind])}：${esc(name)}"><span class="review-state">${esc(reviewStatuses[r.status])}</span><span class="review-filename" title="${esc(name)}">${esc(name)}</span><div class="review-actions"><button data-review-preview="${r.file_id}">预览</button>${r.status === "pending" ? `<button class="primary" data-review-approve="${r.id}">${r.kind === "style" ? "逐条审核风格" : r.kind === "translation" ? "原文对照审核" : "审核通过"}</button><button data-review-ignore="${r.id}">忽略</button>${["style", "glossary", "translation"].includes(r.kind) ? `<button data-review-edit="${r.id}">提出修改</button>` : ""}` : r.status === "ignored" ? `<button data-review-restore="${r.id}">恢复审核</button>` : ""}<button data-review-attach="${r.file_id}">附加到本次任务</button></div></section>`;
}
function bindReviewActions(root) {
  root.querySelectorAll('[data-review-attach]').forEach(el => el.onclick = () => {
    state.selected.set(el.dataset.reviewAttach, 'document');
    renderAttachments();
    showTaskWarning('');
    toast('已附加到本次任务，请选择任务模板');
  });
  root.querySelectorAll("[data-review-preview]").forEach(el => el.onclick = () => openFile(el.dataset.reviewPreview).catch(reportError));
  root.querySelectorAll("[data-review-edit]").forEach(el => el.onclick = () => selectReview(el.dataset.reviewEdit));
  for (const action of ["approve", "ignore", "restore"]) root.querySelectorAll(`[data-review-${action}]`).forEach(el => el.onclick = async () => {
    if (action === "approve" && state.reviews.find(r => r.id === el.dataset.reviewApprove)?.kind === "style") {
      openStyleRules(el.dataset.reviewApprove).catch(reportError);
      return;
    }
    if (action === "approve" && state.reviews.find(r => r.id === el.dataset.reviewApprove)?.kind === "translation") {
      const review = state.reviews.find(r => r.id === el.dataset.reviewApprove);
      openFile(review.file_id).catch(reportError);
      return;
    }
    const generation = state.generation;
    el.disabled = true;
    try {
      await api(base() + `/reviews/${el.getAttribute(`data-review-${action}`)}/${action}`, {method: "POST", body: "{}"});
      if (generation !== state.generation) return;
      await refresh();
      toast({approve: "该版本已人工审核通过", ignore: "已忽略，文件和历史记录保留", restore: "已恢复到待审核"}[action]);
    } catch (e) { reportError(e); el.disabled = false; }
  });
}
function renderReviewCards() {
  const box = $("outputs");
  box.innerHTML = ["pending", "approved", "ignored"].map(status => {
    const rows = state.reviews.filter(r => r.status === status);
    if (!rows.length) return "";
    const groups = Object.entries(reviewKinds).map(([kind, title]) => {
      const entries = rows.filter(r => r.kind === kind);
      if (!entries.length) return "";
      return `<section class="output-group" data-output-kind="${kind}"><h3>${title}<span>${entries.length}</span></h3>${entries.map(r => `<article class="review-card" data-output="${r.file_id}"><strong class="output-filename" title="${esc(r.name)} · v${r.version} · ${reviewStatuses[r.status]}">${esc(r.name)} <small>· v${r.version}</small></strong><div class="output-actions"><button data-review-preview="${r.file_id}">预览</button><button data-review-attach="${r.file_id}">附加到本次任务</button><a href="${base()}/files/${r.file_id}/download" download>下载</a>${status === "pending" ? `<button data-review-jump="${r.id}">前往审核</button>` : status === "ignored" ? `<button data-review-restore="${r.id}">恢复审核</button>` : ""}</div></article>`).join("")}</section>`;
    }).join("");
    return status === "ignored" ? `<details class="output-status ignored" data-output-status="ignored"><summary>已忽略 · ${rows.length}</summary>${groups}</details>` : `<section class="output-status ${status}" data-output-status="${status}"><h2>${status === "pending" ? "待审核" : "已通过"}<span>${rows.length}</span></h2>${groups}</section>`;
  }).join("") || '<div class="empty">任务完成后，产出会显示在这里</div>';
  bindReviewActions(box);
  box.querySelectorAll("[data-review-jump]").forEach(el => el.onclick = () => {
    const card = document.querySelector(`[data-history-review="${el.dataset.reviewJump}"]`);
    card?.scrollIntoView({behavior: "smooth", block: "center"});
    card?.querySelector("button")?.focus({preventScroll: true});
  });
}
function renderAgentStatus() {
  const running = state.jobs.filter(j => j.state === "running");
  const queued = state.jobs.filter(j => j.state === "queued");
  const pending = state.reviews.filter(r => r.status === "pending");
  let status = "idle", label = "空闲";
  if (!state.pid) label = "未选择 Agent";
  else if (!state.connected) { status = "connecting"; label = "连接中"; }
  else if (running.length) { status = "running"; const job = running[0], progress = parse(job.progress) || {};
    const phases = {translate: '翻译中', style: '学习风格中', layout: '排版中', consistency: '一致性检查中', glossary: '提取专有名词中', chat: '处理中', revise: '修订中'};
    label = `${progress.title || phases[job.kind] || '处理中'}${queued.length ? ` · 排队 ${queued.length}` : ''}`; }
  else if (queued.length) { status = "running"; label = `排队 ${queued.length}`; }
  else if (pending.length) { status = "review"; label = `待审核 ${pending.length}`; }
  else if (["failed", "needs_attention", "interrupted"].includes(state.jobs[0]?.state)) { status = "attention"; label = "需处理"; }
  $("agentStatus").dataset.state = status;
  const progress = running.length ? parse(running[0].progress) || {} : {};
  const detail = running.length ? (progress.detail || 'Agent 正在执行任务') : '';
  $('agentStatus').innerHTML = `<span class="status-copy"><strong>${esc(label)}</strong>${detail ? `<small>${esc(detail)}</small>` : ''}</span>`;
  $("agentStatus").title = running.length ? (parse(running[0].progress)?.title || "Agent 正在执行任务") : label;
}
const number = value => Number(value || 0).toLocaleString("zh-CN");
const money = value => `¥${Number(value || 0).toFixed(6)}`;
function usageLine(jid) {
  const u = state.usage?.jobs[jid];
  if (!u || (!u.reported_calls && (u.calls || !u.tracking))) return '<div class="task-usage">Token 用量待记录</div>';
  const partial = u.incomplete_calls || !u.tracking;
  return `<div class="task-usage" data-usage-job="${jid}"><strong>${number(u.total_tokens)} Token · 预估 ${money(u.estimated_cny)}</strong><span>输入 ${number(u.input_tokens)}（缓存 ${number(u.cached_input_tokens)}） · 输出 ${number(u.output_tokens)} · Kimi K3 标准${partial ? " · 部分用量" : ""}</span></div>`;
}
function renderAgentUsage() {
  const u = state.usage?.total, p = state.usage?.pricing;
  if (!u || !p) { $("agentUsage").textContent = "正在读取用量…"; return; }
  $("agentUsage").innerHTML = `<h3>累计用量 · ${esc(project()?.name)}</h3><div class="usage-totals"><strong>${number(u.total_tokens)}<small>Token</small></strong><strong>${money(u.estimated_cny)}<small>统一费用预估</small></strong></div><p>输入 ${number(u.input_tokens)} · 其中缓存 ${number(u.cached_input_tokens)}<br>输出 ${number(u.output_tokens)} · ${number(u.calls)} 次引擎调用</p>${u.incomplete_calls || u.untracked_jobs ? '<p class="usage-warning">累计已记录的用量。</p>' : ''}<p class="hint">Kimi K3 / 每百万 Token：输入 ¥${p.input}、缓存命中 ¥${p.cached_input}、输出 ¥${p.output}。${esc(p.note)}<br><a href="${esc(p.source)}" target="_blank" rel="noopener noreferrer">官方价格</a> · 核对于 ${esc(p.checked_on)}</p>`;
}
function selectReview(id) {
  const row = state.reviews.find((r) => r.id === id);
  if (!row) return;
  setTask("chat");
  state.selected.clear();
  state.reviewTarget = id;
  if (row.kind === "translation") state.selected.set(row.file_id, "document");
  renderAttachments();
  $("reviewTarget").hidden = false;
  $("reviewTarget").textContent =
    `修改对象：${row.name} · v${row.version}（修改后生成待审核新版本）`;
  $("prompt").focus();
}
function fileTitle(file) {
  const review = state.reviews.find((r) => r.file_id === file.id);
  return (
    file.name +
    (review
      ? ` · v${review.version} · ${reviewStatuses[review.status]}`
      : "")
  );
}
function renderTree() {
  const previousGroups = new Set([...$("tree").querySelectorAll("details")].map(el => el.dataset.group));
  const closed = new Set([...$("tree").querySelectorAll("details:not([open])")].map(el => el.dataset.group));
  const root = {folders: new Map(), files: []};
  for (const file of state.files) {
    let node = root;
    const parts = file.path.split("/");
    parts.pop();
    for (const part of parts) {
      if (!node.folders.has(part)) node.folders.set(part, {folders: new Map(), files: []});
      node = node.folders.get(part);
    }
    node.files.push(file);
  }
  const fileRow = f => `<div class="file-row"><button data-file="${f.id}" title="${esc(f.path)}">▤ ${esc(fileTitle(f))}${f.is_reference ? ' <small class="hint">参考文档</small>' : ''}</button><button class="pick" data-pick="${f.id}" title="附加到本次任务">＋</button>${f.kind === "corpus" ? `<button class="pick" data-remove="${f.id}" title="删除参考语料">×</button>` : ""}</div>`;
  const folderLabels = {sources: "sources · 上传文档", corpus: "corpus · 参考文档", runs: "runs · 任务文件", outputs: "outputs · 译文", styles: "styles · 翻译风格", glossaries: "glossaries · 专有名词"};
  function folder(node, prefix = "") {
    return [...node.folders].sort(([a], [b]) => a.localeCompare(b)).map(([name, child]) => {
      const path = prefix + name;
      const label = folderLabels[name] || (/^[a-f0-9]{32}$/.test(name) ? name.slice(0, 8) + "…" : name);
      return `<details data-group="${esc(path)}" ${closed.has(path) || (!previousGroups.has(path) && !prefix && name === "runs") ? "" : "open"}><summary title="${esc(path)}">${esc(label)}</summary>${folder(child, path + "/")}</details>`;
    }).join("") + node.files.map(fileRow).join("");
  }
  $("tree").innerHTML = folder(root) || '<p class="empty">文档库为空，请先上传文件</p>';
  $("libraryCount").textContent = state.files.length;
  $("resources").innerHTML = `<details open><summary>翻译风格</summary>${state.files.filter(f => f.kind === "style").map(fileRow).join("") || '<p class="empty">通过“学习”积累翻译风格</p>'}<div class="file-row"><button data-config="requirements">用户要求.md</button></div></details><details open><summary>专有名词</summary>${state.files.filter(f => f.kind === "glossary").map(fileRow).join("") || '<p class="empty">上传专有名词表以积累翻译对照</p>'}<details><summary>已有术语与人名</summary>${Object.entries(configs).filter(([id]) => ["terms", "mappings", "people"].includes(id)).map(([id, label]) => `<div class="file-row"><button data-config="${id}">${label}</button></div>`).join("")}</details></details>`;
  $("tree").insertAdjacentHTML(
    "beforeend",
    `<details data-group="任务记录"><summary>任务记录 · 点击加载</summary>${state.artifacts.map((a) => `<div class="file-row"><button data-artifact="${esc(a.path)}" title="${esc(a.path)}">▤ ${esc(a.name)} · ${esc(a.path.split("/")[1].slice(0, 6))}</button></div>`).join("")}</details>`,
  );
  const records = $("tree").querySelector('[data-group="任务记录"]');
  records.ontoggle = async () => {
    if (!records.open || records.dataset.loaded) return;
    records.dataset.loaded = "true";
    const generation = state.generation;
    try {
      const artifacts = await api(base() + "/artifacts", {
        signal: state.reads.signal,
      });
      if (generation !== state.generation || !records.isConnected) return;
      records.querySelector("summary").textContent =
        `任务记录 · ${artifacts.length}`;
      records.querySelectorAll(".file-row").forEach((el) => el.remove());
      for (const a of artifacts) {
        const row = document.createElement("div");
        row.className = "file-row";
        const button = document.createElement("button");
        button.textContent = a.path;
        button.onclick = async () => {
          if (!previewAllowed()) return;
          try {
            const request = ++state.previewRequest;
            const url = base() + "/artifact/" + a.path;
            const response = await fetch(url, { signal: state.reads.signal });
            if (!response.ok) throw new Error("任务文件读取失败");
            const content = await response.text();
            if (
              generation !== state.generation ||
              request !== state.previewRequest
            )
              return;
            state.preview = {
              type: a.path.endsWith(".md") ? "md" : "json",
              content,
              name: a.name,
              download: url,
            };
            showPreview();
          } catch (e) {
            reportError(e);
          }
        };
        row.append(button);
        records.append(row);
      }
    } catch (e) {
      delete records.dataset.loaded;
      reportError(e);
    }
  };
  $("libraryDialog")
    .querySelectorAll("[data-file]")
    .forEach(
      (el) =>
        (el.onclick = () =>
          openFile(el.dataset.file).catch((e) => reportError(e))),
    );
  $("libraryDialog")
    .querySelectorAll("[data-config]")
    .forEach(
      (el) =>
        (el.onclick = () =>
          openConfig(el.dataset.config).catch((e) => reportError(e))),
    );
  $("libraryDialog")
    .querySelectorAll("[data-pick]")
    .forEach(
      (el) =>
        (el.onclick = () => {
          state.selected.set(el.dataset.pick, "document");
          renderAttachments();
        }),
    );
  $("libraryDialog")
    .querySelectorAll("[data-remove]")
    .forEach(
      (el) =>
        (el.onclick = async () => {
          if (!confirm("删除这份参考语料？下次更新风格将排除它的观察。"))
            return;
          try {
            const generation = state.generation;
            await api(base() + "/files/" + el.dataset.remove, {
              method: "DELETE",
            });
            if (generation !== state.generation) return;
            state.selected.delete(el.dataset.remove);
            await refresh();
            renderAttachments();
          } catch (e) {
            toast(e.message);
          }
        }),
    );
}
function renderConsistencySource() {
  const previousSource = $("consistencySource").value;
  $("consistencySource").innerHTML = '<option value="">自动使用项目译文的原文</option>' + state.files.filter(f => ["source", "corpus", "original", "manuscript"].includes(f.kind) && !f.path.startsWith("runs/")).map(f => `<option value="${f.id}">${esc(f.name)}</option>`).join("");
  if (state.files.some(f => f.id === previousSource)) $("consistencySource").value = previousSource;
}
function showTaskWarning(message) {
  $('taskWarning').textContent = message ? '⚠ ' + message : '';
  $('taskWarning').hidden = !message;
}
function validateTask() {
  if (!state.pid) throw new Error('请先创建或选择 Agent');
  if (state.uploads.get(state.pid)?.active) throw new Error('文件仍在上传或解析，请完成后选择任务');
  if (state.kind === 'chat') return;
  let ids = [...state.selected].filter(([, role]) => state.kind === 'glossary' || role === 'document').map(([id]) => id);
  if (!ids.length) throw new Error(`“${labels[state.kind]}”需要文档，请先上传文件或从文档库附加`);
  if (ids.some(id => !state.files.some(f => f.id === id))) throw new Error('所选文件已不存在，请重新从文档库附加');
  if (['layout', 'consistency', 'glossary'].includes(state.kind) && ids.length !== 1) throw new Error('本次任务请选择一份文档');
  if (state.kind === 'layout' && ids.some(id => {
    const file = state.files.find(f => f.id === id), review = state.reviews.find(r => r.file_id === id);
    return (review || ['output', 'edited', 'style', 'glossary'].includes(file.kind)) && review?.status !== 'approved';
  })) throw new Error('请先审核通过所选产出，再进行排版');
}
async function launchTemplate(kind) {
  if (state.busy) return;
  setTask(kind);
  try {
    validateTask();
    showTaskWarning('');
    if (['translate', 'layout', 'consistency'].includes(kind)) openTaskOptions();
    else await submitTask();
  } catch (e) { showTaskWarning(e.message); }
}
function setTask(kind) {
  showTaskWarning("");
  state.kind = kind;
  state.reviewTarget = null;
  $("reviewTarget").hidden = true;
  renderStyleChoice();
  const template = state.templates.find((t) => t.id === kind);
  $("prompt").value = template?.prompt || "";
  $("presetLabel").hidden = kind !== "layout";
  $("consistencySourceLabel").hidden = kind !== "consistency";
  renderConsistencySource();
  $("taskOptions").hidden = !["layout", "translate", "consistency"].includes(kind);
  renderTaskSummary();
  $("clearTask").hidden = kind === "chat";
  $("templates")
    .querySelectorAll("button")
    .forEach((el) => el.classList.toggle("active", el.dataset.kind === kind));
  updateScope();
}
function updateScope() {
  const selected = [...state.selected].filter(
    ([, role]) => role === "document",
  );
  $("scope").textContent = !selected.length
    ? "请上传文件，或从文档库、产出和对话历史附加本次处理的文件"
    : "本次处理所选文件 · 提交后清空附件";
}
function renderAttachments() {
  $("attachments").innerHTML = [...state.selected]
    .map(
      ([id, role]) =>
        `<div class="attachment"><span title="${esc(state.files.find((f) => f.id === id)?.name)}">▤ ${esc(state.files.find((f) => f.id === id)?.name || "附件")}</span><select data-role="${id}" aria-label="附件用途"><option value="document" ${role === "document" ? "selected" : ""}>文档</option><option value="glossary" ${role === "glossary" ? "selected" : ""}>词表</option></select><button data-unpick="${id}" aria-label="移除附件">×</button></div>`,
    )
    .join("");
  $("attachments")
    .querySelectorAll("[data-role]")
    .forEach(
      (el) =>
        (el.onchange = () => {
          state.selected.set(el.dataset.role, el.value);
          updateScope();
        }),
    );
  $("attachments")
    .querySelectorAll("[data-unpick]")
    .forEach(
      (el) =>
        (el.onclick = () => {
          state.selected.delete(el.dataset.unpick);
          renderAttachments();
        }),
    );
  updateScope();
}
function previewAllowed() {
  return !state.preview?.dirty || confirm("放弃未保存的编辑？");
}
function showPreview() {
  if (!$("previewDialog").open) $("previewDialog").showModal();
  $("preview").hidden = false;
  $("previewName").textContent = state.preview.name;
  $("historyButton").hidden = !state.preview.config;
  $("saveConfig").hidden = !state.preview.config;
  $("download").href = state.preview.download;
  const review = state.reviews.find(
    (r) => state.preview.download === base() + `/files/${r.file_id}/download`,
  );
  $("previewStyleRules").hidden = review?.kind !== "style";
  $("previewStyleRules").onclick = () => {
    if (review?.kind === "style") openStyleRules(review.id, true).catch(reportError);
  };
  $("reviseVersion").hidden = !review || !["style", "glossary", "translation"].includes(review.kind);
  $("reviseVersion").onclick = () => { if (review) { closePreview(); selectReview(review.id); } };
  $("translationReviewActions").hidden = state.preview.type !== "comparison" || review?.status !== "pending";
  $("approveTranslation").disabled = !state.preview.paragraphs?.length;
  for (const [id, action] of [["approveTranslation", "approve"], ["ignoreTranslation", "ignore"]]) {
    $(id).onclick = async () => {
      const preview = state.preview, generation = state.generation, url = base();
      $("approveTranslation").disabled = true;
      $("ignoreTranslation").disabled = true;
      try {
        await api(url + `/reviews/${review.id}/${action}`, {method: "POST", body: "{}"});
        if (action === "approve") saveGuidePreferences({ stopped: true });
        if (generation !== state.generation) return;
        if (state.preview === preview) closePreview();
        await refresh();
        toast(action === "approve" ? "译文已人工审核通过" : "已忽略，文件和历史记录保留");
      } catch (e) { reportError(e); }
      finally {
        if (state.preview === preview) {
          $("approveTranslation").disabled = !preview.paragraphs?.length;
          $("ignoreTranslation").disabled = false;
        }
      }
    };
  }
  $("ignoreTranslation").disabled = false;
  renderPreview(false, false);
}
async function openFile(id) {
  if (!previewAllowed()) return;
  const generation = state.generation;
  const request = ++state.previewRequest;
  const file = state.files.find((f) => f.id === id);
  const review = state.reviews.find(r => r.file_id === id);
  let data;
  if (review?.kind === "translation") {
    try {
      data = {...await api(base() + `/files/${id}/comparison`), type: "comparison"};
    } catch (e) {
      data = {type: "comparison", paragraphs: [], error: e.message};
    }
  } else data = await api(base() + `/files/${id}/preview`);
  if (generation !== state.generation || request !== state.previewRequest)
    return;
  state.preview = {
    ...data,
    glossary: file.kind === "glossary",
    name:
      file.name +
      (state.reviews.find((r) => r.file_id === id)?.status === "pending"
        ? " · 待审核草稿"
        : ""),
    download: base() + `/files/${id}/download`,
  };
  showPreview();
}
async function openConfig(name) {
  if (!previewAllowed()) return;
  const generation = state.generation;
  const request = ++state.previewRequest;
  const data = await api(base() + `/config/${name}`);
  if (generation !== state.generation || request !== state.previewRequest)
    return;
  state.preview = {
    ...data,
    type: ["terms", "mappings", "people"].includes(name) ? "json" : "md",
    config: name,
    name: configs[name],
    download: base() + `/config/${name}/download`,
    dirty: false,
  };
  showPreview();
}
function closePreview(force = false) {
  if (!force && !previewAllowed()) return;
  state.previewRequest++;
  state.preview = null;
  $("previewBody").replaceChildren();
  $("preview").hidden = true;
  $("previewDialog").close();
  $("tree").hidden = false;
}
function captureEdit() {
  const p = state.preview;
  if (!p?.config) return;
  const editor = $("configEditor");
  if (editor) p.content = editor.value;
}
function renderPreview(source, capture = true) {
  if (capture) captureEdit();
  const p = state.preview;
  if (!p) return;
  p.source = source;
  $("sourceTab").classList.toggle("active", source);
  $("renderTab").classList.toggle("active", !source);
  $("sourceTab").hidden = ["pdf", "document", "comparison"].includes(p.type);
  const body = $("previewBody");
  $("renderTab").textContent = p.type === "comparison" ? "原文对照" : "预览";
  if (p.type === "comparison") {
    if (!p.paragraphs.length) {
      body.innerHTML = `<p role="alert">${esc(p.error || "缺少段落对应记录")}。下载译文核对。</p>`;
      return;
    }
    const texts = (values, fallback) => (values || [fallback || ""]).map(text => `<p class="doc-paragraph">${esc(text)}</p>`).join("");
    body.innerHTML = `<div class="comparison-heading"><strong>原文 · ${esc(p.source_name)}</strong><strong>译文 · 当前版本</strong></div>` +
      p.paragraphs.map((row, i) => `<section class="comparison-group" aria-label="第 ${i + 1} 组"><div class="comparison-source"><small>原文 · 第 ${i + 1} 组</small>${texts(row.original_paragraphs, row.original)}</div><div class="comparison-target"><small>译文 · 第 ${i + 1} 组</small>${texts(row.translations, row.translation)}</div>${row.reason ? `<p class="comparison-reason">段落调整：${esc(row.reason)}</p>` : ""}</section>`).join("");
    return;
  }
  if (p.type === "pdf") {
    body.innerHTML = `<iframe title="PDF 预览" src="${esc(p.url)}"></iframe>`;
    return;
  }
  if (p.type === "document") {
    body.innerHTML = p.paragraphs
      .map(
        (text, i) =>
          `<p class="doc-paragraph"><small>${i + 1}</small>${esc(text)}</p>`,
      )
      .join("");
    return;
  }
  if (p.config && source) {
    body.innerHTML = `<textarea id="configEditor" aria-label="编辑 ${esc(p.name)}">${esc(p.content)}</textarea>`;
    $("configEditor").oninput = () => {
      p.dirty = true;
    };
    return;
  }
  if (p.config && p.type === "json" && !source) {
    renderTermTable();
    return;
  }
  if (source) {
    body.innerHTML = `<pre>${esc(p.content)}</pre>`;
    return;
  }
  if (p.type === "md") {
    if (p.glossary) {
      const decode = (value) => {
        const el = document.createElement("textarea");
        el.innerHTML = value.replace(/<br>/g, "\n");
        return esc(el.value).replace(/\n/g, "<br>");
      };
      const rows = p.content
        .split("\n")
        .filter((line) => line.startsWith("|"))
        .slice(2);
      body.innerHTML =
        '<h2>Translation Glossary</h2><table class="glossary-table"><thead><tr><th>原文</th><th>译文</th><th>适用语境</th></tr></thead><tbody>' +
        rows
          .map(
            (line) =>
              "<tr>" +
              line
                .split("|")
                .slice(1, -1)
                .map((cell) => "<td>" + decode(cell.trim()) + "</td>")
                .join("") +
              "</tr>",
          )
          .join("") +
        "</tbody></table>";
      return;
    }
    body.innerHTML = md(p.content);
    return;
  }
  if (p.type === "html") {
    body.innerHTML = '<iframe title="HTML 预览" sandbox=""></iframe>';
    body.firstChild.srcdoc = p.content;
    return;
  }
  body.innerHTML = `<pre>${esc(p.content)}</pre>`;
}
function renderTermTable() {
  const p = state.preview;
  const data = parse(p.content);
  if (!data?.rows) {
    $("previewBody").innerHTML = `<pre>${esc(p.content)}</pre>`;
    return;
  }
  const fields =
    p.config === "terms"
      ? ["term", "meaning", "usage"]
      : p.config === "mappings"
        ? ["original", "translation", "context"]
        : ["original", "translation", "aliases", "context"];
  const names = {
    term: "术语",
    meaning: "含义",
    usage: "使用规范",
    original: "原文",
    translation: "目标语言",
    context: "适用范围",
    aliases: "别名",
  };
  $("previewBody").innerHTML =
    `<div class="hint">直接编辑单元格。可从表格复制多行，在下方粘贴导入。</div><table><thead><tr>${fields.map((f) => `<th>${names[f]}</th>`).join("")}<th></th></tr></thead><tbody>${data.rows.map((row, i) => `<tr>${fields.map((f) => `<td><input data-row="${i}" data-field="${f}" aria-label="${names[f]}" value="${esc(row[f])}"></td>`).join("")}<td><button data-delete-row="${i}">×</button></td></tr>`).join("")}</tbody></table><button id="addRow">＋ 添加一行</button><details><summary>从表格粘贴导入</summary><p class="hint">列顺序：${fields.map((f) => names[f]).join("、")}，用 Tab 分隔。</p><textarea id="pasteTerms" aria-label="粘贴表格" style="min-height:100px;height:100px"></textarea><button id="importTerms">预览并合并</button></details>`;
  const save = () => {
    p.content = JSON.stringify(data, null, 2);
    p.dirty = true;
  };
  $("previewBody")
    .querySelectorAll("[data-row]")
    .forEach(
      (el) =>
        (el.oninput = () => {
          data.rows[Number(el.dataset.row)][el.dataset.field] = el.value;
          save();
        }),
    );
  $("previewBody")
    .querySelectorAll("[data-delete-row]")
    .forEach(
      (el) =>
        (el.onclick = () => {
          data.rows.splice(Number(el.dataset.deleteRow), 1);
          save();
          renderTermTable();
        }),
    );
  $("addRow").onclick = () => {
    data.rows.push({
      ...Object.fromEntries(fields.map((f) => [f, ""])),
      source: "User",
      origin: "manual",
    });
    save();
    renderTermTable();
  };
  $("importTerms").onclick = () => {
    for (const line of $("pasteTerms").value.trim().split("\n")) {
      if (!line.trim()) continue;
      const cells = line.split("\t");
      data.rows.push({
        ...Object.fromEntries(fields.map((f, i) => [f, cells[i] || ""])),
        source: "User",
        origin: "manual",
      });
    }
    save();
    renderTermTable();
  };
}
let modelRequest = 0;
let loadingCreateModels = false;
async function loadCreateModels(reset = false) {
  const request = ++modelRequest;
  const agent = $("createAgent").value;
  const previous = reset ? "" : $("createModel").value;
  loadingCreateModels = true;
  $("createModel").disabled = true;
  $("refreshCreateModels").disabled = true;
  $("createForm").querySelector(".primary").disabled = true;
  $("createModelsStatus").textContent = "正在从 Agent 获取模型…";
  $("createModel").innerHTML = '<option value="">沿用 Agent 默认模型</option>';
  try {
    const data = await api(`/api/agents/${agent}/models?refresh=true`);
    if (request !== modelRequest || agent !== $("createAgent").value) return;
    const entries = new Map((data.entries || []).map((m) => [m.id, m.name]));
    $("createModel").innerHTML += (data.models || [])
      .map(
        (id) =>
          `<option value="${esc(id)}">${esc(entries.get(id) && entries.get(id) !== id ? `${entries.get(id)} · ${id}` : id)}</option>`,
      )
      .join("");
    $("createModel").value = (data.models || []).includes(previous)
      ? previous
      : (data.models || [])[0] || "";
    $("createModelsStatus").textContent =
      data.warning || `已从 Agent 获取 ${(data.models || []).length} 个模型`;
  } catch (error) {
    if (request === modelRequest)
      $("createModelsStatus").textContent =
        "获取失败，可重试或沿用 Agent 默认模型";
  } finally {
    if (request === modelRequest) {
      loadingCreateModels = false;
      $("createModel").disabled = false;
      $("refreshCreateModels").disabled = false;
      $("createForm").querySelector(".primary").disabled = false;
    }
  }
}
let recommendedName = "";
function suggestAgentName() {
  const input = $("createForm").elements.name;
  if (input.value && input.value !== recommendedName) return;
  const language = $("createForm").elements.target_language.value === "en" ? "英译" : "中译";
  const engine = $("createAgent").selectedOptions[0].textContent;
  const baseName = `${engine} · ${language}助手`;
  let name = baseName, n = 2;
  while (state.projects.some(p => p.name === name)) name = `${baseName} ${n++}`;
  input.value = recommendedName = name;
}
listen("newWorkspace", "click", () => {
  suggestAgentName();
  $("createDialog").showModal();
  return loadCreateModels(true);
});
listen("createAgent", "change", () => { suggestAgentName(); return loadCreateModels(true); });
$("createForm").elements.target_language.addEventListener("change", suggestAgentName);
listen("refreshCreateModels", "click", () => loadCreateModels());
document
  .querySelectorAll("[data-close]")
  .forEach((el) => (el.onclick = () => el.closest("dialog").close()));
listen("createForm", "submit", async (e) => {
  e.preventDefault();
  if (loadingCreateModels) return;
  const data = Object.fromEntries(new FormData(e.target));
  const p = await api("/api/projects", {
    method: "POST",
    body: JSON.stringify(data),
  });
  $("createDialog").close();
  e.target.reset();
  await selectProject(p.id);
});
listen("model", "change", async () => {
  if (!state.pid) return;
  const current = project();
  const generation = state.generation;
  const p = await api(base(), {
    method: "PATCH",
    body: JSON.stringify({ model: $("model").value }),
  });
  Object.assign(current, p);
  if (generation !== state.generation) return;
  toast("模型已更新，运行中任务继续使用原模型");
});
listen("settings", "click", async () => {
  if (state.pid) {
    $("deleteName").value = "";
    $("settingsDialog").showModal();
    renderAgentUsage();
    const generation = state.generation;
    const usage = await api(base() + "/usage");
    if (generation === state.generation) { state.usage = usage; renderAgentUsage(); }
  }
});
listen("deleteWorkspace", "click", async () => {
  if ($("deleteName").value !== project()?.name)
    throw new Error("请输入完整Agent 名称");
  await api(base(), {
    method: "DELETE",
    body: JSON.stringify({ name: $("deleteName").value }),
  });
  state.stream?.close();
  localStorage.removeItem("transmux-v2-workspace");
  location.reload();
});
listen("attach", "click", () => {
  if (!state.pid) throw new Error("请先创建 Agent");
  $("fileInput").click();
});
function renderUploads() {
  const batch = state.uploads.get(state.pid);
  $("send").disabled = state.busy || !!batch?.active;
  $("attach").disabled = !!batch?.active;
  $("uploadProgress").hidden = !batch;
  $("uploadProgress").innerHTML = (batch?.items || [])
    .map(
      (item) =>
        `<div class="upload-row"><span>${esc(item.name)}</span><span>${esc(item.status)}</span><progress aria-label="${esc(item.name)} 上传进度" max="100" ${item.percent === null ? "" : `value="${item.percent}"`}></progress></div>`,
    )
    .join("");
}
function uploadFile(pid, file, item) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/projects/${pid}/attachments`);
    const paint = () => {
      if (pid === state.pid) renderUploads();
    };
    xhr.upload.onprogress = (e) => {
      item.percent = e.lengthComputable
        ? Math.floor((e.loaded / e.total) * 100)
        : null;
      item.status =
        item.percent === null ? "正在上传" : `正在上传 ${item.percent}%`;
      paint();
    };
    xhr.upload.onload = () => {
      item.percent = null;
      item.status = "上传完成，正在解析文档…";
      paint();
    };
    xhr.onload = () => {
      let data;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        const message = xhr.status === 413 ? "上传文件过大，请拆分后重试"
          : xhr.status >= 500 ? `上传服务出错（HTTP ${xhr.status}），请重试`
          : `上传响应异常（HTTP ${xhr.status}）`;
        reject(new Error(message));
        return;
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else
        reject(
          new Error(typeof data?.detail === "string" ? data.detail : `上传失败（HTTP ${xhr.status}）`),
        );
    };
    xhr.onerror = () => reject(new Error("网络中断，请检查文件区后重试"));
    xhr.onabort = () => reject(new Error("上传已取消"));
    const data = new FormData();
    data.append("file", file);
    xhr.send(data);
  });
}
listen("fileInput", "change", async (e) => {
  const pid = state.pid,
    generation = state.generation;
  const files = Array.from(e.target.files);
  e.target.value = "";
  if (!pid || state.uploads.get(pid)?.active || !files.length) return;
  const batch = {
    active: true,
    items: files.map((f) => ({ name: f.name, status: "等待上传", percent: 0 })),
  };
  state.uploads.set(pid, batch);
  renderUploads();
  try {
    for (const [i, file] of files.entries()) {
      const item = batch.items[i];
      try {
        const result = await uploadFile(pid, file, item);
        item.status = "已保存";
        item.percent = 100;
        if (generation === state.generation) {
          state.files.unshift(result);
          state.selected.set(result.id, "document");
          renderAttachments();
        }
      } catch (error) {
        item.status = `失败：${error.message}`;
        item.percent = 0;
      }
      if (pid === state.pid) renderUploads();
    }
    if (pid === state.pid) await refresh();
  } finally {
    batch.active = false;
    if (pid === state.pid) renderUploads();
  }
});
listen("pickFiles", "click", () => {
  if (!state.pid) throw new Error("请先创建 Agent");
  $("fileChoices").innerHTML =
    state.files
      .filter(
        (f) =>
          !f.path.startsWith("runs/") ||
          ["output", "edited", "report"].includes(f.kind),
      )
      .map(
        (f) =>
          `<label><input type="checkbox" data-choose="${f.id}" ${state.selected.has(f.id) ? "checked" : ""}>${esc(f.name)}${f.is_reference ? ' <small class="hint">参考文档</small>' : ''}</label>`,
      )
      .join("") || '<p class="hint">尚无可选文件，请先上传。</p>';
  $("fileChoices")
    .querySelectorAll("input")
    .forEach(
      (el) =>
        (el.onchange = () => {
          if (el.checked) state.selected.set(el.dataset.choose, "document");
          else state.selected.delete(el.dataset.choose);
          renderAttachments();
        }),
    );
  $("filesDialog").showModal();
});
listen("clearTask", "click", () => setTask("chat"));
async function submitTask() {
  if (!state.pid) throw new Error("请先创建 Agent");
  if (state.busy) return;
  validateTask();
  showTaskWarning("");
  const generation = state.generation;
  state.busy = true;
  $("send").disabled = true;
  try {
    const payload = {
      kind: state.kind,
      review_id: state.reviewTarget,
      consistency_source_id: state.kind === "consistency" ? $("consistencySource").value || null : null,
      glossary_version_id:
        state.kind === "translate" ? $("glossaryChoice").value || null : null,
      style_version_id:
        state.kind === "translate" ? $("styleChoice").value || null : null,
      message: $("prompt").value,
      file_ids: [...state.selected]
        .filter(([, r]) => state.kind === "glossary" || r === "document")
        .map(([id]) => id),
      glossary_ids: [...state.selected]
        .filter(([, r]) => state.kind !== "glossary" && r === "glossary")
        .map(([id]) => id),
      template: $("preset").value,
    };
    await api(base() + "/messages", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (generation !== state.generation) return;
    state.selected.clear();
    state.uploads.delete(state.pid);
    renderUploads();
    $("consistencySource").value = "";
    renderAttachments();
    setTask("chat");
    await refresh();
    $("feed").scrollTop = $("feed").scrollHeight;
  } finally {
    if (generation === state.generation) {
      state.busy = false;
      renderUploads();
    }
  }
}
listen("composer", "submit", async e => { e.preventDefault(); try { await submitTask(); } catch (e) { showTaskWarning(e.message); } });
listen("toggleTree", "click", refresh);
listen("closePreview", "click", () => closePreview());
listen("previewDialog", "cancel", e => { e.preventDefault(); closePreview(); });

let taskOptionSnapshot;
function renderTaskSummary() {
  const selections = state.kind === "layout" ? [$("preset").selectedOptions[0]?.textContent] : state.kind === "translate" ? [$("styleChoice").selectedOptions[0]?.textContent, $("glossaryChoice").selectedOptions[0]?.textContent] : state.kind === "consistency" ? [$("consistencySource").selectedOptions[0]?.textContent] : [];
  $("taskSummary").textContent = selections.filter(Boolean).join(" · ");
  $("taskSummary").hidden = !selections.length;
}
function openTaskOptions() {
  taskOptionSnapshot = [$("preset").value, $("styleChoice").value, $("glossaryChoice").value, $("consistencySource").value];
  $("taskDialogTitle").textContent = labels[state.kind] + " · 任务选项";
  $("taskDialogHint").textContent = state.kind === "layout" ? "选择排版样式，产出进入待审核列表。" : state.kind === "consistency" ? "附加一份译文以生成一致性报告。项目译文自动关联原文，外部译文需从文档库选择原文。" : "选择已审核的翻译资源，用于本次翻译。";
  $("taskDialog").showModal();
}
listen("taskOptions", "click", openTaskOptions);
listen("confirmTaskOptions", "click", async () => { renderTaskSummary(); $("taskDialog").close(); try { await submitTask(); } catch (e) { showTaskWarning(e.message); } });
function cancelTaskOptions() {
  if (taskOptionSnapshot) ["preset", "styleChoice", "glossaryChoice", "consistencySource"].forEach((id, i) => $(id).value = taskOptionSnapshot[i]);
  renderTaskSummary(); $("taskDialog").close();
}
listen("cancelTaskOptions", "click", cancelTaskOptions);
listen("taskDialog", "cancel", e => { e.preventDefault(); cancelTaskOptions(); });
listen("renderTab", "click", () => renderPreview(false));
listen("sourceTab", "click", () => renderPreview(true));
listen("saveConfig", "click", async () => {
  captureEdit();
  const p = state.preview;
  const data = await api(base() + `/config/${p.config}`, {
    method: "PUT",
    body: JSON.stringify({ content: p.content, revision: p.revision }),
  });
  if (state.preview !== p) return;
  Object.assign(p, data, { dirty: false });
  renderPreview(p.source, false);
  toast("已保存并创建历史快照");
});
listen("historyButton", "click", async () => {
  const p = state.preview;
  const url = base();
  const rows = await api(url + `/config/${p.config}/history`);
  if (state.preview !== p) return;
  $("historyList").innerHTML = rows
    .map(
      (row) =>
        `<details><summary>${new Date(row.created * 1000).toLocaleString()} · ${esc(row.source)}</summary><pre>${esc(row.content)}</pre><button data-restore="${row.id}">恢复此版本</button></details>`,
    )
    .join("");
  $("historyList")
    .querySelectorAll("[data-restore]")
    .forEach(
      (el) =>
        (el.onclick = async () => {
          try {
            const data = await api(
              url + `/config/${p.config}/history/${el.dataset.restore}/restore`,
              {
                method: "POST",
                body: JSON.stringify({ revision: p.revision }),
              },
            );
            if (state.preview !== p) return;
            Object.assign(p, data, { dirty: false });
            $("historyDialog").close();
            renderPreview(p.source, false);
            toast("已恢复，原版本保留在历史中");
          } catch (e) {
            toast(e.message);
          }
        }),
    );
  $("historyDialog").showModal();
});
window.addEventListener("beforeunload", (e) => {
  if (state.preview?.dirty) {
    e.preventDefault();
    e.returnValue = "";
  }
});
setInterval(() => {
  document
    .querySelectorAll('[data-active="true"]')
    .forEach(
      (el) =>
        (el.textContent =
          Math.max(
            0,
            Math.floor(Date.now() / 1000 - Number(el.dataset.start)),
          ) + "s"),
    );
}, 1000);

const guideKey = "transmux-v2-guide";
const guideCooldown = 7 * 24 * 60 * 60 * 1000;
let guideFallback = {};
function guidePreferences() {
  try {
    return { ...JSON.parse(localStorage.getItem(guideKey)), ...guideFallback };
  } catch {
    return guideFallback;
  }
}
function saveGuidePreferences(changes) {
  const next = { ...guidePreferences(), ...changes };
  try {
    localStorage.setItem(guideKey, JSON.stringify(next));
    guideFallback = {};
  } catch {
    guideFallback = next;
  }
}
function approvedReview(reviews, kind) {
  return reviews.some((r) => r.kind === kind && r.status === "approved");
}
function guideStep() {
  if (!state.pid) {
    return {
      step: 0,
      instructions: "选择引擎和目标语言。两项创建后固定，模型可以稍后调整。",
      label: "创建 Agent",
      action: () => $("newWorkspace").click(),
    };
  }
  if (approvedReview(state.reviews, "translation")) {
    return {
      instructions: "这个 Agent 已有审核通过的译文。可在产出栏重新打开或下载。",
    };
  }
  const translation = state.reviews.find((r) => r.kind === "translation" && r.status === "pending");
  if (translation) {
    return {
      step: 3,
      instructions: "打开译文并对照原文。确认后点击「审核通过」，也可以先提出修改或下载草稿。",
      label: "打开原文对照",
      action: () => openFile(translation.file_id),
    };
  }
  const activeJob = (kind) => state.jobs.find((job) => job.kind === kind && !terminal.has(job.state));
  const translationJob = activeJob("translate");
  const learning = !translationJob && !guidePreferences().skippedStyle
    && !approvedReview(state.reviews, "style");
  const step = learning ? 1 : 2;
  const review = learning && state.reviews.find((r) => r.kind === "style" && r.status === "pending");
  if (review) {
    return {
      step,
      instructions: "预览提取规则和原文出处，逐条选择认可的规则。审核后生成的翻译风格可用于后续翻译。",
      label: "逐条审核风格",
      action: () => openStyleRules(review.id),
    };
  }
  const job = learning ? activeJob("style") : translationJob;
  if (job) {
    return {
      step,
      instructions: learning ? "Agent 正在学习参考文档。完成后会生成独立的待审核风格。"
        : "Agent 正在处理这次翻译。完成后，可从产出栏打开待审核译文。",
      label: "查看任务进度",
      action: () => {
        const progress = $("feed").querySelector(`[data-job="${CSS.escape(job.id)}"]`);
        if (!progress) return;
        progress.open = true;
        progress.scrollIntoView({ block: "center" });
        progress.querySelector("summary").focus({ preventScroll: true });
      },
    };
  }
  const attached = [...state.selected].some(([id, role]) =>
    role === "document" && state.files.some((f) => f.id === id));
  return {
    step,
    instructions: learning
      ? "上传或附加与目标语言相同的参考文档，再选择「学习」。Agent 会提取待审核的翻译风格。"
      : "上传或附加要翻译的文档，再选择「翻译」。可以使用通用翻译风格，也可以选已审核的风格。",
    label: attached ? (learning ? "开始学习" : "选择翻译选项") : (learning ? "上传参考文档" : "上传待译文档"),
    action: attached ? () => launchTemplate(learning ? "style" : "translate") : () => $("attach").click(),
    attachFromLibrary: !attached,
  };
}
function renderGuide() {
  const guide = guideStep();
  $("guideDialog").querySelectorAll(".guide-steps li").forEach((el, i) => {
    if (i === guide.step) el.setAttribute("aria-current", "step");
    else el.removeAttribute("aria-current");
  });
  $("guideInstructions").textContent = guide.instructions;
  $("guidePrimary").hidden = !guide.action;
  $("guidePrimary").textContent = guide.label || "";
  $("guideLibrary").hidden = !guide.attachFromLibrary;
  $("guideSkipStyle").hidden = guide.step !== 1;
  $("guideStop").hidden = !!guidePreferences().stopped || guide.step === undefined;
}
function showGuide() {
  renderGuide();
  $("guideDialog").showModal();
}
listen("openGuide", "click", showGuide);
listen("guidePrimary", "click", () => {
  const guide = guideStep();
  $("guideDialog").close();
  return guide.action?.();
});
listen("guideLibrary", "click", () => {
  $("guideDialog").close();
  $("pickFiles").click();
});
listen("guideSkipStyle", "click", () => {
  saveGuidePreferences({ skippedStyle: true });
  renderGuide();
  $("guidePrimary").focus();
});
listen("guideStop", "click", () => {
  saveGuidePreferences({ stopped: true });
  $("guideDialog").close();
});

let startupInteracted = false;
const recordStartupInteraction = () => { startupInteracted = true; };
for (const event of ["pointerdown", "keydown"]) {
  document.addEventListener(event, recordStartupInteraction, { capture: true, once: true });
}
function autoGuideDue() {
  const { stopped, lastAutoAt } = guidePreferences();
  return !stopped && (!Number.isFinite(lastAutoAt) || Date.now() - lastAutoAt >= guideCooldown);
}
function canOpenGuideAutomatically() {
  return !startupInteracted && autoGuideDue() && !document.querySelector("dialog[open]")
    && !state.jobs.some((job) => !terminal.has(job.state));
}
async function maybeOpenGuide() {
  if (!canOpenGuideAutomatically() || approvedReview(state.reviews, "translation")) return;
  // The review endpoint is scoped to one Agent. Avoid asking experienced users
  // to repeat onboarding when they last opened a different Agent.
  for (const { id } of state.pid ? state.projects : []) {
    if (id === state.pid) continue;
    try {
      if (approvedReview(await api(`/api/projects/${id}/reviews`), "translation")) return;
    } catch {
      return;
    }
    if (!canOpenGuideAutomatically()) return;
  }
  if (!canOpenGuideAutomatically()) return;
  showGuide();
  saveGuidePreferences({ lastAutoAt: Date.now() });
}
async function start() {
  state.templates = await api("/api/templates");
  $("templates").innerHTML = state.templates
    .map(
      (t) => `<button type="button" data-kind="${t.id}">${t.title} ↗</button>`,
    )
    .join("");
  $("templates")
    .querySelectorAll("button")
    .forEach((el) => (el.onclick = () => launchTemplate(el.dataset.kind)));
  await loadProjects();
  const saved = localStorage.getItem("transmux-v2-workspace");
  if (state.projects.some((p) => p.id === saved)) await selectProject(saved);
  await maybeOpenGuide();
}
listen("welcomeCreateAgent", "click", () => $("newWorkspace").click());
start().catch(reportError).finally(() => {
  for (const event of ["pointerdown", "keydown"]) {
    document.removeEventListener(event, recordStartupInteraction, true);
  }
});

// Keep the library entries beneath the Agent; show their content only in a dialog.
libraryElement.querySelectorAll('[data-library]').forEach(button => button.onclick = () => {
  const documents = button.dataset.library === 'documents';
  $('libraryTitle').textContent = `${project()?.name || 'Agent'} · ${documents ? '文档库' : '翻译资源库'}`;
  $('tree').hidden = !documents;
  $('resources').hidden = documents;
  $('libraryDialog').showModal();
});
let styleRuleReview = null;
async function openStyleRules(rid, readOnly = false) {
  const generation = state.generation;
  const review = await api(base() + `/reviews/${rid}`);
  if (generation !== state.generation) return;
  const editable = !readOnly && review.status === 'pending';
  const entries = review.entries ? JSON.parse(review.entries) : [{id: 'legacy', text: review.content, evidence: []}];
  styleRuleReview = editable ? {rid, generation, structured: !!review.entries} : null;
  $('styleRulesTitle').textContent = editable ? '逐条审核翻译风格' : '翻译风格规则';
  $('styleRulesHint').hidden = !editable;
  $('styleRulesSelectAll').hidden = !editable;
  $('approveStyleRules').hidden = !editable;
  $('closeStyleRules').textContent = editable ? '取消' : '关闭';
  $('styleRulesList').innerHTML = entries.filter(row => review.status !== 'approved' || row.selected !== false).map(row => {
    const text = `<strong>${esc(row.text)}</strong>`;
    const heading = editable
      ? `<label><input type="checkbox" data-style-rule="${esc(row.id)}" checked>${text}</label>`
      : text;
    const explanation = row.explanation_zh
      ? `<p class="style-explanation" lang="zh-CN"><strong>中文解释</strong> ${esc(row.explanation_zh)}</p>`
      : '';
    const evidence = row.evidence.map(e => `<div class="style-evidence"><span>${esc(e.source)} · 段落 ${esc(e.paragraph)}</span><blockquote>${esc(e.quote)}</blockquote></div>`).join('');
    return `<article class="style-rule">${heading}${explanation}${evidence}</article>`;
  }).join('');
  $('selectAllStyleRules').checked = true;
  $('selectAllStyleRules').indeterminate = false;
  $('approveStyleRules').disabled = !editable;
  $('styleRulesList').onchange = updateRuleSelection;
  $('styleRulesDialog').showModal();
}
function updateRuleSelection() {
  const rows = [...$('styleRulesList').querySelectorAll('[data-style-rule]')];
  const count = rows.filter(el => el.checked).length;
  $('selectAllStyleRules').checked = count === rows.length;
  $('selectAllStyleRules').indeterminate = count > 0 && count < rows.length;
  $('approveStyleRules').disabled = !count;
}
$('selectAllStyleRules').onchange = () => {
  $('styleRulesList').querySelectorAll('[data-style-rule]').forEach(el => el.checked = $('selectAllStyleRules').checked);
  updateRuleSelection();
};
$('approveStyleRules').onclick = async () => {
  const current = styleRuleReview;
  if (!current || current.generation !== state.generation) return;
  const ids = [...$('styleRulesList').querySelectorAll('[data-style-rule]:checked')].map(el => el.dataset.styleRule);
  if (!ids.length) return;
  $('approveStyleRules').disabled = true;
  try {
    await api(base() + `/reviews/${current.rid}/approve`, {method: 'POST', body: JSON.stringify(current.structured ? {selected_rule_ids: ids} : {})});
    if (current.generation !== state.generation) return;
    $('styleRulesDialog').close();
    await refresh();
    toast('已生成审核通过的翻译风格 Markdown');
  } catch (e) { reportError(e); $('approveStyleRules').disabled = false; }
};

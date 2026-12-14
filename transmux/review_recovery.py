import json
import re
import time
from typing import Literal
from pathlib import Path

from fastapi import HTTPException
from pydantic import Field

from .alignment import PARAGRAPH_COUNT_ERROR, STRUCTURE_ERROR
from .app import Input
from .store import uid


class RevisionResolution(Input):
    action: Literal['retry', 'discard', 'continue_review', 'keep_draft']
    message: str = Field(default='', max_length=20000)
    preserve_paragraphs: bool = False
    rounds: int = Field(default=2, ge=1, le=5)


RECOVERABLE_STATES = {'needs_attention', 'failed', 'interrupted'}
RECOVERABLE_TASKS = {'chat', 'translate', 'style', 'glossary', 'layout', 'consistency', 'factcheck', 'factfix'}


def recovery_job(store, pid, jid):
    jobs = store.rows('SELECT kind, state, payload, result FROM jobs WHERE project=? AND id=?', (pid, jid))
    if not jobs:
        raise HTTPException(404, '任务不存在')
    return jobs[0]


def structural_issue(store, pid, jid, job):
    result = job['result'] or ''
    batch = re.search(r'第 (\d+) 批', result)
    if job['kind'] != 'translate' or not batch or not any(error in result for error in (STRUCTURE_ERROR, PARAGRAPH_COUNT_ERROR)):
        return None
    number = batch[1]
    issue = {'batch': int(number), 'groups': []}
    payload = json.loads(job['payload'])
    for fid in reversed(payload.get('file_ids', [])):
        try:
            input_path = store.safe_path(pid, f'runs/{jid}/{fid}/batch-{number}-input.json')
            run = input_path.parent
            batch_input = json.loads(input_path.read_text())
            last = max(run.glob(f'batch-{number}-validation-*.json'),
                       key=lambda p: int(p.stem.rsplit('-', 1)[1]), default=None)
            errors = json.loads(last.read_text()) if last else []
            if not any(error in errors for error in (STRUCTURE_ERROR, PARAGRAPH_COUNT_ERROR)):
                continue
            attempt = last.stem.rsplit('-', 1)[1]
            draft = json.loads((run / f'batch-{number}-draft-{attempt}.json').read_text())
        except (OSError, ValueError, TypeError):
            continue
        blocks = {block['id']: (block, text) for block, text in zip(batch_input['source_blocks'], batch_input['source'])}
        names = store.rows('SELECT name FROM files WHERE project=? AND id=?', (pid, fid))
        if names:
            issue['file'] = names[0]['name']
        for group in draft:
            if not isinstance(group, dict):
                continue
            ids, paragraphs = group.get('source_ids'), group.get('paragraphs')
            if not isinstance(ids, list) or not isinstance(paragraphs, list) or not ids:
                continue
            if (len(ids) == len(paragraphs) == 1) or any(not isinstance(i, str) or i not in blocks for i in ids):
                continue
            selected = [blocks[i] for i in ids]
            if (PARAGRAPH_COUNT_ERROR not in errors and not any(block['protected'] for block, _ in selected)
                    and len({block['segment'] for block, _ in selected}) == 1):
                continue
            issue['groups'].append({
                'source': [{'position': block['position'], 'kind': block['kind'], 'text': text[:800]}
                           for block, text in selected[:8]],
                'source_count': len(ids), 'draft_count': len(paragraphs),
                'draft': [str(text)[:800] for text in paragraphs[:8]],
            })
            if len(issue['groups']) == 4:
                break
        return issue
    return issue


def configure_review_recovery(app):
    @app.get('/api/projects/{pid}/jobs/{jid}/recovery')
    async def recovery_detail(pid: str, jid: str):
        store = app.state.store
        job = recovery_job(store, pid, jid)
        return {'structure': structural_issue(store, pid, jid, job)}

    @app.post('/api/projects/{pid}/jobs/{jid}/resolve')
    async def resolve(pid: str, jid: str, body: RevisionResolution):
        return resolve_job(pid, jid, body)

    @app.post('/api/projects/{pid}/jobs/{jid}/resolve-revision')
    async def resolve_revision(pid: str, jid: str, body: RevisionResolution):
        return resolve_job(pid, jid, body, style_only=True)

    def resolve_job(pid, jid, body, style_only=False):
        store = app.state.store
        previous = recovery_job(store, pid, jid)
        payload = json.loads(previous['payload'])
        review_id = payload.get('review_id')
        kind = previous['kind']
        if previous['state'] not in RECOVERABLE_STATES or kind not in RECOVERABLE_TASKS:
            raise HTTPException(409, '请选择待处理的任务')
        if style_only and (kind != 'chat' or previous['state'] != 'needs_attention' or not review_id
                           or store.review(pid, review_id)['kind'] != 'style'):
            raise HTTPException(409, '请选择需处理的风格修订任务')
        review_action = body.action in ('continue_review', 'keep_draft')
        if review_action and (kind != 'translate' or previous['state'] != 'needs_attention'):
            raise HTTPException(409, '请选择待处理的翻译任务')
        retry = body.action != 'discard'
        message = body.message or payload.get('message', '')
        if retry and kind == 'chat' and not body.message:
            raise HTTPException(400, '请输入修改要求')
        if retry:
            if kind == 'translate':
                completed = {Path(row['path']).stem for row in store.rows("""
                    SELECT source.path FROM human_reviews review
                    JOIN comparisons alignment ON alignment.project=review.project AND alignment.file=review.file_id
                    JOIN files source ON source.project=alignment.project AND source.id=alignment.source_file
                    WHERE review.project=? AND review.job=? AND review.kind='translation'
                """, (pid, jid)) if Path(row['path']).parent == Path('runs') / jid}
                payload['file_ids'] = [fid for fid in payload.get('file_ids', []) if fid not in completed]
                if not payload['file_ids']:
                    raise HTTPException(409, '本次所选文档均已有译文，可在产出栏查看')
                if body.action == 'keep_draft':
                    payload['file_ids'] = payload['file_ids'][:1]
            ids = [*payload.get('file_ids', []), *payload.get('glossary_ids', [])]
            if payload.get('consistency_source_id'):
                ids.append(payload['consistency_source_id'])
            for fid in ids:
                file = store.file(pid, fid)
                if not store.download_path(pid, file).is_file():
                    raise HTTPException(409, f'请重新附加文件并发起任务：{file["name"]}')
            if kind in ('layout', 'factcheck'):
                for fid in payload.get('file_ids', []):
                    store.require_approved_input(pid, fid)

        state = 'retried' if retry else 'discarded'
        next_id = uid() if retry else None
        now = time.time()
        # The new job and the old job's disposition commit together. A duplicate
        # or concurrent action cannot enqueue a second retry.
        with store.db:
            updated = store.db.execute("UPDATE jobs SET state=? WHERE project=? AND id=? AND state=?",
                                       (state, pid, jid, previous['state']))
            if updated.rowcount != 1:
                raise HTTPException(409, '该修订任务已处理')
            store.db.execute('INSERT INTO events(project,job,kind,text,created) VALUES (?,?,?,?,?)',
                             (pid, jid, state, '已重新提交任务' if retry else '已放弃任务', now))
            if retry:
                next_payload = dict(payload, message=message)
                if kind == 'translate':
                    if not review_action:
                        next_payload['preserve_paragraphs'] = body.preserve_paragraphs
                    next_payload['_retry_of'] = jid
                    next_payload['_review_recovery'] = body.action if review_action else None
                    if body.action == 'continue_review':
                        next_payload['_extra_review_rounds'] = body.rounds
                store.db.execute('INSERT INTO jobs(id,project,kind,payload,state,created) VALUES (?,?,?,?,?,?)',
                                 (next_id, pid, kind, json.dumps(next_payload, ensure_ascii=False), 'queued', now))
                store.db.execute('INSERT INTO events(project,job,kind,text,created) VALUES (?,?,?,?,?)',
                                 (pid, next_id, 'user', message or kind, now))
        if retry:
            app.state.worker.wake.set()
        return {'status': state, 'job_id': next_id}

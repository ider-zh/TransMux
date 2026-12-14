import json

from fastapi.testclient import TestClient

from transmux.v2 import WorkspaceStore, WorkspaceWorker, create_v2_app


class RevisionWorker(WorkspaceWorker):
    async def perform(self, job):
        return {'message': 'Style revision complete'}


def test_style_revision_recovery_is_scoped_and_handles_each_job_once(tmp_path):
    store = WorkspaceStore(tmp_path)
    pid = store.create_project('Style owner', 'codex')['id']
    other = store.create_project('Other workspace', 'codex')['id']
    review = store.create_style(pid, 'Style', '# Translation style\n\nUse plain English.')
    failed = [store.enqueue(pid, 'chat', {'message': 'Original request', 'review_id': review['id']}) for _ in range(2)]
    unrelated = store.enqueue(pid, 'chat', {'message': 'Ordinary chat'})
    for job in [*failed, unrelated]:
        store.execute("UPDATE jobs SET state='needs_attention',result=? WHERE id=?", ('Original diagnosis', job['id']))
    store.db.close()

    with TestClient(create_v2_app(tmp_path, RevisionWorker)) as client:
        def resolve(project, job, data):
            return client.post(f"/api/projects/{project}/jobs/{job['id']}/resolve-revision", json=data)

        assert resolve(other, failed[0], {'action': 'discard'}).status_code == 404
        assert resolve(pid, unrelated, {'action': 'discard'}).status_code == 409
        assert resolve(pid, failed[0], {'action': 'retry', 'message': '  '}).status_code == 400
        discard = resolve(pid, failed[0], {'action': 'discard'})
        assert discard.json() == {'status': 'discarded', 'job_id': None}
        retry_payload = {'action': 'retry', 'message': 'Keep English rules, add Chinese explanations.'}
        assert resolve(pid, failed[0], retry_payload).status_code == 409
        retry = resolve(pid, failed[1], retry_payload)
        assert retry.status_code == 200
        assert retry.json()['status'] == 'retried'
        assert resolve(pid, failed[1], retry_payload).status_code == 409

        jobs = {job['id']: job for job in client.get(f'/api/projects/{pid}/jobs').json()}
        assert len(jobs) == 4
        assert jobs[failed[0]['id']]['state'] == 'discarded'
        assert jobs[failed[1]['id']]['state'] == 'retried'
        assert all(jobs[job['id']]['result'] == 'Original diagnosis' for job in failed)
        payload = json.loads(jobs[retry.json()['job_id']]['payload'])
        assert payload['message'] == retry_payload['message']
        assert payload['review_id'] == review['id']


def test_translation_recovery_shows_structural_conflict_and_reuses_task_options(tmp_path):
    from transmux.alignment import STRUCTURE_ERROR
    from transmux.jobs import prior_translation_draft

    store = WorkspaceStore(tmp_path)
    pid = store.create_project('Translation owner', 'codex')['id']
    work = store.workspace(pid)
    path = work / 'sources/heading.txt'
    path.write_text('Original heading.')
    fid = store.add_file(pid, path.name, 'source', path)
    job = store.enqueue(pid, 'translate', {'file_ids': [fid], 'message': 'Translate this document.'})
    jid = job['id']
    store.execute("UPDATE jobs SET state='needs_attention',result=? WHERE id=?", (f'第 1 批：{STRUCTURE_ERROR}', jid))
    run = work / 'runs' / jid / fid
    run.mkdir(parents=True)
    source = {'source': ['Original heading.'], 'target_language': 'English', 'source_blocks': [
        {'id': 'p000001', 'position': 1, 'kind': 'heading', 'protected': True, 'segment': 1},
    ]}
    draft = [{'source_ids': ['p000001'], 'paragraphs': ['Translated line one.', 'Translated line two.']}]
    for name, value in [('input', source), ('draft-4', draft), ('validation-4', [STRUCTURE_ERROR])]:
        (run / f'batch-1-{name}.json').write_text(json.dumps(value))
    assert prior_translation_draft(run, 1, source) == (draft, [STRUCTURE_ERROR])
    assert prior_translation_draft(run, 1, {**source, 'source': ['Replaced heading.']}) == ([], [])
    store.db.close()

    with TestClient(create_v2_app(tmp_path, RevisionWorker)) as client:
        url = f'/api/projects/{pid}/jobs/{jid}'
        issue = client.get(url + '/recovery').json()['structure']
        assert issue['file'] == path.name and issue['batch'] == 1
        assert issue['groups'][0]['source'][0]['text'] == 'Original heading.'
        assert issue['groups'][0]['draft_count'] == 2
        resp = client.post(url + '/resolve', json={'action': 'retry', 'message': 'Keep the heading together.',
                                                  'preserve_paragraphs': True})
        assert resp.status_code == 200
        jobs = {j['id']: j for j in client.get(f'/api/projects/{pid}/jobs').json()}
        retry = jobs[resp.json()['job_id']]
        payload = json.loads(retry['payload'])
        assert jobs[jid]['state'] == 'retried'
        assert retry['kind'] == 'translate'
        assert payload['file_ids'] == [fid] and payload['style_version_id'] == 'generic'
        assert payload['preserve_paragraphs'] and payload['_retry_of'] == jid
        assert payload['message'] == 'Keep the heading together.'
        assert client.post(url + '/resolve', json={'action': 'discard'}).status_code == 409

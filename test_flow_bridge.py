"""Offline queue checks for Google Flow provider; no browser or network request is made."""
import base64
import tempfile
import uuid
from pathlib import Path

from bridge import DurableQueue

with tempfile.TemporaryDirectory() as directory:
    queue = DurableQueue(Path(directory))
    queue.provider_min_gap['flow'] = 0
    spec = {
        'client_request_id': str(uuid.uuid4()),
        'provider': 'flow',
        'model': 'Nano Banana 3',
        'image_task': 'generate',
        'prompt': 'Editorial studio shot of a green tea bottle',
        'meta': {'aspect_ratio': '16:9'},
    }
    job = queue.submit(spec)
    assert queue.claim(providers=['gemini'])['jobs'] == []
    claimed = queue.claim(providers=['flow'])['jobs'][0]
    assert claimed['provider'] == 'flow'
    assert claimed['start_url'] == 'https://flow.google.com/project/ed54d824-87e6-408b-b53d-d9ec5a27a9a1'
    assert claimed['model'] == 'Nano Banana 3'
    assert claimed['image_task'] == 'generate'
    assert claimed['prompt'] == spec['prompt']
    assert claimed['meta'] == {'aspect_ratio': '16:9'}

    fake_png = base64.b64encode(b'\x89PNG\r\n\x1a\n' + b'fake flow image').decode()
    result = queue.result(job['job_id'], {'images': [{'base64': fake_png, 'mime': 'image/png'}]})
    assert result['status'] == 'generated' and len(result['images']) == 1
    assert queue.ack_keep(job['job_id'])['status'] == 'kept'
    assert [a['action'] for a in queue.actions()] == ['close']
    queue.db.close()

print('PASS Flow queue routing, raw prompt preservation and keep cleanup')

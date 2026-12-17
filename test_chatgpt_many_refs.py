"""Offline checks for ChatGPT text reference limits and queue persistence."""
import base64
import tempfile
import uuid
from pathlib import Path
from bridge import DurableQueue

image = base64.b64encode(b'\x89PNG\r\n\x1a\n' + b'image').decode()
refs = [{'data': image, 'name': f'ref{i}.png'} for i in range(7)]
with tempfile.TemporaryDirectory() as directory:
    queue = DurableQueue(Path(directory))
    request = {'client_request_id': str(uuid.uuid4()), 'provider': 'chatgpt',
               'image_task': 'chat', 'prompt': 'describe all images', 'images': refs}
    job = queue.submit(request)
    payload = queue.claim(providers=['chatgpt'])['jobs'][0]
    assert payload['job_id'] == job['job_id'] and len(payload['images']) == 7
    for provider, count in [('chatgpt', 11), ('gemini', 5)]:
        invalid = {**request, 'client_request_id': str(uuid.uuid4()), 'provider': provider, 'images': refs * 2}
        invalid['images'] = invalid['images'][:count]
        try:
            queue.submit(invalid)
            raise AssertionError(f'{provider} accepted too many images')
        except ValueError:
            pass
    queue.db.close()
print('PASS ChatGPT text queues 7 references; provider limits remain enforced')

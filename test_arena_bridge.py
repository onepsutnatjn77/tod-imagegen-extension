"""Offline queue checks; no browser or provider request is made."""
import base64
import tempfile
import uuid
from pathlib import Path

from bridge import DurableQueue

with tempfile.TemporaryDirectory() as directory:
    queue = DurableQueue(Path(directory))
    queue.provider_min_gap['arena'] = 0
    model = 'mai-image-2.6 (t2i)'
    image = queue.submit({'client_request_id': str(uuid.uuid4()), 'provider': 'arena',
                          'model': model, 'image_task': 'generate', 'prompt': 'test image'})
    claimed = queue.claim(providers=['arena'])['jobs'][0]
    assert claimed['model'] == model and claimed['image_task'] == 'generate'
    assert '[VISUAL DESIGN BRIEF]' in claimed['prompt']
    fake_png = base64.b64encode(b'\x89PNG\r\n\x1a\n' + b'fake image bytes').decode()
    result = queue.result(image['job_id'], {'images': [{'base64': fake_png, 'mime': 'image/png'}]})
    assert result['status'] == 'generated' and len(result['images']) == 1
    text = queue.submit({'client_request_id': str(uuid.uuid4()), 'provider': 'arena',
                         'model': 'max', 'image_task': 'chat', 'prompt': 'test text'})
    claimed = queue.claim(providers=['arena'])['jobs'][0]
    assert claimed['image_task'] == 'chat' and claimed['prompt'] == 'test text'
    result = queue.result(text['job_id'], {'text': 'mock response'})
    assert result['status'] == 'generated' and result['text'] == 'mock response'
    try:
        queue.submit({'client_request_id': str(uuid.uuid4()), 'provider': 'arena',
                      'model': 'bad\nmodel', 'image_task': 'chat', 'prompt': 'test'})
        raise AssertionError('Invalid model accepted')
    except ValueError:
        pass
    queue.db.close()
print('PASS Arena image/text queue, model preservation and invalid model rejection')

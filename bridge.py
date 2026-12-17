"""Authenticated, durable, loopback-only Studio image queue."""
import collections
import hashlib
import hmac
import json
from pathlib import Path
import re
import secrets
import select
import socket
import sqlite3
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'vendor/todbotagent-imagegen-v1.5.1/todbotagent-imagegen-v1.5.1/bridge'))
import imagegen
from imagegen import ImageGenQueue, PROVIDERS

# ChatGPT text supports a larger reference set and long multi-stage DNA prompts.
imagegen.MAX_REF_IMAGES = 10
imagegen.MAX_PROMPT_CHARS = 80_000

PROVIDERS['arena'] = {'delete': False, 'concurrency': 1,
                      'conv_re': re.compile(r'^[0-9a-f-]{36}$', re.I),
                      'start_url': 'https://arena.ai/image/direct?model_a=max'}
PROVIDERS['gemini-watermark'] = {'delete': False, 'concurrency': 1,
                                 'conv_re': re.compile(r'(?!)'),
                                 'start_url': 'https://geminiwatermarkremover.io/'}
PROVIDERS['fal-background'] = {'delete': False, 'concurrency': 1, 'conv_re': re.compile(r'(?!)'),
                               'start_url': 'https://fal.ai/tools/background-remover'}
PROVIDERS['flow'] = {'delete': False, 'concurrency': 1, 'conv_re': re.compile(r'(?!)'),
                     'start_url': 'https://flow.google.com/project/ed54d824-87e6-408b-b53d-d9ec5a27a9a1'}
PROVIDERS['gallery'] = {'delete': False, 'concurrency': 2, 'conv_re': re.compile(r'(?!)'),
                        'start_url': 'https://www.behance.net/'}

TEXT_PROVIDERS = ('chatgpt', 'gemini', 'arena')
MAX_TEXT_CHARS = 250_000


def _trace_iso(ts=None):
    """UTC ISO timestamp for debug traces (the vendor `_iso` helper is not in this namespace)."""
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(ts or time.time()))

def recovery_decision(job):
    """Classify by execution boundary, not by whether the error happens to sound temporary."""
    if job.get('images'): return {'action':'keep_result','reason':'image_already_exists','limit':0}
    error=str(job.get('error') or '')
    cid=job.get('conversation_id')
    if cid:
        owned=(job.get('conv_fresh') and re.fullmatch(r'[0-9a-f-]{36}',cid)
               and job.get('conversation_url')=='https://chatgpt.com/c/'+cid)
        if owned and (error in ('browser_result_uncertain','expected_exactly_one_image') or
                      re.search(r'files/download|táº£i áº£nh HTTP|KhÃ´ng táº£i Ä‘Æ°á»£c áº£nh|QuÃ¡ \d+s chÆ°a táº¡o xong áº£nh|ChÆ°a xÃ¡c nháº­n Ä‘Æ°á»£c áº£nh káº¿t quáº£',error,re.I)):
            return {'action':'collect_existing','reason':'retrieve_same_conversation','limit':2}
        return {'action':'needs_user','reason':'submitted_request_not_replayed','limit':0}
    if job.get('stage') not in ('claimed','tab_opened','loading','selecting_image_mode','uploading'):
        return {'action':'needs_user','reason':'submission_state_uncertain','limit':0}
    if re.search(r'chÆ°a Ä‘Äƒng nháº­p|sign.?in|log.?in|CAPTCHA|quota|háº¡n má»©c|bá»‹ vÃ´ hiá»‡u hÃ³a|kiá»ƒm tra tÃ i khoáº£n',error,re.I):
        return {'action':'needs_user','reason':'account_action_required','limit':0}
    transient=(job.get('stage')=='claimed' and error=='browser_result_uncertain') or re.search(
        r'KhÃ´ng tháº¥y menu cÃ´ng cá»¥|chÆ°a cÃ³ cÃ´ng cá»¥ Táº¡o áº£nh|ChÆ°a xÃ¡c nháº­n Ä‘Æ°á»£c cháº¿ Ä‘á»™ Táº¡o áº£nh|'
        r'KhÃ´ng Ä‘Ã­nh kÃ¨m Ä‘Æ°á»£c áº£nh|KhÃ´ng nháº­p Ä‘á»§ prompt|Cháº¿ Ä‘á»™ Táº¡o áº£nh bá»‹ máº¥t|KhÃ´ng má»Ÿ Ä‘Æ°á»£c tab',error,re.I)
    if transient:return {'action':'retry_preflight','reason':'temporary_composer_state','limit':2}
    return {'action':'needs_user','reason':'unclassified_preflight_error','limit':0}

def image_task_prompt(prompt, editing=False):
    action = ('Edit the attached source image now using image generation. Return exactly ONE edited image. '
              'Keep the source design and change only the details requested in the brief. '
              if editing else
              'Create exactly ONE finished image now using image generation, following the visual brief below. '
              'Use attached references, when present, for visual style; the locked package type and geometry in the brief define the product. ')
    return (action + 'The requested output is the actual rendered image. A text explanation, rewritten prompt, '
            'design critique, code or a list of instructions is not the requested deliverable. '
            'Use the following as the visual specification for the image.\n\n'
            '[VISUAL DESIGN BRIEF]\n' + str(prompt) + '\n[/VISUAL DESIGN BRIEF]')

class DurableQueue(ImageGenQueue):
    def __init__(self, directory, recovery_enabled=True):
        super().__init__(str(directory), concurrency=10, provider_concurrency={'chatgpt': 10, 'mai': 10, 'gallery': 2},
                         provider_min_gap={'chatgpt': 20, 'mai': 20, 'gemini': 20, 'qwen': 20, 'photoroom': 20, 'arena': 20, 'flow': 20, 'gallery': 2},
                         run_timeout=600,
                         max_requeue=0, public_base='http://127.0.0.1:5683')
        self.db = sqlite3.connect(str(Path(directory) / 'queue.sqlite'), check_same_thread=False)
        self.db.execute('pragma journal_mode=WAL')
        self.db.execute('pragma synchronous=FULL')
        self.db.execute('create table if not exists jobs (id text primary key, request_id text unique, digest text, state text not null)')
        self.submission_lock = threading.Lock()
        self.submission = None
        self.recovery_enabled = recovery_enabled
        for row in self.db.execute('select state from jobs order by rowid'):
            job = json.loads(row[0]); self.jobs[job['job_id']] = job; self.order.append(job['job_id'])
            if job.get('started_at'): self.last_start[job.get('provider', 'chatgpt')] = max(self.last_start.get(job.get('provider', 'chatgpt'), 0), job['started_at'])

    def _log(self, job, event):
        if not job.get('client_request_id') and self.submission:
            job['client_request_id'], job['input_digest'], job['image_task'], arena_model = self.submission
            if job['provider'] == 'arena': job['model'] = arena_model
        self.db.execute('insert into jobs values (?,?,?,?) on conflict(id) do update set state=excluded.state',
                        (job['job_id'], job.get('client_request_id'), job.get('input_digest'), json.dumps(job)))
        self.db.commit()

    def submit(self, spec):
        request_id = str(spec.get('client_request_id', ''))
        if not re.fullmatch(r'[0-9a-fA-F-]{36}', request_id): raise ValueError('client_request_id_required')
        if spec.get('callback_url'): raise ValueError('callbacks_not_supported')
        refs = spec.get('images', [])
        if not isinstance(refs, list): raise ValueError('invalid_references')
        provider = str(spec.get('provider') or 'chatgpt').strip().lower()
        arena_model = str(spec.get('model') or 'max').strip()
        if provider == 'arena' and not re.fullmatch(r'[^\x00-\x1f\x7f]{1,120}', arena_model):
            raise ValueError('invalid_arena_model')
        image_task = spec.get('image_task') or ('edit' if refs else 'generate')
        if provider == 'gemini-watermark':
            if image_task != 'edit' or len(refs) != 1:
                raise ValueError('gemini_watermark_requires_one_image')
        elif provider in ('photoroom', 'fal-background'):
            if image_task != 'remove_background' or len(refs) != 1:
                raise ValueError('photoroom_requires_one_source_for_remove_background')
        elif image_task == 'chat':
            max_chat_refs = 10 if provider == 'chatgpt' else 4
            if provider not in TEXT_PROVIDERS or len(refs) > max_chat_refs:
                raise ValueError('invalid_chat_job')
        elif provider == 'gallery':
            if image_task != 'extract' or refs:
                raise ValueError('invalid_gallery_job')
        elif image_task not in ('generate', 'edit'):
            raise ValueError('invalid_image_task')
        elif len(refs) > 6:
            raise ValueError('too_many_image_references')
        if image_task == 'edit' and not refs: raise ValueError('edit_source_required')
        for ref in refs:
            if not isinstance(ref, dict) or not ref.get('data') or ref.get('url'): raise ValueError('reference_bytes_required')
        digest = hashlib.sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest()
        with self.submission_lock:
            with self.lock:
                row = self.db.execute('select digest,state from jobs where request_id=?', (request_id,)).fetchone()
                if row:
                    if row[0] != digest: raise ValueError('request_conflict')
                    return self.public(json.loads(row[1]))
            self.submission = (request_id, digest, image_task, arena_model)
            queue_spec = dict(spec)
            if provider == 'arena': queue_spec.pop('model', None)
            try: return super().submit(queue_spec)
            finally: self.submission = None

    DEBUG_MAX = 500

    def trace(self, job_id, level, message, detail=None):
        """Append one debug line to the job (shown by GET /api/imagegen/jobs/:id/log).
        Traces also refresh `updated_at`, so an alive extension is never mistaken for a dead tab."""
        with self.lock:
            job = self.jobs.get(job_id)
            if not job:
                return None
            entry = {'at': _trace_iso(), 'level': str(level or 'info')[:12], 'message': str(message or '')[:800]}
            if detail is not None:
                try:
                    text = json.dumps(detail, ensure_ascii=False)
                except (TypeError, ValueError):
                    text = str(detail)
                entry['detail'] = text[:6000]
            job['debug'] = (job.get('debug') or [])[-self.DEBUG_MAX:] + [entry]
            job['updated_at'] = time.time()
            self._log(job, 'trace')
            return entry

    def debug_of(self, job_id):
        with self.lock:
            job = self.jobs.get(job_id)
            if not job:
                return None
            return {
                'job_id': job_id,
                'status': job.get('status'),
                'stage': job.get('stage'),
                'provider': job.get('provider'),
                'model': job.get('model'),
                'image_task': job.get('image_task'),
                'error': job.get('error'),
                'conversation_url': job.get('conversation_url'),
                'created_at': job.get('created_at'),
                'started_at': job.get('started_at'),
                'finished_at': job.get('finished_at'),
                'updated_at': job.get('updated_at'),
                'debug': job.get('debug') or [],
            }

    # A frozen/closed tab (or a page waiting on quota) stops reporting progress entirely. Fail such
    # a job in minutes with an actionable message instead of blocking the whole batch for 10 min.
    STALL_LIMITS = {
        'claimed': 90,
        'tab_opened': 120,
        'loading': 120,
        'selecting_image_mode': 120,
        'uploading': 180,
        'sending': 150,
        'generating': 300,
        'downloading': 120,
    }

    def expire(self):
        now = time.time()
        for job in self.jobs.values():
            queued_since=(job.get('recovery') or {}).get('resumed_at',job['created_at'])
            if job['status'] == 'queued' and now - queued_since > 1800:
                self._set(job, 'timeout', error='queue_timeout', finished_at=now, close_tab=True)
            elif job['status'] == 'running':
                age = now - job.get('started_at', now)
                stage = job.get('stage') or 'claimed'
                idle = now - float(job.get('updated_at') or job.get('started_at') or now)
                limit = self.STALL_LIMITS.get(stage)
                if limit is not None and idle > limit:
                    provider = job.get('provider') or 'provider'
                    self._set(
                        job, 'timeout',
                        error=f'{provider}: extension khÃ´ng pháº£n há»“i á»Ÿ bÆ°á»›c {stage} ({int(idle)}s). '
                              'Tab cÃ³ thá»ƒ bá»‹ treo/Ä‘Ã³ng hoáº·c trang Ä‘ang chá» háº¡n má»©c â€” cháº¡y láº¡i node nÃ y.',
                        finished_at=now, close_tab=True,
                    )
                    self.trace(job['job_id'], 'warn', f'timeout: stage {stage} idle {int(idle)}s (limit {limit}s)')
                elif age > 600:
                    self._set(job, 'timeout', error='browser_result_uncertain', finished_at=now, close_tab=True)
                    self.trace(job['job_id'], 'warn', f'timeout: whole job exceeded 600s (stage {stage})')
            if job.get('status') in ('error','timeout') and now-job['created_at']<86400:
                self.plan_recovery(job,now)
                self.advance_recovery(job,now)

    def public(self,job):
        result=super().public(job)
        if job.get('image_task') in ('chat', 'extract') and job.get('text') is not None:
            result['text'] = job['text']
        if job.get('recovery'):
            result['recovery']=dict(job['recovery'])
            if job['recovery'].get('state')=='scheduled' and not self.recovery_enabled:
                result['recovery']['waiting_for']='extension_reload'
        if job.get('image_mode_strategy'):result['image_mode_strategy']=job['image_mode_strategy']
        if job.get('status') == 'queued':
            # How many other jobs of this provider are still holding the slot — explains a long queue.
            provider = job.get('provider')
            ahead = 0
            for jid in self.order:
                if jid == job['job_id']:
                    break
                other = self.jobs.get(jid)
                if other and other.get('status') in ('queued', 'running') and other.get('provider') == provider:
                    ahead += 1
            result['queue_ahead'] = ahead
        return result

    def plan_recovery(self,job,now=None):
        if job.get('image_task') in ('chat', 'extract'):
            return
        now=time.time() if now is None else now
        recovery=job.get('recovery') or {}
        if recovery.get('state') in ('scheduled','exhausted','needs_user'):return
        decision=recovery_decision(job)
        if decision['action'] not in ('retry_preflight','collect_existing'):
            job['recovery']={**decision,'state':'needs_user','attempts':recovery.get('attempts',0)}
            self._log(job,'recovery_blocked');return
        attempts=int(recovery.get('attempts',0))
        state='exhausted' if attempts>=decision['limit'] else 'scheduled'
        delay=([15,45] if decision['action']=='retry_preflight' else [30,90])[min(attempts,1)]
        job['recovery']={**decision,'state':state,'attempts':attempts,'retry_at':now+delay,'last_error':str(job.get('error') or '')[:500]}
        job['recovery_history']=(job.get('recovery_history',[])+[dict(job['recovery'],at=now)])[-12:]
        if state=='scheduled':
            # Existing adapters close by job ID. Wait for their close acknowledgement before reusing that ID.
            if job.get('tab_id') and not job.get('tab_closed_at'):
                job.update(close_tab=True,close_dispatched=False)
        self._log(job,'recovery_'+state)

    def advance_recovery(self,job,now):
        recovery=job.get('recovery') or {}
        if not self.recovery_enabled:return
        if recovery.get('state')!='scheduled' or now<recovery['retry_at']:return
        if job.get('tab_id') and not job.get('tab_closed_at'):return
        job['recovery']={**recovery,'state':'retrying','attempts':recovery['attempts']+1,'resumed_at':now}
        job.pop('started_at',None);job.pop('tab_id',None);job.pop('tab_closed_at',None)
        collecting=recovery['action']=='collect_existing'
        self._set(job,'queued',stage='recovering' if collecting else 'waiting_worker',collect_only=collecting,
                  worker=None,error=None,finished_at=None,close_tab=False,close_dispatched=False)

    def claim_connected(self, connected, worker, wait=20, providers=('chatgpt', 'mai'), supports_text=False):
        deadline=time.monotonic()+wait
        job_filter = None if supports_text else lambda job: job.get('image_task') != 'chat'
        while connected():
            result=self.claim(max_n=1, wait=0, worker=worker, providers=providers, job_filter=job_filter)
            if result['jobs'] or time.monotonic()>=deadline: return result
            with self.lock: self.lock.wait(timeout=min(0.25,max(0,deadline-time.monotonic())))
        return None

    def recover_unstarted(self, jid):
        # Explicit operator recovery only. A started tab or a bound conversation is never redispatched.
        with self.lock:
            job=self.jobs.get(jid)
            if (not job or job.get('status')!='timeout' or job.get('stage')!='claimed'
                    or job.get('tab_id') or job.get('conversation_id') or job.get('unstarted_recoveries',0)):
                raise ValueError('unstarted_recovery_not_safe')
            job.pop('started_at',None)
            self._set(job,'queued',stage='waiting_worker',worker=None,error=None,finished_at=None,
                      close_tab=False,close_dispatched=False,unstarted_recoveries=1)
            self.lock.notify_all()
            return self.public(job)

    def ack_keep(self, jid):
        with self.lock:
            job = self.jobs.get(jid)
            if not job: raise KeyError(jid)
            if job['status'] in ('generated', 'delivering', 'delivery_failed', 'callback_failed'):
                if job.get('recovery'):job['recovery']={**job['recovery'],'state':'recovered'}
                self._set(job, 'kept', delivered_at=time.time(), close_tab=True, delete_note='Studio: keep conversation')
            return self.public(job)

    def cancel_job(self, jid):
        with self.lock:
            job = self.jobs.get(jid)
            if not job: raise KeyError(jid)
            if job['status'] in ('queued', 'running', 'error', 'timeout'):
                # Preserve the conversation and prevent both late results and recovery from
                # restarting a job that the user explicitly stopped.
                self._set(job, 'cancelled', finished_at=time.time(), close_tab=True,
                          close_dispatched=False, recovery={'state': 'needs_user', 'reason': 'cancelled'})
            elif job['status'] in ('generated', 'delivering', 'delivery_failed', 'callback_failed'):
                self._set(job, 'kept', delivered_at=time.time(), close_tab=True,
                          delete_note='Studio: keep conversation')
            return self.public(job)

    def get_payload(self, jid):
        with self.lock:
            job = self.jobs.get(jid)
            return self.payload(job) if job and job.get('status') == 'running' else None

    def progress(self, jid, data):
        result = super().progress(jid, data)
        with self.lock:
            if jid in self.jobs:
                if data.get('image_mode_strategy') in ('tool','explicit_request'):
                    self.jobs[jid]['image_mode_strategy']=data['image_mode_strategy']
                self._log(self.jobs[jid], 'progress')
        return result

    def actions(self):
        with self.lock:
            for job in self.jobs.values():
                if ((job.get('recovery') or {}).get('state')=='scheduled' and job.get('close_dispatched')
                        and not job.get('tab_closed_at') and time.time()-job.get('close_dispatched_at',0)>30):
                    if job['recovery'].get('close_attempts',0)>=3:
                        job['recovery']={**job['recovery'],'state':'needs_user','reason':'tab_close_not_confirmed'}
                        self._log(job,'recovery_close_unconfirmed')
                    else:job['close_dispatched']=False
        result = super().actions()
        with self.lock:
            for action in result:
                job=self.jobs[action['job_id']]
                if action['action']=='close':
                    job['close_dispatched_at']=time.time()
                    if (job.get('recovery') or {}).get('state')=='scheduled':
                        job['recovery']['close_attempts']=job['recovery'].get('close_attempts',0)+1
                self._log(job, 'action-state')
        return result

    def action_done(self,jid,data):
        result=super().action_done(jid,data)
        if data.get('action')=='close' and data.get('ok'):
            with self.lock:
                if jid in self.jobs:
                    self.jobs[jid]['tab_closed_at']=time.time()
                    self._log(self.jobs[jid],'tab_closed')
        return result

    def result(self, jid, data):
        with self.lock:
            job = self.jobs.get(jid)
            if job and job.get('image_task') in ('chat', 'extract'):
                if job['status'] not in ('running', 'timeout'):
                    return self.public(job)
                self._bind_conv(job, data.get('conversation_id'), data.get('conversation_url'), data.get('conv_fresh'))
                text = data.get('text')
                error = data.get('error')
                if not error and isinstance(text, str) and text.strip() and len(text) <= MAX_TEXT_CHARS:
                    self._set(job, 'generated', stage='generated', text=text, error=None, finished_at=time.time(),
                              close_tab=False, close_dispatched=False)
                else:
                    self._set(job, 'error', error=str(error or 'KhÃ´ng nháº­n Ä‘Æ°á»£c vÄƒn báº£n há»£p lá»‡ tá»« extension')[:1000],
                              finished_at=time.time(), close_tab=True)
                return self.public(job)
        images = data.get('images') or []
        if len(images) > 1: data = {'error': 'expected_exactly_one_image'}
        elif images and len(str(images[0].get('base64', ''))) > 40 * 1024 * 1024: raise ValueError('image_too_large')
        result=super().result(jid, data)
        with self.lock:
            job=self.jobs.get(jid)
            if job and job.get('status') in ('error','timeout'):self.plan_recovery(job)
            elif job and job.get('status')=='generated' and job.get('recovery'):
                job['recovery']={**job['recovery'],'state':'recovered'}
                self._log(job,'recovery_result_received')
            return self.public(job) if job else result

    def payload(self, job):
        payload = super().payload(job)
        if job.get('collect_only'):
            payload.update(collect_only=True, conversation_id=job['conversation_id'], start_url=job['conversation_url'])
        elif job.get('provider') in ('photoroom', 'gemini-watermark', 'fal-background') or job.get('image_task') == 'chat':
            payload['image_task'] = job['image_task']
        elif job.get('provider') == 'gallery':
            payload['image_task'] = 'extract'
            payload['start_url'] = job.get('prompt')
        elif job.get('provider') == 'flow':
            payload['image_task'] = job.get('image_task') or ('edit' if payload.get('images') else 'generate')
            if job.get('meta'):
                payload['meta'] = job['meta']
        elif job.get('provider', 'chatgpt') in ('chatgpt', 'gemini', 'qwen', 'arena'):
            # Add execution intent at dispatch time; the original request/digest remains stable for retries.
            payload['image_task'] = job.get('image_task') or ('edit' if payload.get('images') else 'generate')
            payload['prompt'] = image_task_prompt(job['prompt'], payload['image_task'] == 'edit')
            if job.get('provider', 'chatgpt') == 'chatgpt' and (job.get('recovery') or {}).get('action')=='retry_preflight' and (job.get('recovery') or {}).get('attempts',0)>0:
                payload['image_mode_strategy']='explicit_request'
        return payload

    def recover_collection(self, jid):
        with self.lock:
            job=self.jobs.get(jid)
            if not job or job.get('image_task') == 'chat' or job.get('provider')!='chatgpt' or job.get('status') not in ('error','timeout') or not job.get('conv_fresh'):
                raise ValueError('collection_recovery_not_available')
            if not re.fullmatch(r'[0-9a-f-]{36}',job.get('conversation_id','')) or job.get('conversation_url')!='https://chatgpt.com/c/'+job['conversation_id']:
                raise ValueError('collection_conversation_invalid')
            if job.get('error') not in ('expected_exactly_one_image','browser_result_uncertain'):
                raise ValueError('collection_recovery_not_safe')
            self._set(job,'queued',collect_only=True,stage='recovering',error=None,close_tab=False,close_dispatched=False)
            return self.public(job)

class DevCommandQueue:
    """In-memory command relay between local MCP server and opt-in Extension Dev Mode."""
    def __init__(self):
        self.lock = threading.Condition()
        self.pending = collections.deque()
        self.waiters = {}
        self.active_claims = 0
        self.dev_seen = float('-inf')

    def is_connected(self):
        with self.lock:
            return self.active_claims > 0 or (time.monotonic() - self.dev_seen) < 25

    def claim_connected(self, connected, wait=15):
        deadline = time.monotonic() + max(0.0, min(float(wait), 20.0))
        with self.lock:
            self.active_claims += 1
            self.dev_seen = time.monotonic()
            self.lock.notify_all()
            try:
                while connected():
                    self.dev_seen = time.monotonic()
                    if self.pending:
                        return self.pending.popleft()
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        return None
                    self.lock.wait(timeout=min(0.25, remaining))
                return None
            finally:
                self.active_claims = max(0, self.active_claims - 1)
                self.lock.notify_all()

    def exec(self, action, params=None, timeout_s=30):
        timeout_s = max(1.0, min(float(timeout_s or 30), 120.0))
        cmd_id = 'dev_' + secrets.token_hex(8)
        ev = threading.Event()
        waiter = {'event': ev, 'result': None}
        with self.lock:
            if not (self.active_claims > 0 or (time.monotonic() - self.dev_seen) < 25):
                # Give an imminent reconnect up to 1.5s before failing fast.
                self.lock.wait_for(lambda: self.active_claims > 0, timeout=1.5)
            if not (self.active_claims > 0 or (time.monotonic() - self.dev_seen) < 25):
                raise ConnectionError('dev_mode_not_connected')
            self.waiters[cmd_id] = waiter
            self.pending.append({'id': cmd_id, 'action': str(action), 'params': params or {}})
            self.lock.notify_all()
        if not ev.wait(timeout=timeout_s):
            with self.lock:
                self.waiters.pop(cmd_id, None)
            raise TimeoutError('dev_command_timeout')
        return waiter['result']

    def resolve(self, cmd_id, data):
        with self.lock:
            self.dev_seen = time.monotonic()
            waiter = self.waiters.pop(cmd_id, None)
            if not waiter:
                return False
            waiter['result'] = data
            waiter['event'].set()
            return True


def serve():
    config = json.loads((Path(__file__).parent / 'bridge-config.json').read_text(encoding='utf-8'))
    # An old adapter must not consume recovery attempts before the updated extension is loaded.
    queue = DurableQueue(Path(__file__).parent / 'data', recovery_enabled=False)
    dev_queue = DevCommandQueue()
    worker_seen = [float('-inf')]
    text_worker_seen = [float('-inf')]
    reload_requested = [False]
    origin = 'chrome-extension://' + config['extension_id']

    def health():
        now = time.monotonic()
        return {'status': 'online', 'worker_connected': now - worker_seen[0] < 60,
                'recovery_client_ready': queue.recovery_enabled,
                'text_protocol': 1, 'text_worker_connected': now - text_worker_seen[0] < 60,
                'dev_mode_connected': dev_queue.is_connected()}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args): pass
        def send_json(self, code, obj):
            data = json.dumps(obj, ensure_ascii=False).encode('utf-8')
            try:
                self.send_response(code)
                if self.headers.get('Origin') == origin:
                    self.send_header('Access-Control-Allow-Origin', origin)
                    self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
                    self.send_header('Access-Control-Allow-Headers', 'Content-Type, X-Bridge-Token')
                    self.send_header('Access-Control-Allow-Private-Network', 'true')
                self.send_header('Content-Type', 'application/json; charset=utf-8')
                self.send_header('Content-Length', str(len(data))); self.end_headers(); self.wfile.write(data)
                return True
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError): return False

        def connected(self):
            try:
                readable,_,_=select.select([self.connection],[],[],0)
                return not readable or self.connection.recv(1,socket.MSG_PEEK)!=b''
            except OSError: return False

        def allowed(self):
            return (self.headers.get('Host') in ('127.0.0.1:5683', 'localhost:5683') and
                    self.headers.get('Origin', origin) == origin and
                    hmac.compare_digest(self.headers.get('X-Bridge-Token', ''), config['token']))

        def do_OPTIONS(self):
            self.send_json(204 if self.headers.get('Origin') == origin else 403, {})

        def do_GET(self):
            path = urlparse(self.path).path
            if path == '/health':
                return self.send_json(200, health())
            if not self.allowed(): return self.send_json(403, {'error': 'bridge_unauthorized'})
            if path == '/api/imagegen/status':
                return self.send_json(200, health())
            if path == '/api/dev/status':
                return self.send_json(200, {'dev_mode_connected': dev_queue.is_connected(),
                                            'active_claims': dev_queue.active_claims})
            if path == '/api/imagegen/actions': return self.send_json(200, {'actions': queue.actions()})
            match = re.fullmatch(r'/api/imagegen/jobs/(ig[\w-]+)/log', path)
            if match:
                info = queue.debug_of(match[1])
                return self.send_json(200 if info else 404, info or {'error': 'job_not_found'})
            match = re.fullmatch(r'/api/imagegen/jobs/(ig[\w-]+)(/payload)?', path)
            if match:
                with queue.lock: queue.expire()
                job = queue.get_payload(match[1]) if match[2] else queue.get(match[1])
                return self.send_json(200 if job else 404, job or {'error': 'job_not_found'})
            match = re.fullmatch(r'/api/imagegen/files/(ig[\w-]+)/([\w.-]+)', path)
            if match:
                found = queue.file_path(match[1], match[2])
                if not found: return self.send_json(404, {'error': 'file_not_found'})
                data = Path(found[0]).read_bytes()
                self.send_response(200); self.send_header('Content-Type', found[1]); self.send_header('Content-Length', str(len(data))); self.end_headers()
                try: self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError): pass
                return
            self.send_json(404, {'error': 'not_found'})

        def do_POST(self):
            if not self.allowed(): return self.send_json(403, {'error': 'bridge_unauthorized'})
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if length < 1 or length > 60 * 1024 * 1024: return self.send_json(413, {'error': 'payload_too_large'})
                data = json.loads(self.rfile.read(length))
                if not isinstance(data, dict): raise ValueError('invalid_body')
                path = urlparse(self.path).path
                if path == '/api/dev/claim':
                    if data.get('worker') != config['extension_id']: raise ValueError('worker_mismatch')
                    cmd = dev_queue.claim_connected(self.connected, wait=data.get('wait', 15))
                    return self.send_json(200, {'command': cmd})
                if path == '/api/dev/result':
                    if data.get('worker') != config['extension_id']: raise ValueError('worker_mismatch')
                    ok = dev_queue.resolve(str(data.get('id') or ''), data.get('result') or {})
                    return self.send_json(200, {'ok': ok})
                if path == '/api/dev/exec':
                    action = str(data.get('action') or '').strip()
                    if not action: raise ValueError('missing_action')
                    try:
                        res = dev_queue.exec(action, data.get('params'), timeout_s=data.get('timeout_s', 30))
                        return self.send_json(200, res)
                    except ConnectionError:
                        return self.send_json(503, {'ok': False, 'error': 'dev_mode_not_connected'})
                    except TimeoutError:
                        return self.send_json(504, {'ok': False, 'error': 'dev_command_timeout'})
                if path == '/api/imagegen/jobs':
                    job = queue.submit(data)
                    queue.trace(job['job_id'], 'info', 'submitted', {
                        'provider': job.get('provider'), 'image_task': job.get('image_task'),
                        'refs': len(job.get('ref_images') or []), 'timeout_s': job.get('timeout_s'),
                    })
                    return self.send_json(200, {'job_ids': [job['job_id']], 'jobs': [job]})
                if path == '/api/extension/reload':
                    reload_requested[0] = True
                    with queue.lock:
                        queue.cond.notify_all()
                    return self.send_json(200, {'ok': True, 'queued': True})
                if path == '/api/imagegen/claim':
                    if data.get('worker') != config['extension_id']: raise ValueError('worker_mismatch')
                    worker_seen[0] = time.monotonic()
                    if reload_requested[0]:
                        reload_requested[0] = False
                        return self.send_json(200, {'jobs': [], 'reload': True})
                    supports_text = data.get('text_protocol') == 1
                    if supports_text: text_worker_seen[0] = worker_seen[0]
                    if data.get('recovery_protocol') == 1:
                        with queue.lock:queue.recovery_enabled=True
                    providers = data.get('providers', ['chatgpt', 'mai'])
                    if not isinstance(providers, list) or not all(isinstance(p, str) for p in providers):
                        raise ValueError('invalid_worker_providers')
                    result=queue.claim_connected(self.connected,data['worker'],providers=set(providers),
                                                 supports_text=supports_text)
                    if result:
                        for claimed in result.get('jobs') or []:
                            queue.trace(claimed.get('job_id'), 'info', 'claimed by extension',
                                        {'worker': data.get('worker'), 'providers': providers})
                    return self.send_json(200,result) if result is not None else None
                match = re.fullmatch(r'/api/imagegen/jobs/(ig[\w-]+)/(progress|result|ack|cancel|action-done|recover|recover-unstarted)', path)
                if match:
                    jid, action = match.groups()
                    if action == 'ack':
                        result = queue.ack_keep(jid)
                        queue.trace(jid, 'info', 'ack (tab will close, conversation kept)')
                    elif action == 'cancel':
                        result = queue.cancel_job(jid)
                        queue.trace(jid, 'info', 'cancelled by client (conversation kept)')
                    elif action == 'recover':
                        result = queue.recover_collection(jid)
                        queue.trace(jid, 'info', 'recover_collection')
                    elif action == 'recover-unstarted':
                        result = queue.recover_unstarted(jid)
                        queue.trace(jid, 'info', 'recover_unstarted')
                    elif action == 'progress':
                        result = queue.progress(jid, data)
                        trace = data.get('trace') if isinstance(data.get('trace'), dict) else None
                        if trace:
                            queue.trace(jid, trace.get('level') or 'info', trace.get('message') or '(trace)',
                                        trace.get('detail'))
                        stage = data.get('stage')
                        if stage:
                            queue.trace(jid, 'info', f'stage {stage}', trace.get('detail') if trace else None)
                    else:
                        result = {'progress': queue.progress, 'result': queue.result, 'action-done': queue.action_done}[action](jid, data)
                        if action == 'result':
                            error = data.get('error')
                            level = 'error' if error else 'info'
                            queue.trace(jid, level, 'extension result' if not error else 'extension error',
                                        {'error': str(error)[:800], 'images': len(data.get('images') or [])} if error
                                        else {'images': len(data.get('images') or []),
                                              'conversation_url': data.get('conversation_url')})
                        else:
                            queue.trace(jid, 'info', f'action {action}', data)
                    return self.send_json(200 if result else 404, result or {'error': 'job_not_found'})
                self.send_json(404, {'error': 'not_found'})
            except (ValueError, TypeError, KeyError): self.send_json(400, {'error': 'invalid_job_request'})
            except Exception: self.send_json(500, {'error': 'bridge_internal_error'})

    server = ThreadingHTTPServer(('127.0.0.1', 5683), Handler)
    server.daemon_threads = True
    print('Studio ImageGen bridge listening on 127.0.0.1:5683', flush=True)
    server.serve_forever()

if __name__ == '__main__': serve()

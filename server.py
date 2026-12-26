#!/usr/bin/env python3
"""Local server for the English speaking practice app.

Python 3 equivalent of server.ps1 so the app runs on macOS/Linux without PowerShell.
Uses only the standard library.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
import html
import io
import json
import os
import posixpath
import re
import socket
import subprocess
import sys
import tempfile
import threading
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
import zipfile
from datetime import datetime, timezone
from html.parser import HTMLParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
PUBLIC_DIR = os.path.join(ROOT, 'public')
DATA_DIR = os.path.join(ROOT, 'data')
PROGRESS_FILE = os.path.join(DATA_DIR, 'progress.json')
BACKUP_DIR = os.path.join(DATA_DIR, 'backups')
CURRICULUM_FILE = os.path.join(DATA_DIR, 'curriculum.json')
CUSTOM_FILE = os.path.join(DATA_DIR, 'custom.json')
DICT_CACHE_FILE = os.path.join(DATA_DIR, 'dict-cache.json')

MAX_PROGRESS_BYTES = 300000
MAX_CUSTOM_BYTES = 800000
MAX_DOCX_BYTES = 15728640
MAX_PPTX_BYTES = 15728640
URL_IMPORT_TIMEOUT = 15
MAX_URL_BYTES = 5 * 1024 * 1024
MAX_URL_TEXT_CHARS = 400000
COURSE_MAX_INPUT_CHARS = 12000
COURSE_MAX_SENTENCES = 12
REGEN_MAX_SENTENCES = 60
KNOWLEDGE_TYPES = ('grammar', 'collocation', 'usage', 'listening', 'speaking')
KNOWLEDGE_LEVELS = ('must', 'key', 'extra')
KNOWLEDGE_LEVEL_DEFAULT = 'key'
KNOWLEDGE_LEVEL_ORDER = {'must': 0, 'key': 1, 'extra': 2}
KNOWLEDGE_LEVEL_ALIASES = {
    'must': 'must', 'must-know': 'must', 'must know': 'must', 'core': 'must', 'essential': 'must',
    'basic': 'must', '必会': 'must', '核心': 'must', '基础': 'must',
    'key': 'key', 'important': 'key', 'major': 'key', '重点': 'key', '重要': 'key',
    'extra': 'extra', 'extension': 'extra', 'extended': 'extra', 'optional': 'extra', 'advanced': 'extra',
    '拓展': 'extra', '扩展': 'extra', '了解': 'extra', '拔高': 'extra',
}
MAX_MESSAGES = 20
MAX_MESSAGE_CHARS = 2000

DEFAULT_SYSTEM_PROMPT = (
    'You are a friendly English speaking partner for a Chinese learner. Reply in simple English, '
    'give a short Chinese translation of the reply, one short Chinese feedback sentence, and output only JSON: '
    '{"reply":"","translation":"","feedback":"","suggestion":""}'
)

NO_KEY_MESSAGE = (
    'Missing OPENAI_API_KEY. Copy .env.example to .env, fill in the key, then restart the server.'
)

ANALYZE_PROMPT = '''You are an English-learning card generator for a Chinese learner who can read English but struggles to speak.
Style: make knowledge points as rigorous and accurate as Teacher Aili (艾力老师) — exact rules, precise wording, common mistakes and confusable expressions; coach listening and speaking like Teacher Sun Zhili (孙志立老师) — 连读、弱读、失去爆破、重音与节奏、语调、意群停顿、口型舌位、影子跟读.
Input: a JSON array of English sentences.
Output: ONLY a JSON array, same order, one object per sentence:
{"en":"<original sentence, unchanged>","zh":"<natural Chinese translation>","scene":"<4-10 Chinese characters, scenario label>","knowledge":[{"type":"grammar"|"collocation"|"usage"|"listening"|"speaking","level":"must"|"key"|"extra","title":"<short Chinese title>","explain":"<1-2 short beginner-friendly Chinese sentences>","example":"<one short simple English example sentence using the pattern, max 15 words, different from the original>","exampleZh":"<natural Chinese translation of the example sentence>"}]}
Rules: 2 to 3 knowledge items per sentence: at least one grammar/collocation/usage item (Aili-style, accurate and practical) and at least one listening or speaking item (Sun-style, tied to the actual words in the sentence); grade each item with level: must = 必会（最核心、必须完全掌握）, key = 重点（重要、高频）, extra = 拓展（了解即可）; every knowledge item must include its own example sentence and its Chinese translation; no markdown, no code fences, no extra text.
'''

COURSE_PROMPT = '''You are a master English course designer for a Chinese adult learner who can read English but wants stronger listening and speaking. Turn the supplied learning material (an English article, English courseware, or a teaching PPT) into one micro-lesson.
Use two master teachers' strengths at the same time:
1) Knowledge points with the rigor and accuracy of Teacher Aili (艾力老师): correct and precise rules, exact wording, clear structure, high-yield exam and usage points, common mistakes and easily confused expressions; never vague or invented; explain in plain Chinese.
2) Listening and speaking coaching with the strengths of Teacher Sun Zhili (孙志立老师): train the ear and the mouth — 连读、弱读、失去爆破、重音与节奏、语调、意群停顿、口型舌位、影子跟读步骤; teach practical spoken expressions.
Input JSON: {"title":"<lesson title>","material":"<extracted text, maybe truncated>","truncated":true|false}
Output ONLY one JSON object, no markdown, no code fences, no extra text:
{"overview":"<2-3 Chinese sentences: what this material teaches and how to study it>","knowledgePoints":[{"type":"grammar"|"collocation"|"usage"|"listening"|"speaking","level":"must"|"key"|"extra","title":"<short Chinese title>","explain":"<1-2 precise Chinese sentences>","example":"<short natural English example, max 16 words>","exampleZh":"<its Chinese translation>"}],"sentences":[{"en":"<practice sentence>","zh":"<natural Chinese translation>","scene":"<4-10 Chinese characters>","knowledge":[{"type":"grammar"|"collocation"|"usage"|"listening"|"speaking","level":"must"|"key"|"extra","title":"<short Chinese title>","explain":"<1-2 precise Chinese sentences>","example":"<short natural English example, max 16 words>","exampleZh":"<its Chinese translation>"}]}]}
Rules:
- knowledgePoints: list ALL core knowledge points of the whole material — there is NO upper limit on the number and you must not omit any important point. List every distinct Aili-style point (grammar/collocation/usage) and Sun-style point (listening/speaking) that the material teaches; never repeat yourself and never invent points that the material does not support. Order them by level: all must first, then key, then extra.
- Grade every knowledge item (both knowledgePoints and each sentence's knowledge) with level: must = 必会（最核心、必须完全掌握）, key = 重点（重要、高频、需要熟练掌握）, extra = 拓展（了解即可）. Reserve must for the few most essential points; most points should be key or extra.
- sentences: 8 to 12 practice sentences. Prefer complete natural sentences that really appear in the material (keep the original wording; only drop bullets, numbers or slide labels); if the material is a word list, phrase list or slide outline, write natural practice sentences using its key words and patterns. Each en is 6 to 30 words.
- Each sentence needs 2 to 4 knowledge items: at least one Aili-style item (grammar/collocation/usage) and at least one Sun-style item (listening or speaking). For listening or speaking items, point to the exact words and sound changes or mouth movements in that sentence; no generic advice.
- Every knowledge item must include an English example sentence (max 16 words) and its Chinese translation exampleZh; examples must be correct, natural and beginner-friendly.
- Chinese explanations must be concise, accurate and free of vague claims. If truncated is true, focus on the given part.'''

REGEN_PROMPT = '''You are a master English course designer for a Chinese adult learner who can read English but wants stronger listening and speaking. The learner has already imported an article as a mini-course. Refresh its knowledge points from the article's existing practice sentences — keep those sentences unchanged.
Use two master teachers' strengths at the same time:
1) Knowledge points with the rigor and accuracy of Teacher Aili (艾力老师): correct and precise rules, exact wording, clear structure, high-yield exam and usage points, common mistakes and easily confused expressions; never vague or invented; explain in plain Chinese.
2) Listening and speaking coaching with the strengths of Teacher Sun Zhili (孙志立老师): train the ear and the mouth — 连读、弱读、失去爆破、重音与节奏、语调、意群停顿、口型舌位、影子跟读步骤; teach practical spoken expressions.
Input JSON: {"title":"<article title>","sentences":[{"index":1,"en":"<sentence>","zh":"<Chinese translation>","scene":"<scenario>"},...]}
Output ONLY one JSON object, no markdown, no code fences, no extra text:
{"overview":"<2-3 Chinese sentences: what this article teaches and how to study it>","knowledgePoints":[{"type":"grammar"|"collocation"|"usage"|"listening"|"speaking","level":"must"|"key"|"extra","title":"<short Chinese title>","explain":"<1-2 precise Chinese sentences>","example":"<short natural English example, max 16 words>","exampleZh":"<its Chinese translation>"}],"sentences":[{"index":1,"en":"<original sentence, unchanged>","knowledge":[{"type":"grammar"|"collocation"|"usage"|"listening"|"speaking","level":"must"|"key"|"extra","title":"<short Chinese title>","explain":"<1-2 precise Chinese sentences>","example":"<short natural English example, max 16 words>","exampleZh":"<its Chinese translation>"}]}]}
Rules:
- knowledgePoints: list ALL core knowledge points of the whole article — there is NO upper limit on the number and you must not omit any important point. List every distinct Aili-style point (grammar/collocation/usage) and Sun-style point (listening/speaking) that these sentences teach; never repeat yourself and never invent points that the sentences do not support. Order them by level: all must first, then key, then extra.
- Grade every knowledge item (both knowledgePoints and each sentence's knowledge) with level: must = 必会（最核心、必须完全掌握）, key = 重点（重要、高频、需要熟练掌握）, extra = 拓展（了解即可）. Reserve must for the few most essential points; most points should be key or extra.
- sentences: return one object for EVERY input sentence, keeping the same index and the exact original en. Never add, remove, merge, split or rewrite sentences.
- Each sentence needs 2 to 4 knowledge items: at least one Aili-style item (grammar/collocation/usage) and at least one Sun-style item (listening or speaking). For listening or speaking items, point to the exact words and sound changes or mouth movements in that sentence; no generic advice.
- Every knowledge item must include an English example sentence (max 16 words) and its Chinese translation exampleZh; examples must be correct, natural and beginner-friendly.
- Chinese explanations must be concise, accurate and free of vague claims.'''

COACH_PROMPT = '''You are a supportive English speaking coach for a Chinese beginner who has just studied a model sentence.
Input JSON: {"target":"<model sentence>","said":"<sentence the learner said>","points":["<pattern names>"]}
Judge whether the learner used the target grammar pattern or a close paraphrase of the target meaning in their own sentence (different words are fine).
Output ONLY one JSON object, no markdown, no code fences:
{"used":true|false,"feedback":"<1-2 short, friendly Chinese sentences of concrete feedback>","sample":"<one simple natural English sentence the learner could use next time>"}
Rules: feedback must be in Chinese and under 60 Chinese characters; sample must be simple English under 15 words; if said is off-topic, too short or unclear, used=false and encourage a retry.
'''

AI_DICT_PROMPT = '''You are a compact English-Chinese learner's dictionary for a Chinese beginner.
Input: one English word.
Output ONLY one JSON object, no markdown, no code fences:
{"phonetic":"<IPA if known, else empty>","pos":"<part of speech, short>","defs":[{"zh":"<short Chinese meaning>","en":"<short English definition, optional>"}],"examples":[{"en":"<simple example sentence>","zh":"<Chinese translation>"}]}
Rules: 1 to 3 common meanings ordered by frequency; simple Chinese; 1 to 2 short examples; no extra text.
'''

API_KEY = ''
BASE_URL = 'https://api.openai.com/v1'
MODEL = 'gpt-4o-mini'
SYSTEM_PROMPT = ''

FENCE_RE = re.compile(r'```(?:json)?\s*(.*?)```', re.DOTALL)
SPAN_OPEN_RE = re.compile(r'<span', re.IGNORECASE)
SPAN_CLOSE_RE = re.compile(r'</span>', re.IGNORECASE)
WORD_RE = re.compile(r"^[A-Za-z][A-Za-z'-]{0,47}$")

_DICT_CACHE = {}
_DICT_LOCK = threading.Lock()
_DICT_LOADED = False
DICT_CACHE_MAX = 3000
DICT_CACHE_TTL_MINUTES = 360
DICT_UNSTABLE_TTL_MINUTES = 10
DICT_PREWARM_TTL_MINUTES = 60 * 24 * 90
DICT_PREWARM_WORKERS = 3
DICT_TOKEN_RE = re.compile(r"[A-Za-z][A-Za-z'’-]*")
_PREWARM_LOCK = threading.Lock()
_PREWARM_STATE = {'running': False, 'pending': False}
_AUDIO_CACHE = {}
_AUDIO_LOCK = threading.Lock()
AUDIO_TEXT_RE = re.compile(r"^[A-Za-z][A-Za-z0-9'’\-\s,.?!;:]{0,199}$")
AUDIO_WORD_RE = re.compile(r"^[A-Za-z][A-Za-z'’\-]{0,47}$")
BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
_PROGRESS_LOCK = threading.Lock()
_CUSTOM_LOCK = threading.Lock()
INVALID_BODY = object()

CONTENT_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.json': 'application/json; charset=utf-8',
}


def load_env():
    env_file = os.path.join(ROOT, '.env')
    if not os.path.isfile(env_file):
        return
    with open(env_file, 'r', encoding='utf-8-sig', errors='replace') as f:
        lines = f.read().splitlines()
    for line in lines:
        m = re.match(r'^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$', line)
        if not m:
            continue
        name = m.group(1)
        value = m.group(2).strip().strip('"').strip("'")
        if not os.environ.get(name):
            os.environ[name] = value


def json_bytes(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(',', ':')).encode('utf-8')


def json_text(obj, depth=None):
    return json.dumps(obj, ensure_ascii=False, separators=(',', ':'))


def json_file_bytes(obj):
    return (json.dumps(obj, ensure_ascii=False, indent=2) + '\n').encode('utf-8')


def write_bytes_atomic(path, data):
    """Write via a unique temp file in the same folder, then swap it into place."""
    directory = os.path.dirname(path) or '.'
    os.makedirs(directory, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=os.path.basename(path) + '.', suffix='.tmp', dir=directory)
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def ps_str(value):
    if value is None:
        return ''
    if isinstance(value, bool):
        return 'True' if value else 'False'
    if isinstance(value, str):
        return value
    return str(value)


class LlmError(Exception):
    pass


def invoke_llm_raw(messages, temperature):
    payload = json.dumps(
        {'model': MODEL, 'temperature': temperature, 'messages': messages},
        ensure_ascii=False,
        separators=(',', ':'),
    )
    req = urllib.request.Request(
        BASE_URL + '/chat/completions', data=payload.encode('utf-8'), method='POST'
    )
    req.add_header('Content-Type', 'application/json; charset=utf-8')
    req.add_header('Authorization', 'Bearer ' + API_KEY)
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as e:
        detail = ''
        try:
            detail = e.read().decode('utf-8', 'replace')
        except Exception:
            detail = ''
        if detail:
            raise LlmError(detail[:300])
        raise LlmError('HTTP Error %s: %s' % (e.code, e.reason))
    except urllib.error.URLError as e:
        raise LlmError(str(e.reason))
    except Exception as e:
        raise LlmError(str(e))

    try:
        response = json.loads(raw.decode('utf-8', 'replace'))
        choices = response.get('choices') if isinstance(response, dict) else None
        content = None
        if choices and isinstance(choices[0], dict) and isinstance(choices[0].get('message'), dict):
            content = choices[0]['message'].get('content')
    except Exception:
        content = None
    if content is None or not ps_str(content).strip():
        raise LlmError('The model returned an empty response.')
    return ps_str(content)


def parse_model_output(content):
    text = content.strip()
    if not text:
        return {'reply': 'Sorry, could you say that again?', 'translation': '', 'feedback': '', 'suggestion': ''}
    candidate = text
    m = FENCE_RE.search(text)
    if m:
        candidate = m.group(1).strip()
    else:
        m2 = re.search(r'\{.*\}', text, re.DOTALL)
        if m2:
            candidate = m2.group(0).strip()
    try:
        obj = json.loads(candidate)
    except Exception:
        obj = None
    if isinstance(obj, dict):
        reply = text
        r = obj.get('reply')
        if isinstance(r, str) and r.strip():
            reply = r.strip()
        translation = obj.get('translation')
        translation = translation.strip() if isinstance(translation, str) else ''
        feedback = obj.get('feedback')
        feedback = feedback.strip() if isinstance(feedback, str) else ''
        suggestion = obj.get('suggestion')
        suggestion = suggestion.strip() if isinstance(suggestion, str) else ''
        return {'reply': reply, 'translation': translation, 'feedback': feedback, 'suggestion': suggestion}
    return {'reply': text, 'translation': '', 'feedback': '', 'suggestion': ''}


def clean_knowledge_items(raw, limit=None, default_level=None):
    if isinstance(raw, dict):
        raw = [raw]
    elif not isinstance(raw, list):
        raw = []
    items = []
    for k in raw:
        if k is None:
            continue
        if not isinstance(k, dict):
            k = {}
        k_type = ps_str(k.get('type')).strip().lower()
        if k_type not in KNOWLEDGE_TYPES:
            k_type = 'usage'
        k_title = k.get('title')
        k_title = re.sub(r'\s+', ' ', k_title).strip() if isinstance(k_title, str) else ''
        k_explain = k.get('explain')
        k_explain = re.sub(r'\s+', ' ', k_explain).strip() if isinstance(k_explain, str) else ''
        if not k_title or not k_explain:
            continue
        item = {'type': k_type, 'title': k_title[:100], 'explain': k_explain[:500]}
        k_level = k.get('level')
        k_level = KNOWLEDGE_LEVEL_ALIASES.get(k_level.strip().lower(), '') if isinstance(k_level, str) else ''
        if k_level not in KNOWLEDGE_LEVELS:
            k_level = default_level if default_level in KNOWLEDGE_LEVELS else ''
        if k_level:
            item['level'] = k_level
        k_example = k.get('example')
        k_example = k_example.strip() if isinstance(k_example, str) else ''
        if len(k_example) > 200:
            k_example = k_example[:200]
        if k_example:
            item['example'] = k_example
            k_example_zh = k.get('exampleZh')
            k_example_zh = k_example_zh.strip() if isinstance(k_example_zh, str) else ''
            if len(k_example_zh) > 200:
                k_example_zh = k_example_zh[:200]
            if k_example_zh:
                item['exampleZh'] = k_example_zh
        items.append(item)
        if limit is not None and len(items) >= limit:
            break
    return items


def clean_regenerated_sentences(raw_sentences, inputs):
    if isinstance(raw_sentences, dict):
        raw_sentences = [raw_sentences]
    elif not isinstance(raw_sentences, list):
        raw_sentences = []
    keys = [re.sub(r'\s+', ' ', s['en']).strip().lower() for s in inputs]
    by_key = {}
    for i, key in enumerate(keys):
        by_key.setdefault(key, i)
    results = [[] for _ in inputs]
    assigned = set()
    for item in raw_sentences:
        if not isinstance(item, dict):
            continue
        raw_en = item.get('en')
        en_key = re.sub(r'\s+', ' ', raw_en).strip().lower() if isinstance(raw_en, str) else ''
        target = by_key.get(en_key) if en_key else None
        if target is None:
            idx = item.get('index')
            if isinstance(idx, bool):
                idx = None
            elif isinstance(idx, str) and idx.strip().isdigit():
                idx = int(idx.strip())
            elif isinstance(idx, (int, float)):
                idx = int(idx)
            if isinstance(idx, int) and 1 <= idx <= len(inputs):
                target = idx - 1
        if target is None or target in assigned:
            continue
        knowledge = clean_knowledge_items(item.get('knowledge'), 4, KNOWLEDGE_LEVEL_DEFAULT)
        if knowledge:
            results[target] = knowledge
            assigned.add(target)
    return results


def extract_json_dict(content):
    text = (content or '').strip()
    if not text:
        return None
    candidates = []
    m = FENCE_RE.search(text)
    if m:
        candidates.append(m.group(1).strip())
    candidates.append(text)
    start = text.find('{')
    end = text.rfind('}')
    if start >= 0 and end > start:
        candidates.append(text[start:end + 1])
    for cand in candidates:
        try:
            obj = json.loads(cand)
        except Exception:
            continue
        if isinstance(obj, dict):
            return obj
    return None


def _pptx_xml_text(xml):
    s = re.sub(r'<a:br\b[^>]*/>', '\n', xml)
    s = re.sub(r'<a:br\b[^>]*>.*?</a:br>', '\n', s, flags=re.DOTALL)
    s = s.replace('</a:p>', '\n')
    s = re.sub(r'<[^>]+>', '', s)
    s = html.unescape(s).replace('\u00a0', ' ').replace('\v', '\n')
    lines = []
    for line in s.splitlines():
        line = re.sub(r'[ \t]+', ' ', line).strip()
        if line:
            lines.append(line)
    return '\n'.join(lines)


def _pptx_notes_text(zf, names, resolve, slide_path):
    folder, base = slide_path.rsplit('/', 1)
    rels_name = resolve(folder + '/_rels/' + base + '.rels')
    if not rels_name:
        return ''
    try:
        rels_xml = zf.read(names[rels_name]).decode('utf-8', 'replace')
    except Exception:
        return ''
    for tag in re.findall(r'<Relationship\b[^>]*>', rels_xml):
        if 'notesSlide' not in tag:
            continue
        m = re.search(r'\bTarget="([^"]+)"', tag)
        if not m:
            continue
        target = m.group(1).replace('\\', '/')
        path = target.lstrip('/') if target.startswith('/') else posixpath.normpath(folder + '/' + target)
        actual = resolve(path)
        if not actual:
            continue
        try:
            text = _pptx_xml_text(zf.read(names[actual]).decode('utf-8', 'replace'))
        except Exception:
            continue
        lines = [ln for ln in text.splitlines() if ln.strip() and not re.match(r'^[\d\s‹#›]+$', ln.strip())]
        if lines:
            return '\n'.join(lines)
    return ''


def extract_pptx_text(data):
    """Extract readable text from a .pptx payload; raises ValueError with a user-facing message."""
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except Exception:
        raise ValueError('无法读取这个 PPT 文件，请确认它是 .pptx 格式（旧版 .ppt 请先在 PowerPoint / WPS 里另存为 .pptx 或 PDF）。')
    with zf:
        names = {}
        for raw_name in zf.namelist():
            names.setdefault(raw_name.replace('\\', '/'), raw_name)
        lower_to_path = {p.lower(): p for p in names}
        slide_paths = [p for p in names if re.match(r'^ppt/slides/slide\d+\.xml$', p, re.IGNORECASE)]
        if not slide_paths:
            raise ValueError('这个文件里没有找到 PPT 幻灯片内容。')

        def resolve(path):
            return lower_to_path.get(path.lower())

        ordered = []
        rel_map = {}
        rels_name = resolve('ppt/_rels/presentation.xml.rels')
        if rels_name:
            try:
                rels_xml = zf.read(names[rels_name]).decode('utf-8', 'replace')
                for tag in re.findall(r'<Relationship\b[^>]*>', rels_xml):
                    rid = re.search(r'\bId="([^"]+)"', tag)
                    target = re.search(r'\bTarget="([^"]+)"', tag)
                    if rid and target:
                        rel_map[rid.group(1)] = target.group(1)
            except Exception:
                rel_map = {}
        pres_name = resolve('ppt/presentation.xml')
        if pres_name and rel_map:
            try:
                pres_xml = zf.read(names[pres_name]).decode('utf-8', 'replace')
                for rid in re.findall(r'<p:sldId\b[^>]*\br:id="([^"]+)"', pres_xml):
                    target = rel_map.get(rid)
                    if not target:
                        continue
                    target = target.replace('\\', '/')
                    path = target.lstrip('/') if target.startswith('/') else posixpath.normpath('ppt/' + target)
                    actual = resolve(path)
                    if actual and actual.lower().startswith('ppt/slides/slide') and actual not in ordered:
                        ordered.append(actual)
            except Exception:
                ordered = []

        def slide_num(p):
            m = re.search(r'(\d+)\.xml$', p, re.IGNORECASE)
            return int(m.group(1)) if m else 0

        ordered.extend(sorted([p for p in slide_paths if p not in ordered], key=slide_num))
        blocks = []
        for path in ordered:
            try:
                text = _pptx_xml_text(zf.read(names[path]).decode('utf-8', 'replace'))
            except Exception:
                text = ''
            notes = _pptx_notes_text(zf, names, resolve, path)
            if notes:
                text = (text + '\n\n' + notes).strip() if text else notes
            if text and text not in blocks:
                blocks.append(text)
    return '\n\n'.join(blocks)


# ---------- Web page import (URL -> text) ----------

class _ArticleHtmlParser(HTMLParser):
    SKIP_TAGS = {
        'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe',
        'nav', 'aside', 'form', 'button', 'select', 'textarea', 'option',
    }
    BLOCK_TAGS = {
        'p', 'div', 'li', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
        'tr', 'table', 'section', 'article', 'main', 'blockquote', 'pre', 'hr',
        'figure', 'figcaption', 'dt', 'dd',
    }

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.title_parts = []
        self.all_parts = []
        self.article_parts = []
        self.main_parts = []
        self.in_title = False
        self.skip_depth = 0
        self.article_depth = 0
        self.main_depth = 0

    def _is_skipped(self, tag):
        if tag in self.SKIP_TAGS:
            return True
        return tag in ('header', 'footer') and self.article_depth == 0

    def handle_starttag(self, tag, attrs):
        tag = tag.lower()
        if tag == 'title':
            self.in_title = True
            return
        if tag == 'br':
            self._emit('\n')
            return
        if self._is_skipped(tag):
            self.skip_depth += 1
            return
        if tag == 'article':
            self.article_depth += 1
        elif tag == 'main':
            self.main_depth += 1
        if tag in self.BLOCK_TAGS:
            self._emit('\n')

    def handle_startendtag(self, tag, attrs):
        if tag.lower() == 'br':
            self._emit('\n')

    def handle_endtag(self, tag):
        tag = tag.lower()
        if tag == 'title':
            self.in_title = False
            return
        if self._is_skipped(tag):
            if self.skip_depth > 0:
                self.skip_depth -= 1
            return
        if tag == 'article' and self.article_depth > 0:
            self.article_depth -= 1
        elif tag == 'main' and self.main_depth > 0:
            self.main_depth -= 1
        if tag in self.BLOCK_TAGS:
            self._emit('\n')

    def handle_data(self, data):
        if self.in_title:
            self.title_parts.append(data)
        elif self.skip_depth == 0:
            self._emit(data)

    def _emit(self, text):
        if not text:
            return
        self.all_parts.append(text)
        if self.article_depth > 0:
            self.article_parts.append(text)
        if self.main_depth > 0:
            self.main_parts.append(text)


def _clean_web_lines(parts):
    raw = ''.join(parts).replace('\xa0', ' ').replace('\u200b', '')
    lines = []
    for line in raw.split('\n'):
        line = re.sub(r'[ \t\r\f\v]+', ' ', line).strip()
        if line:
            lines.append(line)
    return '\n'.join(lines)


def _decode_web_bytes(data, content_type):
    charset = ''
    m = re.search(r'charset\s*=\s*["\']?([\w.:-]+)', content_type or '', re.I)
    if m:
        charset = m.group(1)
    if not charset:
        head = data[:8192].decode('ascii', 'ignore')
        m = re.search(r'<meta[^>]+charset\s*=\s*["\']?([\w.:-]+)', head, re.I)
        if m:
            charset = m.group(1)
    candidates = ([charset] if charset else []) + ['utf-8', 'gb18030']
    for enc in candidates:
        try:
            return data.decode(enc)
        except (LookupError, UnicodeDecodeError):
            continue
    return data.decode('utf-8', 'replace')


def import_url_article(raw_url):
    """Fetch a web page or plain-text URL and extract readable text. Returns (status, payload)."""
    url = raw_url.strip() if isinstance(raw_url, str) else ''
    if not url:
        return 400, {'message': '请先输入网址（例如：https://example.com/article）。'}
    if len(url) > 2048:
        return 400, {'message': '网址太长了，请检查后重试。'}
    if '://' not in url:
        url = 'https://' + url
    try:
        parts = urllib.parse.urlsplit(url)
    except Exception:
        parts = None
    if (
        parts is None
        or parts.scheme not in ('http', 'https')
        or not parts.netloc
        or any(ch.isspace() for ch in url)
    ):
        return 400, {'message': '网址格式不正确，请输入以 http:// 或 https:// 开头的网址。'}
    req = urllib.request.Request(url, method='GET')
    req.add_header(
        'User-Agent',
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36',
    )
    req.add_header('Accept', 'text/html,application/xhtml+xml,text/plain;q=0.9,application/xml;q=0.8,*/*;q=0.5')
    req.add_header('Accept-Language', 'en-US,en;q=0.9,zh-CN;q=0.8')
    timeout_msg = '打开网址超时，请检查网络后再试，或改用粘贴文本 / 选择文件。'
    generic_msg = '打不开这个网址，请检查网址是否正确、网络是否正常，或改用粘贴文本 / 选择文件。'
    try:
        resp = urllib.request.urlopen(req, timeout=URL_IMPORT_TIMEOUT)
    except urllib.error.HTTPError as e:
        code = getattr(e, 'code', 0)
        return 502, {'message': '网址打不开（HTTP %s）。请检查网址是否正确，或换一个公开的文章页面。' % code}
    except urllib.error.URLError as e:
        reason = getattr(e, 'reason', '')
        if isinstance(reason, socket.timeout) or 'timed out' in str(reason).lower():
            return 502, {'message': timeout_msg}
        return 502, {'message': generic_msg}
    except (socket.timeout, TimeoutError):
        return 502, {'message': timeout_msg}
    except Exception:
        return 502, {'message': generic_msg}
    try:
        with resp:
            final_url = resp.geturl() or url
            ctype_raw = resp.headers.get('Content-Type') or ''
            ctype = ctype_raw.split(';')[0].strip().lower()
            length_hdr = (resp.headers.get('Content-Length') or '').strip()
            if length_hdr.isdigit() and int(length_hdr) > MAX_URL_BYTES:
                return 413, {'message': '网页内容太大（超过 5 MB），请改用粘贴文本或选择文件。'}
            try:
                data = resp.read(MAX_URL_BYTES + 1)
            except (socket.timeout, TimeoutError):
                return 502, {'message': timeout_msg}
    except Exception:
        return 502, {'message': generic_msg}
    if len(data) > MAX_URL_BYTES:
        return 413, {'message': '网页内容太大（超过 5 MB），请改用粘贴文本或选择文件。'}
    ext = os.path.splitext(urllib.parse.urlsplit(final_url).path)[1].lower()
    if ctype == 'application/pdf' or ext == '.pdf':
        return 422, {'message': '这个网址是 PDF 文件，请先下载后用「选择文件」导入。'}
    doc_types = {
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-powerpoint',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    }
    if ctype in doc_types or ext in ('.doc', '.docx', '.ppt', '.pptx'):
        return 422, {'message': '这个网址是文档或 PPT 文件，请先下载后用「选择文件」导入。'}
    if ctype in ('text/html', 'application/xhtml+xml', 'application/xml', 'text/xml'):
        is_html = True
    elif ctype in ('text/plain', 'text/markdown', 'text/x-markdown', ''):
        is_html = data.lstrip()[:1] == b'<'
    elif ctype.startswith('text/'):
        is_html = False
    else:
        return 422, {'message': '这个网址不是网页或文本内容，暂时不能直接读取；请改用粘贴文本或选择文件。'}
    decoded = _decode_web_bytes(data, ctype_raw)
    if is_html:
        parser = _ArticleHtmlParser()
        try:
            parser.feed(decoded)
            parser.close()
        except Exception:
            pass
        title = re.sub(r'\s+', ' ', ''.join(parser.title_parts)).strip()[:200]
        article = _clean_web_lines(parser.article_parts)
        main = _clean_web_lines(parser.main_parts)
        everything = _clean_web_lines(parser.all_parts)
        if len(article) >= 80:
            text = article
        elif len(main) >= 80:
            text = main
        else:
            text = everything
    else:
        title = ''
        text = _clean_web_lines([decoded.replace('\r\n', '\n').replace('\r', '\n')])
    truncated = len(text) > MAX_URL_TEXT_CHARS
    if truncated:
        text = text[:MAX_URL_TEXT_CHARS].rstrip()
    if not text:
        return 422, {'message': '这个网页里没有读取到可用文字，可能需要登录或正文由脚本加载；请改用粘贴文本或选择文件。'}
    return 200, {'ok': True, 'text': text, 'title': title, 'url': final_url, 'truncated': truncated}


# ---------- Dictionary lookups (Youdao + Bing + Oxford) ----------

def plain_text(fragment):
    if not fragment:
        return ''
    s = re.sub(r'<script.*?</script>', ' ', fragment, flags=re.DOTALL | re.IGNORECASE)
    s = re.sub(r'<style.*?</style>', ' ', s, flags=re.DOTALL | re.IGNORECASE)
    s = re.sub(r'<[^>]+>', '', s, flags=re.DOTALL)
    s = html.unescape(s)
    s = s.replace('\u00a0', ' ')
    s = re.sub(r'\s+', ' ', s)
    return s.strip()


def get_span_inner(fragment, start_index):
    open_end = fragment.find('>', start_index)
    if open_end < 0:
        return ''
    depth = 1
    scan = open_end + 1
    length = len(fragment)
    while scan < length:
        open_m = SPAN_OPEN_RE.search(fragment, scan)
        close_m = SPAN_CLOSE_RE.search(fragment, scan)
        if close_m is None:
            break
        if open_m is not None and open_m.start() < close_m.start():
            tag_end = fragment.find('>', open_m.start())
            if tag_end < 0:
                break
            depth += 1
            scan = tag_end + 1
        else:
            depth -= 1
            if depth == 0:
                return fragment[open_end + 1:close_m.start()]
            scan = close_m.start() + 7
    return ''


def fetch_html(url, lang):
    req = urllib.request.Request(url, method='GET')
    req.add_header(
        'User-Agent',
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    )
    req.add_header('Accept', 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8')
    req.add_header('Accept-Language', lang)
    req.add_header('Sec-Fetch-Dest', 'document')
    req.add_header('Sec-Fetch-Mode', 'navigate')
    req.add_header('Sec-Fetch-Site', 'none')
    req.add_header('Sec-Fetch-User', '?1')
    req.add_header('Upgrade-Insecure-Requests', '1')
    with urllib.request.urlopen(req, timeout=15) as resp:
        raw = resp.read()
        charset = resp.headers.get_content_charset() or 'utf-8'
        try:
            return raw.decode(charset, 'replace')
        except LookupError:
            return raw.decode('utf-8', 'replace')


def _yd_text(value):
    if value is None:
        return ''
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, list):
        parts = []
        for item in value:
            t = _yd_text(item)
            if t:
                parts.append(t)
        return '；'.join(parts)
    if isinstance(value, dict):
        for key in ('#text', 'text', 'value', 'word', 'i'):
            if key in value:
                t = _yd_text(value[key])
                if t:
                    return t
    return ''


def _yd_l_text(l):
    if isinstance(l, str):
        return l.strip()
    if isinstance(l, dict):
        if 'i' in l:
            return _yd_text(l.get('i'))
        if '#text' in l:
            return _yd_text(l.get('#text'))
    return _yd_text(l)


def _yd_tr_l(tr_item):
    if not isinstance(tr_item, dict):
        return None
    tr_obj = tr_item.get('tr')
    if isinstance(tr_obj, dict):
        return tr_obj.get('l')
    if isinstance(tr_obj, list) and tr_obj and isinstance(tr_obj[0], dict):
        return tr_obj[0].get('l')
    if 'l' in tr_item:
        return tr_item.get('l')
    return None


def _yd_split_pos(text):
    t = plain_text(text).strip()
    m = re.match(r'^([A-Za-z]{1,6}\.)\s*(.+)$', t)
    if m:
        return m.group(1).lower(), m.group(2).strip()
    return '', t


def _yd_collect_sentences(l, out, seen, limit):
    if not isinstance(l, dict):
        return
    sents = l.get('sentence')
    if isinstance(sents, dict):
        sents = [sents]
    if not isinstance(sents, list):
        return
    for item in sents:
        if len(out) >= limit:
            return
        if not isinstance(item, dict):
            continue
        en = plain_text(_yd_text(item.get('en') or item.get('enShow') or ''))
        zh = plain_text(_yd_text(item.get('zh') or ''))
        if en and en not in seen:
            seen.add(en)
            out.append({'en': en, 'zh': zh})


def get_youdao_dictionary(word):
    result = {
        'id': 'youdao', 'ok': False, 'word': word, 'phonetic': '', 'phonetic_us': '', 'phonetic_uk': '',
        'pos': '', 'quick': [], 'defs': [], 'en_defs': [], 'examples': [], 'phrases': [],
        'synonyms': [], 'forms': [], 'derivatives': [],
    }
    url = 'https://dict.youdao.com/jsonapi?q=' + urllib.parse.quote(word, safe='')
    req = urllib.request.Request(url, method='GET')
    req.add_header('User-Agent', BROWSER_UA)
    req.add_header('Accept', 'application/json, text/plain, */*')
    req.add_header('Accept-Language', 'zh-CN,zh;q=0.9,en;q=0.8')
    req.add_header('Referer', 'https://dict.youdao.com/')
    with urllib.request.urlopen(req, timeout=15) as resp:
        obj = json.loads(resp.read().decode('utf-8', 'replace'))
    if not isinstance(obj, dict):
        return result

    examples = []
    seen_ex = set()

    ec_wrap = obj.get('ec')
    ec_words = ec_wrap.get('word') if isinstance(ec_wrap, dict) else None
    if isinstance(ec_words, dict):
        ec_words = [ec_words]
    ec_word = ec_words[0] if isinstance(ec_words, list) and ec_words and isinstance(ec_words[0], dict) else {}
    if ec_word:
        rp = ec_word.get('return-phrase')
        rp_text = _yd_l_text(rp.get('l') if isinstance(rp, dict) else rp)
        if rp_text:
            result['word'] = rp_text
        us = _yd_text(ec_word.get('usphone'))
        uk = _yd_text(ec_word.get('ukphone'))
        result['phonetic_us'] = us
        result['phonetic_uk'] = uk
        ph_parts = []
        if us:
            ph_parts.append('美 [' + us + ']')
        if uk:
            ph_parts.append('英 [' + uk + ']')
        result['phonetic'] = '  '.join(ph_parts)

        for group in ec_word.get('trs') or []:
            if not isinstance(group, dict):
                continue
            for tr in group.get('tr') or []:
                if not isinstance(tr, dict):
                    continue
                l = tr.get('l')
                text = _yd_l_text(l)
                if text:
                    pos, zh = _yd_split_pos(text)
                    result['defs'].append({'pos': pos, 'zh': zh})
                _yd_collect_sentences(l, examples, seen_ex, 4)
        result['defs'] = result['defs'][:6]

        for item in ec_word.get('wfs') or []:
            if not isinstance(item, dict):
                continue
            wf = item.get('wf')
            if not isinstance(wf, dict):
                continue
            value = _yd_text(wf.get('value'))
            name = _yd_text(wf.get('name'))
            if value:
                result['forms'].append({'name': name, 'value': value})
        result['forms'] = result['forms'][:8]

    blng_wrap = obj.get('blng_sents_part')
    blng = blng_wrap.get('sentence-pair') if isinstance(blng_wrap, dict) else None
    if isinstance(blng, dict):
        blng = [blng]
    if isinstance(blng, list):
        for s in blng:
            if len(examples) >= 4:
                break
            if not isinstance(s, dict):
                continue
            en = plain_text(_yd_text(s.get('sentence') or s.get('sentence-eng') or ''))
            zh = plain_text(_yd_text(s.get('sentence-translation') or ''))
            if en and en not in seen_ex:
                seen_ex.add(en)
                examples.append({'en': en, 'zh': zh})
    result['examples'] = examples[:4]

    phr_wrap = obj.get('phrs')
    refs = phr_wrap.get('phrs') if isinstance(phr_wrap, dict) else None
    if isinstance(refs, list):
        seen_phr = set()
        for item in refs:
            if len(result['phrases']) >= 6:
                break
            phr = item.get('phr') if isinstance(item, dict) else None
            if not isinstance(phr, dict):
                continue
            hw = phr.get('headword')
            l = hw.get('l') if isinstance(hw, dict) else hw
            phrase = _yd_l_text(l)
            if not phrase or phrase.lower() in seen_phr:
                continue
            zh_parts = []
            for tr in phr.get('trs') or []:
                t = _yd_l_text(_yd_tr_l(tr))
                if t:
                    zh_parts.append(t)
            if not zh_parts:
                continue
            seen_phr.add(phrase.lower())
            result['phrases'].append({'phrase': phrase, 'zh': '；'.join(dict.fromkeys(zh_parts))})

    syno_wrap = obj.get('syno')
    synos = syno_wrap.get('synos') if isinstance(syno_wrap, dict) else None
    if isinstance(synos, list):
        for group in synos:
            if len(result['synonyms']) >= 3:
                break
            syno = group.get('syno') if isinstance(group, dict) else None
            if not isinstance(syno, dict):
                continue
            words = []
            for w in syno.get('ws') or []:
                if isinstance(w, dict):
                    wd = _yd_text(w.get('w'))
                    if wd:
                        words.append(wd)
            words = list(dict.fromkeys(words))[:6]
            if not words:
                continue
            tran = plain_text(_yd_text(syno.get('tran'))).lstrip('；;，,. ')
            result['synonyms'].append({'pos': _yd_text(syno.get('pos')), 'words': words, 'tran': tran})

    rel_wrap = obj.get('rel_word')
    rels = rel_wrap.get('rels') if isinstance(rel_wrap, dict) else None
    if isinstance(rels, list):
        for group in rels:
            if len(result['derivatives']) >= 4:
                break
            rel = group.get('rel') if isinstance(group, dict) else None
            if not isinstance(rel, dict):
                continue
            words = []
            for w in rel.get('words') or []:
                if not isinstance(w, dict):
                    continue
                wd = _yd_text(w.get('word'))
                if not wd:
                    continue
                tran = plain_text(_yd_text(w.get('tran'))).lstrip('；;，,. ')
                words.append({'word': wd, 'zh': tran})
            if words:
                result['derivatives'].append({'pos': _yd_text(rel.get('pos')), 'words': words[:6]})

    ee_wrap = obj.get('ee')
    ee_word = ee_wrap.get('word') if isinstance(ee_wrap, dict) else None
    if isinstance(ee_word, list):
        ee_word = ee_word[0] if ee_word else None
    if isinstance(ee_word, dict):
        for group in ee_word.get('trs') or []:
            if len(result['en_defs']) >= 4:
                break
            if not isinstance(group, dict):
                continue
            pos = _yd_text(group.get('pos'))
            for tr in group.get('tr') or []:
                if len(result['en_defs']) >= 4:
                    break
                l = tr.get('l') if isinstance(tr, dict) else None
                text = plain_text(_yd_l_text(l))
                if text and not any(d['text'].lower() == text.lower() for d in result['en_defs']):
                    result['en_defs'].append({'pos': pos, 'text': text})

    result['ok'] = bool(
        result['defs'] or result['examples'] or result['phrases'] or result['en_defs']
        or result['forms'] or result['synonyms'] or result['derivatives']
    )
    return result


def get_bing_dictionary(word):
    result = {'id': 'bing', 'ok': False, 'word': '', 'phonetic': '', 'pos': '', 'quick': [], 'defs': [], 'examples': []}
    url = 'https://cn.bing.com/dict/search?q=' + urllib.parse.quote(word, safe='')
    page = fetch_html(url, 'zh-CN,zh;q=0.9,en;q=0.8')
    if not page.strip():
        return result

    lower_page = page.lower()
    head_idx = lower_page.find('id="headword"')
    if head_idx < 0:
        return result
    head_text = page[head_idx:head_idx + 1200]
    head_match = re.search(r'<h1[^>]*>(.*?)</h1>', head_text, re.DOTALL | re.IGNORECASE)
    if not head_match:
        return result
    result['word'] = plain_text(head_match.group(1))
    if not result['word'].strip():
        return result

    phons = []
    for m in re.finditer(r'<div class="[^"]*\bhd_pr(?:US)?\b[^"]*"[^>]*>(.*?)</div>', page, re.DOTALL | re.IGNORECASE):
        t = plain_text(m.group(1))
        if t.strip() and t not in phons:
            phons.append(t)
        if len(phons) >= 2:
            break
    result['phonetic'] = '  '.join(phons)

    ul_start = lower_page.find('<ul>', head_idx)
    if ul_start >= 0:
        ul_end = lower_page.find('</ul>', ul_start)
        if ul_end > ul_start:
            quick_html = page[ul_start:ul_end]
            quick_re = re.compile(
                r'<li>\s*<span class="[^"]*\bpos\b[^"]*"[^>]*>(.*?)</span>\s*'
                r'<span class="[^"]*\bdef\b[^"]*"[^>]*>(.*?)</span>\s*</li>',
                re.DOTALL | re.IGNORECASE,
            )
            for m in quick_re.finditer(quick_html):
                p = plain_text(m.group(1))
                t = plain_text(m.group(2))
                if not t.strip():
                    continue
                result['quick'].append({'pos': p, 'text': t})
                if len(result['quick']) >= 3:
                    break
    if result['quick']:
        result['pos'] = result['quick'][0]['pos']

    for m in re.finditer(r'<div class="[^"]*\bdef_pa\b[^"]*"[^>]*>(.*?)</div>', page, re.DOTALL | re.IGNORECASE):
        block = m.group(1)
        zh = ''
        en = ''
        val_idx = block.lower().find('<span class="val b_regtxt">')
        if val_idx >= 0:
            zh = plain_text(block[:val_idx])
            en_html = block[val_idx:]
            en_html = re.sub(r'^<span class="[^"]*\bval\b[^"]*"[^>]*>', '', en_html, flags=re.DOTALL | re.IGNORECASE)
            en_html = re.sub(r'</span>\s*$', '', en_html, flags=re.DOTALL | re.IGNORECASE)
            en = plain_text(en_html)
        else:
            zh = plain_text(block)
        if not zh.strip() and not en.strip():
            continue
        result['defs'].append({'zh': zh, 'en': en})
        if len(result['defs']) >= 5:
            break

    en_ex = list(re.finditer(r'<div class="[^"]*\bval_ex\b[^"]*"[^>]*>(.*?)</div>', page, re.DOTALL | re.IGNORECASE))
    zh_ex = list(re.finditer(r'<div class="[^"]*\bbil_ex\b[^"]*"[^>]*>(.*?)</div>', page, re.DOTALL | re.IGNORECASE))
    for i in range(min(4, len(en_ex))):
        en = plain_text(en_ex[i].group(1))
        zh = plain_text(zh_ex[i].group(1)) if i < len(zh_ex) else ''
        if not en.strip():
            continue
        result['examples'].append({'en': en, 'zh': zh})

    result['ok'] = bool(result['quick'] or result['defs'] or result['examples'])
    return result


def get_oxford_dictionary(word):
    result = {'id': 'oxford', 'ok': False, 'word': '', 'phonetic': '', 'pos': '', 'defs': [], 'examples': []}
    url = 'https://www.oxfordlearnersdictionaries.com/definition/english/' + urllib.parse.quote(word, safe='')
    page = fetch_html(url, 'en-US,en;q=0.9')
    if not page.strip():
        return result

    head_match = re.search(r'<h1 class="[^"]*\bheadword\b[^"]*"[^>]*>(.*?)</h1>', page, re.DOTALL | re.IGNORECASE)
    if not head_match:
        return result
    result['word'] = plain_text(head_match.group(1))
    if not result['word'].strip():
        return result

    pos_match = re.search(r'<span class="[^"]*\bpos\b[^"]*"[^>]*>', page, re.DOTALL | re.IGNORECASE)
    if pos_match:
        result['pos'] = plain_text(get_span_inner(page, pos_match.start()))

    phons = []
    for m in re.finditer(r'<span class="[^"]*\bphon\b[^"]*"[^>]*>(.*?)</span>', page, re.DOTALL | re.IGNORECASE):
        t = plain_text(m.group(1))
        if t.strip() and t not in phons:
            phons.append(t)
        if len(phons) >= 2:
            break
    result['phonetic'] = '  '.join(phons)

    sense_matches = list(re.finditer(r'<li class="[^"]*\bsense\b[^"]*"[^>]*>', page, re.DOTALL | re.IGNORECASE))
    examples_seen = set()
    for i, sm in enumerate(sense_matches):
        if len(result['defs']) >= 3 and len(result['examples']) >= 3:
            break
        start = sm.start()
        end = sense_matches[i + 1].start() if i + 1 < len(sense_matches) else len(page)
        region = page[start:end]

        if len(result['defs']) < 3:
            def_start = re.search(r'<span class="[^"]*\bdef\b[^"]*"[^>]*>', region, re.DOTALL | re.IGNORECASE)
            if def_start:
                def_text = plain_text(get_span_inner(region, def_start.start()))
                if def_text.strip():
                    result['defs'].append({'en': def_text})

        if len(result['examples']) < 3:
            ex_ul = re.search(r'<ul class="[^"]*\bexamples\b[^"]*"[^>]*>(.*?)</ul>', region, re.DOTALL | re.IGNORECASE)
            if ex_ul:
                ex_group = ex_ul.group(1)
                for xm in re.finditer(r'<span class="[^"]*\bx\b[^"]*"[^>]*>', ex_group, re.DOTALL | re.IGNORECASE):
                    t = plain_text(get_span_inner(ex_group, xm.start()))
                    if not t.strip():
                        continue
                    if t not in examples_seen:
                        examples_seen.add(t)
                        result['examples'].append({'en': t, 'zh': ''})
                    if len(result['examples']) >= 3:
                        break

    result['ok'] = bool(result['defs'] or result['examples'])
    return result


def ai_dictionary_lookup(word):
    result = {'id': 'ai', 'ok': False, 'word': word, 'phonetic': '', 'pos': '', 'defs': [], 'examples': []}
    messages = [
        {'role': 'system', 'content': AI_DICT_PROMPT},
        {'role': 'user', 'content': word},
    ]
    content = ps_str(invoke_llm_raw(messages, 0.2)).strip()
    if not content:
        return result
    candidate = content
    m = FENCE_RE.search(content)
    if m:
        candidate = m.group(1).strip()
    else:
        m2 = re.search(r'\{.*\}', content, re.DOTALL)
        if m2:
            candidate = m2.group(0).strip()
    obj = json.loads(candidate)
    if not isinstance(obj, dict):
        return result
    result['phonetic'] = ps_str(obj.get('phonetic')).strip()
    result['pos'] = ps_str(obj.get('pos')).strip()
    defs = obj.get('defs')
    if isinstance(defs, list):
        for d in defs:
            if len(result['defs']) >= 3:
                break
            if isinstance(d, dict):
                zh = ps_str(d.get('zh')).strip()
                en = ps_str(d.get('en')).strip()
            else:
                zh = ps_str(d).strip()
                en = ''
            if zh or en:
                result['defs'].append({'zh': zh, 'en': en})
    examples = obj.get('examples')
    if isinstance(examples, list):
        for ex in examples:
            if len(result['examples']) >= 2:
                break
            if not isinstance(ex, dict):
                continue
            en = ps_str(ex.get('en')).strip()
            zh = ps_str(ex.get('zh')).strip()
            if en:
                result['examples'].append({'en': en, 'zh': zh})
    result['ok'] = bool(result['defs'] or result['examples'])
    return result


def _dict_entry_expired(entry, now):
    age_minutes = (now - entry['at']).total_seconds() / 60.0
    return age_minutes >= int(entry['ttl'])


def _load_dict_cache_locked(now):
    global _DICT_LOADED
    if _DICT_LOADED:
        return
    _DICT_LOADED = True
    try:
        with open(DICT_CACHE_FILE, 'r', encoding='utf-8') as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return
    entries = raw.get('entries') if isinstance(raw, dict) else None
    if not isinstance(entries, dict):
        return
    for word, entry in entries.items():
        try:
            if not isinstance(entry, dict):
                continue
            data = entry.get('data')
            if not isinstance(data, dict) or not isinstance(data.get('sources'), list):
                continue
            at = datetime.fromisoformat(str(entry.get('at')).replace('Z', '+00:00'))
            if at.tzinfo is None:
                at = at.replace(tzinfo=timezone.utc)
            ttl = int(entry.get('ttl'))
            if ttl <= 0:
                continue
            loaded = {'at': at, 'ttl': ttl, 'data': data}
            if _dict_entry_expired(loaded, now):
                continue
            _DICT_CACHE[str(word).lower()] = loaded
        except (TypeError, ValueError, AttributeError):
            continue
    if len(_DICT_CACHE) > DICT_CACHE_MAX:
        oldest = sorted(_DICT_CACHE.items(), key=lambda kv: kv[1]['at'])
        for old_key, _ in oldest[:len(_DICT_CACHE) - DICT_CACHE_MAX]:
            _DICT_CACHE.pop(old_key, None)


def _save_dict_cache_locked(now):
    entries = {}
    for word, entry in _DICT_CACHE.items():
        if _dict_entry_expired(entry, now):
            continue
        entries[word] = {
            'at': entry['at'].isoformat(),
            'ttl': entry['ttl'],
            'data': entry['data'],
        }
    payload = {
        'version': 1,
        'updatedAt': now.isoformat(),
        'entries': entries,
    }
    try:
        write_bytes_atomic(DICT_CACHE_FILE, json_file_bytes(payload))
    except Exception:
        pass


def get_dictionary_payload(word, allow_ai=True, cache_ttl=None, force_refresh=False):
    key = word.lower()
    now = datetime.now(timezone.utc)
    with _DICT_LOCK:
        _load_dict_cache_locked(now)
        entry = _DICT_CACHE.get(key)
        if entry is not None:
            if not force_refresh and not _dict_entry_expired(entry, now):
                return entry['data']
            _DICT_CACHE.pop(key, None)

    def run_source(source_id, fn):
        try:
            return fn(key)
        except Exception:
            return {'id': source_id, 'ok': False, 'error': 'unavailable'}

    workers = [
        ('youdao', get_youdao_dictionary),
        ('bing', get_bing_dictionary),
        ('oxford', get_oxford_dictionary),
    ]
    with ThreadPoolExecutor(max_workers=len(workers)) as pool:
        futures = [pool.submit(run_source, source_id, fn) for source_id, fn in workers]
        sources = [future.result() for future in futures]

    if not any(s.get('ok') for s in sources) and API_KEY and allow_ai:
        try:
            ai_source = ai_dictionary_lookup(key)
        except Exception:
            ai_source = {'id': 'ai', 'ok': False, 'error': 'unavailable'}
        sources.append(ai_source)

    payload = {'word': key, 'sources': sources}
    ok_count = sum(1 for s in sources if s.get('ok'))
    if ok_count > 0:
        with _DICT_LOCK:
            _load_dict_cache_locked(now)
            if cache_ttl is not None:
                ttl = int(cache_ttl)
            else:
                ai_ok = any(s.get('id') == 'ai' and s.get('ok') for s in sources)
                ttl = DICT_CACHE_TTL_MINUTES if (ok_count == len(sources) or ai_ok) else DICT_UNSTABLE_TTL_MINUTES
            _DICT_CACHE[key] = {'at': now, 'ttl': ttl, 'data': payload}
            if len(_DICT_CACHE) > DICT_CACHE_MAX:
                oldest = sorted(_DICT_CACHE.items(), key=lambda kv: kv[1]['at'])
                for old_key, _ in oldest[:len(_DICT_CACHE) - DICT_CACHE_MAX]:
                    _DICT_CACHE.pop(old_key, None)
            _save_dict_cache_locked(now)
    return payload


def _read_practice_sentences():
    sentences = []
    try:
        with open(CURRICULUM_FILE, 'r', encoding='utf-8-sig', errors='replace') as f:
            curriculum = json.load(f)
    except (OSError, ValueError):
        curriculum = None
    stages = curriculum.get('stages') if isinstance(curriculum, dict) else None
    for stage in stages if isinstance(stages, list) else []:
        units = stage.get('units') if isinstance(stage, dict) else None
        for unit in units if isinstance(units, list) else []:
            phrases = unit.get('phrases') if isinstance(unit, dict) else None
            for phrase in phrases if isinstance(phrases, list) else []:
                if isinstance(phrase, dict) and isinstance(phrase.get('en'), str):
                    sentences.append(phrase['en'])
    try:
        with open(CUSTOM_FILE, 'r', encoding='utf-8-sig', errors='replace') as f:
            custom = json.load(f)
    except (OSError, ValueError):
        custom = None
    phrases = custom.get('phrases') if isinstance(custom, dict) else None
    for phrase in phrases if isinstance(phrases, list) else []:
        if isinstance(phrase, dict) and isinstance(phrase.get('en'), str):
            sentences.append(phrase['en'])
    return sentences


def collect_practice_words():
    words = []
    seen = set()
    for sentence in _read_practice_sentences():
        for match in DICT_TOKEN_RE.finditer(sentence):
            word = match.group(0).replace('’', "'").strip("-'").lower()
            if not word or word in seen or not WORD_RE.match(word):
                continue
            seen.add(word)
            words.append(word)
    return words


def _prewarm_missing_words():
    words = collect_practice_words()
    now = datetime.now(timezone.utc)
    with _DICT_LOCK:
        _load_dict_cache_locked(now)
        missing = []
        for word in words:
            entry = _DICT_CACHE.get(word)
            if entry is not None and _dict_entry_expired(entry, now):
                _DICT_CACHE.pop(word, None)
                entry = None
            if entry is None or int(entry.get('ttl') or 0) < DICT_PREWARM_TTL_MINUTES:
                missing.append(word)
    return words, missing


def _prewarm_fetch_words(missing):
    fetched = 0
    chunk_size = DICT_PREWARM_WORKERS * 3
    with ThreadPoolExecutor(max_workers=DICT_PREWARM_WORKERS) as pool:
        for start in range(0, len(missing), chunk_size):
            chunk = missing[start:start + chunk_size]
            futures = [
                pool.submit(get_dictionary_payload, word, False, DICT_PREWARM_TTL_MINUTES, True)
                for word in chunk
            ]
            ok_in_chunk = 0
            for future in futures:
                try:
                    payload = future.result()
                except Exception:
                    continue
                sources = payload.get('sources') if isinstance(payload, dict) else None
                if any(isinstance(s, dict) and s.get('ok') for s in (sources or [])):
                    ok_in_chunk += 1
            fetched += ok_in_chunk
            # Every word failing in a full chunk means the dictionary sites are unreachable; stop instead of retrying hundreds of times.
            if ok_in_chunk == 0 and len(chunk) >= chunk_size:
                break
    return fetched


def _dict_prewarm_worker():
    while True:
        with _PREWARM_LOCK:
            _PREWARM_STATE['pending'] = False
        try:
            words, missing = _prewarm_missing_words()
            if missing:
                print('Dictionary prewarm: caching %d of %d practice words in background...' % (len(missing), len(words)))
                sys.stdout.flush()
                fetched = _prewarm_fetch_words(missing)
                print('Dictionary prewarm: done, %d cached, %d failed.' % (fetched, len(missing) - fetched))
                sys.stdout.flush()
        except Exception as e:
            print('Dictionary prewarm skipped: %s' % e)
            sys.stdout.flush()
        with _PREWARM_LOCK:
            if _PREWARM_STATE['pending']:
                continue
            _PREWARM_STATE['running'] = False
            return


def schedule_dict_prewarm():
    with _PREWARM_LOCK:
        _PREWARM_STATE['pending'] = True
        if _PREWARM_STATE['running']:
            return
        _PREWARM_STATE['running'] = True
    threading.Thread(target=_dict_prewarm_worker, name='dict-prewarm', daemon=True).start()


# ---------- Standard pronunciation audio (Youdao dictvoice, Bing fallback) ----------

def _looks_like_mp3(data):
    if not data or len(data) < 4:
        return False
    if data[:3] == b'ID3':
        return True
    return data[0] == 0xFF and (data[1] & 0xE0) == 0xE0


def _download_audio_bytes(url, referer):
    req = urllib.request.Request(url, method='GET')
    req.add_header('User-Agent', BROWSER_UA)
    req.add_header('Accept', 'audio/webm,audio/ogg,audio/wav,audio/*;q=0.9,*/*;q=0.8')
    req.add_header('Accept-Language', 'zh-CN,zh;q=0.9,en;q=0.8')
    req.add_header('Referer', referer)
    with urllib.request.urlopen(req, timeout=12) as resp:
        ctype = (resp.headers.get_content_type() or '').lower()
        if ctype and not ctype.startswith('audio/') and ctype not in ('application/octet-stream', 'binary/octet-stream'):
            return b''
        data = resp.read(800000)
    return data if _looks_like_mp3(data) else b''


def fetch_youdao_audio(text, accent):
    voice_type = 1 if accent == 'uk' else 2
    url = (
        'https://dict.youdao.com/dictvoice?audio=' + urllib.parse.quote(text, safe='')
        + '&type=' + str(voice_type) + '&le=eng'
    )
    return _download_audio_bytes(url, 'https://dict.youdao.com/')


def fetch_bing_audio(text, accent):
    if not AUDIO_WORD_RE.match(text):
        return b''
    page = fetch_html('https://cn.bing.com/dict/search?q=' + urllib.parse.quote(text, safe=''), 'zh-CN,zh;q=0.9,en;q=0.8')
    target_id = 'bigaud_uk' if accent == 'uk' else 'bigaud_us'
    tag_m = re.search(r'<[a-zA-Z][^>]*\bid="' + target_id + r'"[^>]*>', page)
    if not tag_m:
        return b''
    link_m = re.search(r'data-mp3link="([^"]+)"', tag_m.group(0))
    if not link_m:
        return b''
    link = html.unescape(link_m.group(1))
    url = urllib.parse.urljoin('https://cn.bing.com', link)
    return _download_audio_bytes(url, 'https://cn.bing.com/')


def get_standard_audio(text, accent):
    clean = re.sub(r'\s+', ' ', ps_str(text)).strip()
    accent = 'uk' if ps_str(accent).strip().lower() == 'uk' else 'us'
    key = (accent, clean.lower())
    now = datetime.now(timezone.utc)
    with _AUDIO_LOCK:
        entry = _AUDIO_CACHE.get(key)
        if entry is not None:
            age_minutes = (now - entry['at']).total_seconds() / 60.0
            if age_minutes < 720:
                return {'data': entry['data'], 'source': entry['source'], 'content_type': 'audio/mpeg'}
            _AUDIO_CACHE.pop(key, None)

    attempts = [('youdao', fetch_youdao_audio)]
    if AUDIO_WORD_RE.match(clean):
        attempts.append(('bing', fetch_bing_audio))
    found = None
    for source_id, fn in attempts:
        try:
            data = fn(clean, accent)
        except Exception:
            data = b''
        if data:
            found = {'data': data, 'source': source_id, 'content_type': 'audio/mpeg'}
            break
    if found:
        with _AUDIO_LOCK:
            if len(_AUDIO_CACHE) >= 200:
                _AUDIO_CACHE.clear()
            _AUDIO_CACHE[key] = {'at': now, 'data': found['data'], 'source': found['source']}
    return found


# ---------- HTTP handler ----------

class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    server_version = 'SpeakPractice/1.0'

    def log_message(self, fmt, *args):
        pass

    def _send_bytes(self, status, content_type, data):
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(data)

    def _send_json(self, status, payload):
        self._send_bytes(status, 'application/json; charset=utf-8', json_bytes(payload))

    def _read_body(self):
        self._body_consumed = True
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            length = 0
        if length <= 0:
            return b''
        return self.rfile.read(length)

    def _drain_body(self):
        if not getattr(self, '_body_consumed', False):
            try:
                self._read_body()
            except Exception:
                pass

    def _read_json_body(self):
        """Returns the parsed JSON value, or INVALID_BODY for empty/invalid JSON."""
        raw = self._read_body()
        text = raw.decode('utf-8', 'replace')
        if not text.strip():
            return INVALID_BODY
        try:
            return json.loads(text)
        except Exception:
            return INVALID_BODY

    def _send_text_json_file(self, path, fallback):
        if os.path.isfile(path):
            with open(path, 'r', encoding='utf-8-sig', errors='replace') as f:
                text = f.read()
            self._send_bytes(200, 'application/json; charset=utf-8', text.encode('utf-8'))
            return
        if fallback is not None:
            self._send_json(200, fallback)
            return
        self._send_json(404, {'message': 'Not found'})

    def _send_file(self, url_path):
        if url_path == '/':
            relative = 'index.html'
        else:
            relative = url_path.lstrip('/')
        try:
            relative = urllib.parse.unquote(relative)
        except Exception:
            self._send_json(400, {'message': 'Bad request path.'})
            return
        relative = relative.replace('/', os.sep)
        full = os.path.abspath(os.path.join(PUBLIC_DIR, relative))
        public_full = os.path.abspath(PUBLIC_DIR)
        if not full.lower().startswith((public_full + os.sep).lower()):
            self._send_json(403, {'message': 'Forbidden'})
            return
        if not os.path.isfile(full):
            self._send_json(404, {'message': 'Not found'})
            return
        ext = os.path.splitext(full)[1].lower()
        content_type = CONTENT_TYPES.get(ext, 'application/octet-stream')
        with open(full, 'rb') as f:
            data = f.read()
        self._send_bytes(200, content_type, data)

    # ----- API handlers -----

    def _handle_save_progress(self):
        body = self._read_json_body()
        if body is INVALID_BODY or not isinstance(body, dict):
            self._send_json(400, {'message': 'Invalid progress JSON.'})
            return
        if 'phrases' not in body:
            self._send_json(400, {'message': 'Missing phrases field.'})
            return
        text = json_text(body)
        if len(text) > MAX_PROGRESS_BYTES:
            self._send_json(413, {'message': 'Progress data too large.'})
            return
        data = json_file_bytes(body)
        with _PROGRESS_LOCK:
            os.makedirs(DATA_DIR, exist_ok=True)
            try:
                if os.path.isfile(PROGRESS_FILE):
                    with open(PROGRESS_FILE, 'rb') as f:
                        previous = f.read()
                    if previous:
                        write_bytes_atomic(PROGRESS_FILE + '.bak', previous)
                write_bytes_atomic(PROGRESS_FILE, data)
            except OSError:
                self._send_json(500, {'message': 'Could not save progress.'})
                return
            try:
                day = datetime.now().strftime('%Y-%m-%d')
                write_bytes_atomic(os.path.join(BACKUP_DIR, 'progress-%s.json' % day), data)
            except OSError:
                pass
        self._send_json(200, {'ok': True})

    def _handle_save_custom(self):
        body = self._read_json_body()
        if body is INVALID_BODY or not isinstance(body, dict):
            self._send_json(400, {'message': 'Invalid JSON.'})
            return
        if 'phrases' not in body:
            self._send_json(400, {'message': 'Missing phrases field.'})
            return
        phrases = body.get('phrases')
        if phrases is None:
            phrase_list = []
        elif isinstance(phrases, list):
            phrase_list = phrases
        else:
            phrase_list = [phrases]
        for p in phrase_list:
            if p is None:
                continue
            if not isinstance(p, dict):
                p = {}
            pid = ps_str(p.get('id'))
            en = ps_str(p.get('en'))
            if not pid.strip() or not en.strip():
                self._send_json(400, {'message': 'Every phrase needs id and en.'})
                return
        courses = body.get('courses')
        if courses is not None and not isinstance(courses, list):
            self._send_json(400, {'message': 'Invalid courses field.'})
            return
        text = json_text(body)
        if len(text) > MAX_CUSTOM_BYTES:
            self._send_json(413, {'message': 'Custom phrase data too large.'})
            return
        with _CUSTOM_LOCK:
            try:
                write_bytes_atomic(CUSTOM_FILE, json_file_bytes(body))
            except OSError:
                self._send_json(500, {'message': 'Could not save custom phrases.'})
                return
        schedule_dict_prewarm()
        self._send_json(200, {'ok': True})

    def _handle_import_docx(self):
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            length = 0
        if length > MAX_DOCX_BYTES:
            self._send_json(413, {'message': 'File too large (max 15 MB).'})
            return
        data = self.rfile.read(length) if length > 0 else b''
        self._body_consumed = True
        if len(data) > MAX_DOCX_BYTES:
            self._send_json(413, {'message': 'File too large (max 15 MB).'})
            return
        if len(data) < 4:
            self._send_json(400, {'message': 'Empty file.'})
            return

        xml = None
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as zf:
                entry = None
                if 'word/document.xml' in zf.namelist():
                    entry = 'word/document.xml'
                else:
                    for name in zf.namelist():
                        if name.replace('\\', '/') == 'word/document.xml':
                            entry = name
                            break
                if entry is not None:
                    xml = zf.read(entry).decode('utf-8', 'replace')
        except Exception:
            self._send_json(400, {'message': 'Cannot read this .docx file.'})
            return
        if xml is None:
            self._send_json(400, {'message': 'Not a valid .docx file.'})
            return

        text = re.sub(r'<w:tab[^>]*/>', '\t', xml)
        text = re.sub(r'<w:br[^>]*/>', '\n', text)
        text = text.replace('</w:p>', '\n')
        text = re.sub(r'<[^>]+>', '', text)
        text = html.unescape(text)
        text = re.sub(r'[ \t]+\r?\n', '\n', text)
        text = re.sub(r'\n{3,}', '\n\n', text)
        text = text.strip()
        if not text:
            self._send_json(422, {'message': 'No text found in this document.'})
            return
        self._send_json(200, {'ok': True, 'text': text})

    def _handle_import_pptx(self):
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            length = 0
        if length > MAX_PPTX_BYTES:
            self._send_json(413, {'message': '文件太大（最大 15 MB）。'})
            return
        data = self.rfile.read(length) if length > 0 else b''
        self._body_consumed = True
        if len(data) > MAX_PPTX_BYTES:
            self._send_json(413, {'message': '文件太大（最大 15 MB）。'})
            return
        if len(data) < 4:
            self._send_json(400, {'message': '文件是空的。'})
            return
        try:
            text = extract_pptx_text(data)
        except ValueError as e:
            self._send_json(400, {'message': str(e)})
            return
        if not text.strip():
            self._send_json(422, {'message': '这个 PPT 里没有找到英文或文字内容。'})
            return
        self._send_json(200, {'ok': True, 'text': text})

    def _handle_import_url(self):
        body = self._read_json_body()
        if body is INVALID_BODY or not isinstance(body, dict):
            self._send_json(400, {'message': 'Invalid JSON.'})
            return
        status, payload = import_url_article(body.get('url'))
        self._send_json(status, payload)

    def _handle_generate_course(self):
        if not API_KEY:
            self._send_json(500, {'code': 'NO_API_KEY', 'message': NO_KEY_MESSAGE})
            return
        body = self._read_json_body()
        if not isinstance(body, dict):
            body = {}
        title = re.sub(r'\s+', ' ', ps_str(body.get('title'))).strip()
        if not title:
            self._send_json(400, {'message': '请先给导入的内容起个标题。'})
            return
        title = title[:80]
        text = ps_str(body.get('text')).strip()
        if not text:
            self._send_json(400, {'message': '没有可用的内容，请先选择文件（文章 / 课件 / PPT）或粘贴文字。'})
            return
        material = text[:COURSE_MAX_INPUT_CHARS]
        payload = {'title': title, 'material': material, 'truncated': len(text) > COURSE_MAX_INPUT_CHARS}
        messages = [
            {'role': 'system', 'content': COURSE_PROMPT},
            {'role': 'user', 'content': json_text(payload)},
        ]
        try:
            content = invoke_llm_raw(messages, 0.35)
        except LlmError as e:
            self._send_json(502, {'code': 'UPSTREAM', 'message': 'LLM request failed: %s' % e})
            return
        obj = extract_json_dict(content)
        if obj is None:
            self._send_json(502, {'message': 'AI 返回的内容无法解析，请重试一次。'})
            return

        overview = obj.get('overview')
        overview = re.sub(r'\s+', ' ', overview).strip() if isinstance(overview, str) else ''
        if len(overview) > 600:
            overview = overview[:600]
        knowledge_points = clean_knowledge_items(obj.get('knowledgePoints'), None, KNOWLEDGE_LEVEL_DEFAULT)

        sentences = []
        seen = set()
        raw_sentences = obj.get('sentences')
        if isinstance(raw_sentences, dict):
            raw_sentences = [raw_sentences]
        elif not isinstance(raw_sentences, list):
            raw_sentences = []
        for s in raw_sentences:
            if s is None:
                continue
            if not isinstance(s, dict):
                s = {}
            en = s.get('en')
            en = re.sub(r'\s+', ' ', en).strip() if isinstance(en, str) else ''
            if not en or not re.search(r'[A-Za-z]{2}', en):
                continue
            if len(en) > 300:
                en = en[:300].strip()
            key = en.lower()
            if key in seen:
                continue
            seen.add(key)
            zh = s.get('zh')
            zh = re.sub(r'\s+', ' ', zh).strip() if isinstance(zh, str) else ''
            if len(zh) > 300:
                zh = zh[:300]
            scene = s.get('scene')
            scene = re.sub(r'\s+', ' ', scene).strip() if isinstance(scene, str) else ''
            if len(scene) > 40:
                scene = scene[:40]
            sentences.append({
                'en': en,
                'zh': zh,
                'scene': scene,
                'knowledge': clean_knowledge_items(s.get('knowledge'), 4, KNOWLEDGE_LEVEL_DEFAULT),
            })
            if len(sentences) >= COURSE_MAX_SENTENCES:
                break
        if not sentences:
            self._send_json(502, {'message': 'AI 没有生成可用的语句练习，请重试一次。'})
            return

        if not knowledge_points:
            seen_k = set()
            for s in sentences:
                for k in s['knowledge']:
                    kk = (k['title'].lower(), k['explain'])
                    if kk in seen_k:
                        continue
                    seen_k.add(kk)
                    knowledge_points.append(k)
        knowledge_points.sort(key=lambda k: KNOWLEDGE_LEVEL_ORDER.get(k.get('level'), len(KNOWLEDGE_LEVELS)))

        self._send_json(200, {
            'title': title,
            'overview': overview,
            'knowledgePoints': knowledge_points,
            'sentences': sentences,
        })

    def _handle_regenerate_knowledge(self):
        if not API_KEY:
            self._send_json(500, {'code': 'NO_API_KEY', 'message': NO_KEY_MESSAGE})
            return
        body = self._read_json_body()
        if not isinstance(body, dict):
            self._send_json(400, {'message': 'Invalid JSON.'})
            return
        title = re.sub(r'\s+', ' ', ps_str(body.get('title'))).strip()
        if not title:
            self._send_json(400, {'message': '请先选择要重新生成知识点的文章。'})
            return
        title = title[:80]
        raw_sentences = body.get('sentences')
        if isinstance(raw_sentences, dict):
            raw_sentences = [raw_sentences]
        elif not isinstance(raw_sentences, list):
            raw_sentences = []
        inputs = []
        seen = set()
        for s in raw_sentences:
            if not isinstance(s, dict):
                continue
            en = re.sub(r'\s+', ' ', ps_str(s.get('en'))).strip()
            if not en or not re.search(r'[A-Za-z]{2}', en):
                continue
            if len(en) > 300:
                en = en[:300].strip()
            key = en.lower()
            if key in seen:
                continue
            seen.add(key)
            zh = s.get('zh')
            zh = re.sub(r'\s+', ' ', zh).strip() if isinstance(zh, str) else ''
            if len(zh) > 300:
                zh = zh[:300]
            scene = s.get('scene')
            scene = re.sub(r'\s+', ' ', scene).strip() if isinstance(scene, str) else ''
            if len(scene) > 40:
                scene = scene[:40]
            inputs.append({'en': en, 'zh': zh, 'scene': scene})
        if not inputs:
            self._send_json(400, {'message': '这篇文章还没有可用的英文句子。'})
            return
        if len(inputs) > REGEN_MAX_SENTENCES:
            self._send_json(400, {'message': '这篇文章句子太多（最多 60 句），请先精简后再试。'})
            return
        payload = {
            'title': title,
            'sentences': [
                {'index': i + 1, 'en': s['en'], 'zh': s['zh'], 'scene': s['scene']}
                for i, s in enumerate(inputs)
            ],
        }
        messages = [
            {'role': 'system', 'content': REGEN_PROMPT},
            {'role': 'user', 'content': json_text(payload)},
        ]
        try:
            content = invoke_llm_raw(messages, 0.35)
        except LlmError as e:
            self._send_json(502, {'code': 'UPSTREAM', 'message': 'LLM request failed: %s' % e})
            return
        obj = extract_json_dict(content)
        if obj is None:
            self._send_json(502, {'message': 'AI 返回的内容无法解析，请重试一次。'})
            return

        overview = obj.get('overview')
        overview = re.sub(r'\s+', ' ', overview).strip() if isinstance(overview, str) else ''
        if len(overview) > 600:
            overview = overview[:600]
        knowledge_points = clean_knowledge_items(obj.get('knowledgePoints'), None, KNOWLEDGE_LEVEL_DEFAULT)
        aligned = clean_regenerated_sentences(obj.get('sentences'), inputs)
        if not knowledge_points:
            seen_k = set()
            for knowledge in aligned:
                for k in knowledge:
                    kk = (k['title'].lower(), k['explain'])
                    if kk in seen_k:
                        continue
                    seen_k.add(kk)
                    knowledge_points.append(k)
        if not knowledge_points:
            self._send_json(502, {'message': 'AI 没有生成可用的知识点，请重试一次。'})
            return
        knowledge_points.sort(key=lambda k: KNOWLEDGE_LEVEL_ORDER.get(k.get('level'), len(KNOWLEDGE_LEVELS)))

        self._send_json(200, {
            'title': title,
            'overview': overview,
            'knowledgePoints': knowledge_points,
            'sentences': [
                {'index': i + 1, 'en': inputs[i]['en'], 'knowledge': aligned[i]}
                for i in range(len(inputs))
            ],
        })

    def _handle_analyze(self):
        if not API_KEY:
            self._send_json(500, {'code': 'NO_API_KEY', 'message': NO_KEY_MESSAGE})
            return
        body = self._read_json_body()
        sentences = body.get('sentences') if isinstance(body, dict) else None
        if isinstance(sentences, dict):
            sentences = [sentences]
        elif not isinstance(sentences, list):
            sentences = []
        inputs = []
        for s in sentences:
            if s is None:
                continue
            en = ps_str(s.get('en')) if isinstance(s, dict) else ''
            if not en.strip():
                continue
            if len(en) > 400:
                en = en[:400]
            inputs.append({'en': en.strip()})
        if not inputs:
            self._send_json(400, {'message': 'No sentences in request.'})
            return
        if len(inputs) > 10:
            self._send_json(400, {'message': 'Too many sentences (max 10 per call).'})
            return

        user_content = json_text(inputs)
        messages = [
            {'role': 'system', 'content': ANALYZE_PROMPT},
            {'role': 'user', 'content': user_content},
        ]
        try:
            content = invoke_llm_raw(messages, 0.3)
        except LlmError as e:
            self._send_json(502, {'code': 'UPSTREAM', 'message': 'LLM request failed: %s' % e})
            return

        candidate = content.strip()
        m = FENCE_RE.search(candidate)
        if m:
            candidate = m.group(1).strip()
        else:
            start = candidate.find('[')
            end = candidate.rfind(']')
            if start >= 0 and end > start:
                candidate = candidate[start:end + 1]
        try:
            parsed = json.loads(candidate)
        except Exception:
            self._send_json(502, {'message': 'The model did not return a valid JSON array. Please retry.'})
            return

        if isinstance(parsed, dict):
            parsed_list = [parsed]
        elif isinstance(parsed, list):
            parsed_list = parsed
        else:
            parsed_list = []
        items = []
        index = 0
        for obj in parsed_list:
            if obj is None:
                continue
            if not isinstance(obj, dict):
                obj = {}
            en = ps_str(obj.get('en'))
            if not en.strip():
                if index < len(inputs):
                    en = inputs[index]['en']
            zh = obj.get('zh')
            zh = zh.strip() if isinstance(zh, str) else ''
            scene = obj.get('scene')
            scene = scene.strip() if isinstance(scene, str) else ''
            knowledge = clean_knowledge_items(obj.get('knowledge'), 3, KNOWLEDGE_LEVEL_DEFAULT)
            items.append({'en': en.strip(), 'zh': zh, 'scene': scene, 'knowledge': knowledge})
            index += 1

        if not items:
            self._send_json(502, {'message': 'The model returned no usable cards. Please retry.'})
            return
        self._send_json(200, {'items': items})

    def _handle_coach(self):
        if not API_KEY:
            self._send_json(500, {'code': 'NO_API_KEY', 'message': NO_KEY_MESSAGE})
            return
        body = self._read_json_body()
        if not isinstance(body, dict):
            body = {}
        target = ps_str(body.get('target'))
        said = ps_str(body.get('said'))
        if not target.strip() or not said.strip():
            self._send_json(400, {'message': 'Both target and said are required.'})
            return
        if len(target) > 300:
            target = target[:300]
        if len(said) > 300:
            said = said[:300]
        points = []
        pts = body.get('points')
        if isinstance(pts, dict):
            pts = [pts]
        elif not isinstance(pts, list):
            pts = []
        for p in pts:
            t = ps_str(p)
            if not t.strip():
                continue
            if len(t) > 60:
                t = t[:60]
            points.append(t)
            if len(points) >= 3:
                break

        payload = {'target': target.strip(), 'said': said.strip(), 'points': points}
        messages = [
            {'role': 'system', 'content': COACH_PROMPT},
            {'role': 'user', 'content': json_text(payload)},
        ]
        try:
            content = invoke_llm_raw(messages, 0.3)
        except LlmError as e:
            self._send_json(502, {'code': 'UPSTREAM', 'message': 'LLM request failed: %s' % e})
            return

        candidate = content.strip()
        m = FENCE_RE.search(candidate)
        if m:
            candidate = m.group(1).strip()
        else:
            start = candidate.find('{')
            end = candidate.rfind('}')
            if start >= 0 and end > start:
                candidate = candidate[start:end + 1]
        try:
            obj = json.loads(candidate)
        except Exception:
            self._send_json(502, {'message': 'The model did not return valid JSON. Please retry.'})
            return
        used = False
        feedback = ''
        sample = ''
        if isinstance(obj, dict):
            u = obj.get('used')
            if isinstance(u, bool):
                used = u
            elif isinstance(u, str) and u.lower() == 'true':
                used = True
            fb = obj.get('feedback')
            feedback = fb.strip() if isinstance(fb, str) else ''
            sm = obj.get('sample')
            sample = sm.strip() if isinstance(sm, str) else ''
        self._send_json(200, {'used': used, 'feedback': feedback, 'sample': sample})

    def _handle_chat(self):
        if not API_KEY:
            self._send_json(500, {'code': 'NO_API_KEY', 'message': NO_KEY_MESSAGE})
            return
        body = self._read_json_body()
        if not isinstance(body, dict):
            body = {}
        raw_msgs = body.get('messages')
        if isinstance(raw_msgs, dict):
            raw_msgs = [raw_msgs]
        elif not isinstance(raw_msgs, list):
            raw_msgs = []
        messages = []
        for m in raw_msgs:
            if not isinstance(m, dict):
                continue
            role = ps_str(m.get('role'))
            if role not in ('user', 'assistant'):
                continue
            content = ps_str(m.get('content'))
            if not content.strip():
                continue
            if len(content) > MAX_MESSAGE_CHARS:
                content = content[:MAX_MESSAGE_CHARS]
            messages.append({'role': role, 'content': content})
        if len(messages) > MAX_MESSAGES:
            messages = messages[-MAX_MESSAGES:]
        if not messages:
            self._send_json(400, {'message': 'No valid messages in request.'})
            return

        all_messages = [{'role': 'system', 'content': SYSTEM_PROMPT}] + messages
        try:
            content = invoke_llm_raw(all_messages, 0.7)
        except LlmError as e:
            self._send_json(502, {'code': 'UPSTREAM', 'message': 'LLM request failed: %s' % e})
            return
        self._send_json(200, parse_model_output(content))

    def _handle_dict(self, query):
        params = urllib.parse.parse_qs(query, keep_blank_values=True)
        word = (params.get('word') or [''])[0].strip()
        if not WORD_RE.match(word):
            self._send_json(400, {'message': 'Invalid word.'})
            return
        self._send_json(200, get_dictionary_payload(word))

    def _handle_audio(self, query):
        params = urllib.parse.parse_qs(query, keep_blank_values=True)
        text = re.sub(r'\s+', ' ', (params.get('text') or [''])[0]).strip()
        accent = 'uk' if (params.get('accent') or [''])[0].strip().lower() in ('uk', 'gb', 'en-uk') else 'us'
        if not AUDIO_TEXT_RE.match(text):
            self._send_json(400, {'message': 'Invalid text.'})
            return
        try:
            result = get_standard_audio(text, accent)
        except Exception:
            result = None
        if not result:
            self._send_json(404, {'message': 'Audio not found.'})
            return
        data = result['data']
        self.send_response(200)
        self.send_header('Content-Type', 'audio/mpeg')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'public, max-age=86400')
        self.send_header('X-Audio-Source', result['source'])
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(data)

    # ----- Routing -----

    def do_GET(self):
        self._dispatch('GET')

    def do_POST(self):
        self._dispatch('POST')

    def _other_method(self):
        self._read_body()
        self._send_json(405, {'message': 'Method not allowed'})

    do_PUT = _other_method
    do_DELETE = _other_method
    do_PATCH = _other_method
    do_OPTIONS = _other_method
    do_HEAD = _other_method

    def _dispatch(self, method):
        self._body_consumed = False
        try:
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path
            if path == '/api/progress':
                if method == 'GET':
                    self._send_text_json_file(PROGRESS_FILE, {
                        'version': 1, 'updatedAt': None, 'phrases': {}, 'days': {},
                        'settings': {'dailyNew': 5},
                    })
                    return
                if method == 'POST':
                    self._handle_save_progress()
                    return
            if method == 'GET' and path == '/api/curriculum':
                self._send_text_json_file(CURRICULUM_FILE, None)
                return
            if path == '/api/custom':
                if method == 'GET':
                    self._send_text_json_file(CUSTOM_FILE, {'version': 1, 'updatedAt': None, 'phrases': []})
                    return
                if method == 'POST':
                    self._handle_save_custom()
                    return
            if method == 'POST' and path == '/api/import-docx':
                self._handle_import_docx()
                return
            if method == 'POST' and path == '/api/import-pptx':
                self._handle_import_pptx()
                return
            if method == 'POST' and path == '/api/import-url':
                self._handle_import_url()
                return
            if method == 'POST' and path == '/api/generate-course':
                self._handle_generate_course()
                return
            if method == 'POST' and path == '/api/regenerate-knowledge':
                self._handle_regenerate_knowledge()
                return
            if method == 'POST' and path == '/api/analyze':
                self._handle_analyze()
                return
            if method == 'POST' and path == '/api/coach':
                self._handle_coach()
                return
            if method == 'POST' and path == '/api/chat':
                self._handle_chat()
                return
            if method == 'GET' and path == '/api/audio':
                self._handle_audio(parsed.query)
                return
            if method == 'GET' and path == '/api/dict':
                self._handle_dict(parsed.query)
                return
            if method == 'GET':
                self._send_file(path)
                return
            self._drain_body()
            self._send_json(405, {'message': 'Method not allowed'})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception:
            try:
                self._send_json(500, {'message': 'Internal server error'})
            except Exception:
                pass


EDGE_MAC_APP = '/Applications/Microsoft Edge.app'
EDGE_MAC_PROFILE = os.path.expanduser('~/.speack-edge-profile')
# Edge 150 on macOS hangs in Web Speech recognition unless these two features are enabled.
EDGE_MAC_FEATURES = 'msSpeechRecognitionV2,msSpeechRecognitionChromiumNetworkStack'


def open_browser(url):
    if sys.platform == 'darwin' and os.path.isdir(EDGE_MAC_APP):
        try:
            subprocess.Popen(
                [
                    'open', '-na', EDGE_MAC_APP, '--args',
                    '--user-data-dir=' + EDGE_MAC_PROFILE,
                    '--no-first-run',
                    '--no-default-browser-check',
                    '--enable-features=' + EDGE_MAC_FEATURES,
                    # Edge's online voices and speech recognition need direct access to Microsoft;
                    # macOS system proxies (e.g. Clash Verge) reset those TLS/WebSocket connections.
                    '--no-proxy-server',
                    url,
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            print('Opening Microsoft Edge with speech recognition enabled...')
            return
        except Exception:
            pass
    webbrowser.open(url)


def main():
    global API_KEY, BASE_URL, MODEL, SYSTEM_PROMPT

    parser = argparse.ArgumentParser(description='English Speaking Practice - local server')
    parser.add_argument('--port', type=int, default=0, help='listen port (default: PORT in .env or 3000)')
    parser.add_argument('--no-browser', action='store_true', help='do not open the browser automatically')
    parser.add_argument('--lan', action='store_true', help='listen on all interfaces for phone access on the same Wi-Fi')
    args = parser.parse_args()

    load_env()

    port = args.port
    if port <= 0:
        env_port = os.environ.get('PORT') or ''
        port = int(env_port) if re.match(r'^\d+$', env_port) else 3000
    lan_mode = args.lan or os.environ.get('LAN') == '1'

    API_KEY = os.environ.get('OPENAI_API_KEY') or ''
    BASE_URL = (os.environ.get('OPENAI_BASE_URL') or 'https://api.openai.com/v1').rstrip('/')
    MODEL = os.environ.get('MODEL') or 'gpt-4o-mini'

    prompt_file = os.path.join(ROOT, 'prompt.txt')
    SYSTEM_PROMPT = ''
    if os.path.isfile(prompt_file):
        with open(prompt_file, 'r', encoding='utf-8-sig', errors='replace') as f:
            SYSTEM_PROMPT = f.read().strip()
    if not SYSTEM_PROMPT:
        SYSTEM_PROMPT = DEFAULT_SYSTEM_PROMPT

    host = '0.0.0.0' if lan_mode else '127.0.0.1'
    try:
        httpd = ThreadingHTTPServer((host, port), Handler)
        httpd.daemon_threads = True
    except OSError as e:
        probe_url = 'http://127.0.0.1:%d/' % port
        already_running = False
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(probe_url, timeout=1.5) as resp:
                already_running = resp.status == 200 and b'app.js' in resp.read(65536)
        except Exception:
            already_running = False
        if already_running:
            print()
            print('Speaking practice server is already running at %s' % probe_url)
            if not args.no_browser:
                try:
                    open_browser(probe_url)
                except Exception:
                    pass
            sys.exit(0)
        print()
        print('Cannot start the local server: %s' % e)
        print('Port %d may be in use. Close the other program or change PORT in .env.' % port)
        sys.exit(1)

    print()
    print('English Speaking Practice - local server')
    print('URL: http://localhost:%d/' % port)
    if lan_mode:
        ips = []
        try:
            for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
                ip = info[4][0]
                if not ip.startswith('127.') and ip not in ips:
                    ips.append(ip)
        except Exception:
            pass
        print('LAN mode: open one of these URLs on your phone (same Wi-Fi):')
        if ips:
            for ip in ips:
                print('  http://%s:%d/' % (ip, port))
        else:
            print('  (no LAN IPv4 address found - check your Wi-Fi connection)')
        print('Note: phone browsers allow the microphone only on HTTPS or localhost.')
        print('      If voice input is blocked, see the README section for phones.')
    if API_KEY:
        print('Model: %s  |  API: %s' % (MODEL, BASE_URL))
    else:
        print('[Warning] OPENAI_API_KEY is not set. Copy .env.example to .env, fill in your key, then restart.')
    print('Press Ctrl+C to stop.')
    print()
    sys.stdout.flush()
    schedule_dict_prewarm()

    if not args.no_browser:
        try:
            open_browser('http://localhost:%d/' % port)
        except Exception:
            pass
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == '__main__':
    main()

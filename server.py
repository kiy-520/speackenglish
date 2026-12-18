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
Input: a JSON array of English sentences.
Output: ONLY a JSON array, same order, one object per sentence:
{"en":"<original sentence, unchanged>","zh":"<natural Chinese translation>","scene":"<4-10 Chinese characters, scenario label>","knowledge":[{"type":"grammar"|"collocation"|"usage","title":"<short Chinese title>","explain":"<1-2 short beginner-friendly Chinese sentences>","example":"<one short simple English example sentence using the pattern, max 15 words, different from the original>","exampleZh":"<natural Chinese translation of the example sentence>"}]}
Rules: 1 to 3 knowledge items per sentence; focus on grammar patterns, fixed collocations and usage notes useful to a Chinese speaker; every knowledge item must include its own example sentence and its Chinese translation; no markdown, no code fences, no extra text.
'''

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
DICT_CACHE_MAX = 200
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
        write_bytes_atomic(DICT_CACHE_FILE, json_bytes(payload))
    except Exception:
        pass


def get_dictionary_payload(word):
    key = word.lower()
    now = datetime.now(timezone.utc)
    with _DICT_LOCK:
        _load_dict_cache_locked(now)
        entry = _DICT_CACHE.get(key)
        if entry is not None:
            if not _dict_entry_expired(entry, now):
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

    if not any(s.get('ok') for s in sources) and API_KEY:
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
            ai_ok = any(s.get('id') == 'ai' and s.get('ok') for s in sources)
            ttl = 360 if (ok_count == len(sources) or ai_ok) else 10
            _DICT_CACHE[key] = {'at': now, 'ttl': ttl, 'data': payload}
            if len(_DICT_CACHE) > DICT_CACHE_MAX:
                oldest = sorted(_DICT_CACHE.items(), key=lambda kv: kv[1]['at'])
                for old_key, _ in oldest[:len(_DICT_CACHE) - DICT_CACHE_MAX]:
                    _DICT_CACHE.pop(old_key, None)
            _save_dict_cache_locked(now)
    return payload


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
        data = text.encode('utf-8')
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
        text = json_text(body)
        if len(text) > MAX_CUSTOM_BYTES:
            self._send_json(413, {'message': 'Custom phrase data too large.'})
            return
        with _CUSTOM_LOCK:
            try:
                write_bytes_atomic(CUSTOM_FILE, text.encode('utf-8'))
            except OSError:
                self._send_json(500, {'message': 'Could not save custom phrases.'})
                return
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
            knowledge = []
            ks = obj.get('knowledge')
            if isinstance(ks, dict):
                ks = [ks]
            elif not isinstance(ks, list):
                ks = []
            for k in ks:
                if k is None:
                    continue
                if not isinstance(k, dict):
                    k = {}
                k_type = ps_str(k.get('type'))
                if k_type not in ('grammar', 'collocation', 'usage'):
                    k_type = 'usage'
                k_title = k.get('title')
                k_title = k_title.strip() if isinstance(k_title, str) else ''
                k_explain = k.get('explain')
                k_explain = k_explain.strip() if isinstance(k_explain, str) else ''
                if not k_title.strip() and not k_explain.strip():
                    continue
                k_example = k.get('example')
                k_example = k_example.strip() if isinstance(k_example, str) else ''
                if len(k_example) > 200:
                    k_example = k_example[:200]
                k_example_zh = k.get('exampleZh')
                k_example_zh = k_example_zh.strip() if isinstance(k_example_zh, str) else ''
                if len(k_example_zh) > 200:
                    k_example_zh = k_example_zh[:200]
                k_item = {'type': k_type, 'title': k_title, 'explain': k_explain}
                if k_example.strip():
                    k_item['example'] = k_example
                    if k_example_zh:
                        k_item['exampleZh'] = k_example_zh
                knowledge.append(k_item)
                if len(knowledge) >= 3:
                    break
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

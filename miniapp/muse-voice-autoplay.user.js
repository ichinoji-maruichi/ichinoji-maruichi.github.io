// ==UserScript==
// @name         Muse Voice Autoplay（スマホ版）
// @namespace    muse-voice-autoplay
// @version      0.11.1
// @description  Muse（muse.ai）のチャットで、返答に添付された音声や動画を自動再生します。非公式のスクリプトです。
// @match        https://muse.ai/*
// @match        https://*.muse.ai/*
// @run-at       document-start
// @noframes
// @homepageURL  https://ichinoji-maruichi.github.io/miniapp/muse-voice-autoplay-mobile.html
// @updateURL    https://ichinoji-maruichi.github.io/miniapp/muse-voice-autoplay.user.js
// @downloadURL  https://ichinoji-maruichi.github.io/miniapp/muse-voice-autoplay.user.js
// @grant        none
// ==/UserScript==
// Built by build.ps1 from mobile/userscript.js + main.js + content.js. Do not edit the built file.
// The two extension files run unchanged; this wrapper stands in for what Chrome gives an
// extension (settings storage, the popup) and keeps the log, since a phone has no console.
(() => {
  'use strict';
  if (window.__museVoiceAutoplayMobile) return;
  window.__museVoiceAutoplayMobile = true;

  // ---- log, kept for the "copy log" button ----
  const lines = [];
  const text = (v) => { try { return typeof v === 'string' ? v : JSON.stringify(v); } catch { return String(v); } };
  const keep = (level) => (...a) => {
    lines.push(`${new Date().toTimeString().slice(0, 8)} ${a.map(text).join(' ').replace('[muse-voice-autoplay] ', '').slice(0, 300)}`);
    if (lines.length > 300) lines.shift();
    window.console[level](...a);
  };
  const console = { ...window.console, log: keep('log'), warn: keep('warn') };

  // ---- settings (stand-in for chrome.storage) ----
  const KEY = 'museVoiceAutoplaySettings';
  const DEFAULTS = { enabled: true, video: true, follow: true, unprompted: true };
  const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } };
  let settings = load();
  const listeners = [];
  const chrome = {
    storage: {
      local: {
        get: (defaults, cb) => cb({ ...defaults, ...settings }),
        set: (values) => {
          settings = { ...settings, ...values };
          try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch {}
          listeners.forEach(fn => fn(values, 'local'));
        },
      },
      onChanged: { addListener: (fn) => listeners.push(fn) },
    },
  };

  // ---- the extension's own files ----
  // Muse Voice Autoplay: page-side hook (runs in the page's own JavaScript world).
// Reports when <audio>/<video> playback starts, pauses and ends, including audio
// objects that are never put in the DOM (new Audio(...)), so content.js can play
// several clips one after another. It only listens; it never changes playback.
(() => {
  if (window.__museVoiceAutoplayHook) return;
  window.__museVoiceAutoplayHook = true;

  const ids = new WeakMap();
  let seq = 0;

  // Muted / looping media (e.g. an animated avatar video) is not a voice clip.
  const ignore = (el) => el.muted || el.loop || el.volume === 0;
  const send = (el, type) => {
    if (ignore(el)) return;
    document.dispatchEvent(new CustomEvent('muse-voice-autoplay-media', {
      detail: JSON.stringify({
        type,
        id: ids.get(el),
        ended: el.ended,
        duration: Number.isFinite(el.duration) ? el.duration : null,
      }),
    }));
  };

  const watch = (el) => {
    if (ids.has(el)) return;
    ids.set(el, ++seq);
    for (const t of ['playing', 'pause', 'ended']) el.addEventListener(t, () => send(el, t));
  };

  const origPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...args) {
    try { watch(this); send(this, 'play'); } catch {}
    return origPlay.apply(this, args);
  };

  // Native controls start playback without calling play(); media events do not
  // bubble, but they do pass through the capture phase.
  document.addEventListener('play', (e) => {
    const el = e.target;
    if (el instanceof HTMLMediaElement && !ids.has(el)) { watch(el); send(el, 'play'); }
  }, true);
})();


  const runContent = () => {
    // Muse Voice Autoplay v0.11.1
// Muse web版（muse.ai）で、メッセージ送信後に届いた返答の音声を自動再生する。
// 1つの返答に音声が複数あるときは、上から順に1本ずつ（前の再生が終わってから）再生する。
// 非公式の拡張機能。
//
// 仕組み
//  - 送信した瞬間に、画面にある audio / ボタンを全部「既存」として記録する（履歴は鳴らさない）
//  - 新しい音声は文書の上から順にキューへ積み、1本ずつ再生する（間に0.4秒）
//  - 再生の終了は main.js（ページ側の小さなフック）が audio の ended で知らせてくる。
//    知らせが来ない場合は、表示されている長さ（0:03 など）＋0.8秒待って次へ進む
//  - 再生中にユーザーがプレイヤーを操作（停止・別の再生）したら、残りのキューは捨てる
//  - 次のメッセージを送ったら、古い未再生キューは捨てる
//  - 返答の音声を流し終えて20秒たったら解除。次の送信まで何もしない
//  - 一度鳴らしたクリップは、再描画されても鳴らさない（位置＋表示テキスト、音声URL等で判定）
//  - 送信時点で一番下にあったプレイヤーより上に出たものは鳴らさない（履歴の読み込み）
//  - 会話全体が描き直されたら、描き直されたものを新しい「既存」として扱う
//  - 対象は小さいプレイヤー枠（文字120字以内・ボタン4個以内）の中だけ。外側の吹き出し枠は捨てる
//  - 再生成 / retry / 編集 / 評価 などのラベルのボタンは押さない。日本語に \b を使わない
//  - 枠の文字が1.2秒変化しないのを確認してから積む（経過時間タイマー等を押さない）
//  - 上スクロール直後（2秒）に出たものは履歴とみなす。ただし今回すでに積んだクリップより
//    下に出たものは今回の返答なので、スクロール中でも積む
//  - Muse のように自分のメッセージに data-message-role="user" が付くページでは、送信後に
//    現れた自分のメッセージより下の音声だけを今回の返答とする。描き直し・スクロール・履歴の
//    出し入れに左右されないので、上の「描き直し」「上スクロール」「一番下の既存」判定は使わない
//  - 積んだプレイヤーがスクロール等で描き直されていたら、同じキーの新しいプレイヤーを押す
//  - 返答に動画が貼られたら（設定でオンのとき）、サムネイルを押して大きく表示し、1回再生したら
//    閉じる。Muse の表示はループ再生なので、ループを切って1回で止める。音声と同じ列に上から順に並ぶ。
//    表示中に手で止めたり閉じたり別の動画に移ったりしたら、残りの列は捨てる（表示はそのまま）
//  - 再生中の音声・動画の枠を青い枠で囲み、画面から外れていれば真ん中までスクロールする（設定でオン/オフ）。
//    自分でスクロールした直後（2.5秒）は、スクロールせず囲むだけ。Muse はスクロールでメッセージを
//    作り直すので、メッセージ ID で囲む指定をして、作り直された枠も囲む
//  - 送信後にページの URL が変わったら、直前（5秒以内）に自分でチャット欄の外（サイドバー等）を
//    クリックしたか、戻る/進むを使ったときだけ「別の会話に移った」として止める。そうでなければ、
//    新しいチャットに ID が付いて URL が変わっただけなので、そのまま返答を待つ
//  - 送っていない返事（予約メッセージなど）も鳴らす（設定でオン/オフ）。Muse の返事のメッセージ ID は
//    UUID v7 で作られた時刻が入っているので、会話を開いたときに画面にあった一番新しい時刻より新しい
//    メッセージが後から現れたら「今届いたもの」として、送ったときと同じように鳴らす。会話を開いて
//    4秒間は表示待ちとして時刻を覚えるだけ。2分より古い時刻のものは鳴らさない（読み込みの遅い履歴対策）
//  - 作動時間は送信から10分（音声の生成に時間がかかる場合を考慮）
//  - オン/オフ、動画のオン/オフ、再生中の枠の表示、「再生ボタンのセレクタ指定」はツールバーのポップアップから
//  - Alt+Shift+A でプレイヤー候補のDOMをコンソールに出力（セレクタ調査用）
(() => {
  'use strict';
  if (window.__museVoiceAutoplayLoaded) return;
  window.__museVoiceAutoplayLoaded = true;

  const TAG = '[muse-voice-autoplay]';
  const LOG = (...a) => console.log(TAG, ...a);
  const WARN = (...a) => console.warn(TAG, ...a);

  // ---- patterns ---------------------------------------------------------
  const EXTS = 'wav|mp3|m4a|ogg|oga|opus|flac|aac';
  const AUDIO_EXT = new RegExp(`\\.(?:${EXTS})(?![a-z0-9])`, 'i');
  const AUDIO_URL = new RegExp(`^(?:blob:|data:audio/)|\\.(?:${EXTS})(?:[?#]|$)`, 'i');
  // "0:03" / "00:03" (under a minute) or "0:01 / 0:03". Not clock times like "10:05".
  const DURATION = /(?:^|[^\d:])(?:0{1,2}:\d{2}|\d{1,2}:\d{2}\s*\/\s*\d{1,2}:\d{2})(?![\d:])/;
  // No \b: it does not work for Japanese. 再生成 / 再生速度 etc. are not "play".
  const PLAY_LABEL = /(?:^|[^a-z])play(?![a-z])|再生(?!成|速|リスト|回数|数|中)/i;
  const EXCLUDE_LABEL = new RegExp([
    'download', 'ダウンロード', '保存', 'save', '削除', 'delete', 'remove',
    'more', 'その他', 'メニュー', 'menu', '閉じ', 'close', '共有', 'share', 'コピー', 'copy',
    '作業中', '進行中', '開始済', '思考', 'thinking', 'activity', '詳細', 'details',
    'ステータス', 'status', 'pause', '一時停止', '停止', 'stop', '送信', 'send',
    '再生成', 'regenerat', 'retry', 'やり直', '編集', 'edit', 'like', 'good', 'bad',
    'feedback', '評価', '速度', 'speed', '音量', 'volume', 'mute', 'ミュート',
    '展開', 'expand', 'collapse', '折りたた', 'open', '開く', '添付', 'attach', 'replay', 'もう一度',
  ].join('|'), 'i');
  const CTX_EXCLUDE = /作業中|進行中|開始済|思考中|thinking|working|生成中|実行中|処理中/i;

  const BTN_SEL = 'button,[role="button"]';
  // Muse marks each audio attachment with data-testid="hatch-chat-attachment-presentation-audio".
  const AUDIO_MARK = '[data-testid*="audio" i]';
  // Players are looked for only inside the chat feed (Muse: role="log"), so side panels
  // (task lists with times such as "0:00") are never clicked. No feed found: whole page.
  const CHAT_ROOT = '[role="log"]';
  // The user's own messages (Muse: data-message-role="user"). Everything below the last one is the reply.
  const USER_MSG = '[data-message-role="user"]';
  // Muse video attachments: data-testid="hatch-chat-attachment-presentation-video", holding one
  // role="button" thumbnail ("…を開く"). Clicking it opens a viewer (role="dialog") that plays the
  // video with sound, looping. The small muted looping preview on hover is not it.
  const VIDEO_MARK = '[data-testid*="presentation-video" i]';
  const VIEWER = '[role="dialog"],[aria-modal="true"]';
  const VIEWER_OPEN_MS = 5000;     // how soon the viewer must open after the click
  const VIDEO_START_MS = 8000;     // how soon its video must start playing
  const PRESENTATION = '[data-testid*="presentation" i]'; // Muse: an attachment box (audio / video / image)
  const USER_SCROLL_QUIET_MS = 2500; // right after you scroll yourself, the playing clip is not scrolled to
  const FOCUS_CLEAR_MS = 1500;     // the frame stays this long after the last clip ends
  const NAV_CLICK_MS = 5000;       // a URL change this soon after you clicked outside the chat = you moved
  const EPOCH_SETTLE_MS = 4000;    // after opening a conversation, messages this soon are its history
  const ARRIVAL_MAX_AGE_MS = 120000; // a message made longer ago than this is never "just arrived"
  const LOAD_AT = Date.now();
  const GRACE_MS = 8000;           // ignore everything this long after page load
  const ARM_MS = 10 * 60 * 1000;   // how long a send keeps us armed
  const SETTLE_MS = 1200;          // player text must stay unchanged this long
  const SCROLL_QUIET_MS = 2000;    // players appearing right after a scroll-up are history
  const RERENDER_QUIET_MS = 2500;  // after a full re-render, new players this soon are history too
  const GAP_MS = 400;              // pause between queued clips
  const START_CHECK_MS = 1500;     // how soon a clicked clip must report that it started
  const FALLBACK_MS = 6000;        // wait per clip when neither events nor a duration are known
  const MISSING_MAX_MS = 60000;    // how long to wait for a queued clip scrolled off the page
  const PEEK_WAIT_MS = 2000;       // give an undrawn attachment this long to be drawn by itself…
  const PEEK_MS = 4000;            // …then bring it on the screen, and move on if it is still not drawn after this
  const PEEK_PASSIVE_MS = 15000;   // when scrolling is turned off, just wait this long
  const SETTLE_MAX_MS = 8000;      // a clip above that never settles holds the next one no longer than this
  const DONE_QUIET_MS = 20000;     // disarm this long after the last clip of a reply
  const MAX_CLIPS = 12;            // clips per send
  const MAX_CTX_TEXT = 120;
  const MAX_CTX_BUTTONS = 4;

  // ---- state ------------------------------------------------------------
  const S = { enabled: true, video: true, follow: true, unprompted: true, playSelector: '' };
  let armedUntil = 0;
  let scrollUpAt = 0;
  let userScrollAt = 0;            // you scrolled yourself (wheel / touch / keys), any direction
  let rerenderUntil = 0;
  let oldPlayers = [];               // player nodes present when armed (history)
  const baseline = new WeakSet();    // elements that must never be autoplayed
  const stability = new WeakMap();   // ctx/audio -> { text, since }
  const queuedNodes = new WeakSet(); // player nodes already queued/played this page
  const playedKeys = new Set(loadPlayed());
  const playedFp = new Set();        // position|text of clips played since arming

  let queue = [];          // [{ g, target, key, fp, durationSec }]
  let current = null;      // { item, timers, mediaId, retried, startedAt }
  let lastEndAt = 0;
  let playedThisArm = 0;
  let mediaHookSeen = false;
  let pumpTimer = 0;
  let lastQueuedNode = null; // player node of the newest clip queued since arming
  let armMsgIds = new Set();  // data-message-id of every message on the page when armed
  let armUserMsgs = new WeakSet(); // your message elements on the page when armed (for pages without ids)
  let armPath = '';           // the conversation we were armed in
  let navClickAt = 0;         // you clicked outside the chat feed / message box (sidebar, menu…) or went back/forward
  let navClickPath = '';      // the address when you did
  let armLastMsg = null;      // the bottom message on the page when armed
  let armLastId = null;       // …and its id (to find it again after a redraw)
  let armWasEmpty = false;    // the chat had no messages when armed (a new chat)
  let sentMsg = null;         // { id, el }: the message you sent, once found
  let lastPlayedMsgId = null; // message id of the last clip played for this reply
  let arrivalTs = 0;          // armed by a message that arrived on its own: play messages made after this time
  const queuedKeys = new Set(); // keys of clips queued this page (a re-drawn copy is not queued again)

  function loadPlayed() {
    try { return JSON.parse(sessionStorage.getItem('museVoiceAutoplayPlayed') || '[]'); } catch { return []; }
  }
  function savePlayed() {
    try { sessionStorage.setItem('museVoiceAutoplayPlayed', JSON.stringify([...playedKeys].slice(-200))); } catch {}
  }

  // ---- helpers ----------------------------------------------------------
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  // Text of a node with a space between text pieces, so that adjacent tags such as
  // <span>voice.wav</span><span>0:03</span> read "voice.wav 0:03", not "voice.wav0:03".
  const spacedText = (node) => {
    const parts = [];
    const w = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) parts.push(n.nodeValue);
    return norm(parts.join(' '));
  };
  const inGrace = () => Date.now() - LOAD_AT < GRACE_MS;
  const armed = () => S.enabled && Date.now() < armedUntil;
  const qsa = (sel) => { try { return [...document.querySelectorAll(sel)]; } catch { return []; } };
  const chatRoots = () => { const r = qsa(CHAT_ROOT); return r.length ? r : [document]; };
  const qsaChat = (sel) => { try { return chatRoots().flatMap(r => [...r.querySelectorAll(sel)]); } catch { return []; } };
  const inChat = (el) => !document.querySelector(CHAT_ROOT) || !!el.closest(CHAT_ROOT);
  const stripTimes = (t) => t.replace(/\d{1,2}:\d{2}/g, '').trim();
  const inDialog = (el) => !!el.closest('[role="dialog"],[role="alertdialog"],[aria-modal="true"]');
  const countDialogs = () => qsa('[role="dialog"],[role="alertdialog"],[aria-modal="true"]').length;
  const labelOf = (el) => norm([el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent]
    .filter(Boolean).join(' ')).slice(0, 200);
  const hasAudioLink = (node) => [...node.querySelectorAll('a[href],[download]')].some(a =>
    AUDIO_URL.test(a.getAttribute('href') || '') || AUDIO_EXT.test(a.getAttribute('download') || ''));
  // b comes after a in the document, and neither contains the other
  const follows = (a, b) => a !== b && !a.contains(b) && !b.contains(a) &&
    !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

  // Pages that mark your own messages (Muse: data-message-role="user"): the reply is everything
  // below the message you just sent. undefined = no such marks (generic mode),
  // null = the message you sent is not on the page now, else that message element.
  // Muse only draws the messages near the screen: scrolling removes and re-creates them,
  // so the message you sent is remembered by its id, and an older message of yours that
  // scrolling brings back is never taken for it.
  // Muse message ids are UUID v7 (also "assistant-msg-<uuid>"): the first 48 bits are the time it was made.
  const idTime = (id) => {
    const m = /(?:^|-)([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-/i.exec(id || '');
    return m ? parseInt(m[1] + m[2], 16) : 0;
  };
  const msgTime = (n) => idTime(n?.closest?.('[data-message-id]')?.getAttribute('data-message-id'));
  const findMsg = (id) => qsaChat('[data-message-id]').find(m => m.getAttribute('data-message-id') === id) || null;
  const scrollerOf = (el) => {
    for (let n = el.parentElement; n && n !== document.documentElement; n = n.parentElement) {
      if (/(auto|scroll)/.test(getComputedStyle(n).overflowY) && n.scrollHeight > n.clientHeight) return n;
    }
    return document.scrollingElement;
  };
  const atBottom = (el) => {
    const sc = scrollerOf(el);
    if (!sc) return true;
    if (getComputedStyle(sc).flexDirection === 'column-reverse') return Math.abs(sc.scrollTop) < 200;
    return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 200;
  };
  const replyStart = () => {
    if (sentMsg) {
      if (sentMsg.el && sentMsg.el.isConnected) return sentMsg.el;
      const el = sentMsg.id && findMsg(sentMsg.id);
      if (el) return (sentMsg.el = el);
    }
    const users = qsaChat(USER_MSG);
    if (!users.length) return sentMsg ? null : undefined;
    const last = users[users.length - 1];
    const id = last.getAttribute('data-message-id');
    if (armUserMsgs.has(last) || (id && armMsgIds.has(id))) return null;
    // It must be new: below what was at the bottom when you sent, or (if that is gone) at the bottom now.
    // Once found, it is only replaced (its id changed) by a message proven to be below that bottom one.
    // The bottom message from when you sent may have been redrawn (a new chat is redrawn when it is
    // saved, and your message gets a new id then): find it again by its id.
    if (armLastMsg && !armLastMsg.isConnected && armLastId) armLastMsg = findMsg(armLastId) || armLastMsg;
    // The chat was empty when you sent: there is no older message of yours to mistake for it.
    const ok = armLastMsg && armLastMsg.isConnected ? follows(armLastMsg, last) :
      (armWasEmpty || (!sentMsg && atBottom(last)));
    if (!ok) return null;
    if (!sentMsg || sentMsg.id !== id) LOG('your message found', id ? `(id ${id})` : '');
    sentMsg = { id, el: last };
    return last;
  };

  const describe = (el) => {
    const a = el.getAttribute?.('aria-label');
    const cls = norm(el.getAttribute?.('class')).split(' ').filter(Boolean).slice(0, 3).join('.');
    return `<${el.tagName.toLowerCase()}${a ? ` aria-label="${a}"` : ''}${cls ? ` class="${cls}"` : ''}>`;
  };
  const selectorGuess = (el) => {
    const tag = el.tagName.toLowerCase();
    for (const attr of ['data-testid', 'data-test', 'aria-label', 'name', 'title']) {
      const v = el.getAttribute(attr);
      if (v) return `${tag}[${attr}="${v.replace(/["\\]/g, '\\$&')}"]`;
    }
    const cls = [...el.classList].filter(c => !/\d{3,}|^css-|^sc-/.test(c)).slice(0, 3);
    return cls.length ? tag + cls.map(c => '.' + CSS.escape(c)).join('') : `(no stable attribute on ${tag})`;
  };

  // Smallest ancestor (up to 5 levels) that looks like an audio player:
  // short text that has an audio file name / short duration / <audio> / audio link.
  // Climbing into something with long text (a message bubble) gives up.
  const playerContainer = (el) => {
    let node = el.parentElement;
    for (let i = 0; i < 6 && node && node !== document.body && node !== document.documentElement &&
      !node.matches(CHAT_ROOT); i++, node = node.parentElement) {
      if (norm(node.textContent).length > MAX_CTX_TEXT) return null;
      const text = spacedText(node);
      if (node.querySelector('audio') || AUDIO_EXT.test(text) || DURATION.test(text) || hasAudioLink(node) ||
        node.matches(AUDIO_MARK)) {
        if (CTX_EXCLUDE.test(text)) return null;
        if (node.querySelectorAll(BTN_SEL).length > MAX_CTX_BUTTONS) return null;
        return node;
      }
    }
    return null;
  };

  // 0 = not a play candidate, 1 = small unlabelled icon, 2 = labelled play, 3 = user selector
  const buttonScore = (btn) => {
    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return 0;
    const label = labelOf(btn);
    if (EXCLUDE_LABEL.test(label)) return 0;
    if (btn.querySelector('img,video,canvas,picture')) return 0;
    const r = btn.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return 0;
    if (r.width > 160 || r.height > 80) return 0; // a whole row / card, not a play button
    if (PLAY_LABEL.test(label) && stripTimes(label).length <= 30) return 2;
    if (label.replace(/\d{1,2}:\d{2}/g, '').trim().length > 12) return 0;
    if (r.width > 56 || r.height > 56) return 0;
    return 1;
  };

  const strongSignal = (g) => !!(g.video || g.audios.length || (g.ctx && (
    g.ctx.querySelector('audio') || AUDIO_EXT.test(spacedText(g.ctx)) || hasAudioLink(g.ctx) ||
    g.ctx.closest(AUDIO_MARK) || g.ctx.querySelector(AUDIO_MARK))));

  // Gather player groups. With includeBaseline=false only elements added since arming.
  const collect = (includeBaseline) => {
    const groups = new Map();
    const loose = [];
    const group = (ctx) => {
      let g = groups.get(ctx);
      if (!g) groups.set(ctx, g = { ctx, buttons: [], audios: [] });
      return g;
    };
    const skip = (el) => (!includeBaseline && baseline.has(el)) || inDialog(el);

    if (S.playSelector) {
      for (const el of qsaChat(S.playSelector)) {
        if (skip(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        group(playerContainer(el) || el.parentElement || el).buttons.push({ el, score: 3 });
      }
    } else {
      for (const el of qsaChat(BTN_SEL)) {
        if (skip(el)) continue;
        const score = buttonScore(el);
        if (!score) continue;
        const ctx = playerContainer(el);
        if (ctx) group(ctx).buttons.push({ el, score });
      }
    }
    for (const a of qsaChat('audio')) {
      if (skip(a)) continue;
      const ctx = playerContainer(a);
      if (ctx) group(ctx).audios.push(a); else loose.push(a);
    }
    // Keep only the innermost containers: an outer one (e.g. a short bubble that
    // also holds copy / regenerate icons) is dropped when a player sits inside it,
    // including a player that was already played (its buttons are in the baseline).
    const ctxs = [...groups.keys()];
    const holdsInnerPlayer = (ctx) => [...ctx.querySelectorAll(BTN_SEL + ',audio')].some(el => {
      const c = playerContainer(el);
      return c && c !== ctx && ctx.contains(c);
    });
    const list = [...groups.values()].filter(g =>
      !ctxs.some(o => o !== g.ctx && g.ctx.contains(o)) && !holdsInnerPlayer(g.ctx));
    for (const a of loose) list.push({ ctx: null, buttons: [], audios: [a] });
    if (S.video) {
      for (const mark of qsaChat(VIDEO_MARK)) {
        const btn = mark.querySelector('[role="button"],button');
        if (!btn || skip(btn)) continue;
        const r = btn.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        list.push({ ctx: mark, buttons: [{ el: btn, score: 2 }], audios: [], video: true });
      }
    }
    return list;
  };

  const groupNode = (g) => g.ctx || g.audios[0] || g.buttons[0]?.el;
  const groupText = (g) => g.ctx ? spacedText(g.ctx)
    : (g.audios[0]?.currentSrc || g.audios[0]?.getAttribute('src') || '');
  const byDocOrder = (a, b) => (follows(groupNode(a), groupNode(b)) ? -1 : 1);

  const isStable = (g) => {
    const node = groupNode(g);
    const text = groupText(g);
    const prev = stability.get(node);
    if (!prev || prev.text !== text) { stability.set(node, { text, since: Date.now() }); return false; }
    return Date.now() - prev.since >= SETTLE_MS;
  };

  const forget = (groups, why) => {
    for (const g of groups) {
      g.buttons.forEach(b => baseline.add(b.el));
      g.audios.forEach(a => baseline.add(a));
    }
    if (groups.length) LOG(`ignored ${groups.length} player(s): ${why}`);
  };

  const keyOf = (g, target) => {
    if (g.video) {
      const msg = target.closest('[data-message-id]');
      if (!msg) return null;
      return 'video:' + msg.getAttribute('data-message-id') + '#' + [...msg.querySelectorAll(VIDEO_MARK)].indexOf(g.ctx);
    }
    const scope = g.ctx || target;
    const audio = g.audios[0] || (target.tagName === 'AUDIO' ? target : scope.querySelector?.('audio'));
    const src = audio && (audio.currentSrc || audio.getAttribute('src') ||
      audio.querySelector('source[src]')?.getAttribute('src'));
    if (src) return 'src:' + src;
    const link = [...(scope.querySelectorAll?.('a[href]') || [])].find(a => AUDIO_URL.test(a.getAttribute('href')));
    if (link) return 'href:' + link.href;
    const msg = target.closest('[data-message-id],[data-msg-id],[data-messageid]');
    if (msg) {
      // One message can carry several clips: add which player of the message this is.
      const players = [...msg.querySelectorAll(BTN_SEL + ',audio')].map(el => playerContainer(el))
        .filter((c, i, a) => c && a.indexOf(c) === i);
      const idx = players.indexOf(g.ctx || playerContainer(target));
      return 'msg:' + (msg.dataset.messageId || msg.dataset.msgId || msg.dataset.messageid) + '#' + idx;
    }
    return null; // no stable key: rely on position + text
  };

  const pickTarget = (g) => {
    if (g.buttons.length) return g.buttons.reduce((best, b) => (b.score > best.score ? b : best)).el;
    return g.audios[0] || null;
  };

  // Shown length of the clip in seconds ("0:01 / 0:03" -> 3), or null.
  const shownDuration = (g) => {
    const m = [...groupText(g).matchAll(/(\d{1,2}):(\d{2})(?![\d:])/g)].pop();
    const sec = m ? Number(m[1]) * 60 + Number(m[2]) : 0;
    return sec > 0 ? sec : null; // "0:00" = elapsed time before playing, not the length
  };

  // ---- arming -----------------------------------------------------------
  // Armed by a message that arrived on its own: that message (and later ones) are not history.
  const isArrival = (el) => !!arrivalTs && msgTime(el) > arrivalTs;
  const snapshot = () => {
    qsa('audio,' + BTN_SEL).forEach(el => { if (!isArrival(el)) baseline.add(el); });
    if (S.playSelector) qsa(S.playSelector).forEach(el => { if (!isArrival(el)) baseline.add(el); });
    oldPlayers = collect(true).filter(strongSignal).map(groupNode).filter(n => !isArrival(n));
  };
  const arm = (why, since = 0) => {
    if (!S.enabled) return;
    cancelQueue(since ? 'a new message arrived' : 'a new message was sent');
    arrivalTs = since;
    snapshot();
    playedFp.clear();
    playedThisArm = 0;
    lastQueuedNode = null;
    armMsgIds = new Set(qsaChat('[data-message-id]').map(m => m.getAttribute('data-message-id')));
    armUserMsgs = new WeakSet(qsaChat(USER_MSG));
    armLastMsg = qsaChat('[data-message-id]').pop() || null;
    armLastId = armLastMsg?.getAttribute('data-message-id') || null;
    armWasEmpty = !armLastMsg;
    sentMsg = null;
    lastPlayedMsgId = null;
    armPath = location.pathname;
    rerenderUntil = 0;
    armedUntil = Date.now() + ARM_MS;
    LOG('armed by', why);
    // History that is still rendering during the grace period is snapshotted when it ends.
    if (inGrace()) setTimeout(() => { snapshot(); schedule(); }, GRACE_MS - (Date.now() - LOAD_AT) + 50);
    else schedule();
  };
  const disarm = (why) => {
    if (armedUntil > Date.now()) LOG('disarmed:', why);
    armedUntil = 0;
  };

  const isComposer = (t) => !!t && (t.tagName === 'TEXTAREA' || t.isContentEditable ||
    (t.tagName === 'INPUT' && /^(text|search)$/i.test(t.type)));

  addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && isComposer(e.target)) {
      arm('Enter');
    }
    if (['PageUp', 'Home', 'ArrowUp'].includes(e.key) && !isComposer(e.target)) scrollUpAt = Date.now();
    if (['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' '].includes(e.key) && !isComposer(e.target)) userScrollAt = Date.now();
    if (e.altKey && e.shiftKey && (e.key === 'A' || e.key === 'a' || e.code === 'KeyA')) dump();
  }, true);

  // A click outside the chat feed, the message box and dialogs (a sidebar link, a menu…) may take
  // you to another conversation. (Not the send button: a new chat may change its address on send.)
  const noteNavClick = (t) => {
    if (!t?.closest || t.closest(CHAT_ROOT) || isComposer(t) || inDialog(t)) return;
    navClickAt = Date.now();
    navClickPath = location.pathname;
  };
  addEventListener('popstate', () => { navClickAt = Date.now(); navClickPath = armPath; });

  addEventListener('click', (e) => {
    if (!e.isTrusted) return; // our own synthetic clicks
    const btn = e.target.closest?.(BTN_SEL);
    if (!btn) return noteNavClick(e.target);
    const label = norm([btn.getAttribute('aria-label'), btn.getAttribute('title'),
      (btn.textContent || '').slice(0, 40)].join(' '));
    if (/send|送信/i.test(label) && !/resend|再送/i.test(label)) { arm('send button'); return; }
    if (btn.type === 'submit' && btn.form?.querySelector('textarea,[contenteditable="true"]')) { arm('submit button'); return; }
    noteNavClick(e.target);
    // The user operated a player (or opened a video) themselves: hand control back to them.
    if ((current || queue.length) && btn.closest(VIDEO_MARK)) { cancelQueue('you opened a video yourself'); return; }
    if ((current || queue.length) && inChat(btn) &&
      (playerContainer(btn) || (S.playSelector && btn.matches?.(S.playSelector)))) {
      cancelQueue('you used a player yourself');
    }
  }, true);

  addEventListener('submit', (e) => {
    if (e.target.querySelector?.('textarea,[contenteditable="true"]')) arm('form submit');
  }, true);

  addEventListener('wheel', (e) => { userScrollAt = Date.now(); if (e.deltaY < 0) scrollUpAt = Date.now(); },
    { capture: true, passive: true });
  addEventListener('touchmove', () => { userScrollAt = Date.now(); }, { capture: true, passive: true });
  const lastTop = new WeakMap();
  addEventListener('scroll', (e) => {
    const el = e.target === document ? document.scrollingElement : e.target;
    if (!el || typeof el.scrollTop !== 'number') return;
    const prev = lastTop.get(el);
    lastTop.set(el, el.scrollTop);
    if (prev !== undefined && el.scrollTop < prev - 40) scrollUpAt = Date.now();
  }, { capture: true, passive: true });

  // ---- scanning ---------------------------------------------------------
  let timer = 0;
  const schedule = (delay = 250) => {
    if (timer || !armed()) return;
    timer = setTimeout(() => { timer = 0; scan(); }, delay);
  };

  const scan = () => {
    if (!armed()) return;
    if (playedThisArm && !current && !queue.length && Date.now() - lastEndAt > DONE_QUIET_MS) {
      return disarm('reply finished');
    }
    if (location.pathname !== armPath) {
      if (Date.now() - navClickAt < NAV_CLICK_MS && navClickPath === armPath) return disarm('moved to another conversation');
      // Nothing you did: a new chat got its own address when it was saved. Same conversation; keep waiting.
      LOG('the page address changed by itself (a new chat got its id?); still waiting for the reply');
      armPath = location.pathname;
    }
    if (inGrace() || document.hidden) return;

    // Armed by a message that arrived on its own: the reply is every message made after it arrived.
    const start = arrivalTs ? true : replyStart();
    if (start === null) return; // the message you sent is not on the page (yet / scrolled away)
    const marked = !!start;
    let all = collect(false).filter(g => pickTarget(g) && !queuedNodes.has(groupNode(g)) &&
      (!marked || (arrivalTs ? msgTime(groupNode(g)) > arrivalTs : follows(start, groupNode(g)))));
    if (!all.length) {
      // Nothing to play, but part of the reply is not drawn (a voice above a long text): look there.
      if (marked && !current && !queue.length) {
        // Below the last clip played only: clips already played may be undrawn again.
        const from = lastPlayedMsgId ? findMsg(lastPlayedMsgId) : start;
        const box = from && undrawnAfter(from).find(m => !peeks.get(peekKey(m))?.done);
        if (box) { peek(box); schedule(500); }
      }
      return;
    }
    if (!marked && Date.now() - scrollUpAt < SCROLL_QUIET_MS) {
      // Scrolling up can load older messages, but players below a clip already queued for this
      // reply are this reply (they keep arriving while you scroll to read it).
      const anchor = lastQueuedNode && lastQueuedNode.isConnected ? lastQueuedNode : null;
      const history = anchor ? all.filter(g => !follows(anchor, groupNode(g))) : all;
      forget(history, 'appeared while scrolling up (history)');
      all = all.filter(g => !history.includes(g));
      if (!all.length) return;
    }

    const stable = all.filter(isStable);
    if (stable.length < all.length) schedule(300); // come back when the rest settles
    if (!stable.length) return;

    // Prefer groups that clearly are audio (file name / <audio> / audio link)
    // over ones that only show a short duration.
    const strong = stable.filter(strongSignal);
    let pool = strong.length ? strong : stable;

    // The whole conversation was re-rendered: every player from before is gone.
    // What appears now (and shortly after) is history; it becomes the new "old".
    // (Not needed when the page marks your messages: the reply is found from your message.)
    const oldAlive = marked ? [] : oldPlayers.filter(n => n.isConnected);
    if (!marked && ((oldPlayers.length && !oldAlive.length) || Date.now() < rerenderUntil)) {
      forget(pool, 'conversation re-rendered (history)');
      oldPlayers = collect(true).filter(strongSignal).map(groupNode);
      rerenderUntil = Date.now() + RERENDER_QUIET_MS;
      return;
    }

    // Only players below the newest player that was there when you sent.
    const lastOld = oldAlive.reduce((last, n) => (!last || follows(last, n) ? n : last), null);
    if (lastOld) {
      forget(pool.filter(g => !follows(lastOld, groupNode(g))), 'above the newest old player (older message)');
      pool = pool.filter(g => follows(lastOld, groupNode(g)));
    }
    if (!strong.length && pool.length > 1) return forget(pool, 'several duration-only players at once');
    if (!pool.length) return;

    const ordered = collect(true).sort(byDocOrder).map(groupNode);
    for (const g of pool.sort(byDocOrder)) {
      const target = pickTarget(g);
      const key = keyOf(g, target);
      const fp = ordered.indexOf(groupNode(g)) + '|' + stripTimes(groupText(g));
      // A re-drawn copy of a clip that is waiting in the queue: leave it to the queue.
      if (key && queuedKeys.has(key) && !playedKeys.has(key)) { queuedNodes.add(groupNode(g)); continue; }
      // With a stable key, positions are not compared: they shift when history loads or unloads.
      if (key ? playedKeys.has(key) : playedFp.has(fp)) { forget([g], `already played (${key || fp})`); continue; }
      if (playedThisArm + queue.length >= MAX_CLIPS) {
        forget([g], `more than ${MAX_CLIPS} clips for one message`);
        continue;
      }
      queuedNodes.add(groupNode(g));
      if (key) queuedKeys.add(key);
      lastQueuedNode = groupNode(g);
      playedFp.add(fp);
      const msgId = target.closest('[data-message-id]')?.getAttribute('data-message-id') || null;
      const pos = enqueue({ g, target, key, fp, msgId, durationSec: shownDuration(g) });
      LOG(`queued clip #${playedThisArm + pos + 1}:`, describe(target),
        key ? `key=${key}` : '(no stable key)', pos < queue.length - 1 ? '(found late; put back in its place)' : '');
    }
    pump();
  };

  // ---- messages that arrive on their own (scheduled messages etc.) -------
  // Muse message ids carry the time they were made. Remember the newest time on the page when a
  // conversation is opened (and while it settles); a newer one that appears later just arrived.
  let seenMaxTs = 0;
  let epochAt = 0;
  let epochPath = '';
  let arrivalTimer = 0;
  const scheduleArrivals = () => {
    if (!arrivalTimer) arrivalTimer = setTimeout(() => { arrivalTimer = 0; checkArrivals(); }, 300);
  };
  const checkArrivals = () => {
    if (location.pathname !== epochPath) {
      // You opened another conversation: start over. The address changing by itself (a new chat
      // getting its id) is the same conversation.
      if (!epochPath || (Date.now() - navClickAt < NAV_CLICK_MS && navClickPath === epochPath)) {
        seenMaxTs = 0;
        epochAt = Date.now();
      }
      epochPath = location.pathname;
    }
    const fresh = [];
    let max = seenMaxTs;
    for (const m of qsaChat('[data-message-id]')) {
      if (m.matches(USER_MSG)) continue;
      const t = idTime(m.getAttribute('data-message-id'));
      if (t > seenMaxTs) fresh.push(m);
      if (t > max) max = t;
    }
    const before = seenMaxTs;
    seenMaxTs = max;
    if (!fresh.length || inGrace() || Date.now() - epochAt < EPOCH_SETTLE_MS) return;
    if (!S.enabled || !S.unprompted || armed()) return; // when armed, the reply you are waiting for covers it
    if (max < Date.now() - ARRIVAL_MAX_AGE_MS) return;   // old: history that loaded late
    LOG(`${fresh.length} message(s) arrived without you sending (made ${new Date(max).toLocaleTimeString()})`);
    arm('a message that arrived on its own', before || 1);
  };

  // ---- showing the playing clip -----------------------------------------
  // A blue frame around the playing clip's box, scrolled into view when it is off the screen.
  const FOCUS_CSS = 'outline: 3px solid #0a84ff !important; outline-offset: 3px; border-radius: 14px; ' +
    'box-shadow: 0 0 0 8px rgba(10, 132, 255, .22) !important; transition: outline-color .2s, box-shadow .2s;';
  let focusStyle = null;
  let focusSheet = null;     // used instead when the page's security policy blocks <style> (phone version)
  let focusNode = null;
  let focusClearTimer = 0;
  const focusCss = (extra) => {
    const css = '[data-muse-voice-autoplay-playing]' + (extra ? ',' + extra : '') + '{' + FOCUS_CSS + '}';
    if (!focusStyle || !focusStyle.isConnected) {
      focusStyle = document.createElement('style');
      focusStyle.id = 'muse-voice-autoplay-focus';
      (document.head || document.documentElement).append(focusStyle);
    }
    focusStyle.textContent = css;
    if (focusStyle.sheet) return;
    if (!focusSheet) focusSheet = new CSSStyleSheet();
    focusSheet.replaceSync(css);
    if (!document.adoptedStyleSheets.includes(focusSheet)) document.adoptedStyleSheets = [...document.adoptedStyleSheets, focusSheet];
  };
  const clearFocus = () => {
    clearTimeout(focusClearTimer);
    if (focusNode) focusNode.removeAttribute('data-muse-voice-autoplay-playing');
    focusNode = null;
    if (focusStyle) focusStyle.textContent = '';
    if (focusSheet) focusSheet.replaceSync('');
  };
  const inView = (node, edge) => {
    const sc = scrollerOf(node);
    const r = node.getBoundingClientRect();
    const v = sc && sc !== document.scrollingElement ? sc.getBoundingClientRect() : { top: 0, bottom: innerHeight };
    const margin = edge ? Math.min(80, (v.bottom - v.top) * 0.15) : 0;
    return r.top >= v.top + margin && r.bottom <= v.bottom - margin;
  };
  const showNode = (node) => {
    if (Date.now() - userScrollAt < USER_SCROLL_QUIET_MS) return; // you are scrolling: don't pull the page away
    if (inView(node, true)) return; // already well in view
    node.scrollIntoView({ block: 'center', behavior: 'smooth' });
  };
  const setFocus = (item) => {
    clearFocus();
    if (!S.follow) return;
    const node = item.g.ctx || item.target;
    if (!node || !node.isConnected) return;
    const box = node.closest?.(PRESENTATION) || node;
    focusNode = box;
    box.setAttribute('data-muse-voice-autoplay-playing', '');
    // Muse re-creates messages while you scroll: a rule by message id also frames the new copy.
    const msg = box.closest('[data-message-id]');
    const rule = msg && box.matches(PRESENTATION) && msg.querySelectorAll(PRESENTATION).length === 1
      ? `[data-message-id="${CSS.escape(msg.getAttribute('data-message-id'))}"] ${PRESENTATION}` : '';
    focusCss(rule);
    showNode(box);
  };

  // ---- queue playback ---------------------------------------------------
  // Muse draws only the messages near the screen, so a clip can be found after the ones below
  // it. Keep the queue in reply order: by page order when both are on the page, else by message
  // id when the ids are time-ordered (UUID v7, as Muse uses), else in the order found.
  const TIME_ID = /^(?:[a-z-]*-)?[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/i;
  const playsBefore = (a, b) => {
    const na = groupNode(a.g), nb = groupNode(b.g);
    if (na && nb && na.isConnected && nb.isConnected) return follows(na, nb);
    if (a.msgId && b.msgId && TIME_ID.test(a.msgId) && TIME_ID.test(b.msgId)) {
      return a.msgId.replace(/^[a-z-]*-(?=[0-9a-f]{8}-)/i, '') < b.msgId.replace(/^[a-z-]*-(?=[0-9a-f]{8}-)/i, '');
    }
    return false;
  };
  // Muse also leaves attachments (audio / image) undrawn while they are far from the screen:
  // the message is there (data-message-has-presentation="true") but holds no attachment yet.
  // Such a message between the last clip played (or your message) and the next clip may be an
  // earlier clip: hold on. (Further up, already played clips may be undrawn again: not looked at.)
  const undrawn = (m) => !m.querySelector('[data-testid*="presentation" i],' + AUDIO_MARK);
  // On a small screen such an attachment may never get near enough by itself. Bring it on the
  // screen once; if it still shows no player, it is not a clip (or not coming): move on.
  const peeks = new Map(); // message id -> { seen, shown, done, back }
  const peekKey = (m) => m.getAttribute('data-message-id') || m;
  const outline = (m) => [...m.querySelectorAll('*')].slice(0, 12)
    .map(e => e.tagName.toLowerCase() + (e.getAttribute('data-testid') ? `[${e.getAttribute('data-testid')}]` : '')).join(' ') || '(empty)';
  const peek = (m) => { // true = no need to wait for it any more
    const now = Date.now();
    let p = peeks.get(peekKey(m));
    if (!p) peeks.set(peekKey(m), p = { seen: now, shown: 0, done: false });
    if (p.done) return true;
    if (document.hidden) { p.shown = 0; return false; } // nothing is drawn while the screen is off
    if (!p.shown && inView(m, false)) p.shown = now;
    else if (!p.shown && S.follow && now - p.seen >= PEEK_WAIT_MS && now - userScrollAt >= USER_SCROLL_QUIET_MS) {
      LOG('showing an attachment that is not drawn yet:', outline(m));
      const sc = scrollerOf(m);
      p.back = sc && { sc, top: sc.scrollTop };
      m.scrollIntoView({ block: 'center' });
      p.shown = now;
    }
    if ((p.shown && now - p.shown >= PEEK_MS) || (!S.follow && now - p.seen >= PEEK_PASSIVE_MS)) {
      p.done = true;
      LOG('no player appeared there; going on:', outline(m));
      if (p.back && userScrollAt < p.shown) p.back.sc.scrollTop = p.back.top; // back to where you were
    }
    return p.done;
  };
  const undrawnAfter = (start) => qsaChat('[data-message-has-presentation="true"]').filter(m =>
    m.getAttribute('data-message-role') !== 'user' && undrawn(m) &&
    (start === true ? msgTime(m) > arrivalTs : follows(start, m)));
  const undrawnAbove = (item) => {
    const last = lastPlayedMsgId && findMsg(lastPlayedMsgId);
    const start = last || (sentMsg && sentMsg.el && sentMsg.el.isConnected ? sentMsg.el : null);
    const node = groupNode(item.g);
    if (!node || (!start && !arrivalTs)) return false;
    const after = start ? (n) => follows(start, n) : (n) => msgTime(n) > arrivalTs;
    const between = (n) => after(n) && follows(n, node);
    // An attachment not drawn yet, or a clip already drawn but not queued yet (still settling).
    const box = qsaChat('[data-message-has-presentation="true"]').find(m => between(m) && undrawn(m) && !peeks.get(peekKey(m))?.done);
    if (box) return !peek(box);
    if (!collect(false).some(g => pickTarget(g) && !queuedNodes.has(groupNode(g)) && between(groupNode(g)))) return false;
    item.settleSince = item.settleSince || Date.now();
    return Date.now() - item.settleSince < SETTLE_MAX_MS;
  };

  const enqueue = (item) => {
    let i = queue.length;
    while (i > 0 && playsBefore(item, queue[i - 1])) i--;
    queue.splice(i, 0, item);
    return i;
  };

  const pump = () => {
    clearTimeout(pumpTimer);
    if (current || !queue.length || !S.enabled) return;
    const wait = GAP_MS - (Date.now() - lastEndAt);
    if (wait > 0) { pumpTimer = setTimeout(pump, wait); return; }
    const item = queue[0];
    if (!refresh(item)) {
      // Scrolled far away, the page removes the player. Wait for it to come back (up to 60s).
      item.missingSince = item.missingSince || Date.now();
      if (Date.now() - item.missingSince > MISSING_MAX_MS || !armed()) {
        return cancelQueue('the next clip stayed off the page');
      }
      if (!item.missingLogged) { item.missingLogged = true; LOG('next clip is off the page; waiting for it to come back'); }
      pumpTimer = setTimeout(pump, 1000);
      return;
    }
    if (undrawnAbove(item)) {
      item.holdSince = item.holdSince || Date.now();
      if (Date.now() - item.holdSince <= MISSING_MAX_MS) {
        if (!item.holdLogged) { item.holdLogged = true; LOG('something above the next clip is not drawn yet (an earlier clip?); waiting'); }
        pumpTimer = setTimeout(pump, 400);
        return;
      }
      LOG('gave up waiting for the part above; playing on');
    }
    queue.shift();
    if (item.msgId) lastPlayedMsgId = item.msgId;
    play(item);
  };

  // The page may have re-drawn the player since it was queued (e.g. while you scrolled):
  // clicking the old, detached button would do nothing. Find the same clip again by its key.
  const refresh = (item) => {
    if (item.target.isConnected) return true;
    if (!item.key) return false;
    for (const g of collect(true)) {
      const t = pickTarget(g);
      if (t && keyOf(g, t) === item.key) {
        // A freshly drawn message may not have its play button yet: wait until it settles.
        if (!isStable(g)) return false;
        LOG('player was re-drawn; using the new one');
        item.g = g;
        item.target = t;
        return true;
      }
    }
    return false;
  };

  const trigger = (target) => {
    if (target.tagName === 'AUDIO') target.play()?.catch(err => WARN('play() blocked:', err.name));
    else target.click();
  };

  const play = (item) => {
    const { g, target } = item;
    forget([g], 'playing');
    baseline.add(target);
    if (item.key) { playedKeys.add(item.key); savePlayed(); }
    playedThisArm++;
    const dialogsBefore = countDialogs();
    setFocus(item);
    current = { item, timers: [], mediaId: null, retried: false, checks: 0, fallback: 0,
      startedAt: Date.now(), ui0: uiState(item) };
    LOG(`autoplay clip #${playedThisArm} →`, target.tagName === 'AUDIO' ? '<audio>.play()' : `click ${describe(target)}`);
    if (g.video) return playVideo(item);
    LOG('player DOM:', (g.ctx || target).outerHTML.slice(0, 1500));
    trigger(target); // sets current.mediaId synchronously when the page calls play()
    current?.timers.push(setTimeout(() => checkStarted(dialogsBefore), START_CHECK_MS));
  };

  // ---- videos: open the viewer, play once, close ------------------------
  const viewerVideos = () => qsa(VIEWER).flatMap(d => [...d.querySelectorAll('video')]);
  const closeButtonOf = (v) => {
    const d = v.closest(VIEWER);
    return d && [...d.querySelectorAll('button,[role="button"]')].find(b =>
      /^(?:閉じる|close)$/i.test(norm(b.getAttribute('aria-label') || b.textContent)));
  };

  const playVideo = (item) => {
    const vc = current.video = {
      v: null, before: new Set(viewerVideos()), openedAt: 0, startedAt: 0, last: 0, src: '',
      focusBack: isComposer(document.activeElement) ? document.activeElement : null, cleanup: () => {},
    };
    trigger(item.target);
    const t0 = Date.now();
    const find = () => {
      if (!current || current.item !== item) return;
      const vids = viewerVideos().filter(x => !vc.before.has(x));
      const v = vids.find(x => !x.muted) || vids[0];
      if (!v) {
        if (Date.now() - t0 > VIEWER_OPEN_MS) { WARN('the video viewer did not open'); return finish('viewer did not open'); }
        current.timers.push(setTimeout(find, 200));
        return;
      }
      watchVideo(item, v);
    };
    current.timers.push(setTimeout(find, 150));
  };

  const watchVideo = (item, v) => {
    const vc = current.video;
    vc.v = v;
    vc.loop = v.loop;
    vc.openedAt = Date.now();
    vc.src = v.currentSrc || v.getAttribute('src') || '';
    v.loop = false; // the viewer loops: play it once
    LOG('video viewer opened; playing it once');
    const onEnded = () => { if (current && current.item === item) closeVideo('ended'); };
    const onTime = () => {
      if (v.currentTime > 0 && !vc.startedAt) vc.startedAt = Date.now();
      if (v.currentTime + 0.3 < vc.last && current && current.item === item) return closeVideo('ended'); // looped anyway
      vc.last = v.currentTime;
    };
    v.addEventListener('ended', onEnded);
    v.addEventListener('timeupdate', onTime);
    vc.cleanup = () => { v.removeEventListener('ended', onEnded); v.removeEventListener('timeupdate', onTime); };
    const poll = () => {
      if (!current || current.item !== item) return;
      if (!v.isConnected || !v.closest(VIEWER)) return cancelQueue('you closed the video');
      const src = v.currentSrc || v.getAttribute('src') || '';
      if (vc.src && src && src !== vc.src) return cancelQueue('you moved to another video');
      if (viewerVideos().some(x => x !== v && !vc.before.has(x) && !x.paused && !x.muted)) {
        return cancelQueue('you moved to another video');
      }
      if (v.paused && !v.ended && vc.startedAt) return cancelQueue('playback was stopped');
      if (!vc.startedAt && Date.now() - vc.openedAt > VIDEO_START_MS) return closeVideo('the video did not start');
      const sec = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : item.durationSec;
      if (sec && vc.startedAt && Date.now() - vc.startedAt > sec * 1000 + 4000) return closeVideo('timeout');
      current.timers.push(setTimeout(poll, 300));
    };
    current.timers.push(setTimeout(poll, 300));
  };

  // We stop watching the video (you took over / queue cleared): leave the viewer as Muse made it.
  const releaseVideo = (vc) => {
    vc.cleanup();
    if (vc.v && vc.loop !== undefined) vc.v.loop = vc.loop;
  };

  const closeVideo = (why) => {
    const vc = current.video;
    const v = vc.v;
    vc.cleanup();
    vc.done = true;
    try { v.pause(); } catch {}
    const btn = closeButtonOf(v);
    if (btn) btn.click();
    else (v.closest(VIEWER) || document).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    // The viewer gives focus back to the thumbnail; put it back in the message box you were typing in.
    if (vc.focusBack) {
      const back = vc.focusBack;
      setTimeout(() => {
        const a = document.activeElement;
        if (back.isConnected && (!a || a === document.body || a.closest?.(VIDEO_MARK))) back.focus();
      }, 400);
    }
    finish(why);
  };

  // Label of the clicked button + player text: changes when the page starts loading/playing
  // ("再生" -> "一時停止", "0:00" -> "0:01").
  const uiState = (item) => labelOf(item.target) + '|' + groupText(item.g);

  const checkStarted = (dialogsBefore) => {
    if (!current) return;
    if (countDialogs() > dialogsBefore) {
      WARN('a dialog/panel opened after the click: probably not the play button. ' +
        'Press Alt+Shift+A, find the real play button and set its selector in the extension popup.');
      cancelQueue('wrong button');
      return;
    }
    if (current.mediaId != null) return; // started; wait for "ended"
    current.checks++;
    const changed = uiState(current.item) !== current.ui0;
    // Give the page time to fetch the clip (about 4.5s), longer when the player reacted.
    if (current.checks < 3 || (changed && current.checks < 6)) {
      current.timers.push(setTimeout(() => checkStarted(dialogsBefore), START_CHECK_MS));
      return;
    }
    if (!changed && mediaHookSeen && !current.retried) {
      // The player did not react at all and nothing plays: click once more.
      current.retried = true;
      current.checks = 0;
      LOG('clip did not start; retrying once');
      trigger(current.item.target);
      current.timers.push(setTimeout(() => checkStarted(dialogsBefore), START_CHECK_MS));
      return;
    }
    // No playback events at all: go by the length shown on the player.
    const sec = current.item.durationSec;
    const waited = Date.now() - current.startedAt;
    const wait = sec != null ? sec * 1000 + 800 - waited : FALLBACK_MS;
    LOG(`no playback event; moving on in ${Math.round(Math.max(300, wait) / 100) / 10}s`,
      sec != null ? `(shown length ${sec}s)` : '(length unknown)');
    current.fallback = setTimeout(() => finish('timer'), Math.max(300, wait));
    current.timers.push(current.fallback);
  };

  const setMaxWait = (durationSec) => {
    if (!current || current.maxWaitSet || !durationSec) return;
    current.maxWaitSet = true;
    current.timers.push(setTimeout(() => finish('timeout'), durationSec * 1000 + 4000));
  };

  const finish = (why) => {
    if (!current) return;
    current.timers.forEach(clearTimeout);
    LOG(`clip #${playedThisArm} done (${why})`, queue.length ? `, ${queue.length} left` : '');
    current = null;
    lastEndAt = Date.now();
    clearTimeout(focusClearTimer);
    focusClearTimer = setTimeout(clearFocus, FOCUS_CLEAR_MS);
    pump();
    if (!queue.length) setTimeout(() => schedule(0), DONE_QUIET_MS + 100);
  };

  function cancelQueue(why) {
    if (!current && !queue.length) return;
    LOG(`queue cleared: ${why}`, `(${queue.length} unplayed)`);
    forget(queue.map(i => i.g), 'queue cleared');
    if (current) current.timers.forEach(clearTimeout);
    if (current?.video && !current.video.done) releaseVideo(current.video);
    clearFocus();
    current = null;
    queue = [];
    clearTimeout(pumpTimer);
    lastEndAt = Date.now();
  }

  // Playback events from main.js (page world).
  document.addEventListener('muse-voice-autoplay-media', (e) => {
    let m;
    try { m = JSON.parse(e.detail); } catch { return; }
    mediaHookSeen = true;
    if (!current || current.video) return;
    if (current.mediaId == null) {
      if (m.type === 'play' || m.type === 'playing') {
        current.mediaId = m.id;
        clearTimeout(current.fallback); // real end events from now on
        setMaxWait(m.duration);
      }
      return;
    }
    if (m.id !== current.mediaId) {
      if (m.type === 'play') cancelQueue('another audio started');
      return;
    }
    if (m.type === 'ended' || (m.type === 'pause' && m.ended)) finish('ended');
    // A player that left the page (scrolled away / re-drawn) is not you pressing stop.
    else if (m.type === 'pause' && !current.item.target.isConnected) finish('player left the page');
    else if (m.type === 'pause') cancelQueue('playback was stopped');
    else if (m.type === 'playing') setMaxWait(m.duration);
  });

  // ---- diagnostics: Alt+Shift+A ----------------------------------------
  function dump() {
    const seen = new Set();
    let n = 0;
    for (const el of qsa('audio,' + BTN_SEL)) {
      const ctx = playerContainer(el);
      if (!ctx || seen.has(ctx)) continue;
      seen.add(ctx);
      n++;
      console.groupCollapsed(`${TAG} player candidate #${n}`);
      console.log(ctx);
      console.log(ctx.outerHTML.slice(0, 4000));
      ctx.querySelectorAll(BTN_SEL).forEach(b =>
        console.log('button', describe(b), 'score', buttonScore(b), 'selector guess:', selectorGuess(b)));
      console.groupEnd();
    }
    LOG(`dump: ${n} player-like container(s). state:`, {
      enabled: S.enabled, playSelector: S.playSelector || '(heuristic)',
      armed: armed(), armedForSec: armed() ? Math.round((armedUntil - Date.now()) / 1000) : 0,
      playing: !!current, queued: queue.length, playedThisMessage: playedThisArm,
      playbackEventsSeen: mediaHookSeen,
    });
  }

  // ---- settings & start ---------------------------------------------------
  const applySettings = (v) => {
    S.enabled = v.enabled !== false;
    S.video = v.video !== false;
    S.follow = v.follow !== false;
    S.unprompted = v.unprompted !== false;
    if (!S.follow) clearFocus();
    S.playSelector = typeof v.playSelector === 'string' ? v.playSelector.trim() : '';
    if (S.playSelector) {
      try { document.querySelector(S.playSelector); } catch {
        WARN('invalid selector ignored:', S.playSelector);
        S.playSelector = '';
      }
    }
    if (!S.enabled) { cancelQueue('turned off'); disarm('turned off'); }
    LOG(S.enabled ? 'on' : 'off', S.video ? '(videos too)' : '(no videos)', S.follow ? '(frames the playing clip)' : '', S.unprompted ? '(also messages you did not ask for)' : '', S.playSelector ? `selector: ${S.playSelector}` : '(heuristic mode)');
  };

  const start = () => {
    new MutationObserver(() => { schedule(); scheduleArrivals(); }).observe(document.documentElement, {
      childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ['class', 'style', 'hidden', 'src', 'href', 'aria-label', 'disabled'],
    });
    document.addEventListener('visibilitychange', () => schedule());
    LOG('v0.11.1 watching (arms after you send a message, or when a new message arrives; Alt+Shift+A dumps player DOM)');
  };

  const store = typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;
  if (store) {
    store.get({ enabled: true, video: true, follow: true, unprompted: true, playSelector: '' }, (v) => { applySettings(v); start(); });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      store.get({ enabled: true, video: true, follow: true, unprompted: true, playSelector: '' }, applySettings);
    });
  } else {
    applySettings(window.__museVoiceAutoplayTestSettings || {});
    start();
    // test hook for the mock page only (no chrome.storage there)
    window.__museVoiceAutoplaySetEnabled = (on, video = true, follow = true, unprompted = true) => applySettings({ enabled: on, video, follow, unprompted });
    window.__museVoiceAutoplayDebug = { collect, groupNode, strongSignal, byDocOrder };
  }
})();

  };

  // ---- settings button and panel (in a shadow root, apart from the page's styles) ----
  const CSS_TEXT = `
    * { box-sizing: border-box; }
    .tab { position: fixed; right: 0; z-index: 2147483646; width: 34px; height: 44px; padding: 0; border: 0;
      border-radius: 12px 0 0 12px; background: #0a6cff; color: #fff; font: 18px/44px sans-serif; opacity: .55; touch-action: none; }
    .tab.off { background: #777; }
    .panel { position: fixed; left: 10px; right: 10px; bottom: 10px; z-index: 2147483647; max-width: 420px; margin: 0 auto;
      max-height: 80vh; overflow: auto; padding: 16px; border-radius: 16px; background: #fff; color: #222;
      font: 15px/1.5 system-ui, sans-serif; box-shadow: 0 6px 30px rgba(0, 0, 0, .35); }
    .panel[hidden] { display: none; }
    h1 { margin: 0 0 8px; font-size: 16px; }
    label { display: flex; align-items: center; gap: 10px; min-height: 44px; }
    label.main { font-weight: 600; }
    label.sub { margin-left: 14px; }
    label.dim { color: #aaa; }
    input { width: 22px; height: 22px; flex: none; }
    .row { display: flex; gap: 8px; margin-top: 10px; }
    .row button { flex: 1; min-height: 44px; border: 0; border-radius: 10px; background: #e9e9ee; color: #222; font: inherit; }
    .row button.primary { background: #0a6cff; color: #fff; }`;
  const make = (tag, cls, txt) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (txt) el.textContent = txt;
    return el;
  };
  const buildUi = () => {
    const host = make('div');
    host.id = 'muse-voice-autoplay-mobile';
    const root = host.attachShadow({ mode: 'open' });
    const sheet = new CSSStyleSheet(); // not a <style>: the page's security policy may block that
    sheet.replaceSync(CSS_TEXT);
    root.adoptedStyleSheets = [sheet];

    const tab = make('button', 'tab', '♪');
    tab.setAttribute('aria-label', 'Muse Voice Autoplay の設定');
    const panel = make('div', 'panel');
    panel.hidden = true;
    panel.append(make('h1', '', 'Muse Voice Autoplay 0.11.1'));

    const value = (k) => ({ ...DEFAULTS, ...settings })[k] !== false;
    const subs = [];
    const paint = () => {
      tab.classList.toggle('off', !value('enabled'));
      subs.forEach(l => l.classList.toggle('dim', !value('enabled')));
    };
    for (const [key, label] of [['enabled', '自動再生をオンにする'], ['video', '動画も自動再生する'],
      ['unprompted', '送っていない返事も鳴らす'], ['follow', '再生中の音声・動画を青枠で囲む']]) {
      const l = make('label', key === 'enabled' ? 'main' : 'sub');
      const c = make('input');
      c.type = 'checkbox';
      c.checked = value(key);
      c.onchange = () => { chrome.storage.local.set({ [key]: c.checked }); paint(); };
      l.append(c, label);
      if (key !== 'enabled') subs.push(l);
      panel.append(l);
    }

    const row = make('div', 'row');
    const copy = make('button', '', 'ログをコピー');
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(lines.join('\n')); copy.textContent = 'コピーした'; }
      catch { copy.textContent = 'コピーできない'; }
      setTimeout(() => { copy.textContent = 'ログをコピー'; }, 2000);
    };
    const close = make('button', 'primary', '閉じる');
    close.onclick = () => { panel.hidden = true; };
    row.append(copy, close);
    panel.append(row);

    // Drag the tab up or down when it covers something; a tap opens the panel.
    const place = (y) => { tab.style.top = Math.max(60, Math.min(innerHeight - 120, y)) + 'px'; };
    place(Number.isFinite(settings.tabY) ? settings.tabY : innerHeight * 0.35);
    let drag = null;
    tab.onpointerdown = (e) => { drag = { y: e.clientY, top: tab.offsetTop, moved: false }; tab.setPointerCapture(e.pointerId); };
    tab.onpointermove = (e) => {
      if (!drag) return;
      if (Math.abs(e.clientY - drag.y) > 8) drag.moved = true;
      if (drag.moved) place(drag.top + e.clientY - drag.y);
    };
    tab.onpointercancel = () => { drag = null; };
    tab.onpointerup = () => {
      if (drag && drag.moved) {
        settings.tabY = tab.offsetTop;
        try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch {}
      }
    };
    tab.onclick = () => {
      const moved = drag && drag.moved;
      drag = null;
      if (!moved) panel.hidden = !panel.hidden;
    };

    root.append(tab, panel);
    paint();
    const show = () => { if (!host.isConnected && document.body) document.body.append(host); };
    show();
    setInterval(show, 1500); // the page may redraw itself and drop the button
  };

  const boot = () => { runContent(); buildUi(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();

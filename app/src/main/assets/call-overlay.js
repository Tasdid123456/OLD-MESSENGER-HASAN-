(function () {
  if (window.__HASAN_CALL_OVERLAY_INIT__) return;
  window.__HASAN_CALL_OVERLAY_INIT__ = true;

  function ensureViewport() {
    let meta = document.querySelector('meta[name="viewport"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'viewport';
      document.head.appendChild(meta);
    }
    meta.content = 'width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no';
  }
  ensureViewport();

  const avatarCache = new Map(); // lowercase name -> url
  const reactionCache = new Map();
  let cachedGroupName = '';
  let lastKnownParticipants = [];
  let lastParticipantsTime = 0;
  let triedAutoPeople = false;
  let overlayActive = false;
  let hasOpenedOnce = false;
  let speakerLoud = true;
  let lastRenderSignature = '';
  let menuTargetParticipant = null;

  function isValidProfileImgUrl(url) {
    if (!url || typeof url !== 'string') return false;
    if (
      !url.startsWith('http://') &&
      !url.startsWith('https://') &&
      !url.startsWith('data:image/') &&
      !url.startsWith('blob:')
    ) {
      return false;
    }
    if (url.startsWith('data:image/svg+xml')) return false;
    if (
      url.includes('static.xx.fbcdn.net/rsrc.php') ||
      url.includes('emoji.php') ||
      url.includes('/images/emoji') ||
      url.includes('transparent')
    ) {
      return false;
    }
    return (
      url.includes('fbcdn.net') ||
      url.includes('scontent') ||
      url.includes('graph.facebook.com') ||
      url.includes('fbsbx.com') ||
      url.startsWith('data:image/') ||
      url.startsWith('blob:')
    );
  }

  function isEmojiImgUrl(url) {
    if (!url) return false;
    return url.includes('emoji.php') || url.includes('/images/emoji');
  }

  function getAvatarKey(url) {
    if (!url) return '';
    if (url.startsWith('data:image/')) return url.slice(0, 120);
    if (url.startsWith('blob:')) return url;
    try {
      const u = new URL(url);
      if (u.hostname.includes('fbcdn.net') || u.hostname.includes('fbsbx.com')) {
        const fileName = u.pathname.split('/').pop() || '';
        if (fileName.length > 12 && !fileName.includes('picture') && !fileName.includes('safe_image')) {
          return fileName;
        }
        return u.origin + u.pathname;
      }
      return u.origin + u.pathname + u.search;
    } catch (e) {
      return url.split('?')[0];
    }
  }

  function isStatusOrUiText(raw) {
    if (!raw) return true;
    const lower = raw.replace(/\s+/g, ' ').trim().toLowerCase();
    if (!lower || lower.length < 2) return true;
    const exactOrContains = [
      'are you speaking',
      "you're muted",
      'you are muted',
      'microphone is muted',
      'microphone is off',
      'camera is off',
      'connecting',
      'reconnecting',
      'ringing',
      'calling',
      'waiting for others',
      'no one else is here',
      'video call',
      'audio call',
      'voice call',
      'group call',
      'messenger',
      'facebook',
      'active now',
      'chats',
      'in call',
      'on call',
      'call ended',
      'something went wrong',
      'participant',
      'participants',
      'people in call',
      'who is in this call',
      'add people',
      'turn on',
      'turn off',
      'share screen',
      'share your screen',
      'leave call',
      'end call',
      'hang up',
      'more options',
      'settings',
      'search'
    ];
    if (exactOrContains.some((p) => lower === p || lower === p + '...' || lower === p + '?')) return true;
    if (/^(are you speaking|you are muted|you're muted|waiting for others|connecting|reconnecting|ringing|calling)/i.test(lower)) {
      return true;
    }
    if (/^\d+\s*(participants|people|in call|members)/i.test(lower)) return true;
    return false;
  }

  function isControlLabel(raw) {
    if (!raw) return false;
    const lower = raw.replace(/\s+/g, ' ').trim().toLowerCase();
    return /^(mute|unmute|turn\s+(on|off)|enable|disable|leave|end\s+call|hang\s+up|decline|share(\s+your)?\s+screen|stop\s+sharing|present|settings|more\s+options|options|add\s+people|invite|participants|show\s+participants|hide\s+participants|people|chat|open\s+chat|show\s+chat|close|back|switch\s+camera|flip\s+camera|raise\s+hand|lower\s+hand|reactions?|send\s+a?\s*reaction|audio(\s+settings)?|speaker|full\s*screen|exit\s+full\s*screen|change\s+layout|layout|minimize|maximize|return\s+to\s+call)\b/i.test(
      lower
    );
  }

  function normalizeName(raw) {
    if (!raw) return '';
    return raw
      .replace(/\s+/g, ' ')
      .split(',')[0]
      .split('\n')[0]
      .replace(
        /\b(is speaking|is talking|is muted|microphone is muted|mic is muted|mic off|muted|unmuted|video is off|camera is off|camera off|video off|connecting\.{0,3}|ringing\.{0,3}|calling\.{0,3}|pin|unpin|more options|remove from call)\b/gi,
        ''
      )
      .replace(/'s\s*(video|camera|audio|screen|avatar|profile picture)$/i, '')
      .replace(/^your\s+(video|camera|screen)$/i, 'You')
      .trim();
  }

  function isGenericName(name) {
    if (!name) return true;
    const lower = name.toLowerCase().trim();
    if (isStatusOrUiText(lower) || isControlLabel(lower)) return true;
    return (
      lower === 'video' ||
      lower === 'call' ||
      lower === 'speaker' ||
      lower === 'microphone' ||
      lower === 'camera' ||
      lower === 'unknown' ||
      lower.includes('participants') ||
      lower.includes('people in call') ||
      lower.length < 2
    );
  }

  function extractBgUrl(el) {
    if (!el || !(el instanceof Element)) return '';
    const bg = getComputedStyle(el).backgroundImage;
    if (!bg || bg === 'none') return '';
    const match = bg.match(/url\(["']?(.*?)["']?\)/);
    return match ? match[1] : '';
  }

  function detectGroupName() {
    const candidates = [];

    const threadLink = document.querySelector('a[href*="/t/"][aria-current="page"] span, [role="banner"] h1');
    if (threadLink && !threadLink.closest('#hm-call-overlay') && !threadLink.closest('#hm-mini-bar')) {
      const txt = (threadLink.innerText || threadLink.textContent || '').trim().split('\n')[0];
      if (txt && txt.length >= 2 && txt.length <= 70 && !isGenericName(txt)) {
        candidates.push(txt);
      }
    }

    const headings = document.querySelectorAll('[role="main"] h1, [role="main"] h2, [role="dialog"] h1, [role="dialog"] h2');
    headings.forEach((el) => {
      if (el.closest('#hm-call-overlay') || el.closest('#hm-mini-bar')) return;
      const txt = (el.innerText || el.textContent || '').trim().split('\n')[0];
      if (txt && txt.length >= 2 && txt.length <= 70 && !isGenericName(txt)) {
        candidates.push(txt);
      }
    });

    if (document.title) {
      const cleanedTitle = document.title
        .replace(/^\(\d+\)\s*/, '')
        .replace(/\s*\|\s*Messenger.*$/i, '')
        .replace(/\s*-\s*Messenger.*$/i, '')
        .replace(/^Messenger\s*\|\s*/i, '')
        .trim();
      if (cleanedTitle && !isGenericName(cleanedTitle) && cleanedTitle.length <= 70) {
        candidates.push(cleanedTitle);
      }
    }

    if (candidates.length > 0) {
      cachedGroupName = candidates[0];
    }
    return cachedGroupName || 'Group call';
  }

  function cacheAvatarForName(rawName, src, widthHint) {
    const cleanName = normalizeName(rawName);
    if (!cleanName || isGenericName(cleanName) || cleanName.length >= 80) return;
    if (cachedGroupName && cleanName.toLowerCase() === cachedGroupName.toLowerCase()) return;
    const key = cleanName.toLowerCase();
    const prev = avatarCache.get(key);
    if (!prev || (widthHint && widthHint >= 80)) {
      avatarCache.set(key, src);
    }
  }

  function harvestAvatars() {
    document.querySelectorAll('img').forEach((img) => {
      if (img.closest('#hm-call-overlay') || img.closest('#hm-mini-bar')) return;
      const src = img.currentSrc || img.src || '';
      if (!isValidProfileImgUrl(src)) return;
      if (img.naturalWidth > 0 && img.naturalWidth < 20) return;

      const label =
        (img.alt || '').trim() ||
        (img.getAttribute('aria-label') || '').trim() ||
        (img.closest('[aria-label]')?.getAttribute('aria-label') || '').trim();

      cacheAvatarForName(label, src, img.naturalWidth || 60);
    });

    document.querySelectorAll('svg image').forEach((svgImg) => {
      if (svgImg.closest('#hm-call-overlay') || svgImg.closest('#hm-mini-bar')) return;
      const href = svgImg.getAttribute('xlink:href') || svgImg.getAttribute('href') || '';
      if (!isValidProfileImgUrl(href)) return;
      const aria = (svgImg.closest('[aria-label]')?.getAttribute('aria-label') || '').trim();
      cacheAvatarForName(aria, href, 60);
    });
  }

  function showToast(msg) {
    let toast = document.getElementById('hm-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'hm-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = msg;
    toast.classList.add('hm-show');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => toast.classList.remove('hm-show'), 2600);
  }

  function injectStylesAndFilters() {
    if (document.getElementById('hm-call-styles')) return;

    const style = document.createElement('style');
    style.id = 'hm-call-styles';
    style.textContent = `
      #hm-top-dots-btn {
        position: fixed;
        top: 12px;
        right: 12px;
        width: 40px;
        height: 40px;
        border-radius: 50%;
        background: rgba(90, 92, 98, 0.65);
        border: none;
        color: #ffffff;
        display: none;
        align-items: center;
        justify-content: center;
        z-index: 2147483647;
        cursor: pointer;
        backdrop-filter: blur(8px);
        -webkit-tap-highlight-color: transparent;
        box-shadow: 0 2px 10px rgba(0,0,0,0.45);
      }
      #hm-top-dots-btn::after {
        content: "";
        position: absolute;
        top: 2px;
        right: 2px;
        width: 9px;
        height: 9px;
        border-radius: 50%;
        background: #28c76f;
        border: 1.5px solid #000000;
      }
      #hm-top-dots-btn.hm-active {
        background: rgba(130, 134, 142, 0.85);
      }

      #hm-mini-bar {
        position: fixed;
        top: 10px;
        left: 10px;
        right: 60px;
        background: rgba(20, 24, 30, 0.94);
        backdrop-filter: blur(12px);
        border: 1px solid rgba(255,255,255,0.14);
        border-radius: 16px;
        padding: 8px 10px;
        z-index: 2147483646;
        display: none;
        flex-direction: column;
        gap: 6px;
        color: #ffffff;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        box-shadow: 0 6px 20px rgba(0,0,0,0.55);
      }
      .hm-mini-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
      }
      .hm-mini-info {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
        flex: 1;
        cursor: pointer;
      }
      .hm-mini-dot {
        width: 9px;
        height: 9px;
        border-radius: 50%;
        background: #28c76f;
        flex-shrink: 0;
        box-shadow: 0 0 8px #28c76f;
      }
      .hm-mini-text {
        min-width: 0;
        display: flex;
        flex-direction: column;
      }
      .hm-mini-title {
        font-size: 13px;
        font-weight: 700;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .hm-mini-sub {
        font-size: 11px;
        color: rgba(255,255,255,0.75);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .hm-mini-actions {
        display: flex;
        align-items: center;
        gap: 5px;
        flex-shrink: 0;
      }
      .hm-mini-btn {
        border: none;
        border-radius: 999px;
        padding: 5px 9px;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        color: #fff;
        background: rgba(255,255,255,0.16);
      }
      .hm-mini-btn.hm-mini-end {
        background: #e52432;
      }
      #hm-mini-members {
        display: none;
        flex-wrap: wrap;
        gap: 6px;
        padding-top: 4px;
        border-top: 1px solid rgba(255,255,255,0.1);
        max-height: 110px;
        overflow-y: auto;
      }
      #hm-mini-members.hm-open {
        display: flex;
      }
      .hm-mini-chip {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        background: rgba(255,255,255,0.1);
        padding: 3px 8px 3px 4px;
        border-radius: 999px;
        font-size: 11px;
      }
      .hm-mini-chip-img {
        width: 18px;
        height: 18px;
        border-radius: 50%;
        background-size: cover;
        background-position: center;
        background-color: #2c313d;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        font-size: 10px;
        font-weight: 700;
      }

      #hm-call-overlay {
        position: fixed;
        inset: 0;
        background: #0b0b0e;
        z-index: 2147483640;
        display: none;
        flex-direction: column;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }

      #hm-top-header {
        position: fixed;
        top: 0;
        left: 0;
        right: 0;
        padding: 12px 62px 18px 10px;
        background: linear-gradient(to bottom, rgba(0,0,0,0.84) 0%, rgba(0,0,0,0.45) 65%, rgba(0,0,0,0) 100%);
        z-index: 2147483644;
        display: flex;
        align-items: center;
        gap: 8px;
      }
      #hm-back-btn {
        width: 38px;
        height: 38px;
        border-radius: 50%;
        border: none;
        background: rgba(255,255,255,0.12);
        color: #ffffff;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        flex-shrink: 0;
        -webkit-tap-highlight-color: transparent;
      }
      .hm-header-texts {
        min-width: 0;
        flex: 1;
      }
      #hm-header-title {
        color: #ffffff;
        font-size: 16px;
        font-weight: 700;
        line-height: 1.25;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        text-shadow: 0 1px 4px rgba(0,0,0,0.85);
      }
      #hm-header-sub {
        color: rgba(255, 255, 255, 0.85);
        font-size: 12px;
        font-weight: 400;
        margin-top: 2px;
        text-shadow: 0 1px 4px rgba(0,0,0,0.85);
      }

      #hm-grid {
        flex: 1;
        width: 100%;
        box-sizing: border-box;
        padding: 66px 6px 108px 6px;
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 6px;
        align-content: start;
        overflow-y: auto;
        -webkit-overflow-scrolling: touch;
      }

      .hm-tile {
        position: relative;
        width: 100%;
        aspect-ratio: 1 / 1.15;
        border-radius: 16px;
        overflow: hidden;
        background: #14161c;
        box-sizing: border-box;
      }
      .hm-tile.hm-speaking {
        box-shadow: inset 0 0 0 2px #28c76f;
      }

      .hm-tile-bg {
        position: absolute;
        inset: -4px;
        background-size: cover;
        background-position: center;
        background-repeat: no-repeat;
        filter: blur(2px) brightness(0.72) saturate(1.06);
        transform: scale(1.05);
      }

      .hm-tile-scrim {
        position: absolute;
        inset: 0;
        background: linear-gradient(to bottom, rgba(0,0,0,0.12) 0%, rgba(0,0,0,0.22) 55%, rgba(0,0,0,0.68) 100%);
      }

      .hm-avatar-wrap {
        position: absolute;
        top: 43%;
        left: 50%;
        transform: translate(-50%, -50%);
        width: 38%;
        aspect-ratio: 1 / 1;
        border-radius: 50%;
        padding: 2.5px;
        background: #28c76f;
        box-shadow: 0 3px 12px rgba(0, 0, 0, 0.65);
        z-index: 2;
        display: flex;
        align-items: center;
        justify-content: center;
        box-sizing: border-box;
      }

      .hm-avatar-circle {
        width: 100%;
        height: 100%;
        border-radius: 50%;
        background-color: #20242d;
        background-size: cover;
        background-position: center;
        display: flex;
        align-items: center;
        justify-content: center;
        color: #ffffff;
        font-size: 20px;
        font-weight: 700;
        overflow: hidden;
      }

      .hm-tile-name {
        position: absolute;
        left: 10px;
        right: 38px;
        bottom: 10px;
        color: #ffffff;
        font-size: 13px;
        font-weight: 600;
        line-height: 1.25;
        text-align: left;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        text-shadow: 0 1px 4px rgba(0, 0, 0, 0.9);
        z-index: 3;
      }

      .hm-tile-dots {
        position: absolute;
        right: 8px;
        bottom: 7px;
        width: 28px;
        height: 24px;
        border-radius: 12px;
        border: none;
        background: rgba(0, 0, 0, 0.42);
        color: #ffffff;
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 4;
        cursor: pointer;
        -webkit-tap-highlight-color: transparent;
      }

      .hm-muted-badge {
        position: absolute;
        top: 8px;
        right: 8px;
        width: 24px;
        height: 24px;
        border-radius: 50%;
        background: rgba(0, 0, 0, 0.62);
        color: #ffffff;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 12px;
        z-index: 3;
      }

      .hm-reaction-badge {
        position: absolute;
        top: 10px;
        left: 10px;
        padding: 4px 8px;
        border-radius: 999px;
        background: rgba(0, 0, 0, 0.55);
        font-size: 22px;
        line-height: 1;
        z-index: 5;
        animation: hmPopFloat 0.35s ease-out;
        box-shadow: 0 2px 10px rgba(0,0,0,0.4);
      }
      .hm-reaction-badge img {
        width: 22px;
        height: 22px;
        display: block;
      }
      @keyframes hmPopFloat {
        0% { transform: scale(0.4) translateY(8px); opacity: 0; }
        100% { transform: scale(1) translateY(0); opacity: 1; }
      }

      #hm-controls {
        position: fixed;
        bottom: 0;
        left: 0;
        right: 0;
        padding: 16px 14px 22px 14px;
        background: linear-gradient(to top, rgba(42, 26, 20, 0.92) 0%, rgba(72, 46, 35, 0.72) 65%, rgba(0, 0, 0, 0) 100%);
        backdrop-filter: blur(10px);
        display: flex;
        align-items: center;
        justify-content: space-evenly;
        z-index: 2147483645;
      }

      .hm-ctrl-btn {
        width: 52px;
        height: 52px;
        border-radius: 50%;
        border: none;
        background: rgba(34, 24, 20, 0.78);
        color: #ffffff;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        box-shadow: 0 3px 12px rgba(0, 0, 0, 0.35);
        -webkit-tap-highlight-color: transparent;
      }
      .hm-ctrl-btn:active {
        transform: scale(0.92);
      }
      .hm-ctrl-btn.hm-btn-active-white {
        background: #ffffff;
        color: #0b0b0b;
      }
      .hm-ctrl-btn.hm-end {
        background: #e52432;
        color: #ffffff;
      }

      #hm-action-modal {
        position: fixed;
        inset: 0;
        background: rgba(0,0,0,0.58);
        z-index: 2147483647;
        display: none;
        align-items: flex-end;
        justify-content: center;
      }
      #hm-action-sheet {
        width: 100%;
        max-width: 480px;
        background: #1b1e26;
        border-radius: 20px 20px 0 0;
        padding: 16px 16px 26px 16px;
        color: #ffffff;
        box-sizing: border-box;
      }
      #hm-action-title {
        font-size: 16px;
        font-weight: 700;
        margin-bottom: 14px;
        text-align: center;
      }
      .hm-sheet-btn {
        width: 100%;
        padding: 13px 16px;
        margin-bottom: 8px;
        border: none;
        border-radius: 12px;
        background: rgba(255,255,255,0.09);
        color: #ffffff;
        font-size: 15px;
        font-weight: 600;
        cursor: pointer;
        text-align: center;
      }
      .hm-sheet-btn.hm-danger {
        background: rgba(229, 36, 50, 0.22);
        color: #ff6b75;
      }

      #hm-toast {
        position: fixed;
        bottom: 98px;
        left: 50%;
        transform: translateX(-50%) translateY(14px);
        background: rgba(20, 22, 28, 0.94);
        color: #fff;
        padding: 9px 16px;
        border-radius: 999px;
        font-size: 13px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        z-index: 2147483647;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.2s, transform 0.2s;
        border: 1px solid rgba(255,255,255,0.12);
      }
      #hm-toast.hm-show {
        opacity: 1;
        transform: translateX(-50%) translateY(0);
      }
    `;
    document.head.appendChild(style);
  }

  function createOverlayElements() {
    if (document.getElementById('hm-top-dots-btn')) return;

    const topBtn = document.createElement('button');
    topBtn.id = 'hm-top-dots-btn';
    topBtn.setAttribute('aria-label', 'Toggle Call Grid');
    topBtn.innerHTML = `
      <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
        <circle cx="5" cy="12" r="2.1"></circle>
        <circle cx="12" cy="12" r="2.1"></circle>
        <circle cx="19" cy="12" r="2.1"></circle>
      </svg>
    `;
    topBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      hasOpenedOnce = true;
      toggleOverlay(!overlayActive);
    });
    document.body.appendChild(topBtn);

    const miniBar = document.createElement('div');
    miniBar.id = 'hm-mini-bar';
    miniBar.innerHTML = `
      <div class="hm-mini-top">
        <div class="hm-mini-info" id="hm-mini-toggle-list">
          <div class="hm-mini-dot"></div>
          <div class="hm-mini-text">
            <div class="hm-mini-title" id="hm-mini-title">Group call</div>
            <div class="hm-mini-sub" id="hm-mini-sub">Tap to see members</div>
          </div>
        </div>
        <div class="hm-mini-actions">
          <button class="hm-mini-btn" id="hm-mini-mic">Mute</button>
          <button class="hm-mini-btn hm-mini-end" id="hm-mini-end">End</button>
        </div>
      </div>
      <div id="hm-mini-members"></div>
    `;
    document.body.appendChild(miniBar);

    document.getElementById('hm-mini-toggle-list').addEventListener('click', () => {
      document.getElementById('hm-mini-members').classList.toggle('hm-open');
    });
    document.getElementById('hm-mini-mic').addEventListener('click', () => {
      clickRealButton(['mute', 'unmute', 'microphone', 'audio']);
    });
    document.getElementById('hm-mini-end').addEventListener('click', () => {
      clickRealButton(['leave', 'end call', 'hang up', 'decline']);
      hasOpenedOnce = false;
      lastKnownParticipants = [];
      toggleOverlay(false);
    });

    const overlay = document.createElement('div');
    overlay.id = 'hm-call-overlay';
    overlay.innerHTML = `
      <div id="hm-top-header">
        <button id="hm-back-btn" aria-label="Back to Messenger Chat">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="15 18 9 12 15 6"></polyline>
          </svg>
        </button>
        <div class="hm-header-texts">
          <div id="hm-header-title">Group call</div>
          <div id="hm-header-sub"></div>
        </div>
      </div>
      <div id="hm-grid"></div>
      <div id="hm-controls">
        <button class="hm-ctrl-btn" id="hm-btn-cam" title="Camera">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M16 16v1a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2m5.66 0H14a2 2 0 0 1 2 2v3.34l1 1L23 7v10"></path>
            <line x1="1" y1="1" x2="23" y2="23"></line>
          </svg>
        </button>
        <button class="hm-ctrl-btn" id="hm-btn-mic" title="Microphone">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
            <path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a1 1 0 1 0-2 0 3 3 0 0 1-6 0 1 1 0 1 0-2 0 5 5 0 0 0 4 4.9V19H9a1 1 0 1 0 0 2h6a1 1 0 1 0 0-2h-2v-3.1A5 5 0 0 0 17 11z"/>
          </svg>
        </button>
        <button class="hm-ctrl-btn" id="hm-btn-share" title="Screen Share">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
            <path d="M4 3h14a2 2 0 0 1 2 2v3h-2V5H4v11h4v2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zm5.5 7.5A4.5 4.5 0 0 0 5 15v2.5A2.5 2.5 0 0 0 7.5 20c1.05 0 1.98-.65 2.35-1.62l.47-1.26h3.36l.47 1.26A2.5 2.5 0 0 0 16.5 20 2.5 2.5 0 0 0 19 17.5V15a4.5 4.5 0 0 0-4.5-4.5h-5zm0 2.5H11v1.5h1.5V16H11v1.5H9.5V16H8v-1.5h1.5V13zm6.25.5a1 1 0 1 1 0 2 1 1 0 0 1 0-2zm-1.5 2.25a1 1 0 1 1 0 2 1 1 0 0 1 0-2z"/>
          </svg>
        </button>
        <button class="hm-ctrl-btn hm-btn-active-white" id="hm-btn-speaker" title="Speaker">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
            <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/>
          </svg>
        </button>
        <button class="hm-ctrl-btn hm-end" id="hm-btn-end" title="End Call">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
            <path d="M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .39-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85-.18.18-.43.28-.7.28-.28 0-.53-.11-.71-.29L.29 13.08a.996.996 0 0 1 0-1.41C2.98 8.99 7.26 7 12 7s9.02 1.99 11.71 4.67c.39.39.39 1.02 0 1.41l-2.48 2.48c-.18.18-.43.29-.71.29-.27 0-.52-.11-.7-.28-.79-.74-1.69-1.36-2.67-1.85-.33-.16-.56-.5-.56-.9v-3.1C15.15 9.25 13.6 9 12 9z"/>
          </svg>
        </button>
      </div>
    `;
    document.body.appendChild(overlay);

    const actionModal = document.createElement('div');
    actionModal.id = 'hm-action-modal';
    actionModal.innerHTML = `
      <div id="hm-action-sheet">
        <div id="hm-action-title">Participant</div>
        <button class="hm-sheet-btn hm-danger" id="hm-action-remove">Remove from call</button>
        <button class="hm-sheet-btn" id="hm-action-cancel">Cancel</button>
      </div>
    `;
    document.body.appendChild(actionModal);

    actionModal.addEventListener('click', (e) => {
      if (e.target === actionModal) closeActionSheet();
    });
    document.getElementById('hm-action-cancel').addEventListener('click', closeActionSheet);
    document.getElementById('hm-action-remove').addEventListener('click', () => {
      if (menuTargetParticipant) removeParticipantFromCall(menuTargetParticipant);
      closeActionSheet();
    });

    document.getElementById('hm-back-btn').addEventListener('click', () => {
      toggleOverlay(false);
      showToast('Call minimized — you can chat now');
    });

    document.getElementById('hm-btn-cam').addEventListener('click', (e) => {
      clickRealButton(['camera', 'video']);
      e.currentTarget.classList.toggle('hm-btn-active-white');
    });

    document.getElementById('hm-btn-mic').addEventListener('click', (e) => {
      const clicked = clickRealButton(['mute', 'unmute', 'microphone', 'audio']);
      e.currentTarget.classList.toggle('hm-btn-active-white');
      if (clicked) {
        showToast(e.currentTarget.classList.contains('hm-btn-active-white') ? 'Muted' : 'Unmuted');
      }
    });

    document.getElementById('hm-btn-share').addEventListener('click', () => {
      const clicked = clickRealButton(['share your screen', 'share screen', 'stop sharing', 'present']);
      if (clicked) {
        showToast('Screen Share toggled');
      } else {
        showToast('Screen Share not supported in this view');
      }
    });

    document.getElementById('hm-btn-speaker').addEventListener('click', (e) => {
      speakerLoud = !speakerLoud;
      e.currentTarget.classList.toggle('hm-btn-active-white', speakerLoud);
      applySpeakerVolume(speakerLoud);
      showToast(speakerLoud ? 'Speaker: High' : 'Speaker: Low');
    });

    document.getElementById('hm-btn-end').addEventListener('click', () => {
      clickRealButton(['leave', 'end call', 'hang up', 'decline']);
      hasOpenedOnce = false;
      lastKnownParticipants = [];
      toggleOverlay(false);
    });
  }

  function applySpeakerVolume(loud) {
    const level = loud ? 1.0 : 0.3;
    document.querySelectorAll('audio, video').forEach((mediaEl) => {
      try {
        mediaEl.volume = level;
      } catch (e) {}
    });
    try {
      if (window.AndroidCallBridge && typeof window.AndroidCallBridge.setSpeakerphoneOn === 'function') {
        window.AndroidCallBridge.setSpeakerphoneOn(Boolean(loud));
      } else if (window.Android && typeof window.Android.setSpeakerphoneOn === 'function') {
        window.Android.setSpeakerphoneOn(Boolean(loud));
      }
    } catch (e) {}
  }

  function openActionSheet(participant) {
    menuTargetParticipant = participant;
    const titleEl = document.getElementById('hm-action-title');
    if (titleEl) titleEl.textContent = participant.name || 'Participant';
    const modal = document.getElementById('hm-action-modal');
    if (modal) modal.style.display = 'flex';
  }

  function closeActionSheet() {
    const modal = document.getElementById('hm-action-modal');
    if (modal) modal.style.display = 'none';
    menuTargetParticipant = null;
  }

  function removeParticipantFromCall(participant) {
    const domTile = participant.domTile;
    let menuBtn = null;

    if (domTile && document.body.contains(domTile)) {
      domTile.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
      domTile.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      menuBtn = domTile.querySelector(
        '[aria-label*="more" i], [aria-label*="options" i], [aria-label*="action" i], button[aria-haspopup="menu"]'
      );
    }

    const attemptClickRemove = () => {
      const menuItems = document.querySelectorAll('[role="menuitem"], [role="menu"] button, [role="menu"] [role="button"]');
      for (const item of menuItems) {
        const txt = ((item.innerText || '') + ' ' + (item.getAttribute('aria-label') || '')).toLowerCase();
        if (txt.includes('remove') || txt.includes('kick')) {
          item.click();
          setTimeout(() => {
            const confirmBtn = findRealButton(['remove', 'confirm']);
            if (confirmBtn && confirmBtn.closest('[role="dialog"]')) confirmBtn.click();
          }, 250);
          showToast(`Removing ${participant.name}...`);
          return true;
        }
      }
      return false;
    };

    if (menuBtn) {
      menuBtn.click();
      setTimeout(() => {
        if (!attemptClickRemove()) showToast('Remove option not available');
      }, 280);
      return;
    }

    const peopleBtn = findRealButton(['people', 'participants']);
    if (peopleBtn) {
      peopleBtn.click();
      setTimeout(() => {
        const rows = document.querySelectorAll('[role="listitem"], [role="row"]');
        for (const row of rows) {
          if ((row.innerText || '').toLowerCase().includes(participant.name.toLowerCase())) {
            const rowMenuBtn = row.querySelector('[aria-label*="more" i], [aria-label*="options" i], [aria-haspopup="menu"], button');
            if (rowMenuBtn) {
              rowMenuBtn.click();
              setTimeout(() => {
                if (!attemptClickRemove()) showToast('Host permission required to remove');
              }, 280);
              return;
            }
          }
        }
        showToast('Could not locate member menu');
      }, 350);
    } else {
      showToast('Remove option not available');
    }
  }

  function findRealButton(keywords) {
    const btns = document.querySelectorAll('button, [role="button"]');
    for (const b of btns) {
      if (b.closest('#hm-call-overlay') || b.closest('#hm-mini-bar') || b.closest('#hm-action-modal') || b.id === 'hm-top-dots-btn') continue;
      const lbl = (
        (b.getAttribute('aria-label') || '') + ' ' +
        (b.getAttribute('title') || '') + ' ' +
        (b.innerText || '')
      ).toLowerCase();
      if (keywords.some((k) => lbl.includes(k))) return b;
    }
    return null;
  }

  function clickRealButton(keywords) {
    const btn = findRealButton(keywords);
    if (btn) {
      btn.click();
      return true;
    }
    return false;
  }

  function isInCall() {
    const href = location.href.toLowerCase();
    if (href.includes('/groupcall') || href.includes('/call')) return true;
    if (findRealButton(['leave call', 'end call', 'hang up'])) return true;
    const hasVideo = document.querySelector('video');
    const hasMute = findRealButton(['mute', 'unmute', 'microphone']);
    return Boolean(hasVideo && hasMute);
  }

  function getBestTileImage(tile) {
    let bestUrl = '';
    let maxScore = -1;

    tile.querySelectorAll('img').forEach((im) => {
      const src = im.currentSrc || im.src || '';
      if (!isValidProfileImgUrl(src)) return;
      if (im.naturalWidth > 0 && im.naturalWidth < 20) return;
      const area = (im.naturalWidth || 60) * (im.naturalHeight || 60);
      if (area >= maxScore) {
        maxScore = area;
        bestUrl = src;
      }
    });

    if (!bestUrl) {
      tile.querySelectorAll('svg image').forEach((si) => {
        const href = si.getAttribute('xlink:href') || si.getAttribute('href') || '';
        if (isValidProfileImgUrl(href)) bestUrl = href;
      });
    }

    if (!bestUrl) {
      const bgSelf = extractBgUrl(tile);
      if (isValidProfileImgUrl(bgSelf)) {
        bestUrl = bgSelf;
      } else {
        const bgEls = tile.querySelectorAll('div, span');
        for (const el of bgEls) {
          const bg = extractBgUrl(el);
          if (isValidProfileImgUrl(bg)) {
            bestUrl = bg;
            break;
          }
        }
      }
    }

    return bestUrl;
  }

  function detectTileReaction(tile) {
    const imgs = tile.querySelectorAll('img');
    for (const im of imgs) {
      const src = im.currentSrc || im.src || '';
      if (isEmojiImgUrl(src)) return { type: 'img', value: src, alt: im.alt || '' };
    }
    const textBadges = tile.querySelectorAll('span, div');
    for (const el of textBadges) {
      if (el.children.length > 0) continue;
      const txt = (el.textContent || '').trim();
      if (txt && txt.length <= 4 && /[\p{Extended_Pictographic}]/u.test(txt)) {
        return { type: 'text', value: txt };
      }
    }
    return null;
  }

  function isExcludedScope(el) {
    if (!el || !(el instanceof Element)) return true;
    return Boolean(
      el.closest('#hm-call-overlay') ||
      el.closest('#hm-mini-bar') ||
      el.closest('#hm-action-modal') ||
      el.closest('[role="navigation"]') ||
      el.closest('[role="banner"]') ||
      el.closest('[role="complementary"]') ||
      el.closest('[role="log"]') ||
      el.closest('[role="textbox"]') ||
      el.closest('[contenteditable="true"]')
    );
  }

  function findCallRootScope() {
    // 1. Check for a real full-size call dialog (never small popups like "Are you speaking?")
    const dialogs = document.querySelectorAll('[role="dialog"]');
    for (const dlg of dialogs) {
      if (isExcludedScope(dlg)) continue;
      const rect = dlg.getBoundingClientRect();
      if (rect.width < 220 || rect.height < 220) continue;
      const hasEndBtn = Array.from(dlg.querySelectorAll('button, [role="button"]')).some((b) => {
        const lbl = ((b.getAttribute('aria-label') || '') + ' ' + (b.innerText || '')).toLowerCase();
        return lbl.includes('leave') || lbl.includes('end call') || lbl.includes('hang up');
      });
      if (hasEndBtn || dlg.querySelector('video')) {
        return dlg;
      }
    }

    // 2. Walk up from the real "Leave/End call" button without swallowing chat logs or sidebar
    const endBtn = findRealButton(['leave call', 'end call', 'hang up']) || findRealButton(['mute', 'unmute', 'microphone']);
    if (endBtn) {
      let cur = endBtn.parentElement;
      let best = cur;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        if (cur.querySelector('[role="log"]') || cur.querySelector('[role="navigation"]')) {
          break;
        }
        best = cur;
        cur = cur.parentElement;
      }
      if (best && best.getBoundingClientRect().height >= 120) {
        return best;
      }
    }

    return document.querySelector('[role="main"]') || document.body;
  }

  function extractNameFromTile(tile) {
    const rawLabel = (tile.getAttribute('aria-label') || '').trim();
    if (rawLabel && !isControlLabel(rawLabel)) {
      const n = normalizeName(rawLabel);
      if (n && !isGenericName(n)) return rawLabel;
    }

    const altImg = tile.querySelector('img[alt]');
    if (altImg && altImg.alt && !isGenericName(normalizeName(altImg.alt))) {
      return altImg.alt.trim();
    }

    const ariaChild = tile.querySelector('[aria-label]');
    if (ariaChild) {
      const childLbl = (ariaChild.getAttribute('aria-label') || '').trim();
      if (childLbl && !isControlLabel(childLbl) && !isGenericName(normalizeName(childLbl))) {
        return childLbl;
      }
    }

    const lines = (tile.innerText || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const line of lines) {
      if (line.length <= 60 && !isControlLabel(line) && !isGenericName(normalizeName(line))) {
        return line;
      }
    }
    return rawLabel || '';
  }

  function collectCallParticipants() {
    const participants = [];
    const seenNames = new Set();
    const seenAvatarKeys = new Set();
    const processedTiles = [];
    const groupNameLower = (cachedGroupName || '').toLowerCase();

    function addParticipant(rawName, avatar, muted, speaking, domTile, reaction) {
      const cleanName = normalizeName(rawName) || 'Participant';
      const generic = isGenericName(cleanName);

      if (
        groupNameLower &&
        cleanName.toLowerCase() === groupNameLower &&
        !(domTile && domTile.querySelector('video')) &&
        participants.length > 0
      ) {
        return;
      }

      let bestAvatar = isValidProfileImgUrl(avatar) ? avatar : '';
      if (!bestAvatar && !generic) {
        const cached = avatarCache.get(cleanName.toLowerCase());
        if (cached) bestAvatar = cached;
      }

      const avatarKey = getAvatarKey(bestAvatar);
      const nameKey = generic ? '' : cleanName.toLowerCase();

      if (avatarKey && seenAvatarKeys.has(avatarKey)) {
        const existing = participants.find((p) => getAvatarKey(p.avatar) === avatarKey);
        if (existing) {
          if (isGenericName(existing.name) && !generic) existing.name = cleanName;
          if (muted) existing.muted = true;
          if (!existing.domTile && domTile) existing.domTile = domTile;
          if (reaction) existing.reaction = reaction;
        }
        return;
      }

      if (nameKey && seenNames.has(nameKey)) {
        const existing = participants.find((p) => p.name.toLowerCase() === nameKey);
        if (existing) {
          if (!existing.avatar && bestAvatar) {
            existing.avatar = bestAvatar;
            if (avatarKey) seenAvatarKeys.add(avatarKey);
          }
          if (muted) existing.muted = true;
          if (!existing.domTile && domTile) existing.domTile = domTile;
          if (reaction) existing.reaction = reaction;
        }
        return;
      }

      if (generic && !bestAvatar) return;

      if (nameKey) seenNames.add(nameKey);
      if (avatarKey) seenAvatarKeys.add(avatarKey);

      if (reaction && nameKey) {
        reactionCache.set(nameKey, { reaction, expiresAt: Date.now() + 4000 });
      }
      const cachedReact = nameKey ? reactionCache.get(nameKey) : null;
      const activeReaction =
        reaction || (cachedReact && cachedReact.expiresAt > Date.now() ? cachedReact.reaction : null);

      participants.push({
        name: cleanName,
        avatar: bestAvatar,
        muted: Boolean(muted),
        speaking: Boolean(speaking),
        domTile: domTile || null,
        reaction: activeReaction
      });
    }

    const rootScope = findCallRootScope();

    // Strategy A: Grid/list/aria/video tiles, sorted smallest area first (innermost tiles first)
    const rawNodes = Array.from(
      rootScope.querySelectorAll('[role="gridcell"], [role="listitem"], [aria-label], video')
    );

    const candidateTiles = [];
    rawNodes.forEach((node) => {
      if (isExcludedScope(node)) return;
      if (node.closest('a[href*="/t/"]')) return;

      const nodeAria = (node.getAttribute && node.getAttribute('aria-label')) || '';
      if (node.matches('button, [role="button"]') && isControlLabel(nodeAria || node.innerText || '')) {
        return;
      }

      const tile =
        node.tagName === 'VIDEO'
          ? node.closest('[role="gridcell"], [role="listitem"], div[aria-label]') || node.parentElement
          : node;
      if (!tile || isExcludedScope(tile)) return;

      const rect = tile.getBoundingClientRect();
      if (rect.width < 32 || rect.height < 32) return;

      // Skip containers that clearly hold multiple separate participant cells
      if (tile.querySelectorAll('video').length > 1) return;
      if (tile.querySelectorAll('[role="gridcell"], [role="listitem"]').length > 1) return;

      candidateTiles.push({ tile, area: rect.width * rect.height });
    });

    candidateTiles.sort((a, b) => a.area - b.area);

    candidateTiles.forEach(({ tile }) => {
      if (processedTiles.some((pt) => pt.contains(tile) || tile.contains(pt))) return;

      const rawLabel = (tile.getAttribute('aria-label') || '').trim();
      if (rawLabel && isControlLabel(rawLabel)) return;

      const extracted = extractNameFromTile(tile);
      const cleanName = normalizeName(extracted);
      const imgUrl = getBestTileImage(tile);
      const hasVideo = Boolean(tile.querySelector('video'));
      const mutedIcon = Boolean(tile.querySelector('[aria-label*="muted" i], [data-icon="mic-off"]'));

      if (!imgUrl && !hasVideo && isGenericName(cleanName)) return;

      const isCallTile = Boolean(
        hasVideo ||
        imgUrl ||
        mutedIcon ||
        tile.matches('[role="gridcell"], [role="listitem"]') ||
        tile.closest('[role="grid"]') ||
        (rawLabel && !isGenericName(cleanName))
      );
      if (!isCallTile) return;

      processedTiles.push(tile);

      const lowerRaw = (extracted + ' ' + rawLabel).toLowerCase();
      const isMuted = lowerRaw.includes('muted') || mutedIcon;
      const reaction = detectTileReaction(tile);

      addParticipant(extracted || 'Participant', imgUrl, isMuted, false, tile, reaction);
    });

    // Strategy B: Fallback profile avatar proximity scanner (catches tiles without role/aria-label)
    const avatarNodes = rootScope.querySelectorAll('img, svg image');
    avatarNodes.forEach((av) => {
      if (isExcludedScope(av) || av.closest('a[href*="/t/"]')) return;
      const src =
        av.tagName.toLowerCase() === 'img'
          ? av.currentSrc || av.src || ''
          : av.getAttribute('xlink:href') || av.getAttribute('href') || '';
      if (!isValidProfileImgUrl(src)) return;
      if (av.tagName.toLowerCase() === 'img' && av.naturalWidth > 0 && av.naturalWidth < 20) return;

      const key = getAvatarKey(src);
      if (key && seenAvatarKeys.has(key)) return;

      let cur = av.parentElement;
      let chosenTile = null;
      let chosenName = '';

      for (let depth = 0; depth < 5 && cur && cur !== rootScope && cur !== document.body; depth++) {
        if (isExcludedScope(cur)) break;
        const rect = cur.getBoundingClientRect();
        if (rect.width >= 36 && rect.height >= 36) {
          const nameTry = extractNameFromTile(cur);
          if (nameTry && !isGenericName(normalizeName(nameTry))) {
            chosenTile = cur;
            chosenName = nameTry;
            break;
          }
          if (!chosenTile) chosenTile = cur;
        }
        cur = cur.parentElement;
      }

      if (chosenTile && (chosenName || av.getAttribute('alt'))) {
        const finalName = chosenName || av.getAttribute('alt');
        const isMuted = Boolean(chosenTile.querySelector('[aria-label*="muted" i], [data-icon="mic-off"]'));
        addParticipant(finalName, src, isMuted, false, chosenTile, detectTileReaction(chosenTile));
      }
    });

    if (participants.length > 0) {
      lastKnownParticipants = participants;
      lastParticipantsTime = Date.now();
      return participants;
    }

    // Keep last known participants briefly if a transient popup ("Are you speaking?") temporarily hides tiles
    if (lastKnownParticipants.length > 0 && Date.now() - lastParticipantsTime < 6000) {
      return lastKnownParticipants;
    }

    return participants;
  }

  function updateMiniBar(list, groupName) {
    const miniTitle = document.getElementById('hm-mini-title');
    const miniSub = document.getElementById('hm-mini-sub');
    const membersBox = document.getElementById('hm-mini-members');
    if (miniTitle) miniTitle.textContent = groupName;
    if (miniSub) miniSub.textContent = `${list.length} in call • Tap to see members`;

    if (membersBox) {
      membersBox.innerHTML = '';
      list.forEach((p) => {
        const chip = document.createElement('div');
        chip.className = 'hm-mini-chip';

        const img = document.createElement('span');
        img.className = 'hm-mini-chip-img';
        if (p.avatar) {
          img.style.backgroundImage = `url("${p.avatar.replace(/"/g, '%22')}")`;
        } else {
          img.textContent = (p.name || 'U').charAt(0).toUpperCase();
        }

        const label = document.createElement('span');
        label.textContent = p.name;

        chip.appendChild(img);
        chip.appendChild(label);
        membersBox.appendChild(chip);
      });
    }
  }

  function renderGrid() {
    const groupName = detectGroupName();
    const list = collectCallParticipants();
    updateMiniBar(list, groupName);

    if (!overlayActive) return;
    const grid = document.getElementById('hm-grid');
    if (!grid) return;

    const sig = JSON.stringify({
      groupName,
      list: list.map((p) => ({ n: p.name, a: p.avatar, m: p.muted, r: p.reaction }))
    });
    if (sig === lastRenderSignature) return;
    lastRenderSignature = sig;

    const total = list.length;
    const headerTitle = document.getElementById('hm-header-title');
    const headerSub = document.getElementById('hm-header-sub');
    if (headerTitle) headerTitle.textContent = groupName;
    if (headerSub) headerSub.textContent = total > 0 ? `${total} in call` : 'Connecting...';

    grid.innerHTML = '';

    const renderList =
      total > 0 ? list : [{ name: 'Connecting...', avatar: '', muted: false, speaking: false, reaction: null }];

    renderList.forEach((p) => {
      const tile = document.createElement('div');
      tile.className = 'hm-tile' + (p.speaking ? ' hm-speaking' : '');

      const safeUrl = p.avatar ? p.avatar.replace(/"/g, '%22') : '';
      const initial = (p.name || 'U').charAt(0).toUpperCase();

      if (safeUrl) {
        const bg = document.createElement('div');
        bg.className = 'hm-tile-bg';
        bg.style.backgroundImage = `url("${safeUrl}")`;
        tile.appendChild(bg);
      }

      const scrim = document.createElement('div');
      scrim.className = 'hm-tile-scrim';
      tile.appendChild(scrim);

      if (p.muted) {
        const mutedBadge = document.createElement('div');
        mutedBadge.className = 'hm-muted-badge';
        mutedBadge.textContent = '🔇';
        tile.appendChild(mutedBadge);
      }

      if (p.reaction) {
        const reactEl = document.createElement('div');
        reactEl.className = 'hm-reaction-badge';
        if (p.reaction.type === 'img') {
          const rImg = document.createElement('img');
          rImg.src = p.reaction.value;
          rImg.alt = p.reaction.alt || '';
          reactEl.appendChild(rImg);
        } else {
          reactEl.textContent = p.reaction.value;
        }
        tile.appendChild(reactEl);
      }

      const avatarWrap = document.createElement('div');
      avatarWrap.className = 'hm-avatar-wrap';
      const avatarCircle = document.createElement('div');
      avatarCircle.className = 'hm-avatar-circle';
      if (safeUrl) {
        avatarCircle.style.backgroundImage = `url("${safeUrl}")`;
      } else {
        avatarCircle.textContent = initial;
      }
      avatarWrap.appendChild(avatarCircle);
      tile.appendChild(avatarWrap);

      const nameEl = document.createElement('div');
      nameEl.className = 'hm-tile-name';
      nameEl.textContent = p.name;
      tile.appendChild(nameEl);

      if (total > 0) {
        const dotsBtn = document.createElement('button');
        dotsBtn.className = 'hm-tile-dots';
        dotsBtn.setAttribute('aria-label', `Options for ${p.name}`);
        dotsBtn.innerHTML = `
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
            <circle cx="5" cy="12" r="2.2"></circle>
            <circle cx="12" cy="12" r="2.2"></circle>
            <circle cx="19" cy="12" r="2.2"></circle>
          </svg>
        `;
        dotsBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          openActionSheet(p);
        });
        tile.appendChild(dotsBtn);
      }

      grid.appendChild(tile);
    });
  }

  function toggleOverlay(show) {
    overlayActive = show;
    window.__hmOverlayActive = show;
    const overlay = document.getElementById('hm-call-overlay');
    const btn = document.getElementById('hm-top-dots-btn');
    const miniBar = document.getElementById('hm-mini-bar');
    const inCall = isInCall();

    if (overlay) overlay.style.display = show ? 'flex' : 'none';
    if (btn) btn.classList.toggle('hm-active', show);
    if (miniBar) miniBar.style.display = !show && inCall && hasOpenedOnce ? 'flex' : 'none';

    if (show) {
      harvestAvatars();
      lastRenderSignature = '';
      renderGrid();

      // If no participants were rendered yet in DOM, safely expand collapsed People/Participants drawer once
      if (collectCallParticipants().length === 0 && !triedAutoPeople) {
        const peopleBtn = findRealButton(['people', 'participants', 'show participants']);
        if (peopleBtn && peopleBtn.getAttribute('aria-expanded') === 'false') {
          triedAutoPeople = true;
          peopleBtn.click();
          setTimeout(() => {
            harvestAvatars();
            lastRenderSignature = '';
            renderGrid();
          }, 300);
        }
      }
    }
  }

  window.__hmToggleOverlay = toggleOverlay;

  window.addEventListener('popstate', () => {
    if (overlayActive && isInCall()) {
      toggleOverlay(false);
    }
  });

  function tick() {
    injectStylesAndFilters();
    createOverlayElements();
    harvestAvatars();

    const inCall = isInCall();
    const btn = document.getElementById('hm-top-dots-btn');
    const miniBar = document.getElementById('hm-mini-bar');

    if (btn) {
      btn.style.display = inCall ? 'flex' : 'none';
    }

    if (inCall) {
      if (miniBar) {
        miniBar.style.display = !overlayActive && hasOpenedOnce ? 'flex' : 'none';
      }
      renderGrid();
    } else {
      hasOpenedOnce = false;
      triedAutoPeople = false;
      cachedGroupName = '';
      lastKnownParticipants = [];
      if (overlayActive) toggleOverlay(false);
      if (miniBar) miniBar.style.display = 'none';
    }
  }

  setInterval(tick, 900);
  const observer = new MutationObserver(() => {
    harvestAvatars();
    if (isInCall()) renderGrid();
  });
  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }
})();

(function () {
  if (window.__HASAN_CALL_OVERLAY_INIT__) return;
  window.__HASAN_CALL_OVERLAY_INIT__ = true;

  // Mobile responsive viewport enforcement so Desktop-UA Messenger fits Android screen cleanly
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

  // Persistent avatar cache: normalizedName -> best valid image URL
  const avatarCache = new Map();
  let overlayActive = false;
  let lastRenderSignature = '';
  let activeMenuParticipant = null;
  let toastTimer = null;

  function isValidProfileImgUrl(url) {
    if (!url || typeof url !== 'string') return false;
    if (!url.startsWith('http://') && !url.startsWith('https://') && !url.startsWith('data:image/')) {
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
      url.startsWith('data:image/')
    );
  }

  // Extract a canonical image identity so the exact same profile picture never appears in two boxes
  function getAvatarKey(url) {
    if (!url) return '';
    if (url.startsWith('data:image/')) return url.slice(0, 120);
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

  function normalizeName(raw) {
    if (!raw) return '';
    let s = raw
      .replace(/\s+/g, ' ')
      .split(',')[0]
      .split('\n')[0]
      .replace(/^(video of|audio of|call with)\s+/i, '')
      .replace(/\b(is speaking|is talking|is muted|muted|unmuted|video is off|camera off|pin|unpin|more options|more actions)\b/gi, '')
      .replace(/'s\s*(video|camera|audio|screen)$/i, '')
      .trim();
    return s;
  }

  function isGenericName(name) {
    if (!name) return true;
    const lower = name.toLowerCase().trim();
    return (
      lower === 'participant' ||
      lower === 'video' ||
      lower === 'call' ||
      lower === 'group' ||
      lower === 'group call' ||
      lower === 'group photo' ||
      lower === 'group icon' ||
      lower === 'messenger' ||
      lower === 'connecting...' ||
      lower === 'calling...' ||
      lower === 'everyone' ||
      lower.includes('participants') ||
      lower.includes('people in call') ||
      lower.length < 2
    );
  }

  function extractBgUrl(el) {
    if (!el) return '';
    const bg = getComputedStyle(el).backgroundImage;
    if (!bg || bg === 'none') return '';
    const match = bg.match(/url\(["']?(.*?)["']?\)/);
    return match ? match[1] : '';
  }

  // Detect group/thread names & group profile photos so they NEVER appear in participant call boxes
  function getExcludedGroupContext() {
    const excludedNames = new Set();
    const excludedAvatarKeys = new Set();

    const docTitle = (document.title || '')
      .replace(/^\(\d+\)\s*/, '')
      .replace(/\s*\|\s*(Messenger|Facebook).*$/i, '')
      .trim();
    const cleanDocTitle = normalizeName(docTitle);
    if (cleanDocTitle && !isGenericName(cleanDocTitle)) {
      excludedNames.add(cleanDocTitle.toLowerCase());
    }

    const headingEls = document.querySelectorAll(
      '[role="main"] h1, [role="main"] h2, [role="dialog"] h1, [role="dialog"] h2, header h1, header h2, [role="banner"] h1, [role="banner"] h2'
    );
    headingEls.forEach((h) => {
      if (h.closest('#hm-call-overlay')) return;
      const t = normalizeName(h.innerText || '');
      if (t && !isGenericName(t) && t.length < 90) {
        excludedNames.add(t.toLowerCase());
      }
    });

    const headerContainers = document.querySelectorAll(
      'header, [role="banner"], [aria-label*="conversation" i], [aria-label*="thread" i], [aria-label*="group" i], [data-testid*="thread" i]'
    );
    headerContainers.forEach((hc) => {
      if (hc.closest('#hm-call-overlay')) return;
      hc.querySelectorAll('img').forEach((im) => {
        const src = im.currentSrc || im.src || '';
        if (isValidProfileImgUrl(src)) {
          excludedAvatarKeys.add(getAvatarKey(src));
        }
        const alt = normalizeName(im.alt || '');
        if (alt && !isGenericName(alt) && hc.matches('header, [role="banner"], [aria-label*="conversation" i], [aria-label*="thread" i]')) {
          excludedNames.add(alt.toLowerCase());
        }
      });
      hc.querySelectorAll('svg image').forEach((si) => {
        const href = si.getAttribute('xlink:href') || si.getAttribute('href') || '';
        if (isValidProfileImgUrl(href)) {
          excludedAvatarKeys.add(getAvatarKey(href));
        }
      });
    });

    document.querySelectorAll('img').forEach((im) => {
      if (im.closest('#hm-call-overlay')) return;
      const src = im.currentSrc || im.src || '';
      if (!isValidProfileImgUrl(src)) return;
      const alt = normalizeName(im.alt || '');
      const lowerAlt = (im.alt || '').toLowerCase();
      if (
        lowerAlt.includes('group photo') ||
        lowerAlt.includes('group icon') ||
        lowerAlt.includes('group picture') ||
        (alt && excludedNames.has(alt.toLowerCase()))
      ) {
        excludedAvatarKeys.add(getAvatarKey(src));
      }
    });

    return { excludedNames, excludedAvatarKeys };
  }

  // Continuously harvest real profile pictures from Messenger DOM before & during calls
  function harvestAvatars() {
    const { excludedNames, excludedAvatarKeys } = getExcludedGroupContext();

    const imgs = document.querySelectorAll('img');
    imgs.forEach((img) => {
      if (img.closest('#hm-call-overlay')) return;
      if (img.closest('header, [role="banner"], [aria-label*="conversation" i], [aria-label*="thread" i]')) return;

      const src = img.currentSrc || img.src || '';
      if (!isValidProfileImgUrl(src)) return;
      if (excludedAvatarKeys.has(getAvatarKey(src))) return;
      if (img.naturalWidth > 0 && img.naturalWidth < 28) return;

      const label =
        (img.alt || '').trim() ||
        (img.getAttribute('aria-label') || '').trim() ||
        (img.closest('[aria-label]')?.getAttribute('aria-label') || '').trim();

      const cleanName = normalizeName(label);
      if (
        cleanName &&
        !isGenericName(cleanName) &&
        !excludedNames.has(cleanName.toLowerCase()) &&
        cleanName.length < 80
      ) {
        const prev = avatarCache.get(cleanName);
        if (!prev || img.naturalWidth >= 100) {
          avatarCache.set(cleanName, src);
        }
      }
    });

    const svgImgs = document.querySelectorAll('svg image');
    svgImgs.forEach((svgImg) => {
      if (svgImg.closest('#hm-call-overlay')) return;
      if (svgImg.closest('header, [role="banner"], [aria-label*="conversation" i], [aria-label*="thread" i]')) return;

      const href = svgImg.getAttribute('xlink:href') || svgImg.getAttribute('href') || '';
      if (!isValidProfileImgUrl(href)) return;
      if (excludedAvatarKeys.has(getAvatarKey(href))) return;

      const aria = (svgImg.closest('[aria-label]')?.getAttribute('aria-label') || '').trim();
      const cleanName = normalizeName(aria);
      if (
        cleanName &&
        !isGenericName(cleanName) &&
        !excludedNames.has(cleanName.toLowerCase()) &&
        !avatarCache.has(cleanName)
      ) {
        avatarCache.set(cleanName, href);
      }
    });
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
        background: rgba(90, 92, 98, 0.55);
        border: none;
        color: #ffffff;
        display: none;
        align-items: center;
        justify-content: center;
        z-index: 2147483647;
        cursor: pointer;
        backdrop-filter: blur(8px);
        -webkit-tap-highlight-color: transparent;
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
        background: rgba(130, 134, 142, 0.72);
      }

      #hm-call-overlay {
        position: fixed;
        inset: 0;
        background: #000000;
        z-index: 2147483640;
        display: none;
        flex-direction: column;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }

      #hm-top-header {
        position: fixed;
        top: 0;
        left: 0;
        right: 64px;
        padding: 14px 14px 22px 14px;
        background: linear-gradient(to bottom, rgba(0,0,0,0.75) 0%, rgba(0,0,0,0.35) 60%, rgba(0,0,0,0) 100%);
        z-index: 2147483644;
        pointer-events: none;
      }
      #hm-header-title {
        color: #ffffff;
        font-size: 16px;
        font-weight: 700;
        line-height: 1.25;
        text-shadow: 0 1px 4px rgba(0,0,0,0.85);
      }
      #hm-header-sub {
        color: rgba(255, 255, 255, 0.88);
        font-size: 13px;
        font-weight: 400;
        margin-top: 2px;
        text-shadow: 0 1px 4px rgba(0,0,0,0.85);
      }

      #hm-grid {
        flex: 1;
        width: 100%;
        box-sizing: border-box;
        padding: 8px 6px 140px 6px;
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
        width: calc(100% + 8px);
        height: calc(100% + 8px);
        background-size: cover;
        background-position: center center;
        background-repeat: no-repeat;
        filter: blur(1.5px) brightness(0.76) saturate(1.06);
        transform: scale(1.03);
      }

      .hm-tile-scrim {
        position: absolute;
        inset: 0;
        background: linear-gradient(
          to bottom,
          rgba(0,0,0,0.08) 0%,
          rgba(0,0,0,0.12) 55%,
          rgba(0,0,0,0.62) 100%
        );
      }

      .hm-avatar-wrap {
        position: absolute;
        top: 50%;
        left: 50%;
        transform: translate(-50%, -50%);
        width: 34%;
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
        background-position: center center;
        background-repeat: no-repeat;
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
        right: 40px;
        bottom: 9px;
        color: #ffffff;
        font-size: 12.5px;
        font-weight: 600;
        line-height: 1.25;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        text-shadow: 0 1px 4px rgba(0, 0, 0, 0.95);
        z-index: 3;
        pointer-events: none;
      }

      .hm-tile-dots {
        position: absolute;
        right: 8px;
        bottom: 8px;
        width: 28px;
        height: 22px;
        border-radius: 12px;
        border: none;
        background: rgba(0, 0, 0, 0.36);
        color: #ffffff;
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 4;
        cursor: pointer;
        padding: 0;
        -webkit-tap-highlight-color: transparent;
      }
      .hm-tile-dots:active {
        background: rgba(255, 255, 255, 0.25);
        transform: scale(0.95);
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

      #hm-controls {
        position: fixed;
        bottom: 14px;
        left: 50%;
        transform: translateX(-50%);
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 12px;
        z-index: 2147483645;
      }

      .hm-ctrl-row {
        display: flex;
        align-items: center;
        gap: 28px;
      }

      .hm-ctrl-btn {
        width: 50px;
        height: 50px;
        border-radius: 50%;
        border: none;
        background: #ffffff;
        color: #111111;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.55);
        -webkit-tap-highlight-color: transparent;
      }
      .hm-ctrl-btn.hm-end {
        width: 54px;
        height: 54px;
        background: #ea2626;
        color: #ffffff;
      }

      #hm-action-backdrop {
        position: fixed;
        inset: 0;
        background: rgba(0, 0, 0, 0.65);
        z-index: 2147483646;
        display: none;
        align-items: flex-end;
        justify-content: center;
        padding: 12px;
        box-sizing: border-box;
      }
      #hm-action-sheet {
        width: 100%;
        max-width: 420px;
        background: #1c1e24;
        border-radius: 18px;
        padding: 16px;
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.75);
        color: #ffffff;
        box-sizing: border-box;
      }
      .hm-sheet-header {
        display: flex;
        align-items: center;
        gap: 12px;
        padding-bottom: 14px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.1);
        margin-bottom: 12px;
      }
      .hm-sheet-avatar {
        width: 42px;
        height: 42px;
        border-radius: 50%;
        background-color: #2b2f3a;
        background-size: cover;
        background-position: center;
        display: flex;
        align-items: center;
        justify-content: center;
        font-weight: 700;
        font-size: 16px;
        color: #ffffff;
        flex-shrink: 0;
      }
      .hm-sheet-name {
        font-size: 15px;
        font-weight: 700;
        color: #ffffff;
      }
      .hm-sheet-sub {
        font-size: 12px;
        color: rgba(255, 255, 255, 0.62);
        margin-top: 2px;
      }
      .hm-sheet-btn {
        width: 100%;
        padding: 13px 14px;
        border-radius: 12px;
        border: none;
        font-size: 14px;
        font-weight: 600;
        cursor: pointer;
        margin-top: 8px;
        text-align: center;
        -webkit-tap-highlight-color: transparent;
      }
      .hm-sheet-btn.hm-remove {
        background: #ea2626;
        color: #ffffff;
      }
      .hm-sheet-btn.hm-cancel {
        background: #2c2f38;
        color: #ffffff;
      }

      #hm-toast {
        position: fixed;
        top: 64px;
        left: 50%;
        transform: translateX(-50%);
        background: rgba(30, 32, 38, 0.94);
        color: #ffffff;
        padding: 9px 16px;
        border-radius: 20px;
        font-size: 13px;
        font-weight: 500;
        z-index: 2147483647;
        display: none;
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.6);
        max-width: 85vw;
        text-align: center;
      }
    `;
    document.head.appendChild(style);
  }

  function showToast(msg) {
    const toast = document.getElementById('hm-toast');
    if (!toast) return;
    toast.textContent = msg;
    toast.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.style.display = 'none';
    }, 2800);
  }

  function createOverlayElements() {
    if (document.getElementById('hm-top-dots-btn')) return;

    const btn = document.createElement('button');
    btn.id = 'hm-top-dots-btn';
    btn.setAttribute('aria-label', 'Toggle Call Grid');
    btn.innerHTML = `
      <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
        <circle cx="5" cy="12" r="2.1"></circle>
        <circle cx="12" cy="12" r="2.1"></circle>
        <circle cx="19" cy="12" r="2.1"></circle>
      </svg>
    `;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleOverlay(!overlayActive);
    });
    document.body.appendChild(btn);

    const overlay = document.createElement('div');
    overlay.id = 'hm-call-overlay';
    overlay.innerHTML = `
      <div id="hm-top-header">
        <div id="hm-header-title">Group call</div>
        <div id="hm-header-sub"></div>
      </div>
      <div id="hm-grid"></div>
      <div id="hm-controls">
        <div class="hm-ctrl-row">
          <button class="hm-ctrl-btn" id="hm-btn-cam" title="Camera">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M16 16v1a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2m5.66 0H14a2 2 0 0 1 2 2v3.34l1 1L23 7v10"></path>
              <line x1="1" y1="1" x2="23" y2="23"></line>
            </svg>
          </button>
          <button class="hm-ctrl-btn" id="hm-btn-mic" title="Microphone">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <line x1="1" y1="1" x2="23" y2="23"></line>
              <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"></path>
              <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23"></path>
              <line x1="12" y1="19" x2="12" y2="23"></line>
              <line x1="8" y1="23" x2="16" y2="23"></line>
            </svg>
          </button>
        </div>
        <button class="hm-ctrl-btn hm-end" id="hm-btn-end" title="End Call">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
            <path d="M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .39-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85-.18.18-.43.28-.7.28-.28 0-.53-.11-.71-.29L.29 13.08a.996.996 0 0 1 0-1.41C2.98 8.99 7.26 7 12 7s9.02 1.99 11.71 4.67c.39.39.39 1.02 0 1.41l-2.48 2.48c-.18.18-.43.29-.71.29-.27 0-.52-.11-.7-.28-.79-.74-1.69-1.36-2.67-1.85-.33-.16-.56-.5-.56-.9v-3.1C15.15 9.25 13.6 9 12 9z"/>
          </svg>
        </button>
      </div>
      <div id="hm-action-backdrop">
        <div id="hm-action-sheet">
          <div class="hm-sheet-header">
            <div class="hm-sheet-avatar" id="hm-sheet-avatar"></div>
            <div>
              <div class="hm-sheet-name" id="hm-sheet-name">Participant</div>
              <div class="hm-sheet-sub">Call participant options</div>
            </div>
          </div>
          <button class="hm-sheet-btn hm-remove" id="hm-sheet-remove-btn">Remove from call</button>
          <button class="hm-sheet-btn hm-cancel" id="hm-sheet-cancel-btn">Cancel</button>
        </div>
      </div>
      <div id="hm-toast"></div>
    `;
    document.body.appendChild(overlay);

    document.getElementById('hm-btn-cam').addEventListener('click', () => clickRealButton(['camera', 'video']));
    document.getElementById('hm-btn-mic').addEventListener('click', () => clickRealButton(['mute', 'unmute', 'microphone', 'audio']));
    document.getElementById('hm-btn-end').addEventListener('click', () => {
      clickRealButton(['leave', 'end call', 'hang up', 'decline']);
      toggleOverlay(false);
    });

    document.getElementById('hm-action-backdrop').addEventListener('click', (e) => {
      if (e.target.id === 'hm-action-backdrop') closeActionSheet();
    });
    document.getElementById('hm-sheet-cancel-btn').addEventListener('click', closeActionSheet);
    document.getElementById('hm-sheet-remove-btn').addEventListener('click', () => {
      const target = activeMenuParticipant;
      closeActionSheet();
      if (target) removeParticipantFromCall(target);
    });
  }

  function openActionSheet(participant) {
    activeMenuParticipant = participant;
    const backdrop = document.getElementById('hm-action-backdrop');
    const avatarEl = document.getElementById('hm-sheet-avatar');
    const nameEl = document.getElementById('hm-sheet-name');
    const removeBtn = document.getElementById('hm-sheet-remove-btn');
    if (!backdrop || !avatarEl || !nameEl || !removeBtn) return;

    nameEl.textContent = participant.name || 'Participant';
    removeBtn.textContent = `Remove ${participant.name || 'participant'} from call`;

    if (participant.avatar) {
      avatarEl.style.backgroundImage = `url("${participant.avatar.replace(/"/g, '%22')}")`;
      avatarEl.textContent = '';
    } else {
      avatarEl.style.backgroundImage = 'none';
      avatarEl.textContent = (participant.name || 'U').charAt(0).toUpperCase();
    }

    backdrop.style.display = 'flex';
  }

  function closeActionSheet() {
    activeMenuParticipant = null;
    const backdrop = document.getElementById('hm-action-backdrop');
    if (backdrop) backdrop.style.display = 'none';
  }

  function findRealButton(keywords) {
    const btns = document.querySelectorAll('button, [role="button"]');
    for (const b of btns) {
      if (b.closest('#hm-call-overlay') || b.id === 'hm-top-dots-btn') continue;
      const lbl = (
        (b.getAttribute('aria-label') || '') + ' ' +
        (b.getAttribute('title') || '') + ' ' +
        (b.innerText || '')
      ).toLowerCase();
      if (keywords.some((k) => lbl.includes(k))) {
        return b;
      }
    }
    return null;
  }

  function clickRealButton(keywords) {
    const btn = findRealButton(keywords);
    if (btn) btn.click();
  }

  function isInCall() {
    const href = location.href.toLowerCase();
    if (href.includes('/groupcall') || href.includes('/call')) return true;
    if (findRealButton(['leave call', 'end call', 'hang up'])) return true;
    const hasVideo = document.querySelector('video');
    const hasMute = findRealButton(['mute', 'unmute', 'microphone']);
    return Boolean(hasVideo && hasMute);
  }

  function getBestTileImage(tile, excludedAvatarKeys) {
    let bestUrl = '';
    let maxScore = -1;

    tile.querySelectorAll('img').forEach((im) => {
      const src = im.currentSrc || im.src || '';
      if (!isValidProfileImgUrl(src)) return;
      if (excludedAvatarKeys && excludedAvatarKeys.has(getAvatarKey(src))) return;
      if (im.naturalWidth > 0 && im.naturalWidth < 28) return;
      const area = (im.naturalWidth || 60) * (im.naturalHeight || 60);
      if (area >= maxScore) {
        maxScore = area;
        bestUrl = src;
      }
    });

    if (!bestUrl) {
      tile.querySelectorAll('svg image').forEach((si) => {
        const href = si.getAttribute('xlink:href') || si.getAttribute('href') || '';
        if (!isValidProfileImgUrl(href)) return;
        if (excludedAvatarKeys && excludedAvatarKeys.has(getAvatarKey(href))) return;
        bestUrl = href;
      });
    }

    if (!bestUrl) {
      const bg = extractBgUrl(tile);
      if (isValidProfileImgUrl(bg) && !(excludedAvatarKeys && excludedAvatarKeys.has(getAvatarKey(bg)))) {
        bestUrl = bg;
      }
    }

    return bestUrl;
  }

  function collectCallParticipants() {
    const participants = [];
    const seenNames = new Set();
    const seenAvatarKeys = new Set();
    const processedTiles = [];
    const { excludedNames, excludedAvatarKeys } = getExcludedGroupContext();

    function addParticipant(rawName, avatar, muted, speaking, tileEl) {
      const cleanName = normalizeName(rawName) || 'Participant';
      const generic = isGenericName(cleanName);

      if (!generic && excludedNames.has(cleanName.toLowerCase())) {
        return;
      }

      let bestAvatar = isValidProfileImgUrl(avatar) ? avatar : '';
      if (bestAvatar && excludedAvatarKeys.has(getAvatarKey(bestAvatar))) {
        bestAvatar = '';
      }

      if (!bestAvatar && !generic && avatarCache.has(cleanName)) {
        const cached = avatarCache.get(cleanName);
        if (!excludedAvatarKeys.has(getAvatarKey(cached))) {
          bestAvatar = cached;
        }
      }

      const avatarKey = getAvatarKey(bestAvatar);
      if (avatarKey && excludedAvatarKeys.has(avatarKey)) return;

      const nameKey = generic ? '' : cleanName.toLowerCase();

      if (avatarKey && seenAvatarKeys.has(avatarKey)) {
        const existing = participants.find((p) => getAvatarKey(p.avatar) === avatarKey);
        if (existing) {
          if (isGenericName(existing.name) && !generic) existing.name = cleanName;
          if (muted) existing.muted = true;
          if (!existing.tileEl && tileEl) existing.tileEl = tileEl;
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
          if (!existing.tileEl && tileEl) existing.tileEl = tileEl;
        }
        return;
      }

      if (generic && !bestAvatar) return;

      if (nameKey) seenNames.add(nameKey);
      if (avatarKey) seenAvatarKeys.add(avatarKey);

      participants.push({
        name: cleanName,
        avatar: bestAvatar,
        muted: Boolean(muted),
        speaking: Boolean(speaking),
        tileEl: tileEl || null
      });
    }

    const callDialog = document.querySelector('[role="dialog"]');
    const rootScope =
      callDialog && callDialog.querySelector('video, [aria-label*="call" i], [aria-label*="mute" i]')
        ? callDialog
        : document.querySelector('[role="main"]') || document.body;

    const candidates = rootScope.querySelectorAll(
      '[role="gridcell"], [role="listitem"], [aria-label], video'
    );

    candidates.forEach((node) => {
      if (
        node.closest('#hm-call-overlay') ||
        node.closest('[role="navigation"]') ||
        node.closest('[role="complementary"]') ||
        node.closest('header, [role="banner"]') ||
        node.closest('[aria-label*="conversation" i], [aria-label*="thread" i], [aria-label*="chat list" i]')
      ) {
        return;
      }
      if (node.closest('button, [role="button"]') && !node.matches('[role="gridcell"], [role="listitem"]')) return;

      const tile =
        node.tagName === 'VIDEO'
          ? node.closest('[role="gridcell"], [role="listitem"], div[aria-label], div')
          : node;
      if (!tile) return;

      const rect = tile.getBoundingClientRect();
      if (rect.width < 45 || rect.height < 45) return;

      if (tile.querySelectorAll('video').length > 1) return;
      const distinctImgsInTile = new Set();
      tile.querySelectorAll('img').forEach((im) => {
        const src = im.currentSrc || im.src || '';
        if (isValidProfileImgUrl(src) && (im.naturalWidth === 0 || im.naturalWidth >= 28)) {
          distinctImgsInTile.add(getAvatarKey(src));
        }
      });
      tile.querySelectorAll('svg image').forEach((si) => {
        const href = si.getAttribute('xlink:href') || si.getAttribute('href') || '';
        if (isValidProfileImgUrl(href)) {
          distinctImgsInTile.add(getAvatarKey(href));
        }
      });
      if (distinctImgsInTile.size > 1) return;

      if (processedTiles.some((pt) => pt.contains(tile) || tile.contains(pt))) {
        return;
      }

      const rawLabel = (tile.getAttribute('aria-label') || '').trim();
      const lines = (tile.innerText || '')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && l.length < 60);
      const textName = lines.find((l) => !isGenericName(normalizeName(l))) || lines[0] || '';
      let name = rawLabel || textName;

      if (!name || name.length > 60 || isGenericName(normalizeName(name))) {
        const altImg = tile.querySelector('img[alt]');
        if (altImg && altImg.alt) name = altImg.alt.trim();
      }
      if (!name || isGenericName(normalizeName(name))) {
        const spanEl = tile.querySelector('[dir="auto"], span');
        if (spanEl && spanEl.innerText) name = spanEl.innerText.trim();
      }

      const lower = (name || '').toLowerCase();
      if (
        (lower.includes('mute') && lower.includes('microphone')) ||
        lower.includes('camera') ||
        lower.includes('leave') ||
        lower.includes('end call') ||
        lower.includes('share screen') ||
        lower.includes('settings') ||
        lower.includes('add people') ||
        lower.includes('chat') ||
        lower.includes('conversation') ||
        lower.includes('group photo') ||
        lower.includes('group call')
      ) {
        return;
      }

      if (excludedNames.has(normalizeName(name).toLowerCase())) {
        return;
      }

      const imgUrl = getBestTileImage(tile, excludedAvatarKeys);
      const hasMedia = Boolean(imgUrl || tile.querySelector('video'));
      if (!hasMedia) return;

      processedTiles.push(tile);

      const isMuted =
        lower.includes('muted') ||
        Boolean(tile.querySelector('[aria-label*="muted" i], [data-icon="mic-off"]'));

      addParticipant(name || 'Participant', imgUrl, isMuted, false, tile);
    });

    if (participants.length === 0) {
      rootScope.querySelectorAll('img').forEach((im) => {
        if (
          im.closest('#hm-call-overlay') ||
          im.closest('[role="navigation"]') ||
          im.closest('[role="complementary"]') ||
          im.closest('header, [role="banner"]') ||
          im.closest('[aria-label*="conversation" i], [aria-label*="thread" i]')
        ) {
          return;
        }
        const src = im.currentSrc || im.src || '';
        if (!isValidProfileImgUrl(src)) return;
        if (excludedAvatarKeys.has(getAvatarKey(src))) return;
        if (im.naturalWidth > 0 && im.naturalWidth < 40) return;

        const alt = (im.alt || '').trim() || (im.closest('[aria-label]')?.getAttribute('aria-label') || '').trim();
        if (!alt || isGenericName(normalizeName(alt))) return;
        if (excludedNames.has(normalizeName(alt).toLowerCase())) return;

        addParticipant(alt, src, false, false, im.closest('div'));
      });
    }

    return participants;
  }

  // Trigger Messenger's real DOM "Remove from call" action for a specific participant
  async function removeParticipantFromCall(participant) {
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const targetNameLower = (participant.name || '').toLowerCase();
    const targetAvatarKey = getAvatarKey(participant.avatar);

    function clickBestConfirmDialog() {
      const dialogs = document.querySelectorAll('[role="dialog"]');
      for (const dlg of dialogs) {
        if (dlg.closest('#hm-call-overlay')) continue;
        const btns = dlg.querySelectorAll('button, [role="button"]');
        for (const b of btns) {
          const txt = ((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')).toLowerCase().trim();
          if (
            (txt.includes('remove') || txt.includes('confirm') || txt === 'ok' || txt.includes('সরান') || txt.includes('রিমুভ')) &&
            !txt.includes('cancel') &&
            !txt.includes('বাতিল')
          ) {
            b.click();
            return true;
          }
        }
      }
      return false;
    }

    async function tryClickMenuRemove() {
      const menus = document.querySelectorAll('[role="menu"], [role="listbox"], [role="dialog"]');
      for (const menu of menus) {
        if (menu.closest('#hm-call-overlay')) continue;
        const items = menu.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"], button, [role="button"]');
        for (const item of items) {
          const txt = (
            (item.innerText || '') + ' ' +
            (item.getAttribute('aria-label') || '')
          ).toLowerCase().trim();
          if (
            txt.includes('remove') ||
            txt.includes('kick') ||
            txt.includes('drop') ||
            txt.includes('সরান') ||
            txt.includes('রিমুভ')
          ) {
            item.click();
            await wait(220);
            clickBestConfirmDialog();
            await wait(250);
            clickBestConfirmDialog();
            return true;
          }
        }
      }
      return false;
    }

    function findMoreBtnInside(container) {
      if (!container) return null;
      const btns = container.querySelectorAll('button, [role="button"]');
      for (const b of btns) {
        const lbl = (
          (b.getAttribute('aria-label') || '') + ' ' +
          (b.getAttribute('title') || '') + ' ' +
          (b.innerText || '')
        ).toLowerCase();
        if (
          lbl.includes('remove') ||
          lbl.includes('সরান') ||
          lbl.includes('রিমুভ')
        ) {
          return { btn: b, directRemove: true };
        }
        if (
          b.getAttribute('aria-haspopup') === 'menu' ||
          lbl.includes('more') ||
          lbl.includes('option') ||
          lbl.includes('action') ||
          lbl.includes('menu') ||
          lbl.includes('আরও') ||
          b.querySelectorAll('svg circle').length >= 3
        ) {
          return { btn: b, directRemove: false };
        }
      }
      return null;
    }

    function locateDomNode() {
      if (participant.tileEl && participant.tileEl.isConnected) {
        return participant.tileEl;
      }
      const nodes = document.querySelectorAll('[role="gridcell"], [role="listitem"], [aria-label]');
      for (const n of nodes) {
        if (n.closest('#hm-call-overlay') || n.closest('[role="navigation"]')) continue;
        const nLabel = normalizeName(n.getAttribute('aria-label') || n.innerText || '').toLowerCase();
        if (targetNameLower && targetNameLower !== 'participant' && nLabel === targetNameLower) {
          return n;
        }
        if (targetAvatarKey) {
          const im = n.querySelector('img');
          if (im && getAvatarKey(im.currentSrc || im.src || '') === targetAvatarKey) {
            return n;
          }
        }
      }
      return null;
    }

    showToast(`Removing ${participant.name}...`);

    const domTile = locateDomNode();
    if (domTile) {
      domTile.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }));
      domTile.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
      domTile.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      await wait(100);

      const found = findMoreBtnInside(domTile) || findMoreBtnInside(domTile.parentElement);
      if (found) {
        found.btn.click();
        if (found.directRemove) {
          await wait(220);
          clickBestConfirmDialog();
          showToast(`Removed ${participant.name}`);
          setTimeout(() => { lastRenderSignature = ''; renderGrid(); }, 600);
          return;
        }
        await wait(200);
        if (await tryClickMenuRemove()) {
          showToast(`Removed ${participant.name}`);
          setTimeout(() => { lastRenderSignature = ''; renderGrid(); }, 600);
          return;
        }
      }
    }

    const peopleBtn = findRealButton(['people', 'participant', 'roster', 'show everyone', 'members', 'ব্যক্তি', 'অংশগ্রহণকারী']);
    if (peopleBtn) {
      peopleBtn.click();
      await wait(350);

      const rows = document.querySelectorAll('[role="listitem"], [role="row"], [role="gridcell"]');
      for (const row of rows) {
        if (row.closest('#hm-call-overlay')) continue;
        const rowText = (row.innerText || row.getAttribute('aria-label') || '').toLowerCase();
        const matchByName = targetNameLower && targetNameLower !== 'participant' && rowText.includes(targetNameLower);
        let matchByImg = false;
        if (!matchByName && targetAvatarKey) {
          row.querySelectorAll('img').forEach((im) => {
            if (getAvatarKey(im.currentSrc || im.src || '') === targetAvatarKey) matchByImg = true;
          });
        }
        if (matchByName || matchByImg) {
          row.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
          await wait(80);
          const found = findMoreBtnInside(row);
          if (found) {
            found.btn.click();
            if (found.directRemove) {
              await wait(220);
              clickBestConfirmDialog();
              showToast(`Removed ${participant.name}`);
              setTimeout(() => { lastRenderSignature = ''; renderGrid(); }, 600);
              return;
            }
            await wait(200);
            if (await tryClickMenuRemove()) {
              showToast(`Removed ${participant.name}`);
              setTimeout(() => { lastRenderSignature = ''; renderGrid(); }, 600);
              return;
            }
          }
        }
      }
    }

    showToast(`Could not remove ${participant.name} (host permission required or unavailable)`);
  }

  function renderGrid() {
    if (!overlayActive) return;
    const grid = document.getElementById('hm-grid');
    if (!grid) return;

    const list = collectCallParticipants();
    const sig = JSON.stringify(
      list.map((p) => ({
        name: p.name,
        avatar: p.avatar,
        muted: p.muted,
        speaking: p.speaking
      }))
    );
    if (sig === lastRenderSignature) return;
    lastRenderSignature = sig;

    const total = list.length;
    const headerTitle = document.getElementById('hm-header-title');
    const headerSub = document.getElementById('hm-header-sub');
    if (headerTitle) {
      headerTitle.textContent = total > 0 ? `${total} participants · Group call` : 'Connecting · Group call';
    }
    if (headerSub) {
      headerSub.textContent = total > 0 ? `${total} people` : '';
    }

    grid.innerHTML = '';

    const displayList = total > 0 ? list : [{ name: 'Connecting...', avatar: '', muted: false, speaking: false, tileEl: null, placeholder: true }];

    displayList.forEach((p) => {
      const tile = document.createElement('div');
      tile.className = 'hm-tile' + (p.speaking ? ' hm-speaking' : '');
      tile.setAttribute('title', p.name);

      const safeUrl = p.avatar ? p.avatar.replace(/"/g, '%22') : '';
      const initial = (p.name || 'U').charAt(0).toUpperCase();

      if (safeUrl) {
        const bgEl = document.createElement('div');
        bgEl.className = 'hm-tile-bg';
        bgEl.style.backgroundImage = `url("${safeUrl}")`;
        tile.appendChild(bgEl);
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

      if (!p.placeholder) {
        const dotsBtn = document.createElement('button');
        dotsBtn.type = 'button';
        dotsBtn.className = 'hm-tile-dots';
        dotsBtn.setAttribute('aria-label', 'Options for participant');
        dotsBtn.innerHTML = `
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
            <circle cx="5" cy="12" r="2.2"></circle>
            <circle cx="12" cy="12" r="2.2"></circle>
            <circle cx="19" cy="12" r="2.2"></circle>
          </svg>
        `;
        dotsBtn.addEventListener('click', (e) => {
          e.preventDefault();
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
    if (overlay) overlay.style.display = show ? 'flex' : 'none';
    if (btn) btn.classList.toggle('hm-active', show);
    if (!show) closeActionSheet();
    if (show) {
      lastRenderSignature = '';
      renderGrid();
    }
  }

  window.__hmToggleOverlay = toggleOverlay;

  function tick() {
    injectStylesAndFilters();
    createOverlayElements();
    harvestAvatars();

    const inCall = isInCall();
    const btn = document.getElementById('hm-top-dots-btn');
    if (btn) {
      btn.style.display = inCall ? 'flex' : 'none';
    }
    if (!inCall && overlayActive) {
      toggleOverlay(false);
    }
    if (overlayActive) {
      renderGrid();
    }
  }

  setInterval(tick, 900);
  const observer = new MutationObserver(() => {
    harvestAvatars();
    if (overlayActive) renderGrid();
  });
  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }
})();

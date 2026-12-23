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
      .replace(/\b(is speaking|is talking|is muted|muted|unmuted|video is off|camera off|pin|unpin|more options)\b/gi, '')
      .replace(/'s\s*(video|camera|audio|screen)$/i, '')
      .trim();
    return s;
  }

  function isGenericName(name) {
    if (!name) return true;
    const lower = name.toLowerCase();
    return (
      lower === 'participant' ||
      lower === 'video' ||
      lower === 'call' ||
      lower === 'group call' ||
      lower === 'messenger' ||
      lower === 'connecting...' ||
      lower.includes('participants') ||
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

  // Continuously harvest real profile pictures from Messenger DOM before & during calls
  function harvestAvatars() {
    const imgs = document.querySelectorAll('img');
    imgs.forEach((img) => {
      if (img.closest('#hm-call-overlay')) return;
      const src = img.currentSrc || img.src || '';
      if (!isValidProfileImgUrl(src)) return;
      if (img.naturalWidth > 0 && img.naturalWidth < 28) return;

      const label =
        (img.alt || '').trim() ||
        (img.getAttribute('aria-label') || '').trim() ||
        (img.closest('[aria-label]')?.getAttribute('aria-label') || '').trim();

      const cleanName = normalizeName(label);
      if (cleanName && !isGenericName(cleanName) && cleanName.length < 80) {
        const prev = avatarCache.get(cleanName);
        if (!prev || img.naturalWidth >= 100) {
          avatarCache.set(cleanName, src);
        }
      }
    });

    const svgImgs = document.querySelectorAll('svg image');
    svgImgs.forEach((svgImg) => {
      if (svgImg.closest('#hm-call-overlay')) return;
      const href = svgImg.getAttribute('xlink:href') || svgImg.getAttribute('href') || '';
      if (!isValidProfileImgUrl(href)) return;
      const aria = (svgImg.closest('[aria-label]')?.getAttribute('aria-label') || '').trim();
      const cleanName = normalizeName(aria);
      if (cleanName && !isGenericName(cleanName) && !avatarCache.has(cleanName)) {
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
        background-size: cover;
        background-position: center;
        background-repeat: no-repeat;
        filter: blur(1.5px) brightness(0.76) saturate(1.06);
        transform: scale(1.04);
      }

      .hm-tile-scrim {
        position: absolute;
        inset: 0;
        background: radial-gradient(circle at center, rgba(0,0,0,0.05) 30%, rgba(0,0,0,0.38) 100%);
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
        background-position: center;
        display: flex;
        align-items: center;
        justify-content: center;
        color: #ffffff;
        font-size: 20px;
        font-weight: 700;
        overflow: hidden;
      }

      .hm-tile-dots {
        position: absolute;
        right: 8px;
        bottom: 8px;
        width: 28px;
        height: 22px;
        border-radius: 12px;
        background: rgba(0, 0, 0, 0.28);
        color: #ffffff;
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 3;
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
    `;
    document.head.appendChild(style);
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
    `;
    document.body.appendChild(overlay);

    document.getElementById('hm-btn-cam').addEventListener('click', () => clickRealButton(['camera', 'video']));
    document.getElementById('hm-btn-mic').addEventListener('click', () => clickRealButton(['mute', 'unmute', 'microphone', 'audio']));
    document.getElementById('hm-btn-end').addEventListener('click', () => {
      clickRealButton(['leave', 'end call', 'hang up', 'decline']);
      toggleOverlay(false);
    });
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

  function getBestTileImage(tile) {
    let bestUrl = '';
    let maxScore = -1;

    tile.querySelectorAll('img').forEach((im) => {
      const src = im.currentSrc || im.src || '';
      if (!isValidProfileImgUrl(src)) return;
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
        if (isValidProfileImgUrl(href)) bestUrl = href;
      });
    }

    if (!bestUrl) {
      const bg = extractBgUrl(tile);
      if (isValidProfileImgUrl(bg)) bestUrl = bg;
    }

    return bestUrl;
  }

  function collectCallParticipants() {
    const participants = [];
    const seenNames = new Set();
    const seenAvatarKeys = new Set();
    const processedTiles = [];

    function addParticipant(rawName, avatar, muted, speaking) {
      const cleanName = normalizeName(rawName) || 'Participant';
      const generic = isGenericName(cleanName);

      let bestAvatar = isValidProfileImgUrl(avatar) ? avatar : '';
      if (!bestAvatar && !generic && avatarCache.has(cleanName)) {
        bestAvatar = avatarCache.get(cleanName);
      }

      const avatarKey = getAvatarKey(bestAvatar);
      const nameKey = generic ? '' : cleanName.toLowerCase();

      // 1. Strict deduplication by Image Key (never put one profile photo in two boxes)
      if (avatarKey && seenAvatarKeys.has(avatarKey)) {
        const existing = participants.find((p) => getAvatarKey(p.avatar) === avatarKey);
        if (existing) {
          if (isGenericName(existing.name) && !generic) existing.name = cleanName;
          if (muted) existing.muted = true;
        }
        return;
      }

      // 2. Strict deduplication by Name (never put the same person in two boxes)
      if (nameKey && seenNames.has(nameKey)) {
        const existing = participants.find((p) => p.name.toLowerCase() === nameKey);
        if (existing) {
          if (!existing.avatar && bestAvatar) {
            existing.avatar = bestAvatar;
            if (avatarKey) seenAvatarKeys.add(avatarKey);
          }
          if (muted) existing.muted = true;
        }
        return;
      }

      // Skip empty generic ghost tiles
      if (generic && !bestAvatar) return;

      if (nameKey) seenNames.add(nameKey);
      if (avatarKey) seenAvatarKeys.add(avatarKey);

      participants.push({
        name: cleanName,
        avatar: bestAvatar,
        muted: Boolean(muted),
        speaking: Boolean(speaking)
      });
    }

    // Prefer active call dialog if open, otherwise main call stage
    const callDialog = document.querySelector('[role="dialog"]');
    const rootScope =
      callDialog && callDialog.querySelector('video, [aria-label*="call" i], [aria-label*="mute" i]')
        ? callDialog
        : document.querySelector('[role="main"]') || document.body;

    const candidates = rootScope.querySelectorAll(
      '[role="gridcell"], [role="listitem"], [aria-label], video'
    );

    candidates.forEach((node) => {
      if (node.closest('#hm-call-overlay') || node.closest('[role="navigation"]')) return;
      if (node.closest('button, [role="button"]') && !node.matches('[role="gridcell"], [role="listitem"]')) return;

      const tile =
        node.tagName === 'VIDEO'
          ? node.closest('[role="gridcell"], [role="listitem"], div[aria-label], div')
          : node;
      if (!tile) return;

      const rect = tile.getBoundingClientRect();
      if (rect.width < 45 || rect.height < 45) return;

      // Reject parent wrapper containers that hold multiple participant tiles/videos/images
      if (tile.querySelectorAll('video').length > 1) return;
      const distinctImgsInTile = new Set();
      tile.querySelectorAll('img').forEach((im) => {
        const src = im.currentSrc || im.src || '';
        if (isValidProfileImgUrl(src) && (im.naturalWidth === 0 || im.naturalWidth >= 28)) {
          distinctImgsInTile.add(getAvatarKey(src));
        }
      });
      if (distinctImgsInTile.size > 1) return;

      // Skip nested child elements if an outer valid single-participant tile was already processed
      if (processedTiles.some((pt) => pt.contains(tile) || tile.contains(pt))) {
        return;
      }

      const rawLabel = (tile.getAttribute('aria-label') || '').trim();
      const textName = (tile.innerText || '').split('\n')[0].trim();
      let name = rawLabel || textName;

      if (!name || name.length > 60 || isGenericName(normalizeName(name))) {
        const altImg = tile.querySelector('img[alt]');
        if (altImg && altImg.alt) name = altImg.alt.trim();
      }

      const lower = (name || '').toLowerCase();
      if (
        lower.includes('mute') && lower.includes('microphone') ||
        lower.includes('camera') ||
        lower.includes('leave') ||
        lower.includes('end call') ||
        lower.includes('share screen') ||
        lower.includes('settings') ||
        lower.includes('add people') ||
        lower.includes('chat') ||
        lower.includes('conversation')
      ) {
        return;
      }

      const imgUrl = getBestTileImage(tile);
      const hasMedia = Boolean(imgUrl || tile.querySelector('video'));
      if (!hasMedia) return;

      processedTiles.push(tile);

      const isMuted =
        lower.includes('muted') ||
        Boolean(tile.querySelector('[aria-label*="muted" i], [data-icon="mic-off"]'));

      addParticipant(name || 'Participant', imgUrl, isMuted, false);
    });

    // Fallback: if Messenger hid tile wrappers, collect unique valid profile images from call stage
    if (participants.length === 0) {
      rootScope.querySelectorAll('img').forEach((im) => {
        if (im.closest('#hm-call-overlay') || im.closest('[role="navigation"]')) return;
        const src = im.currentSrc || im.src || '';
        if (!isValidProfileImgUrl(src)) return;
        if (im.naturalWidth > 0 && im.naturalWidth < 40) return;
        const alt = (im.alt || '').trim();
        addParticipant(alt || 'Participant', src, false, false);
      });
    }

    return participants;
  }

  function renderGrid() {
    if (!overlayActive) return;
    const grid = document.getElementById('hm-grid');
    if (!grid) return;

    const list = collectCallParticipants();
    const sig = JSON.stringify(list);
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

    if (total === 0) {
      list.push({ name: 'Connecting...', avatar: '', muted: false, speaking: false });
    }

    list.forEach((p) => {
      const tile = document.createElement('div');
      tile.className = 'hm-tile' + (p.speaking ? ' hm-speaking' : '');
      tile.setAttribute('title', p.name);

      const safeUrl = p.avatar ? p.avatar.replace(/"/g, '%22') : '';
      const initial = (p.name || 'U').charAt(0).toUpperCase();

      tile.innerHTML = `
        ${safeUrl ? `<div class="hm-tile-bg" style="background-image: url(&quot;${safeUrl}&quot;);"></div>` : ''}
        <div class="hm-tile-scrim"></div>
        ${p.muted ? `<div class="hm-muted-badge">🔇</div>` : ''}
        <div class="hm-avatar-wrap">
          <div class="hm-avatar-circle" ${safeUrl ? `style="background-image: url(&quot;${safeUrl}&quot;);"` : ''}>
            ${safeUrl ? '' : initial}
          </div>
        </div>
        <div class="hm-tile-dots">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
            <circle cx="5" cy="12" r="2.2"></circle>
            <circle cx="12" cy="12" r="2.2"></circle>
            <circle cx="19" cy="12" r="2.2"></circle>
          </svg>
        </div>
      `;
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

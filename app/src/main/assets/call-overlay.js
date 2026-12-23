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

  // Persistent avatar cache: name/key -> best valid image URL
  const avatarCache = new Map();
  let overlayActive = false;
  let lastRenderSignature = '';

  function isValidProfileImgUrl(url) {
    if (!url || typeof url !== 'string') return false;
    if (!url.startsWith('http://') && !url.startsWith('https://') && !url.startsWith('data:image/')) {
      return false;
    }
    // Exclude Facebook static UI icons/emojis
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
      const src = img.currentSrc || img.src || '';
      if (!isValidProfileImgUrl(src)) return;
      if (img.naturalWidth > 0 && img.naturalWidth < 24) return;

      const label =
        (img.alt || '').trim() ||
        (img.getAttribute('aria-label') || '').trim() ||
        (img.closest('[aria-label]')?.getAttribute('aria-label') || '').trim();

      if (label && label.length > 1 && label.length < 80) {
        const cleanName = label.split(',')[0].split('\n')[0].trim();
        if (cleanName) {
          const prev = avatarCache.get(cleanName);
          // Prefer larger image or fill missing
          if (!prev || (img.naturalWidth >= 100)) {
            avatarCache.set(cleanName, src);
          }
        }
      }
    });

    const svgImgs = document.querySelectorAll('svg image');
    svgImgs.forEach((svgImg) => {
      const href = svgImg.getAttribute('xlink:href') || svgImg.getAttribute('href') || '';
      if (!isValidProfileImgUrl(href)) return;
      const aria = (svgImg.closest('[aria-label]')?.getAttribute('aria-label') || '').trim();
      if (aria) {
        const cleanName = aria.split(',')[0].trim();
        if (cleanName && !avatarCache.has(cleanName)) {
          avatarCache.set(cleanName, href);
        }
      }
    });
  }

  function injectStylesAndFilters() {
    if (document.getElementById('hm-call-styles')) return;

    // SVG Unsharp/HD clarity filter (works cross-origin without tainting canvas)
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('style', 'position:absolute;width:0;height:0;pointer-events:none;');
    svg.innerHTML = `
      <defs>
        <filter id="hm-hd-sharpen" color-interpolation-filters="sRGB">
          <feConvolveMatrix order="3" kernelMatrix="
            0 -0.35 0
            -0.35 2.4 -0.35
            0 -0.35 0" preserveAlpha="true"/>
        </filter>
      </defs>
    `;
    document.documentElement.appendChild(svg);

    const style = document.createElement('style');
    style.id = 'hm-call-styles';
    style.textContent = `
      #hm-top-dots-btn {
        position: fixed;
        top: 12px;
        right: 12px;
        width: 42px;
        height: 42px;
        border-radius: 50%;
        background: rgba(24, 24, 28, 0.85);
        border: 1.5px solid rgba(255, 255, 255, 0.25);
        color: #ffffff;
        display: none;
        align-items: center;
        justify-content: center;
        z-index: 2147483647;
        cursor: pointer;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.65);
        backdrop-filter: blur(8px);
        -webkit-tap-highlight-color: transparent;
      }
      #hm-top-dots-btn.hm-active {
        background: #ff2e55;
        border-color: #ffffff;
      }

      #hm-call-overlay {
        position: fixed;
        inset: 0;
        background: #070709;
        z-index: 2147483640;
        display: none;
        flex-direction: column;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }

      /* Starts strictly from the TOP with unlimited vertical scroll */
      #hm-grid {
        flex: 1;
        width: 100%;
        box-sizing: border-box;
        padding: 8px 6px 96px 6px;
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
        aspect-ratio: 1 / 1.06;
        border-radius: 14px;
        overflow: hidden;
        background: linear-gradient(145deg, #1b1e26, #101218);
        border: 1.5px solid rgba(255, 255, 255, 0.14);
        box-sizing: border-box;
      }
      .hm-tile.hm-speaking {
        border: 2px solid #ff2e55;
        box-shadow: 0 0 12px rgba(255, 46, 85, 0.45);
      }

      .hm-tile-bg {
        position: absolute;
        inset: 0;
        background-size: cover;
        background-position: center;
        background-repeat: no-repeat;
        filter: url(#hm-hd-sharpen) contrast(1.06) saturate(1.08);
        transform: scale(1.02);
      }

      .hm-tile-scrim {
        position: absolute;
        inset: 0;
        background: radial-gradient(circle at center, rgba(0,0,0,0.08) 20%, rgba(0,0,0,0.58) 100%);
      }

      .hm-tile-count {
        position: absolute;
        top: 7px;
        left: 7px;
        background: rgba(0, 0, 0, 0.68);
        color: #fff;
        font-size: 11px;
        font-weight: 600;
        padding: 3px 8px;
        border-radius: 10px;
        z-index: 3;
        backdrop-filter: blur(4px);
      }

      .hm-avatar-wrap {
        position: absolute;
        top: 50%;
        left: 50%;
        transform: translate(-50%, -54%);
        width: 46%;
        aspect-ratio: 1 / 1;
        border-radius: 50%;
        padding: 2.5px;
        background: linear-gradient(135deg, #ffffff, #d9a441);
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.7);
        z-index: 2;
        display: flex;
        align-items: center;
        justify-content: center;
      }

      .hm-avatar-circle {
        width: 100%;
        height: 100%;
        border-radius: 50%;
        background-color: #20242d;
        background-size: cover;
        background-position: center;
        filter: url(#hm-hd-sharpen) contrast(1.06) saturate(1.08);
        display: flex;
        align-items: center;
        justify-content: center;
        color: #ffffff;
        font-size: 22px;
        font-weight: 700;
        overflow: hidden;
      }

      .hm-tile-footer {
        position: absolute;
        left: 6px;
        right: 6px;
        bottom: 6px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        z-index: 3;
        gap: 4px;
      }

      .hm-name-pill {
        background: rgba(0, 0, 0, 0.72);
        color: #ffffff;
        font-size: 11px;
        font-weight: 600;
        padding: 3px 8px;
        border-radius: 10px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        max-width: calc(100% - 28px);
      }

      .hm-tile-dots {
        width: 24px;
        height: 24px;
        border-radius: 50%;
        background: rgba(0, 0, 0, 0.65);
        color: #ffffff;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 14px;
        flex-shrink: 0;
      }

      .hm-muted-badge {
        position: absolute;
        top: 7px;
        right: 7px;
        width: 24px;
        height: 24px;
        border-radius: 50%;
        background: rgba(0, 0, 0, 0.72);
        color: #ff4d6d;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 12px;
        z-index: 3;
      }

      #hm-controls {
        position: fixed;
        bottom: 16px;
        left: 50%;
        transform: translateX(-50%);
        display: flex;
        align-items: center;
        gap: 18px;
        padding: 10px 20px;
        border-radius: 34px;
        background: rgba(20, 22, 28, 0.88);
        border: 1px solid rgba(255, 255, 255, 0.14);
        backdrop-filter: blur(10px);
        z-index: 2147483645;
      }

      .hm-ctrl-btn {
        width: 48px;
        height: 48px;
        border-radius: 50%;
        border: none;
        background: rgba(255, 255, 255, 0.14);
        color: #ffffff;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        -webkit-tap-highlight-color: transparent;
      }
      .hm-ctrl-btn.hm-end {
        background: #ff2b45;
      }
      .hm-ctrl-btn.hm-off {
        background: #ffffff;
        color: #111111;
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
        <circle cx="12" cy="5" r="2.2"></circle>
        <circle cx="12" cy="12" r="2.2"></circle>
        <circle cx="12" cy="19" r="2.2"></circle>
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
      <div id="hm-grid"></div>
      <div id="hm-controls">
        <button class="hm-ctrl-btn" id="hm-btn-cam" title="Camera">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M23 7l-7 5 7 5V7z"></path>
            <rect x="1" y="5" width="15" height="14" rx="2" ry="2"></rect>
          </svg>
        </button>
        <button class="hm-ctrl-btn" id="hm-btn-mic" title="Microphone">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path>
            <path d="M19 10v2a7 7 0 0 1-14 0v-2"></path>
            <line x1="12" y1="19" x2="12" y2="23"></line>
            <line x1="8" y1="23" x2="16" y2="23"></line>
          </svg>
        </button>
        <button class="hm-ctrl-btn hm-end" id="hm-btn-end" title="End Call">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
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

  function collectCallParticipants() {
    const participants = [];
    const seenKeys = new Set();

    function addParticipant(name, avatar, muted, speaking) {
      const cleanName = (name || 'Participant').replace(/\s+/g, ' ').trim();
      let bestAvatar = isValidProfileImgUrl(avatar) ? avatar : '';
      if (!bestAvatar && avatarCache.has(cleanName)) {
        bestAvatar = avatarCache.get(cleanName);
      }
      const key = cleanName + '|' + bestAvatar;
      if (seenKeys.has(cleanName) && cleanName !== 'Participant') {
        // Update avatar if we found a better one
        const existing = participants.find((p) => p.name === cleanName);
        if (existing && !existing.avatar && bestAvatar) {
          existing.avatar = bestAvatar;
        }
        return;
      }
      if (seenKeys.has(key)) return;
      seenKeys.add(cleanName !== 'Participant' ? cleanName : key);
      participants.push({
        name: cleanName,
        avatar: bestAvatar,
        muted: Boolean(muted),
        speaking: Boolean(speaking)
      });
    }

    // 1. Scan Messenger call stage & participant tiles
    const callContainers = document.querySelectorAll(
      '[role="main"] [aria-label], [role="dialog"] [aria-label], [role="gridcell"], [role="listitem"], video'
    );

    callContainers.forEach((node) => {
      if (node.closest('#hm-call-overlay')) return;
      const tile =
        node.tagName === 'VIDEO'
          ? node.closest('div[data-visualcompletion], div[aria-label], div')
          : node;
      if (!tile) return;

      // Skip tiny buttons
      const rect = tile.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 40) return;

      // Find any valid profile image inside this tile
      let imgUrl = '';
      let maxArea = 0;

      tile.querySelectorAll('img').forEach((im) => {
        const src = im.currentSrc || im.src || '';
        if (!isValidProfileImgUrl(src)) return;
        const area = (im.naturalWidth || 50) * (im.naturalHeight || 50);
        if (area >= maxArea) {
          maxArea = area;
          imgUrl = src;
        }
      });

      if (!imgUrl) {
        tile.querySelectorAll('svg image').forEach((si) => {
          const href = si.getAttribute('xlink:href') || si.getAttribute('href') || '';
          if (isValidProfileImgUrl(href)) imgUrl = href;
        });
      }

      if (!imgUrl) {
        const bg = extractBgUrl(tile);
        if (isValidProfileImgUrl(bg)) imgUrl = bg;
      }

      const rawLabel = (tile.getAttribute('aria-label') || '').trim();
      const textName = (tile.innerText || '').split('\n')[0].trim();
      let name = rawLabel || textName;
      if (!name || name.length > 60) {
        const altImg = tile.querySelector('img[alt]');
        if (altImg && altImg.alt) name = altImg.alt.trim();
      }

      // Skip generic control buttons
      const lower = (name || '').toLowerCase();
      if (
        lower.includes('mute') ||
        lower.includes('camera') ||
        lower.includes('leave') ||
        lower.includes('share screen') ||
        lower.includes('settings') ||
        lower.includes('add people')
      ) {
        return;
      }

      if (imgUrl || (name && tile.querySelector('video, img, svg image'))) {
        const isMuted =
          lower.includes('muted') ||
          Boolean(tile.querySelector('[aria-label*="muted" i], [data-icon="mic-off"]'));
        addParticipant(name || 'Participant', imgUrl, isMuted, false);
      }
    });

    // 2. Fallback: if Messenger hid avatars in DOM during call, pull known valid fbcdn images from active call stage
    if (participants.length === 0) {
      const stageImgs = document.querySelectorAll('img');
      stageImgs.forEach((im) => {
        if (im.closest('#hm-call-overlay')) return;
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

    grid.innerHTML = '';
    const total = list.length;

    if (total === 0) {
      // Show clean placeholder while call connects
      list.push({ name: 'Connecting...', avatar: '', muted: false, speaking: false });
    }

    list.forEach((p, idx) => {
      const tile = document.createElement('div');
      tile.className = 'hm-tile' + (p.speaking ? ' hm-speaking' : '');

      const safeUrl = p.avatar ? p.avatar.replace(/"/g, '%22') : '';
      const initial = (p.name || 'U').charAt(0).toUpperCase();

      tile.innerHTML = `
        ${safeUrl ? `<div class="hm-tile-bg" style="background-image: url(&quot;${safeUrl}&quot;);"></div>` : ''}
        <div class="hm-tile-scrim"></div>
        ${idx === 0 ? `<div class="hm-tile-count">${total} participants</div>` : ''}
        ${p.muted ? `<div class="hm-muted-badge">🔇</div>` : ''}
        <div class="hm-avatar-wrap">
          <div class="hm-avatar-circle" ${safeUrl ? `style="background-image: url(&quot;${safeUrl}&quot;);"` : ''}>
            ${safeUrl ? '' : initial}
          </div>
        </div>
        <div class="hm-tile-footer">
          <div class="hm-name-pill"></div>
          <div class="hm-tile-dots">⋮</div>
        </div>
      `;
      tile.querySelector('.hm-name-pill').textContent = p.name;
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

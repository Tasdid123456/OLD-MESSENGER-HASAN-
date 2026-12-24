(function () {
  if (window.__HASAN_CALL_OVERLAY_INIT__) return;
  window.__HASAN_CALL_OVERLAY_INIT__ = true;

  // 1. Mobile responsive viewport enforcement for Desktop-UA Messenger on Android
  function ensureViewport() {
    let meta = document.querySelector('meta[name="viewport"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'viewport';
      document.head.appendChild(meta);
    }
    meta.content = 'width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover';
  }
  ensureViewport();

  const avatarCache = new Map();
  const removedUntilMap = new Map();
  let overlayActive = false;
  let lastRenderSignature = '';
  let speakerOn = true;
  let renderTimer = null;
  let toastTimer = null;

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(msg) {
    const el = document.getElementById('hm-toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('hm-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.remove('hm-show');
    }, 2400);
  }

  // Keep WebRTC media elements playing smoothly in Android WebView (prevents stuck "Connecting...")
  function ensureMediaPlaying() {
    try {
      const mediaEls = document.querySelectorAll('audio, video');
      mediaEls.forEach((el) => {
        if (el.tagName === 'VIDEO' && !el.hasAttribute('playsinline')) {
          el.playsInline = true;
          el.setAttribute('playsinline', '');
          el.setAttribute('webkit-playsinline', '');
        }
        if (el.srcObject && el.paused && el.readyState >= 2) {
          el.play().catch(() => {});
        }
      });
    } catch (e) {}
  }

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

  // Pick the highest resolution URL from img srcset without altering signed query params
  function getHighestResImgUrl(img) {
    if (!img) return '';
    let bestUrl = img.currentSrc || img.src || img.getAttribute('data-src') || '';
    const srcset = img.getAttribute('srcset');
    if (srcset) {
      let maxScore = -1;
      srcset.split(',').forEach((entry) => {
        const parts = entry.trim().split(/\s+/);
        const url = parts[0];
        if (!isValidProfileImgUrl(url)) return;
        const descriptor = parts[1] || '1x';
        let score = 1;
        if (descriptor.endsWith('w')) {
          score = parseInt(descriptor, 10) || 1;
        } else if (descriptor.endsWith('x')) {
          score = (parseFloat(descriptor) || 1) * 1000;
        }
        if (score >= maxScore) {
          maxScore = score;
          bestUrl = url;
        }
      });
    }
    return isValidProfileImgUrl(bestUrl) ? bestUrl : '';
  }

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
    return raw
      .replace(/\s+/g, ' ')
      .split(',')[0]
      .split('\n')[0]
      .replace(/\b(is speaking|is talking|is muted|muted|unmuted|video is off|camera off|pin|unpin|more options|actions for)\b/gi, '')
      .replace(/'s\s*(video|camera|audio|screen)$/i, '')
      .trim();
  }

  function isGenericName(name) {
    if (!name) return true;
    const lower = name.toLowerCase().trim();
    const blockedExact = [
      'participant', 'video', 'call', 'group call', 'messenger',
      'connecting', 'connecting...', 'are you speaking?', 'are you speaking',
      'calling', 'calling...', 'ringing', 'ringing...', 'waiting', 'waiting...',
      'joining', 'joining...', 'reconnecting', 'reconnecting...', 'you', 'me',
      'toggle call grid', 'more options'
    ];
    if (blockedExact.includes(lower)) return true;
    if (
      lower.includes('connecting') ||
      lower.includes('are you speaking') ||
      lower.includes('participants') ||
      lower.includes('waiting for') ||
      lower.includes('call controls') ||
      lower.length < 2
    ) {
      return true;
    }
    return false;
  }

  function extractBgUrl(el) {
    if (!el) return '';
    const inlineBg = el.style && el.style.backgroundImage ? el.style.backgroundImage : '';
    const bg = inlineBg || getComputedStyle(el).backgroundImage;
    if (!bg || bg === 'none') return '';
    const match = bg.match(/url\(["']?(.*?)["']?\)/);
    return match ? match[1] : '';
  }

  function saveAvatarToCache(rawName, url, scoreHint) {
    const cleanName = normalizeName(rawName);
    if (!cleanName || isGenericName(cleanName) || cleanName.length >= 80) return;
    if (!isValidProfileImgUrl(url)) return;
    const prev = avatarCache.get(cleanName);
    if (!prev || scoreHint >= 100 || url.length > prev.length) {
      avatarCache.set(cleanName, url);
    }
  }

  function lookupCachedAvatar(cleanName) {
    if (!cleanName || isGenericName(cleanName)) return '';
    if (avatarCache.has(cleanName)) return avatarCache.get(cleanName);
    const targetLower = cleanName.toLowerCase();
    for (const [k, v] of avatarCache.entries()) {
      if (k.toLowerCase() === targetLower) return v;
    }
    // Partial unique match (e.g. "Hasan" vs "Hasan Ali")
    const matches = [];
    for (const [k, v] of avatarCache.entries()) {
      const kl = k.toLowerCase();
      if (kl.startsWith(targetLower + ' ') || targetLower.startsWith(kl + ' ')) {
        matches.push(v);
      }
    }
    return matches.length === 1 ? matches[0] : '';
  }

  function harvestAvatars() {
    const imgs = document.querySelectorAll('img');
    imgs.forEach((img) => {
      if (img.closest('#hm-call-overlay') || img.closest('#hm-top-dots-btn')) return;
      const src = getHighestResImgUrl(img);
      if (!src) return;
      if (img.naturalWidth > 0 && img.naturalWidth < 28) return;

      const label =
        (img.alt || '').trim() ||
        (img.getAttribute('aria-label') || '').trim() ||
        (img.closest('[aria-label]')?.getAttribute('aria-label') || '').trim();

      saveAvatarToCache(label, src, img.naturalWidth || 60);
    });

    const svgImgs = document.querySelectorAll('svg image');
    svgImgs.forEach((svgImg) => {
      if (svgImg.closest('#hm-call-overlay')) return;
      const href = svgImg.getAttribute('xlink:href') || svgImg.getAttribute('href') || '';
      if (!isValidProfileImgUrl(href)) return;
      const aria = (svgImg.closest('[aria-label]')?.getAttribute('aria-label') || '').trim();
      saveAvatarToCache(aria, href, 80);
    });

    // Also harvest inline background-image avatars from Messenger rows/tiles
    document.querySelectorAll('[style*="background-image"]').forEach((el) => {
      if (el.closest('#hm-call-overlay') || el.closest('#hm-top-dots-btn')) return;
      const bgUrl = extractBgUrl(el);
      if (!isValidProfileImgUrl(bgUrl)) return;
      const aria = (
        (el.getAttribute('aria-label') || '') ||
        (el.closest('[aria-label]')?.getAttribute('aria-label') || '')
      ).trim();
      saveAvatarToCache(aria, bgUrl, 80);
    });
  }

  function injectStyles() {
    if (document.getElementById('hm-call-styles')) return;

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
        background: rgba(70, 74, 82, 0.78);
        border: 1px solid rgba(255, 255, 255, 0.18);
        color: #ffffff;
        display: none;
        align-items: center;
        justify-content: center;
        z-index: 2147483647;
        cursor: pointer;
        box-shadow: 0 3px 12px rgba(0, 0, 0, 0.55);
        -webkit-tap-highlight-color: transparent;
      }
      #hm-top-dots-btn::after {
        content: "";
        position: absolute;
        top: 2px;
        right: 2px;
        width: 10px;
        height: 10px;
        border-radius: 50%;
        background: #28c76f;
        border: 2px solid #000000;
      }
      #hm-top-dots-btn.hm-active {
        background: #28c76f;
        color: #000000;
      }

      /* Fullscreen flex column so header, grid, and bottom controls NEVER overlap */
      #hm-call-overlay {
        position: fixed;
        inset: 0;
        width: 100vw;
        height: 100vh;
        height: 100dvh;
        background: #07090d;
        z-index: 2147483640;
        display: none;
        flex-direction: column;
        overflow: hidden;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        -webkit-font-smoothing: antialiased;
      }

      #hm-top-header {
        position: relative;
        flex: 0 0 auto;
        height: 60px;
        padding: 10px 64px 10px 12px;
        display: flex;
        align-items: center;
        gap: 10px;
        background: #0b0e14;
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
        box-sizing: border-box;
        z-index: 5;
      }

      #hm-back-btn {
        width: 36px;
        height: 36px;
        border-radius: 50%;
        border: none;
        background: rgba(255, 255, 255, 0.12);
        color: #ffffff;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        cursor: pointer;
        -webkit-tap-highlight-color: transparent;
      }

      #hm-header-text {
        display: flex;
        flex-direction: column;
        min-width: 0;
      }
      #hm-header-title {
        color: #ffffff;
        font-size: 16px;
        font-weight: 700;
        line-height: 1.2;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #hm-header-sub {
        color: #28c76f;
        font-size: 12px;
        font-weight: 600;
        margin-top: 2px;
      }

      #hm-grid {
        flex: 1 1 auto;
        min-height: 0;
        width: 100%;
        box-sizing: border-box;
        padding: 10px;
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        grid-auto-rows: max-content;
        gap: 10px;
        align-content: start;
        overflow-y: auto;
        overflow-x: hidden;
        overscroll-behavior: contain;
        -webkit-overflow-scrolling: touch;
        touch-action: pan-y;
      }
      @media (min-width: 600px) {
        #hm-grid {
          grid-template-columns: repeat(3, minmax(0, 1fr));
        }
      }
      @media (min-width: 900px) {
        #hm-grid {
          grid-template-columns: repeat(4, minmax(0, 1fr));
        }
      }

      #hm-empty-state {
        grid-column: 1 / -1;
        text-align: center;
        color: rgba(255, 255, 255, 0.68);
        font-size: 14px;
        padding: 48px 16px;
      }

      /* Unbreakable card sizing across all Android WebViews (zero collapse, zero overlap) */
      .hm-tile {
        position: relative;
        width: 100%;
        height: 0;
        padding-bottom: 118%;
        border-radius: 16px;
        overflow: hidden;
        background: linear-gradient(155deg, #1d2331 0%, #10141d 100%);
        border: 1px solid rgba(255, 255, 255, 0.14);
        box-shadow: 0 6px 16px rgba(0, 0, 0, 0.48);
        box-sizing: border-box;
        isolation: isolate;
      }
      .hm-tile.hm-speaking {
        border: 2px solid #28c76f;
        box-shadow: 0 0 0 1px rgba(40, 199, 111, 0.35), 0 8px 20px rgba(0, 0, 0, 0.55);
      }

      /* 100% reliable crisp background image layer */
      .hm-tile-bg {
        position: absolute;
        inset: 0;
        z-index: 0;
        overflow: hidden;
        pointer-events: none;
        background-size: cover;
        background-position: center;
      }
      .hm-tile-bg-img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        object-position: center;
        display: block;
        filter: brightness(0.68) contrast(1.06) saturate(1.08);
        image-rendering: -webkit-optimize-contrast;
        image-rendering: high-quality;
      }
      .hm-tile-scrim {
        position: absolute;
        inset: 0;
        z-index: 1;
        pointer-events: none;
        background: linear-gradient(to bottom, rgba(0,0,0,0.16) 0%, rgba(0,0,0,0.28) 55%, rgba(0,0,0,0.78) 100%);
      }

      .hm-tile-inner {
        position: absolute;
        inset: 0;
        z-index: 2;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        padding: 10px 8px 42px 8px;
        box-sizing: border-box;
      }

      /* Perfect 1:1 circle box on every screen resolution */
      .hm-avatar-box {
        width: 48%;
        max-width: 86px;
        min-width: 54px;
        margin: 0 auto;
        flex-shrink: 0;
      }
      .hm-avatar-wrap {
        position: relative;
        width: 100%;
        padding-top: 100%;
        border-radius: 50%;
        background: linear-gradient(135deg, #28c76f, #1fa358);
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.72);
      }
      .hm-avatar-circle {
        position: absolute;
        inset: 3px;
        border-radius: 50%;
        background-color: #1c212e;
        display: flex;
        align-items: center;
        justify-content: center;
        color: #ffffff;
        font-size: 24px;
        font-weight: 700;
        overflow: hidden;
      }
      .hm-avatar-img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        display: block;
        image-rendering: -webkit-optimize-contrast;
        image-rendering: high-quality;
      }

      .hm-tile-footer {
        position: absolute;
        left: 8px;
        right: 8px;
        bottom: 8px;
        height: 28px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        z-index: 3;
      }

      .hm-tile-name {
        flex: 1;
        min-width: 0;
        color: #ffffff;
        font-size: 12px;
        font-weight: 600;
        line-height: 1.25;
        background: rgba(0, 0, 0, 0.62);
        border: 1px solid rgba(255, 255, 255, 0.14);
        padding: 4px 8px;
        border-radius: 10px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        text-align: center;
      }

      .hm-tile-dots-btn {
        width: 28px;
        height: 28px;
        border-radius: 10px;
        border: 1px solid rgba(255, 255, 255, 0.18);
        background: rgba(0, 0, 0, 0.58);
        color: #ffffff;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        cursor: pointer;
        padding: 0;
        -webkit-tap-highlight-color: transparent;
      }
      .hm-tile-dots-btn:active {
        background: #ea2626;
        border-color: #ea2626;
      }

      .hm-muted-badge {
        position: absolute;
        top: 8px;
        right: 8px;
        width: 26px;
        height: 26px;
        border-radius: 50%;
        background: rgba(234, 38, 38, 0.92);
        color: #ffffff;
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 3;
        box-shadow: 0 2px 6px rgba(0, 0, 0, 0.5);
      }

      #hm-controls {
        position: relative;
        flex: 0 0 auto;
        padding: 12px 14px 18px 14px;
        background: #0b0e14;
        border-top: 1px solid rgba(255, 255, 255, 0.08);
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 18px;
        z-index: 5;
      }

      .hm-ctrl-btn {
        width: 50px;
        height: 50px;
        border-radius: 50%;
        border: 1px solid rgba(255, 255, 255, 0.16);
        background: #232834;
        color: #ffffff;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.5);
        -webkit-tap-highlight-color: transparent;
      }
      .hm-ctrl-btn.hm-btn-on {
        background: #ffffff;
        color: #111111;
      }
      .hm-ctrl-btn.hm-btn-off {
        background: #232834;
        color: #ffffff;
      }
      .hm-ctrl-btn.hm-end {
        width: 54px;
        height: 54px;
        background: #ea2626;
        border-color: #ea2626;
        color: #ffffff;
      }

      #hm-toast {
        position: fixed;
        top: 66px;
        left: 50%;
        transform: translateX(-50%) translateY(-10px);
        background: rgba(24, 28, 36, 0.96);
        color: #ffffff;
        border: 1px solid rgba(255, 255, 255, 0.18);
        padding: 8px 14px;
        border-radius: 20px;
        font-size: 12.5px;
        font-weight: 500;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.2s ease, transform 0.2s ease;
        z-index: 2147483647;
        white-space: nowrap;
        max-width: 88vw;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #hm-toast.hm-show {
        opacity: 1;
        transform: translateX(-50%) translateY(0);
      }
    `;
    document.head.appendChild(style);
  }

  const ICONS = {
    camOn: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="23 7 16 12 23 17 23 7"></polygon><rect x="1" y="5" width="15" height="14" rx="2" ry="2"></rect></svg>`,
    camOff: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 16v1a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2m5.66 0H14a2 2 0 0 1 2 2v3.34l1 1L23 7v10"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>`,
    micOn: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path><path d="M19 10v2a7 7 0 0 1-14 0v-2"></path><line x1="12" y1="19" x2="12" y2="23"></line><line x1="8" y1="23" x2="16" y2="23"></line></svg>`,
    micOff: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="1" y1="1" x2="23" y2="23"></line><path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"></path><path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23"></path><line x1="12" y1="19" x2="12" y2="23"></line><line x1="8" y1="23" x2="16" y2="23"></line></svg>`,
    speakerOn: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>`,
    speakerOff: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line></svg>`,
    endCall: `<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><path d="M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .39-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85-.18.18-.43.28-.7.28-.28 0-.53-.11-.71-.29L.29 13.08a.996.996 0 0 1 0-1.41C2.98 8.99 7.26 7 12 7s9.02 1.99 11.71 4.67c.39.39.39 1.02 0 1.41l-2.48 2.48c-.18.18-.43.29-.71.29-.27 0-.52-.11-.7-.28-.79-.74-1.69-1.36-2.67-1.85-.33-.16-.56-.5-.56-.9v-3.1C15.15 9.25 13.6 9 12 9z"/></svg>`
  };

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
      ensureMediaPlaying();
      toggleOverlay(!overlayActive);
    });
    document.body.appendChild(btn);

    const overlay = document.createElement('div');
    overlay.id = 'hm-call-overlay';
    overlay.innerHTML = `
      <div id="hm-top-header">
        <button id="hm-back-btn" aria-label="Back">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="15 18 9 12 15 6"></polyline>
          </svg>
        </button>
        <div id="hm-header-text">
          <div id="hm-header-title">Group Call Members</div>
          <div id="hm-header-sub">0 active in call</div>
        </div>
      </div>
      <div id="hm-toast"></div>
      <div id="hm-grid"></div>
      <div id="hm-controls">
        <button class="hm-ctrl-btn hm-btn-off" id="hm-btn-cam" title="Camera">${ICONS.camOff}</button>
        <button class="hm-ctrl-btn hm-btn-off" id="hm-btn-mic" title="Microphone">${ICONS.micOn}</button>
        <button class="hm-ctrl-btn hm-btn-on" id="hm-btn-speaker" title="Speaker">${ICONS.speakerOn}</button>
        <button class="hm-ctrl-btn hm-end" id="hm-btn-end" title="End Call">${ICONS.endCall}</button>
      </div>
    `;
    document.body.appendChild(overlay);

    document.getElementById('hm-back-btn').addEventListener('click', (e) => {
      e.preventDefault();
      toggleOverlay(false);
    });

    document.getElementById('hm-btn-cam').addEventListener('click', () => {
      ensureMediaPlaying();
      const clicked = clickRealButton(['turn on camera', 'turn off camera', 'camera', 'video'], ['screen', 'participant']);
      showToast(clicked ? 'Camera toggled' : 'Camera button not found');
      setTimeout(syncControlStates, 180);
    });

    document.getElementById('hm-btn-mic').addEventListener('click', () => {
      ensureMediaPlaying();
      const clicked = clickRealButton(['mute microphone', 'unmute microphone', 'mute', 'unmute', 'microphone'], ['speaker', 'is muted', 'participant']);
      showToast(clicked ? 'Microphone toggled' : 'Mic button not found');
      setTimeout(syncControlStates, 180);
    });

    document.getElementById('hm-btn-speaker').addEventListener('click', () => {
      speakerOn = !speakerOn;
      const clickedReal = clickRealButton(['speaker', 'audio output', 'sound', 'volume', 'earpiece'], ['microphone', 'mic', 'mute mic']);
      try {
        if (window.Android && typeof window.Android.setSpeakerphoneOn === 'function') {
          window.Android.setSpeakerphoneOn(speakerOn);
        }
      } catch (e) {}
      if (!clickedReal) {
        document.querySelectorAll('audio, video').forEach((m) => {
          if (m.srcObject || m.src) {
            m.muted = !speakerOn;
            if (speakerOn) {
              m.volume = 1.0;
              m.play().catch(() => {});
            }
          }
        });
      }
      syncControlStates();
      showToast(speakerOn ? 'Speaker On' : 'Speaker Muted');
    });

    document.getElementById('hm-btn-end').addEventListener('click', () => {
      clickRealButton(['leave call', 'end call', 'hang up', 'leave', 'decline'], ['participant']);
      toggleOverlay(false);
    });
  }

  function findRealButton(keywords, excludeKeywords = []) {
    const btns = document.querySelectorAll('button, [role="button"]');
    for (const b of btns) {
      if (
        b.closest('#hm-call-overlay') ||
        b.id === 'hm-top-dots-btn' ||
        b.closest('[role="gridcell"]') ||
        b.closest('[role="listitem"]')
      ) {
        continue;
      }
      const lbl = (
        (b.getAttribute('aria-label') || '') + ' ' +
        (b.getAttribute('title') || '') + ' ' +
        (b.innerText || '')
      ).toLowerCase().trim();
      if (!lbl) continue;
      if (excludeKeywords.some((ex) => lbl.includes(ex))) continue;
      if (keywords.some((k) => lbl.includes(k))) {
        return b;
      }
    }
    return null;
  }

  function clickRealButton(keywords, excludeKeywords = []) {
    const btn = findRealButton(keywords, excludeKeywords);
    if (btn) {
      btn.click();
      return true;
    }
    return false;
  }

  function syncControlStates() {
    const camBtn = document.getElementById('hm-btn-cam');
    const micBtn = document.getElementById('hm-btn-mic');
    const spkBtn = document.getElementById('hm-btn-speaker');

    const realCam = findRealButton(['turn on camera', 'turn off camera', 'camera', 'video'], ['screen', 'participant']);
    if (camBtn && realCam) {
      const lbl = ((realCam.getAttribute('aria-label') || '') + ' ' + (realCam.getAttribute('title') || '')).toLowerCase();
      const camIsOff = lbl.includes('turn on') || lbl.includes('enable') || realCam.getAttribute('aria-pressed') === 'false';
      camBtn.innerHTML = camIsOff ? ICONS.camOff : ICONS.camOn;
      camBtn.className = 'hm-ctrl-btn ' + (camIsOff ? 'hm-btn-off' : 'hm-btn-on');
    }

    const realMic = findRealButton(['mute microphone', 'unmute microphone', 'mute', 'unmute', 'microphone'], ['speaker', 'is muted', 'participant']);
    if (micBtn && realMic) {
      const lbl = ((realMic.getAttribute('aria-label') || '') + ' ' + (realMic.getAttribute('title') || '')).toLowerCase();
      const micIsMuted = lbl.includes('unmute') || lbl.includes('turn on') || realMic.getAttribute('aria-pressed') === 'true';
      micBtn.innerHTML = micIsMuted ? ICONS.micOff : ICONS.micOn;
      micBtn.className = 'hm-ctrl-btn ' + (micIsMuted ? 'hm-btn-off' : 'hm-btn-on');
    }

    if (spkBtn) {
      spkBtn.innerHTML = speakerOn ? ICONS.speakerOn : ICONS.speakerOff;
      spkBtn.className = 'hm-ctrl-btn ' + (speakerOn ? 'hm-btn-on' : 'hm-btn-off');
    }
  }

  function isInCall() {
    const href = location.href.toLowerCase();
    if (href.includes('/groupcall') || href.includes('/call')) return true;
    if (findRealButton(['leave call', 'end call', 'hang up'], ['participant'])) return true;
    const hasMedia = document.querySelector('video, audio');
    const hasMute = findRealButton(['mute', 'unmute', 'microphone'], ['participant']);
    return Boolean(hasMedia && hasMute);
  }

  // Deep scan tile + all child elements for profile/background image
  function getBestTileImage(tile) {
    let bestUrl = '';
    let maxScore = -1;

    tile.querySelectorAll('img').forEach((im) => {
      const src = getHighestResImgUrl(im);
      if (!src) return;
      if (im.naturalWidth > 0 && im.naturalWidth < 28) return;
      const area = (im.naturalWidth || 100) * (im.naturalHeight || 100);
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
      const selfBg = extractBgUrl(tile);
      if (isValidProfileImgUrl(selfBg)) bestUrl = selfBg;
    }

    if (!bestUrl) {
      const bgNodes = tile.querySelectorAll('[style*="background-image"], div, span');
      for (const el of bgNodes) {
        const bg = extractBgUrl(el);
        if (isValidProfileImgUrl(bg)) {
          bestUrl = bg;
          break;
        }
      }
    }

    return bestUrl;
  }

  function collectCallParticipants() {
    const now = Date.now();
    const participants = [];
    const seenNames = new Set();
    const seenAvatarKeys = new Set();
    const processedTiles = [];

    function addParticipant(rawName, avatar, muted, speaking, sourceTile) {
      const cleanName = normalizeName(rawName);
      const generic = isGenericName(cleanName);

      let bestAvatar = isValidProfileImgUrl(avatar) ? avatar : '';
      if (!bestAvatar && !generic) {
        bestAvatar = lookupCachedAvatar(cleanName);
      }

      if (generic && !bestAvatar) return;
      if (generic && (rawName || '').toLowerCase().includes('connecting')) return;

      const displayName = generic ? 'Member' : cleanName;
      const avatarKey = getAvatarKey(bestAvatar);
      const nameKey = generic ? '' : displayName.toLowerCase();
      const memberKey = nameKey || avatarKey;

      if (memberKey && removedUntilMap.has(memberKey)) {
        if (removedUntilMap.get(memberKey) > now) return;
        removedUntilMap.delete(memberKey);
      }

      if (avatarKey && seenAvatarKeys.has(avatarKey)) {
        const existing = participants.find((p) => getAvatarKey(p.avatar) === avatarKey);
        if (existing) {
          if (existing.name === 'Member' && !generic) existing.name = displayName;
          if (muted) existing.muted = true;
          if (!existing.sourceTile && sourceTile) existing.sourceTile = sourceTile;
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
          if (!existing.sourceTile && sourceTile) existing.sourceTile = sourceTile;
        }
        return;
      }

      if (nameKey) seenNames.add(nameKey);
      if (avatarKey) seenAvatarKeys.add(avatarKey);

      participants.push({
        key: memberKey,
        name: displayName,
        avatar: bestAvatar,
        muted: Boolean(muted),
        speaking: Boolean(speaking),
        sourceTile: sourceTile || null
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
        node.closest('#hm-top-dots-btn') ||
        node.closest('[role="navigation"]')
      ) {
        return;
      }
      if (node.closest('button, [role="button"]') && !node.matches('[role="gridcell"], [role="listitem"]')) {
        return;
      }

      const tile =
        node.tagName === 'VIDEO'
          ? node.closest('[role="gridcell"], [role="listitem"], div[aria-label], div')
          : node;
      if (!tile) return;

      const rect = tile.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 40) return;

      if (tile.querySelectorAll('video').length > 1) return;
      const distinctImgsInTile = new Set();
      tile.querySelectorAll('img').forEach((im) => {
        const src = getHighestResImgUrl(im);
        if (src && (im.naturalWidth === 0 || im.naturalWidth >= 28)) {
          distinctImgsInTile.add(getAvatarKey(src));
        }
      });
      if (distinctImgsInTile.size > 1) return;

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
        (lower.includes('mute') && lower.includes('microphone')) ||
        lower.includes('camera') ||
        lower.includes('leave') ||
        lower.includes('end call') ||
        lower.includes('share screen') ||
        lower.includes('settings') ||
        lower.includes('add people') ||
        lower.includes('chat') ||
        lower.includes('conversation') ||
        lower.includes('connecting') ||
        lower.includes('are you speaking')
      ) {
        return;
      }

      const imgUrl = getBestTileImage(tile);
      const hasRealMedia = Boolean(imgUrl || (tile.querySelector('video') && !isGenericName(normalizeName(name))));
      if (!hasRealMedia) return;

      processedTiles.push(tile);

      const isMuted =
        lower.includes('muted') ||
        Boolean(tile.querySelector('[aria-label*="muted" i], [data-icon="mic-off"]'));
      const isSpeaking =
        lower.includes('speaking') ||
        lower.includes('talking');

      addParticipant(name, imgUrl, isMuted, isSpeaking, tile);
    });

    if (participants.length === 0) {
      rootScope.querySelectorAll('img').forEach((im) => {
        if (im.closest('#hm-call-overlay') || im.closest('#hm-top-dots-btn') || im.closest('[role="navigation"]')) return;
        const src = getHighestResImgUrl(im);
        if (!src) return;
        if (im.naturalWidth > 0 && im.naturalWidth < 40) return;
        const alt = (im.alt || '').trim();
        addParticipant(alt, src, false, false, im.closest('div'));
      });
    }

    return participants;
  }

  function removeMemberFromCall(participant) {
    if (!participant) return;
    showToast(`Removing ${participant.name}...`);

    let targetTile = participant.sourceTile;
    if (!targetTile || !document.body.contains(targetTile)) {
      const freshList = collectCallParticipants();
      const match = freshList.find((p) => p.key === participant.key || p.name === participant.name);
      targetTile = match ? match.sourceTile : null;
    }

    if (!targetTile) {
      showToast('Member tile not found in Messenger');
      return;
    }

    ['pointerover', 'mouseover', 'mouseenter'].forEach((evtType) => {
      targetTile.dispatchEvent(new MouseEvent(evtType, { bubbles: true, cancelable: true }));
    });

    setTimeout(() => {
      const tileButtons = targetTile.querySelectorAll('button, [role="button"]');
      let actionBtn = null;

      for (const b of tileButtons) {
        const lbl = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.innerText || '')).toLowerCase();
        if (lbl.includes('remove') || lbl.includes('kick')) {
          actionBtn = b;
          break;
        }
        if (lbl.includes('more') || lbl.includes('options') || lbl.includes('actions') || lbl.includes('menu')) {
          actionBtn = b;
        }
      }

      if (!actionBtn) {
        const listItems = document.querySelectorAll('[role="listitem"]');
        for (const li of listItems) {
          if (li.closest('#hm-call-overlay')) continue;
          if ((li.innerText || '').toLowerCase().includes(participant.name.toLowerCase())) {
            const btn = li.querySelector('button, [role="button"]');
            if (btn) {
              actionBtn = btn;
              break;
            }
          }
        }
      }

      if (!actionBtn) {
        showToast('Remove option not available (Host only)');
        return;
      }

      actionBtn.click();

      let attempts = 0;
      const pollMenu = setInterval(() => {
        attempts++;
        const menuItems = document.querySelectorAll('[role="menuitem"], [role="menu"] button, [role="dialog"] button');
        for (const item of menuItems) {
          if (item.closest('#hm-call-overlay')) continue;
          const txt = ((item.innerText || '') + ' ' + (item.getAttribute('aria-label') || '')).toLowerCase();
          if (txt.includes('remove') || txt.includes('kick')) {
            clearInterval(pollMenu);
            item.click();
            removedUntilMap.set(participant.key, Date.now() + 8000);
            lastRenderSignature = '';
            renderGrid();
            showToast(`Removed ${participant.name}`);

            setTimeout(() => {
              const confirmBtns = document.querySelectorAll('[role="dialog"] button, [role="dialog"] [role="button"]');
              for (const cb of confirmBtns) {
                if (cb.closest('#hm-call-overlay')) continue;
                const cTxt = (cb.innerText || '').toLowerCase().trim();
                if (cTxt === 'remove' || cTxt === 'confirm' || cTxt === 'yes') {
                  cb.click();
                  break;
                }
              }
            }, 200);
            return;
          }
        }
        if (attempts >= 8) {
          clearInterval(pollMenu);
          showToast('Remove option not found in menu');
        }
      }, 100);
    }, 100);
  }

  function renderGrid() {
    if (!overlayActive) return;
    const grid = document.getElementById('hm-grid');
    if (!grid) return;

    const list = collectCallParticipants();
    const sig = JSON.stringify(list.map((p) => [p.key, p.name, p.avatar, p.muted, p.speaking]));
    if (sig === lastRenderSignature) return;
    lastRenderSignature = sig;

    const total = list.length;
    const headerTitle = document.getElementById('hm-header-title');
    const headerSub = document.getElementById('hm-header-sub');
    if (headerTitle) {
      headerTitle.textContent = 'Group Call Members';
    }
    if (headerSub) {
      headerSub.textContent = total > 0 ? `${total} active in call` : 'Waiting for members...';
    }

    const prevScrollTop = grid.scrollTop;
    const frag = document.createDocumentFragment();

    if (total === 0) {
      const empty = document.createElement('div');
      empty.id = 'hm-empty-state';
      empty.textContent = 'No other members have joined this call yet.';
      frag.appendChild(empty);
    } else {
      list.forEach((p) => {
        const tile = document.createElement('div');
        tile.className = 'hm-tile' + (p.speaking ? ' hm-speaking' : '');

        const safeName = escapeHtml(p.name);
        const initial = escapeHtml((p.name || 'M').charAt(0).toUpperCase());
        const safeUrl = p.avatar ? escapeHtml(p.avatar) : '';

        tile.innerHTML = `
          ${safeUrl ? `
            <div class="hm-tile-bg" style="background-image: url(&quot;${safeUrl}&quot;);">
              <img class="hm-tile-bg-img" src="${safeUrl}" alt="" decoding="async" loading="eager">
            </div>
          ` : ''}
          <div class="hm-tile-scrim"></div>
          ${p.muted ? `<div class="hm-muted-badge" title="Muted">${ICONS.micOff.replace('width="22" height="22"', 'width="14" height="14"')}</div>` : ''}
          <div class="hm-tile-inner">
            <div class="hm-avatar-box">
              <div class="hm-avatar-wrap">
                <div class="hm-avatar-circle">
                  ${safeUrl ? `<img class="hm-avatar-img" src="${safeUrl}" alt="${safeName}" decoding="async" loading="eager">` : initial}
                </div>
              </div>
            </div>
          </div>
          <div class="hm-tile-footer">
            <div class="hm-tile-name" title="${safeName}">${safeName}</div>
            <button class="hm-tile-dots-btn" type="button" aria-label="Remove ${safeName}" title="Remove from call">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                <circle cx="5" cy="12" r="2.2"></circle>
                <circle cx="12" cy="12" r="2.2"></circle>
                <circle cx="19" cy="12" r="2.2"></circle>
              </svg>
            </button>
          </div>
        `;

        const bgImgEl = tile.querySelector('.hm-tile-bg-img');
        if (bgImgEl) {
          bgImgEl.addEventListener('error', () => {
            bgImgEl.style.display = 'none';
          }, { once: true });
        }

        const imgEl = tile.querySelector('.hm-avatar-img');
        if (imgEl) {
          imgEl.addEventListener('error', () => {
            const circle = imgEl.parentElement;
            if (circle) circle.textContent = p.name.charAt(0).toUpperCase();
          }, { once: true });
        }

        const dotsBtn = tile.querySelector('.hm-tile-dots-btn');
        if (dotsBtn) {
          dotsBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            removeMemberFromCall(p);
          });
        }

        frag.appendChild(tile);
      });
    }

    grid.innerHTML = '';
    grid.appendChild(frag);
    grid.scrollTop = prevScrollTop;
  }

  function scheduleRender() {
    if (renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      harvestAvatars();
      if (overlayActive) {
        renderGrid();
        syncControlStates();
      }
    }, 220);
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
      ensureMediaPlaying();
      harvestAvatars();
      renderGrid();
      syncControlStates();
    }
  }

  window.__hmToggleOverlay = toggleOverlay;

  function tick() {
    injectStyles();
    createOverlayElements();
    harvestAvatars();

    const inCall = isInCall();
    const btn = document.getElementById('hm-top-dots-btn');
    if (btn) {
      btn.style.display = inCall ? 'flex' : 'none';
    }
    if (inCall) {
      ensureMediaPlaying();
    }
    if (!inCall && overlayActive) {
      toggleOverlay(false);
    }
    if (overlayActive) {
      renderGrid();
      syncControlStates();
    }
  }

  setInterval(tick, 900);

  const observer = new MutationObserver((mutations) => {
    const hasExternalChange = mutations.some((m) => {
      const target = m.target;
      return !(target && target.closest && (target.closest('#hm-call-overlay') || target.closest('#hm-top-dots-btn')));
    });
    if (hasExternalChange) {
      scheduleRender();
    }
  });

  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }
})();

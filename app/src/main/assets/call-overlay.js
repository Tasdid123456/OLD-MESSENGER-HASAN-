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

  const avatarCache = new Map(); // name -> { url, score }
  const removedUntilMap = new Map();
  const reactAvatarWeakMap = new WeakMap(); // img -> { src, url }
  let overlayActive = false;
  let minimizedMode = false;
  let lastRenderSignature = '';
  let speakerOn = false; // false = Quiet/Normal, 1st tap -> true (Loud), 2nd tap -> false (Quiet)
  let speakerUserToggled = false;
  let renderTimer = null;
  let toastTimer = null;
  let keepAliveCtx = null;
  let keepAliveStarted = false;
  let visibilityGuarded = false;
  let currentActionParticipant = null;
  let cachedGroupName = '';
  let lastThreadKey = '';
  let autoOpenedPeopleDrawer = false;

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

  function clampMiniBarPosition() {
    const bar = document.getElementById('hm-mini-bar');
    if (!bar || bar.style.display === 'none') return;
    if (bar.style.left && bar.style.left !== 'auto') {
      const leftVal = parseFloat(bar.style.left) || 8;
      const topVal = parseFloat(bar.style.top) || 64;
      bar.style.left = Math.max(8, Math.min(window.innerWidth - bar.offsetWidth - 8, leftVal)) + 'px';
      bar.style.top = Math.max(8, Math.min(window.innerHeight - bar.offsetHeight - 8, topVal)) + 'px';
    }
  }

  // Keep WebRTC call alive when Android Home button is pressed or WebView goes background
  function installBackgroundCallGuard() {
    if (visibilityGuarded) return;
    visibilityGuarded = true;

    try {
      const origHiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
      const origVisDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');

      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: function () {
          if (isInCall()) return false;
          return origHiddenDesc && origHiddenDesc.get ? origHiddenDesc.get.call(this) : false;
        }
      });

      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: function () {
          if (isInCall()) return 'visible';
          return origVisDesc && origVisDesc.get ? origVisDesc.get.call(this) : 'visible';
        }
      });
    } catch (e) {}

    const blockIfInCall = (e) => {
      if (isInCall()) {
        e.stopImmediatePropagation();
        ensureMediaPlaying();
        activateMediaSession();
        if (overlayActive && !minimizedMode && (window.innerHeight < 300 || window.innerWidth < 300)) {
          setMinimized(true);
        }
      }
    };

    document.addEventListener('visibilitychange', blockIfInCall, true);
    document.addEventListener('webkitvisibilitychange', blockIfInCall, true);
    window.addEventListener('pagehide', () => {
      if (isInCall()) ensureMediaPlaying();
    }, true);
    window.addEventListener('blur', () => {
      if (isInCall()) {
        ensureMediaPlaying();
        setTimeout(ensureMediaPlaying, 250);
      }
    }, true);
    window.addEventListener('focus', () => {
      if (isInCall()) ensureMediaPlaying();
    }, true);
    window.addEventListener('resize', () => {
      clampMiniBarPosition();
      if (!isInCall()) return;
      if (overlayActive && window.innerHeight < 280 && !minimizedMode) {
        setMinimized(true);
      }
    });
  }

  function startAudioKeepAlive() {
    if (keepAliveStarted) {
      if (keepAliveCtx && keepAliveCtx.state === 'suspended') {
        keepAliveCtx.resume().catch(() => {});
      }
      return;
    }
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      keepAliveCtx = new AudioCtx();
      const osc = keepAliveCtx.createOscillator();
      const gain = keepAliveCtx.createGain();
      gain.gain.value = 0.00001; // Inaudible signal to keep Android WebView audio thread awake
      osc.frequency.value = 1;
      osc.connect(gain);
      gain.connect(keepAliveCtx.destination);
      osc.start();
      keepAliveStarted = true;
    } catch (e) {}
  }

  function activateMediaSession() {
    try {
      if ('mediaSession' in navigator) {
        const gName = cachedGroupName || 'Group Voice/Video Call';
        if (window.MediaMetadata) {
          if (!navigator.mediaSession.metadata || navigator.mediaSession.metadata.title !== gName) {
            navigator.mediaSession.metadata = new MediaMetadata({
              title: gName,
              artist: 'Messenger Call Active',
              album: 'Active Call'
            });
          }
        }
        navigator.mediaSession.playbackState = 'playing';
      }
    } catch (e) {}
  }

  function applySpeakerOutputState(forceHardwareCall) {
    if (forceHardwareCall) {
      try {
        if (window.Android && typeof window.Android.setSpeakerphoneOn === 'function') {
          window.Android.setSpeakerphoneOn(speakerOn);
        }
      } catch (e) {}
    }

    if (!speakerUserToggled) return;

    const targetVolume = speakerOn ? 1.0 : 0.25;
    document.querySelectorAll('audio, video').forEach((m) => {
      if (m.closest('#hm-call-overlay')) {
        if (m.tagName === 'VIDEO') m.muted = true;
        return;
      }
      const isRemoteAudioEl =
        m.tagName === 'AUDIO' ||
        (m.srcObject && typeof m.srcObject.getAudioTracks === 'function' && m.srcObject.getAudioTracks().length > 0);
      if (isRemoteAudioEl && (m.srcObject || m.src)) {
        m.muted = false;
        try {
          m.volume = targetVolume;
        } catch (e) {}
        if (m.paused && m.readyState >= 2) {
          m.play().catch(() => {});
        }
      }
    });
  }

  // Keep WebRTC media elements playing smoothly in Android WebView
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
      if (speakerUserToggled) {
        applySpeakerOutputState(false);
      }
      if (keepAliveCtx && keepAliveCtx.state === 'suspended') {
        keepAliveCtx.resume().catch(() => {});
      }
    } catch (e) {}
  }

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

  // Upgrade unsigned / Graph API URLs up to 8K (7680px) safely while preserving original as fallback
  function buildHighResUrlInfo(url) {
    if (!url || !isValidProfileImgUrl(url)) return { primary: '', fallback: '' };
    let upgraded = url;
    try {
      if (url.includes('graph.facebook.com') && url.includes('/picture')) {
        const u = new URL(url);
        u.searchParams.set('width', '7680');
        u.searchParams.set('height', '7680');
        upgraded = u.toString();
      } else if (
        (url.includes('fbcdn.net') || url.includes('scontent')) &&
        !url.includes('oh=') &&
        !url.includes('_nc_ohc=')
      ) {
        upgraded = url
          .replace(/([/_])p\d+x\d+/gi, '$1p7680x7680')
          .replace(/([/_])s\d+x\d+/gi, '$1s7680x7680');
      }
    } catch (e) {}
    return { primary: upgraded, fallback: url };
  }

  function scoreImageQuality(url, naturalW, naturalH) {
    let score = 0;
    if (naturalW > 0 && naturalH > 0) {
      score = Math.max(score, naturalW * naturalH);
    }
    if (url) {
      const dimMatch = url.match(/(?:p|s)(\d+)x(\d+)/i);
      if (dimMatch) {
        score = Math.max(score, parseInt(dimMatch[1], 10) * parseInt(dimMatch[2], 10));
      }
      const wMatch = url.match(/[?&]width=(\d+)/i);
      if (wMatch) {
        const w = parseInt(wMatch[1], 10);
        score = Math.max(score, w * w);
      }
      if (!url.match(/(?:p|s)(?:24|32|40|48|50|60|64|80|100)x/i) && score === 0) {
        score = 640000;
      }
    }
    return score || 1000;
  }

  // Pick the highest resolution URL from img srcset without altering signed query params
  function getHighestResImgUrl(img) {
    if (!img) return '';
    let bestUrl = img.currentSrc || img.src || img.getAttribute('data-src') || '';
    let maxScore = scoreImageQuality(bestUrl, img.naturalWidth || 0, img.naturalHeight || 0);

    const srcset = img.getAttribute('srcset');
    if (srcset) {
      srcset.split(',').forEach((entry) => {
        const parts = entry.trim().split(/\s+/);
        const url = parts[0];
        if (!isValidProfileImgUrl(url)) return;
        const descriptor = parts[1] || '1x';
        let score = 1;
        if (descriptor.endsWith('w')) {
          const w = parseInt(descriptor, 10) || 1;
          score = w * w;
        } else if (descriptor.endsWith('x')) {
          const mul = parseFloat(descriptor) || 1;
          score = mul * mul * 40000;
        }
        score = Math.max(score, scoreImageQuality(url, 0, 0));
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
      .replace(/^(actions|more options|options|menu)\s+for\s+/i, '')
      .replace(/\((you|host|co-host|muted)\)/gi, '')
      .replace(/\b(is speaking|is talking|is muted|muted|unmuted|video is off|camera off|pin|unpin|more options|actions for)\b/gi, '')
      .replace(/'s\s*(video|camera|audio|screen)$/i, '')
      .trim();
  }

  function isGenericName(name) {
    if (!name) return true;
    const lower = name.toLowerCase().trim();
    const blockedExact = [
      'participant', 'participants', 'video', 'call', 'group call', 'messenger',
      'connecting', 'connecting...', 'are you speaking?', 'are you speaking',
      'calling', 'calling...', 'ringing', 'ringing...', 'waiting', 'waiting...',
      'joining', 'joining...', 'reconnecting', 'reconnecting...', 'you', 'me',
      'toggle call grid', 'more options', 'people', 'in call', 'invited',
      'add people', 'invite people', 'copy link', 'share link', 'host', 'co-host',
      'speaking', 'muted', 'presenting', 'sharing screen',
      'মানুষ', 'অংশগ্রহণকারী', 'সদস্য'
    ];
    if (blockedExact.includes(lower)) return true;
    if (
      lower.includes('connecting') ||
      lower.includes('are you speaking') ||
      lower.includes('participants') ||
      lower.includes('waiting for') ||
      lower.includes('waiting to join') ||
      lower.includes('call controls') ||
      lower.includes('add people') ||
      lower.includes('invite people') ||
      lower.includes('copy link') ||
      lower.includes('no one else') ||
      lower.startsWith('in call') ||
      /^\+\d+/.test(lower) ||
      lower.length < 2
    ) {
      return true;
    }
    return false;
  }

  function cleanGroupTitle(raw) {
    if (!raw) return '';
    return raw
      .replace(/\s+/g, ' ')
      .replace(/^\(\d+\+?\)\s*/, '')
      .replace(/\s*[|\-–•]\s*(Messenger|Facebook)$/i, '')
      .replace(/^(Messenger|Facebook)\s*[|\-–•]\s*/i, '')
      .replace(/^(Conversation titled|Conversation with|Chat with|Group call with|Video call with|Audio call with|Voice call with|Call with|Active call with)\s+/i, '')
      .trim();
  }

  function isValidGroupName(name) {
    if (!name) return false;
    const clean = cleanGroupTitle(name);
    if (!clean || clean.length < 1 || clean.length > 90) return false;
    const lower = clean.toLowerCase();
    const blocked = [
      'messenger', 'facebook', 'group call', 'group call members', 'call',
      'video call', 'audio call', 'voice call', 'incoming call',
      'calling', 'calling...', 'ringing', 'ringing...', 'connecting', 'connecting...',
      'reconnecting', 'waiting', 'people', 'participants', 'in call', 'in this call',
      'chats', 'chat', 'messages', 'notifications', 'menu', 'settings',
      'search', 'search messenger', 'more options', "you're in a call",
      'are you speaking?', 'are you speaking', 'toggle call grid',
      'end call', 'leave call', 'mute', 'unmute', 'close', 'minimize', 'maximize',
      'hd', 'live', 'active', 'active now'
    ];
    if (blocked.includes(lower)) return false;
    if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(lower)) return false;
    if (/^\d+\s*(active|people|participants|members)/i.test(lower)) return false;
    if (lower.includes('are you speaking') || lower.includes('waiting for') || lower.includes('no one else')) return false;
    return true;
  }

  function findCallRoot() {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
    for (const d of dialogs) {
      if (d.closest('#hm-call-overlay')) continue;
      const btns = Array.from(d.querySelectorAll('button, [role="button"]'));
      const hasCallBtn = btns.some((b) => {
        const lbl = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.innerText || '')).toLowerCase();
        return lbl.includes('leave call') || lbl.includes('end call') || lbl.includes('hang up') || lbl.includes('কল ছাড়ুন') || lbl.includes('কল শেষ');
      });
      if (hasCallBtn || d.querySelector('video')) {
        return d;
      }
    }
    const main = document.querySelector('[role="main"]');
    if (main) {
      const btns = Array.from(main.querySelectorAll('button, [role="button"]'));
      const hasCallBtn = btns.some((b) => {
        const lbl = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.innerText || '')).toLowerCase();
        return lbl.includes('leave call') || lbl.includes('end call') || lbl.includes('hang up') || lbl.includes('কল ছাড়ুন') || lbl.includes('কল শেষ');
      });
      if (hasCallBtn || main.querySelector('video')) {
        return main;
      }
    }
    return document.body;
  }

  function detectGroupName() {
    const threadMatch = location.pathname.match(/\/(?:t|groupcall|call)\/([^/?#]+)/i);
    const threadKey = threadMatch ? threadMatch[1] : location.pathname;
    if (threadKey && threadKey !== lastThreadKey) {
      if (location.pathname.includes('/t/') && lastThreadKey) {
        cachedGroupName = '';
      }
      lastThreadKey = threadKey;
    }

    const candidates = [];
    const callRoot = findCallRoot();

    // 1. Call root aria-label (e.g., "Video call with Group Name")
    if (callRoot && callRoot !== document.body) {
      const aria = callRoot.getAttribute('aria-label') || '';
      if (aria) candidates.push(aria);
    }

    // 2. Main thread aria-label & heading (preserves exact Messenger group name)
    const main = document.querySelector('[role="main"]');
    if (main) {
      const mainAria = main.getAttribute('aria-label') || '';
      if (mainAria) candidates.push(mainAria);

      const mainHeadings = main.querySelectorAll('h1, h2, [role="heading"], a[href*="/t/"] span');
      for (const mh of mainHeadings) {
        if (
          mh.closest('#hm-call-overlay') ||
          mh.closest('[role="gridcell"]') ||
          mh.closest('[role="listitem"]') ||
          mh.closest('[role="navigation"]')
        ) {
          continue;
        }
        const rect = mh.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0 && rect.top < 170) {
          const txt = (mh.innerText || mh.textContent || '').trim();
          if (txt) candidates.push(txt);
        }
      }
    }

    // 3. Top headings inside active call UI
    if (callRoot) {
      const headings = callRoot.querySelectorAll('h1, h2, h3, [role="heading"]');
      for (const h of headings) {
        if (
          h.closest('#hm-call-overlay') ||
          h.closest('[role="gridcell"]') ||
          h.closest('[role="listitem"]') ||
          h.closest('button, [role="button"]') ||
          h.closest('[role="navigation"]')
        ) {
          continue;
        }
        const rect = h.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0 && rect.top < 240) {
          const txt = (h.innerText || h.textContent || '').trim();
          if (txt) candidates.push(txt);
        }
      }
    }

    // 4. Document title (e.g., "Group Name | Messenger")
    if (document.title) {
      candidates.push(document.title);
    }

    // 5. Fallback: top-bar span[dir="auto"] inside callRoot (in case Messenger doesn't use h1/h2 in groupcall)
    if (callRoot) {
      const spans = callRoot.querySelectorAll('span[dir="auto"]');
      for (const sp of spans) {
        if (
          sp.closest('#hm-call-overlay') ||
          sp.closest('[role="gridcell"]') ||
          sp.closest('[role="listitem"]') ||
          sp.closest('button, [role="button"]') ||
          sp.closest('[role="navigation"]')
        ) {
          continue;
        }
        const rect = sp.getBoundingClientRect();
        if (rect.width > 20 && rect.height > 12 && rect.height < 48 && rect.top >= 0 && rect.top < 110) {
          const txt = (sp.innerText || sp.textContent || '').trim();
          if (txt) candidates.push(txt);
        }
      }
    }

    for (const raw of candidates) {
      const cleaned = cleanGroupTitle(raw);
      if (isValidGroupName(cleaned)) {
        cachedGroupName = cleaned;
        return cleaned;
      }
    }

    return cachedGroupName || 'Group Call';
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

    const quality = Math.max(scoreHint || 0, scoreImageQuality(url, 0, 0));
    const prev = avatarCache.get(cleanName);
    if (!prev || quality > prev.score) {
      avatarCache.set(cleanName, { url, score: quality });
    }
  }

  function lookupCachedAvatar(cleanName) {
    if (!cleanName || isGenericName(cleanName)) return '';
    if (avatarCache.has(cleanName)) return avatarCache.get(cleanName).url;
    const targetLower = cleanName.toLowerCase();
    for (const [k, v] of avatarCache.entries()) {
      if (k.toLowerCase() === targetLower) return v.url;
    }
    const matches = [];
    for (const [k, v] of avatarCache.entries()) {
      const kl = k.toLowerCase();
      if (kl.startsWith(targetLower + ' ') || targetLower.startsWith(kl + ' ')) {
        matches.push(v.url);
      }
    }
    return matches.length === 1 ? matches[0] : '';
  }

  function findHigherResFromReactProps(el) {
    const srcNow = el.currentSrc || el.src || '';
    const cached = reactAvatarWeakMap.get(el);
    if (cached && cached.src === srcNow) {
      return cached.url;
    }

    let found = '';
    try {
      const key = Object.keys(el).find((k) => k.startsWith('__reactProps$') || k.startsWith('__reactFiber$'));
      if (key) {
        const visited = new Set();
        function scan(obj, depth) {
          if (!obj || typeof obj !== 'object' || depth > 3 || visited.has(obj)) return;
          visited.add(obj);
          for (const k of Object.keys(obj)) {
            const val = obj[k];
            if (typeof val === 'string' && isValidProfileImgUrl(val)) {
              if (!found || scoreImageQuality(val, 0, 0) > scoreImageQuality(found, 0, 0)) {
                found = val;
              }
            } else if (val && typeof val === 'object' && depth < 3) {
              scan(val, depth + 1);
            }
          }
        }
        scan(el[key], 0);
      }
    } catch (e) {}

    reactAvatarWeakMap.set(el, { src: srcNow, url: found });
    return found;
  }

  function harvestAvatars() {
    const imgs = document.querySelectorAll('img');
    imgs.forEach((img) => {
      if (img.closest('#hm-call-overlay') || img.closest('#hm-top-dots-btn') || img.closest('#hm-mini-bar')) return;
      let src = getHighestResImgUrl(img);
      if (!src) return;
      if (img.naturalWidth > 0 && img.naturalWidth < 24) return;

      const reactUrl = findHigherResFromReactProps(img);
      if (reactUrl && scoreImageQuality(reactUrl, 0, 0) > scoreImageQuality(src, img.naturalWidth, img.naturalHeight)) {
        src = reactUrl;
      }

      const label =
        (img.alt || '').trim() ||
        (img.getAttribute('aria-label') || '').trim() ||
        (img.closest('[aria-label]')?.getAttribute('aria-label') || '').trim();

      const area = (img.naturalWidth || 60) * (img.naturalHeight || 60);
      saveAvatarToCache(label, src, area);
    });

    const svgImgs = document.querySelectorAll('svg image');
    svgImgs.forEach((svgImg) => {
      if (svgImg.closest('#hm-call-overlay') || svgImg.closest('#hm-mini-bar')) return;
      const href = svgImg.getAttribute('xlink:href') || svgImg.getAttribute('href') || '';
      if (!isValidProfileImgUrl(href)) return;
      const aria = (svgImg.closest('[aria-label]')?.getAttribute('aria-label') || '').trim();
      saveAvatarToCache(aria, href, 6400);
    });

    document.querySelectorAll('[style*="background-image"]').forEach((el) => {
      if (el.closest('#hm-call-overlay') || el.closest('#hm-top-dots-btn') || el.closest('#hm-mini-bar')) return;
      const bgUrl = extractBgUrl(el);
      if (!isValidProfileImgUrl(bgUrl)) return;
      const aria = (
        (el.getAttribute('aria-label') || '') ||
        (el.closest('[aria-label]')?.getAttribute('aria-label') || '')
      ).trim();
      saveAvatarToCache(aria, bgUrl, 6400);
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

      /* Minimized floating pill so call list minimizes cleanly & stays active */
      #hm-mini-bar {
        position: fixed;
        top: 64px;
        right: 12px;
        display: none;
        align-items: center;
        gap: 7px;
        padding: 7px 9px 7px 12px;
        border-radius: 999px;
        background: rgba(14, 18, 26, 0.95);
        border: 1px solid rgba(40, 199, 111, 0.58);
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.65);
        color: #ffffff;
        z-index: 2147483646;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        touch-action: none;
        user-select: none;
      }
      .hm-mini-dot {
        width: 9px;
        height: 9px;
        border-radius: 50%;
        background: #28c76f;
        box-shadow: 0 0 8px #28c76f;
        flex-shrink: 0;
      }
      #hm-mini-text {
        font-size: 12.5px;
        font-weight: 600;
        white-space: nowrap;
        cursor: pointer;
        padding-right: 2px;
        max-width: 150px;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .hm-mini-icon-btn {
        width: 30px;
        height: 30px;
        border-radius: 50%;
        border: none;
        background: rgba(255, 255, 255, 0.14);
        color: #ffffff;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        padding: 0;
        -webkit-tap-highlight-color: transparent;
      }
      .hm-mini-icon-btn.hm-mini-on {
        background: #ffffff;
        color: #111111;
      }
      .hm-mini-icon-btn.hm-mini-expand {
        background: #28c76f;
        color: #08120c;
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
        min-height: 60px;
        padding: 10px 64px 10px 12px;
        display: flex;
        align-items: center;
        gap: 10px;
        background: #0b0e14;
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
        box-sizing: border-box;
        z-index: 5;
      }

      .hm-hdr-btn {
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
        align-items: flex-start;
        text-align: left;
        min-width: 0;
        flex: 1;
      }
      #hm-header-title {
        width: 100%;
        color: #ffffff;
        font-size: 16px;
        font-weight: 700;
        line-height: 1.25;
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

      /* Smooth vertical scroll container for 50+ participants */
      #hm-grid {
        flex: 1 1 0%;
        min-height: 0;
        width: 100%;
        box-sizing: border-box;
        padding: 10px;
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        grid-auto-rows: max-content;
        gap: 10px;
        align-content: start;
        overflow-y: scroll;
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

      /* Unbreakable card sizing across all Android WebViews */
      .hm-tile {
        position: relative;
        width: 100%;
        height: auto;
        border-radius: 16px;
        overflow: hidden;
        background: linear-gradient(155deg, #1d2331 0%, #10141d 100%);
        border: 1px solid rgba(255, 255, 255, 0.14);
        box-shadow: 0 6px 16px rgba(0, 0, 0, 0.48);
        box-sizing: border-box;
        isolation: isolate;
      }
      .hm-tile::before {
        content: "";
        display: block;
        width: 100%;
        padding-top: 118%;
      }
      .hm-tile.hm-speaking {
        border: 2px solid #28c76f;
        box-shadow: 0 0 0 1px rgba(40, 199, 111, 0.35), 0 8px 20px rgba(0, 0, 0, 0.55);
      }

      /* Live Video Layer inside Call Box */
      .hm-tile-video {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        object-fit: cover;
        object-position: center;
        z-index: 2;
        display: none;
        background: #000000;
        pointer-events: none;
      }
      .hm-tile.hm-has-video .hm-tile-video {
        display: block;
      }
      .hm-tile.hm-has-video .hm-tile-inner,
      .hm-tile.hm-has-video .hm-tile-bg {
        display: none;
      }
      .hm-tile-video.hm-mirror {
        transform: scaleX(-1);
      }

      /* High-quality background profile rendering */
      .hm-tile-bg {
        position: absolute;
        inset: 0;
        z-index: 0;
        overflow: hidden;
        pointer-events: none;
      }
      .hm-tile-bg-img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        object-position: center;
        display: block;
        filter: brightness(0.76) contrast(1.08) saturate(1.1);
        image-rendering: -webkit-optimize-contrast;
        backface-visibility: hidden;
      }
      .hm-tile-scrim {
        position: absolute;
        inset: 0;
        z-index: 3;
        pointer-events: none;
        background: linear-gradient(to bottom, rgba(0,0,0,0.12) 0%, rgba(0,0,0,0.18) 58%, rgba(0,0,0,0.78) 100%);
      }

      .hm-tile-inner {
        position: absolute;
        inset: 0;
        z-index: 3;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        padding: 10px 8px 42px 8px;
        box-sizing: border-box;
      }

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
        backface-visibility: hidden;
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
        z-index: 4;
      }

      .hm-tile-name {
        flex: 1;
        min-width: 0;
        color: #ffffff;
        font-size: 12px;
        font-weight: 600;
        line-height: 1.25;
        background: rgba(0, 0, 0, 0.65);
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
        background: rgba(0, 0, 0, 0.65);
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
        background: #28c76f;
        color: #000000;
        border-color: #28c76f;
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
        display: none;
        align-items: center;
        justify-content: center;
        z-index: 4;
        box-shadow: 0 2px 6px rgba(0, 0, 0, 0.5);
      }
      .hm-tile.hm-is-muted .hm-muted-badge {
        display: flex;
      }

      .hm-video-badge {
        position: absolute;
        top: 8px;
        left: 8px;
        padding: 2px 7px;
        border-radius: 8px;
        background: rgba(40, 199, 111, 0.88);
        color: #06140c;
        font-size: 10px;
        font-weight: 700;
        letter-spacing: 0.4px;
        z-index: 4;
        display: none;
      }
      .hm-tile.hm-has-video .hm-video-badge {
        display: inline-block;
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

      /* Tile 3-Dots Action Sheet (Mute / Remove) */
      #hm-action-backdrop {
        position: absolute;
        inset: 0;
        background: rgba(0, 0, 0, 0.65);
        z-index: 20;
        display: none;
        align-items: flex-end;
        justify-content: center;
        padding: 14px;
        box-sizing: border-box;
      }
      #hm-action-backdrop.hm-open {
        display: flex;
      }
      #hm-action-sheet {
        width: 100%;
        max-width: 420px;
        background: #141923;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 18px;
        padding: 14px;
        box-sizing: border-box;
        box-shadow: 0 12px 30px rgba(0, 0, 0, 0.75);
      }
      #hm-action-title {
        color: #ffffff;
        font-size: 15px;
        font-weight: 700;
        text-align: center;
        padding: 4px 8px 12px 8px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.1);
        margin-bottom: 10px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .hm-sheet-btn {
        width: 100%;
        padding: 13px 14px;
        border-radius: 12px;
        border: none;
        background: rgba(255, 255, 255, 0.08);
        color: #ffffff;
        font-size: 14px;
        font-weight: 600;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        cursor: pointer;
        margin-bottom: 8px;
        -webkit-tap-highlight-color: transparent;
      }
      .hm-sheet-btn:last-child {
        margin-bottom: 0;
      }
      .hm-sheet-btn.hm-sheet-danger {
        background: rgba(234, 38, 38, 0.2);
        color: #ff6b6b;
        border: 1px solid rgba(234, 38, 38, 0.4);
      }
      .hm-sheet-btn.hm-sheet-cancel {
        background: rgba(255, 255, 255, 0.04);
        color: rgba(255, 255, 255, 0.72);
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
    speakerLoud: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>`,
    speakerQuiet: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>`,
    endCall: `<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><path d="M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .39-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85-.18.18-.43.28-.7.28-.28 0-.53-.11-.71-.29L.29 13.08a.996.996 0 0 1 0-1.41C2.98 8.99 7.26 7 12 7s9.02 1.99 11.71 4.67c.39.39.39 1.02 0 1.41l-2.48 2.48c-.18.18-.43.29-.71.29-.27 0-.52-.11-.7-.28-.79-.74-1.69-1.36-2.67-1.85-.33-.16-.56-.5-.56-.9v-3.1C15.15 9.25 13.6 9 12 9z"/></svg>`
  };

  function makeMiniBarDraggable(bar) {
    let startX = 0, startY = 0, origLeft = 0, origTop = 0, dragging = false;
    bar.addEventListener('touchstart', (e) => {
      if (e.target.closest('button')) return;
      const t = e.touches[0];
      const rect = bar.getBoundingClientRect();
      startX = t.clientX;
      startY = t.clientY;
      origLeft = rect.left;
      origTop = rect.top;
      dragging = true;
    }, { passive: true });

    bar.addEventListener('touchmove', (e) => {
      if (!dragging) return;
      const t = e.touches[0];
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      bar.style.right = 'auto';
      bar.style.left = Math.max(8, Math.min(window.innerWidth - bar.offsetWidth - 8, origLeft + dx)) + 'px';
      bar.style.top = Math.max(8, Math.min(window.innerHeight - bar.offsetHeight - 8, origTop + dy)) + 'px';
    }, { passive: true });

    bar.addEventListener('touchend', () => {
      dragging = false;
    });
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
      ensureMediaPlaying();
      startAudioKeepAlive();
      activateMediaSession();
      if (minimizedMode) {
        setMinimized(false);
      } else {
        toggleOverlay(!overlayActive);
      }
    });
    document.body.appendChild(btn);

    const miniBar = document.createElement('div');
    miniBar.id = 'hm-mini-bar';
    miniBar.innerHTML = `
      <span class="hm-mini-dot"></span>
      <span id="hm-mini-text">Call Active</span>
      <button class="hm-mini-icon-btn" id="hm-mini-mic" title="Mic">${ICONS.micOn.replace('width="22" height="22"', 'width="15" height="15"')}</button>
      <button class="hm-mini-icon-btn" id="hm-mini-spk" title="Speaker">${ICONS.speakerQuiet.replace('width="22" height="22"', 'width="15" height="15"')}</button>
      <button class="hm-mini-icon-btn hm-mini-expand" id="hm-mini-expand" title="Expand">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="15 3 21 3 21 9"></polyline>
          <polyline points="9 21 3 21 3 15"></polyline>
          <line x1="21" y1="3" x2="14" y2="10"></line>
          <line x1="3" y1="21" x2="10" y2="14"></line>
        </svg>
      </button>
    `;
    document.body.appendChild(miniBar);
    makeMiniBarDraggable(miniBar);

    document.getElementById('hm-mini-text').addEventListener('click', () => setMinimized(false));
    document.getElementById('hm-mini-expand').addEventListener('click', () => setMinimized(false));
    document.getElementById('hm-mini-mic').addEventListener('click', (e) => {
      e.stopPropagation();
      document.getElementById('hm-btn-mic')?.click();
    });
    document.getElementById('hm-mini-spk').addEventListener('click', (e) => {
      e.stopPropagation();
      document.getElementById('hm-btn-speaker')?.click();
    });

    const overlay = document.createElement('div');
    overlay.id = 'hm-call-overlay';
    overlay.innerHTML = `
      <div id="hm-top-header">
        <button class="hm-hdr-btn" id="hm-back-btn" aria-label="Back">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="15 18 9 12 15 6"></polyline>
          </svg>
        </button>
        <div id="hm-header-text">
          <div id="hm-header-title">Group Call</div>
          <div id="hm-header-sub">0 active in call</div>
        </div>
        <button class="hm-hdr-btn" id="hm-min-btn" aria-label="Minimize Call List" title="Minimize">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
            <line x1="5" y1="12" x2="19" y2="12"></line>
          </svg>
        </button>
      </div>
      <div id="hm-toast"></div>
      <div id="hm-grid"></div>
      <div id="hm-controls">
        <button class="hm-ctrl-btn hm-btn-off" id="hm-btn-cam" title="Camera">${ICONS.camOff}</button>
        <button class="hm-ctrl-btn hm-btn-off" id="hm-btn-mic" title="Microphone">${ICONS.micOn}</button>
        <button class="hm-ctrl-btn hm-btn-off" id="hm-btn-speaker" title="Speaker">${ICONS.speakerQuiet}</button>
        <button class="hm-ctrl-btn hm-end" id="hm-btn-end" title="End Call">${ICONS.endCall}</button>
      </div>
      <div id="hm-action-backdrop">
        <div id="hm-action-sheet">
          <div id="hm-action-title">Member Options</div>
          <button class="hm-sheet-btn" id="hm-sheet-mute-btn" type="button">Mute in Call</button>
          <button class="hm-sheet-btn hm-sheet-danger" id="hm-sheet-remove-btn" type="button">Remove from Call</button>
          <button class="hm-sheet-btn hm-sheet-cancel" id="hm-sheet-cancel-btn" type="button">Cancel</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    // Ensure background Messenger handlers cannot block vertical scroll on 50+ profiles
    const gridEl = document.getElementById('hm-grid');
    if (gridEl) {
      gridEl.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
      gridEl.addEventListener('touchmove', (e) => e.stopPropagation(), { passive: true });
      gridEl.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });
    }

    document.getElementById('hm-back-btn').addEventListener('click', (e) => {
      e.preventDefault();
      toggleOverlay(false);
    });

    document.getElementById('hm-min-btn').addEventListener('click', (e) => {
      e.preventDefault();
      setMinimized(true);
    });

    document.getElementById('hm-btn-cam').addEventListener('click', () => {
      ensureMediaPlaying();
      const clicked = clickRealButton(['turn on camera', 'turn off camera', 'camera', 'video', 'ক্যামেরা', 'ভিডিও'], ['screen', 'participant']);
      showToast(clicked ? 'Camera toggled' : 'Camera button not found');
      setTimeout(syncControlStates, 180);
    });

    document.getElementById('hm-btn-mic').addEventListener('click', () => {
      ensureMediaPlaying();
      const clicked = clickRealButton(['mute microphone', 'unmute microphone', 'mute', 'unmute', 'microphone', 'মিউট', 'আনমিউট', 'মাইক্রোফোন'], ['speaker', 'is muted', 'participant']);
      showToast(clicked ? 'Microphone toggled' : 'Mic button not found');
      setTimeout(syncControlStates, 180);
    });

    // 1st tap -> Loud Speaker, 2nd tap -> Quiet / Low volume
    document.getElementById('hm-btn-speaker').addEventListener('click', () => {
      speakerUserToggled = true;
      speakerOn = !speakerOn;
      applySpeakerOutputState(true);
      syncControlStates();
      showToast(speakerOn ? 'Speaker: Loud (High)' : 'Speaker: Quiet (Low)');
    });

    document.getElementById('hm-btn-end').addEventListener('click', () => {
      clickRealButton(['leave call', 'end call', 'hang up', 'leave', 'decline', 'কল ছাড়ুন', 'কল শেষ', 'কল কাটুন'], ['participant']);
      setMinimized(false);
      toggleOverlay(false);
    });

    const backdrop = document.getElementById('hm-action-backdrop');
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeTileActionMenu();
    });
    document.getElementById('hm-sheet-cancel-btn').addEventListener('click', closeTileActionMenu);
    document.getElementById('hm-sheet-mute-btn').addEventListener('click', () => {
      const p = currentActionParticipant;
      closeTileActionMenu();
      if (p) performTileAction(p, 'mute');
    });
    document.getElementById('hm-sheet-remove-btn').addEventListener('click', () => {
      const p = currentActionParticipant;
      closeTileActionMenu();
      if (p) performTileAction(p, 'remove');
    });
  }

  function setMinimized(min) {
    closeTileActionMenu();
    minimizedMode = min;
    const overlay = document.getElementById('hm-call-overlay');
    const miniBar = document.getElementById('hm-mini-bar');
    if (min) {
      overlayActive = false;
      window.__hmOverlayActive = false;
      if (overlay) overlay.style.display = 'none';
      if (miniBar && isInCall()) {
        miniBar.style.display = 'flex';
        clampMiniBarPosition();
      }
      ensureMediaPlaying();
      startAudioKeepAlive();
      activateMediaSession();
    } else {
      if (miniBar) miniBar.style.display = 'none';
      toggleOverlay(true);
    }
  }

  function openTileActionMenu(participant) {
    currentActionParticipant = participant;
    const backdrop = document.getElementById('hm-action-backdrop');
    const title = document.getElementById('hm-action-title');
    const muteBtn = document.getElementById('hm-sheet-mute-btn');
    if (!backdrop || !title || !muteBtn) return;

    title.textContent = participant.name || 'Member';
    muteBtn.textContent = participant.muted ? 'Unmute in Call' : 'Mute in Call';
    backdrop.classList.add('hm-open');
  }

  function closeTileActionMenu() {
    currentActionParticipant = null;
    const backdrop = document.getElementById('hm-action-backdrop');
    if (backdrop) backdrop.classList.remove('hm-open');
  }

  function findRealButton(keywords, excludeKeywords = []) {
    const btns = document.querySelectorAll('button, [role="button"]');
    for (const b of btns) {
      if (
        b.closest('#hm-call-overlay') ||
        b.closest('#hm-mini-bar') ||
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

  // Open Messenger's People/Participants drawer once when viewing overlay so all 50+ callers render into DOM
  function ensureMessengerParticipantsVisible() {
    if (autoOpenedPeopleDrawer) return;
    const existingListItems = Array.from(document.querySelectorAll('[role="listitem"]')).filter((li) => {
      if (
        li.closest('#hm-call-overlay') ||
        li.closest('[role="navigation"]') ||
        li.closest('[aria-label="Chats" i]') ||
        li.querySelector('a[href*="/t/"], a[href*="/messages/t/"]')
      ) {
        return false;
      }
      const r = li.getBoundingClientRect();
      return r.width > 20 && r.height > 20;
    });
    if (existingListItems.length > 0) {
      autoOpenedPeopleDrawer = true;
      return;
    }

    const peopleBtn = findRealButton(
      ['show participants', 'view participants', 'call participants', 'show people', 'view people', 'participants', 'people', 'অংশগ্রহণকারী', 'মানুষ'],
      ['add people', 'invite', 'remove', 'mute', 'share', 'more options']
    );
    if (peopleBtn) {
      const pressed = peopleBtn.getAttribute('aria-pressed');
      const expanded = peopleBtn.getAttribute('aria-expanded');
      if (pressed !== 'true' && expanded !== 'true') {
        autoOpenedPeopleDrawer = true;
        peopleBtn.click();
        setTimeout(() => {
          lastRenderSignature = '';
          renderGrid();
        }, 400);
      } else {
        autoOpenedPeopleDrawer = true;
      }
    }
  }

  function syncControlStates() {
    const camBtn = document.getElementById('hm-btn-cam');
    const micBtn = document.getElementById('hm-btn-mic');
    const miniMicBtn = document.getElementById('hm-mini-mic');
    const miniSpkBtn = document.getElementById('hm-mini-spk');
    const spkBtn = document.getElementById('hm-btn-speaker');

    const realCam = findRealButton(['turn on camera', 'turn off camera', 'camera', 'video', 'ক্যামেরা', 'ভিডিও'], ['screen', 'participant']);
    if (camBtn && realCam) {
      const lbl = ((realCam.getAttribute('aria-label') || '') + ' ' + (realCam.getAttribute('title') || '')).toLowerCase();
      const camIsOff = lbl.includes('turn on') || lbl.includes('enable') || realCam.getAttribute('aria-pressed') === 'false';
      camBtn.innerHTML = camIsOff ? ICONS.camOff : ICONS.camOn;
      camBtn.className = 'hm-ctrl-btn ' + (camIsOff ? 'hm-btn-off' : 'hm-btn-on');
    }

    const realMic = findRealButton(['mute microphone', 'unmute microphone', 'mute', 'unmute', 'microphone', 'মিউট', 'আনমিউট', 'মাইক্রোফোন'], ['speaker', 'is muted', 'participant']);
    if (realMic) {
      const lbl = ((realMic.getAttribute('aria-label') || '') + ' ' + (realMic.getAttribute('title') || '')).toLowerCase();
      const micIsMuted = lbl.includes('unmute') || lbl.includes('turn on') || realMic.getAttribute('aria-pressed') === 'true';
      if (micBtn) {
        micBtn.innerHTML = micIsMuted ? ICONS.micOff : ICONS.micOn;
        micBtn.className = 'hm-ctrl-btn ' + (micIsMuted ? 'hm-btn-off' : 'hm-btn-on');
      }
      if (miniMicBtn) {
        miniMicBtn.innerHTML = (micIsMuted ? ICONS.micOff : ICONS.micOn).replace('width="22" height="22"', 'width="15" height="15"');
        miniMicBtn.classList.toggle('hm-mini-on', !micIsMuted);
      }
    }

    if (spkBtn) {
      spkBtn.innerHTML = speakerOn ? ICONS.speakerLoud : ICONS.speakerQuiet;
      spkBtn.className = 'hm-ctrl-btn ' + (speakerOn ? 'hm-btn-on' : 'hm-btn-off');
    }
    if (miniSpkBtn) {
      miniSpkBtn.innerHTML = (speakerOn ? ICONS.speakerLoud : ICONS.speakerQuiet).replace('width="22" height="22"', 'width="15" height="15"');
      miniSpkBtn.classList.toggle('hm-mini-on', speakerOn);
    }
  }

  function isInCall() {
    const href = location.href.toLowerCase();
    if (href.includes('/groupcall') || href.includes('/call')) return true;
    if (findRealButton(['leave call', 'end call', 'hang up', 'কল ছাড়ুন', 'কল শেষ', 'কল কাটুন'], ['participant'])) return true;
    const hasMedia = document.querySelector('video:not(.hm-tile-video), audio');
    const hasMute = findRealButton(['mute', 'unmute', 'microphone', 'মিউট', 'মাইক্রোফোন'], ['participant']);
    return Boolean(hasMedia && hasMute);
  }

  function getActiveVideoFromTile(tile) {
    if (!tile) return { stream: null, mirrored: false };
    const videos = tile.querySelectorAll('video');
    for (const v of videos) {
      const stream = v.srcObject;
      if (!stream || typeof stream.getVideoTracks !== 'function') continue;
      const tracks = stream.getVideoTracks();
      const hasLiveTrack = tracks.some((t) => t.readyState === 'live' && t.enabled && !t.muted);
      if (!hasLiveTrack) continue;

      const style = getComputedStyle(v);
      if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) <= 0.05) {
        continue;
      }
      if (v.videoWidth > 0 && v.readyState >= 2) {
        const transform = style.transform || '';
        const mirrored = transform.includes('matrix(-1') || transform.includes('scaleX(-1)');
        return { stream, mirrored };
      }
    }
    return { stream: null, mirrored: false };
  }

  // Deep scan tile + all child elements for highest-res profile/background image
  function getBestTileImage(tile) {
    let bestUrl = '';
    let maxScore = -1;

    tile.querySelectorAll('img').forEach((im) => {
      let src = getHighestResImgUrl(im);
      if (!src) return;
      if (im.naturalWidth > 0 && im.naturalWidth < 24) return;
      const reactUrl = findHigherResFromReactProps(im);
      if (reactUrl && scoreImageQuality(reactUrl, 0, 0) > scoreImageQuality(src, im.naturalWidth, im.naturalHeight)) {
        src = reactUrl;
      }
      const score = scoreImageQuality(src, im.naturalWidth || 100, im.naturalHeight || 100);
      if (score >= maxScore) {
        maxScore = score;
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
      const bgNodes = tile.querySelectorAll('[style*="background-image"]');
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

  function extractNameFromTile(tile) {
    const rawLabel = (tile.getAttribute('aria-label') || '').trim();
    if (rawLabel && rawLabel.length <= 80 && !isGenericName(normalizeName(rawLabel))) {
      return rawLabel;
    }

    const altImg = tile.querySelector('img[alt]');
    if (altImg && altImg.alt && !isGenericName(normalizeName(altImg.alt))) {
      return altImg.alt.trim();
    }

    const lines = (tile.innerText || '')
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s.length >= 2 && s.length <= 70);

    for (const line of lines) {
      const cleaned = normalizeName(line);
      if (cleaned && !isGenericName(cleaned)) {
        return line;
      }
    }

    return rawLabel || lines[0] || '';
  }

  function collectCallParticipants() {
    const now = Date.now();
    const participants = [];
    const seenNames = new Set();
    const seenAvatarKeys = new Set();
    const processedTiles = [];

    function addParticipant(rawName, avatar, muted, speaking, sourceTile, videoStream, videoMirrored) {
      const cleanName = normalizeName(rawName);
      const generic = isGenericName(cleanName);

      let bestAvatar = isValidProfileImgUrl(avatar) ? avatar : '';
      const cachedAvatar = !generic ? lookupCachedAvatar(cleanName) : '';
      if (cachedAvatar && (!bestAvatar || scoreImageQuality(cachedAvatar, 0, 0) > scoreImageQuality(bestAvatar, 0, 0))) {
        bestAvatar = cachedAvatar;
      }

      if (generic && !bestAvatar && !videoStream) return;
      if (generic && (rawName || '').toLowerCase().includes('connecting')) return;

      const displayName = generic ? 'Member' : cleanName;
      const avatarKey = getAvatarKey(bestAvatar);
      const nameKey = generic ? '' : displayName.toLowerCase();
      const memberKey = nameKey || avatarKey || (videoStream ? 'vid-' + videoStream.id : '');
      if (!memberKey) return;

      if (removedUntilMap.has(memberKey)) {
        if (removedUntilMap.get(memberKey) > now) return;
        removedUntilMap.delete(memberKey);
      }

      // Deduplicate by name first so 50 distinct named callers are never merged even if sharing default avatar
      if (nameKey && seenNames.has(nameKey)) {
        const existing = participants.find((p) => p.name.toLowerCase() === nameKey);
        if (existing) {
          if (bestAvatar && (!existing.avatar || scoreImageQuality(bestAvatar, 0, 0) > scoreImageQuality(existing.avatar, 0, 0))) {
            existing.avatar = bestAvatar;
            if (avatarKey) seenAvatarKeys.add(avatarKey);
          }
          if (muted) existing.muted = true;
          if (speaking) existing.speaking = true;
          if (!existing.sourceTile && sourceTile) existing.sourceTile = sourceTile;
          if (!existing.videoStream && videoStream) {
            existing.videoStream = videoStream;
            existing.videoMirrored = videoMirrored;
          }
        }
        return;
      }

      // Only merge by avatarKey if one of them has a generic/unknown name
      if (generic && avatarKey && seenAvatarKeys.has(avatarKey)) {
        const existing = participants.find((p) => getAvatarKey(p.avatar) === avatarKey);
        if (existing) {
          if (muted) existing.muted = true;
          if (speaking) existing.speaking = true;
          if (!existing.sourceTile && sourceTile) existing.sourceTile = sourceTile;
          if (!existing.videoStream && videoStream) {
            existing.videoStream = videoStream;
            existing.videoMirrored = videoMirrored;
          }
          return;
        }
      }

      if (!generic && avatarKey && seenAvatarKeys.has(avatarKey)) {
        const genericExisting = participants.find((p) => p.name === 'Member' && getAvatarKey(p.avatar) === avatarKey);
        if (genericExisting) {
          genericExisting.name = displayName;
          genericExisting.key = nameKey;
          seenNames.add(nameKey);
          if (muted) genericExisting.muted = true;
          if (speaking) genericExisting.speaking = true;
          if (sourceTile) genericExisting.sourceTile = sourceTile;
          if (!genericExisting.videoStream && videoStream) {
            genericExisting.videoStream = videoStream;
            genericExisting.videoMirrored = videoMirrored;
          }
          return;
        }
      }

      if (nameKey) seenNames.add(nameKey);
      if (avatarKey) seenAvatarKeys.add(avatarKey);

      participants.push({
        key: memberKey,
        name: displayName,
        avatar: bestAvatar,
        muted: Boolean(muted),
        speaking: Boolean(speaking),
        sourceTile: sourceTile || null,
        videoStream: videoStream || null,
        videoMirrored: Boolean(videoMirrored)
      });
    }

    const callRoot = findCallRoot();

    function isIgnoredNode(el) {
      return Boolean(
        !el ||
        el.closest('#hm-call-overlay') ||
        el.closest('#hm-top-dots-btn') ||
        el.closest('#hm-mini-bar') ||
        el.closest('[role="navigation"]') ||
        el.closest('[role="banner"]') ||
        el.closest('[aria-label="Chats" i]') ||
        el.closest('[aria-label*="Conversation list" i]') ||
        el.closest('[aria-label*="Thread list" i]') ||
        el.querySelector('a[href*="/t/"], a[href*="/messages/t/"]')
      );
    }

    function processCandidateTile(tile, isExplicitTile) {
      if (isIgnoredNode(tile)) return;

      const rect = tile.getBoundingClientRect();
      if (rect.width < 20 || rect.height < 20) return;

      if (isExplicitTile) {
        if (tile.querySelector('[role="gridcell"], [role="listitem"]')) return;
      } else {
        if (tile.querySelector('[role="gridcell"], [role="listitem"]')) return;
        if (tile.querySelectorAll('video').length > 1) return;
      }

      if (processedTiles.some((pt) => pt.contains(tile) || tile.contains(pt))) {
        return;
      }

      const name = extractNameFromTile(tile);
      const cleanName = normalizeName(name);
      const lower = (name || '').toLowerCase();

      if (
        (lower.includes('mute') && lower.includes('microphone')) ||
        lower.includes('turn on camera') ||
        lower.includes('turn off camera') ||
        lower.includes('leave call') ||
        lower.includes('end call') ||
        lower.includes('share screen') ||
        lower.includes('settings') ||
        lower.includes('add people') ||
        lower.includes('invite people') ||
        lower.includes('copy link') ||
        lower.includes('connecting') ||
        lower.includes('are you speaking') ||
        lower.includes('active now')
      ) {
        return;
      }

      const imgUrl = getBestTileImage(tile);
      const vidInfo = getActiveVideoFromTile(tile);
      const hasValidName = !isGenericName(cleanName);
      const hasRealMedia = Boolean(imgUrl || vidInfo.stream || tile.querySelector('video'));

      if (isExplicitTile) {
        // Explicit call tile/listitem: include every valid caller even without avatar image loaded
        if (!hasValidName && !hasRealMedia) return;
      } else {
        if (!hasRealMedia) return;
      }

      processedTiles.push(tile);

      const tileFullText = ((tile.getAttribute('aria-label') || '') + ' ' + (tile.innerText || '')).toLowerCase();
      const isMuted =
        tileFullText.includes('is muted') ||
        lower.includes('muted') ||
        Boolean(tile.querySelector('[aria-label*="muted" i], [data-icon="mic-off"]'));
      const isSpeaking =
        tileFullText.includes('speaking') ||
        tileFullText.includes('talking');

      addParticipant(name, imgUrl, isMuted, isSpeaking, tile, vidInfo.stream, vidInfo.mirrored);
    }

    // Pass 1: Scan explicit tiles inside callRoot AND any sibling call drawer/portal (e.g. People panel)
    const explicitScope = document.body;
    explicitScope.querySelectorAll('[role="gridcell"], [role="listitem"]').forEach((node) => {
      // Only include listitems outside callRoot if they look like call participants (not chat messages/threads)
      if (!callRoot.contains(node)) {
        const inPeopleDrawer = Boolean(
          node.closest('[role="dialog"]') ||
          node.closest('[role="complementary"]') ||
          node.closest('[aria-label*="People" i]') ||
          node.closest('[aria-label*="Participants" i]')
        );
        if (!inPeopleDrawer && !location.pathname.toLowerCase().includes('/groupcall') && !location.pathname.toLowerCase().includes('/call')) {
          return;
        }
      }
      processCandidateTile(node, true);
    });

    // Pass 2: Any <video> tiles inside callRoot
    callRoot.querySelectorAll('video').forEach((v) => {
      if (isIgnoredNode(v)) return;
      const tile = v.closest('[role="gridcell"], [role="listitem"]') || v.closest('div[aria-label]') || v.parentElement;
      if (tile) processCandidateTile(tile, false);
    });

    // Pass 3: Fallback leaf [aria-label] tiles inside callRoot
    callRoot.querySelectorAll('[aria-label]').forEach((node) => {
      if (isIgnoredNode(node)) return;
      if (node.closest('button, [role="button"]')) return;
      if (node.querySelectorAll('[aria-label]').length > 3) return;
      processCandidateTile(node, false);
    });

    if (participants.length === 0) {
      callRoot.querySelectorAll('img').forEach((im) => {
        if (isIgnoredNode(im)) return;
        const src = getHighestResImgUrl(im);
        if (!src) return;
        if (im.naturalWidth > 0 && im.naturalWidth < 40) return;
        const alt = (im.alt || '').trim();
        addParticipant(alt, src, false, false, im.closest('div'), null, false);
      });
    }

    return participants;
  }

  function performTileAction(participant, actionType) {
    if (!participant) return;
    const isRemove = actionType === 'remove';
    showToast(isRemove ? `Removing ${participant.name}...` : `${participant.muted ? 'Unmuting' : 'Muting'} ${participant.name}...`);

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

    ['pointerover', 'mouseover', 'mouseenter', 'pointermove'].forEach((evtType) => {
      targetTile.dispatchEvent(new MouseEvent(evtType, { bubbles: true, cancelable: true }));
    });

    setTimeout(() => {
      const tileButtons = targetTile.querySelectorAll('button, [role="button"]');
      let directBtn = null;
      let menuBtn = null;

      for (const b of tileButtons) {
        const lbl = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.innerText || '')).toLowerCase();
        if (isRemove && (lbl.includes('remove') || lbl.includes('kick'))) {
          directBtn = b;
          break;
        }
        if (!isRemove && (lbl.includes('mute') || lbl.includes('unmute')) && !lbl.includes('remove')) {
          directBtn = b;
          break;
        }
        if (lbl.includes('more') || lbl.includes('options') || lbl.includes('actions') || lbl.includes('menu')) {
          menuBtn = b;
        }
      }

      if (directBtn) {
        directBtn.click();
        if (isRemove) {
          removedUntilMap.set(participant.key, Date.now() + 8000);
          lastRenderSignature = '';
          renderGrid();
          showToast(`Removed ${participant.name}`);
        } else {
          showToast(`${participant.muted ? 'Unmuted' : 'Muted'} ${participant.name}`);
          setTimeout(() => { lastRenderSignature = ''; renderGrid(); }, 250);
        }
        return;
      }

      if (!menuBtn) {
        const listItems = document.querySelectorAll('[role="listitem"]');
        for (const li of listItems) {
          if (li.closest('#hm-call-overlay')) continue;
          if ((li.innerText || '').toLowerCase().includes(participant.name.toLowerCase())) {
            const btns = li.querySelectorAll('button, [role="button"]');
            for (const btn of btns) {
              const bLbl = ((btn.getAttribute('aria-label') || '') + ' ' + (btn.innerText || '')).toLowerCase();
              if (!isRemove && (bLbl.includes('mute') || bLbl.includes('unmute'))) {
                btn.click();
                showToast(`${participant.muted ? 'Unmuted' : 'Muted'} ${participant.name}`);
                return;
              }
              menuBtn = btn;
            }
            if (menuBtn) break;
          }
        }
      }

      if (!menuBtn) {
        showToast(isRemove ? 'Remove option not available (Host only)' : 'Mute option not available (Host only)');
        return;
      }

      menuBtn.click();

      let attempts = 0;
      const pollMenu = setInterval(() => {
        attempts++;
        const menuItems = document.querySelectorAll('[role="menuitem"], [role="menu"] button, [role="menu"] [role="button"], [role="dialog"] button');
        for (const item of menuItems) {
          if (item.closest('#hm-call-overlay')) continue;
          const txt = ((item.innerText || '') + ' ' + (item.getAttribute('aria-label') || '')).toLowerCase();
          if (isRemove && (txt.includes('remove') || txt.includes('kick'))) {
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
                const cTxt = ((cb.innerText || '') + ' ' + (cb.getAttribute('aria-label') || '')).toLowerCase().trim();
                if (cTxt === 'remove' || cTxt.startsWith('remove ') || cTxt === 'confirm' || cTxt === 'yes') {
                  cb.click();
                  break;
                }
              }
            }, 220);
            return;
          }

          if (!isRemove && (txt.includes('mute') || txt.includes('unmute')) && !txt.includes('remove')) {
            clearInterval(pollMenu);
            item.click();
            showToast(`${participant.muted ? 'Unmuted' : 'Muted'} ${participant.name}`);
            setTimeout(() => { lastRenderSignature = ''; renderGrid(); }, 250);
            return;
          }
        }

        if (attempts >= 8) {
          clearInterval(pollMenu);
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          showToast(isRemove ? 'Remove option not found in menu' : 'Mute option not available (Host only)');
        }
      }, 100);
    }, 110);
  }

  function createTileElement(p) {
    const tile = document.createElement('div');
    tile.className = 'hm-tile';
    tile.dataset.key = p.key;

    tile.innerHTML = `
      <video class="hm-tile-video" autoplay playsinline muted></video>
      <div class="hm-tile-bg">
        <img class="hm-tile-bg-img" alt="" decoding="async" loading="eager">
      </div>
      <div class="hm-tile-scrim"></div>
      <div class="hm-video-badge">LIVE</div>
      <div class="hm-muted-badge" title="Muted">${ICONS.micOff.replace('width="22" height="22"', 'width="14" height="14"')}</div>
      <div class="hm-tile-inner">
        <div class="hm-avatar-box">
          <div class="hm-avatar-wrap">
            <div class="hm-avatar-circle">
              <img class="hm-avatar-img" alt="" decoding="async" loading="eager">
              <span class="hm-avatar-initial"></span>
            </div>
          </div>
        </div>
      </div>
      <div class="hm-tile-footer">
        <div class="hm-tile-name"></div>
        <button class="hm-tile-dots-btn" type="button" aria-label="Member options" title="Mute or Remove">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
            <circle cx="5" cy="12" r="2.2"></circle>
            <circle cx="12" cy="12" r="2.2"></circle>
            <circle cx="19" cy="12" r="2.2"></circle>
          </svg>
        </button>
      </div>
    `;

    const dotsBtn = tile.querySelector('.hm-tile-dots-btn');
    if (dotsBtn) {
      dotsBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (tile.__participant) {
          openTileActionMenu(tile.__participant);
        }
      });
    }

    return tile;
  }

  function updateTileElement(tile, p) {
    tile.__participant = p;
    tile.classList.toggle('hm-speaking', Boolean(p.speaking));
    tile.classList.toggle('hm-is-muted', Boolean(p.muted));
    tile.classList.toggle('hm-has-video', Boolean(p.videoStream));

    const nameEl = tile.querySelector('.hm-tile-name');
    if (nameEl && nameEl.textContent !== p.name) {
      nameEl.textContent = p.name;
      nameEl.title = p.name;
    }

    // Update live video inside call box without flickering
    const vidEl = tile.querySelector('.hm-tile-video');
    if (vidEl) {
      vidEl.muted = true;
      vidEl.classList.toggle('hm-mirror', Boolean(p.videoMirrored));
      if (p.videoStream) {
        if (vidEl.srcObject !== p.videoStream) {
          vidEl.srcObject = p.videoStream;
        }
        if (vidEl.paused) {
          vidEl.play().catch(() => {});
        }
      } else if (vidEl.srcObject) {
        vidEl.srcObject = null;
      }
    }

    // Update 8K high-quality avatar & background
    const urlInfo = buildHighResUrlInfo(p.avatar);
    const bgImg = tile.querySelector('.hm-tile-bg-img');
    const avImg = tile.querySelector('.hm-avatar-img');
    const avInit = tile.querySelector('.hm-avatar-initial');

    if (avInit) {
      avInit.textContent = (p.name || 'M').charAt(0).toUpperCase();
    }

    if (urlInfo.primary) {
      if (tile.dataset.avatarRaw !== urlInfo.fallback) {
        tile.dataset.avatarRaw = urlInfo.fallback;

        if (bgImg) {
          bgImg.style.display = 'block';
          bgImg.onerror = () => {
            if (urlInfo.fallback && bgImg.src !== urlInfo.fallback) {
              bgImg.src = urlInfo.fallback;
            } else {
              bgImg.style.display = 'none';
            }
          };
          bgImg.src = urlInfo.primary;
        }

        if (avImg && avInit) {
          avImg.style.display = 'block';
          avInit.style.display = 'none';
          avImg.alt = p.name;
          avImg.onerror = () => {
            if (urlInfo.fallback && avImg.src !== urlInfo.fallback) {
              avImg.src = urlInfo.fallback;
            } else {
              avImg.style.display = 'none';
              avInit.style.display = 'block';
            }
          };
          avImg.src = urlInfo.primary;
        }
      }
    } else {
      tile.dataset.avatarRaw = '';
      if (bgImg) bgImg.style.display = 'none';
      if (avImg) avImg.style.display = 'none';
      if (avInit) avInit.style.display = 'block';
    }
  }

  function renderGrid() {
    const groupName = detectGroupName();
    const list = collectCallParticipants();
    const total = list.length;

    const miniText = document.getElementById('hm-mini-text');
    if (miniText) {
      miniText.textContent = total > 0 ? `${groupName} (${total})` : groupName;
    }

    if (!overlayActive) return;
    const grid = document.getElementById('hm-grid');
    if (!grid) return;

    const headerTitle = document.getElementById('hm-header-title');
    const headerSub = document.getElementById('hm-header-sub');
    if (headerTitle && headerTitle.textContent !== groupName) {
      headerTitle.textContent = groupName;
      headerTitle.title = groupName;
    }
    if (headerSub) {
      const subTxt = total > 0 ? `${total} active in call` : 'Waiting for members...';
      if (headerSub.textContent !== subTxt) headerSub.textContent = subTxt;
    }

    const sig = JSON.stringify(
      list.map((p) => [
        p.key,
        p.name,
        p.avatar,
        p.muted,
        p.speaking,
        p.videoStream ? p.videoStream.id : '',
        p.videoMirrored
      ])
    );
    if (sig === lastRenderSignature) return;
    lastRenderSignature = sig;

    const existingEmpty = document.getElementById('hm-empty-state');
    if (total === 0) {
      grid.querySelectorAll('.hm-tile').forEach((t) => t.remove());
      if (!existingEmpty) {
        const empty = document.createElement('div');
        empty.id = 'hm-empty-state';
        empty.textContent = 'No other members have joined this call yet.';
        grid.appendChild(empty);
      }
      return;
    }

    if (existingEmpty) existingEmpty.remove();

    const existingMap = new Map();
    grid.querySelectorAll('.hm-tile').forEach((el) => {
      existingMap.set(el.dataset.key, el);
    });

    const activeKeys = new Set(list.map((p) => p.key));
    existingMap.forEach((el, key) => {
      if (!activeKeys.has(key)) el.remove();
    });

    list.forEach((p, index) => {
      let tile = existingMap.get(p.key);
      if (!tile) {
        tile = createTileElement(p);
      }
      updateTileElement(tile, p);

      if (grid.children[index] !== tile) {
        grid.insertBefore(tile, grid.children[index] || null);
        const vid = tile.querySelector('.hm-tile-video');
        if (vid && p.videoStream && vid.paused) {
          vid.play().catch(() => {});
        }
      }
    });
  }

  function scheduleRender() {
    if (renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      harvestAvatars();
      if (overlayActive || minimizedMode) {
        renderGrid();
        syncControlStates();
      }
    }, 220);
  }

  function toggleOverlay(show) {
    if (!show) closeTileActionMenu();
    overlayActive = show;
    window.__hmOverlayActive = show;
    if (show) minimizedMode = false;

    const overlay = document.getElementById('hm-call-overlay');
    const miniBar = document.getElementById('hm-mini-bar');
    const btn = document.getElementById('hm-top-dots-btn');

    if (overlay) overlay.style.display = show ? 'flex' : 'none';
    if (miniBar && show) miniBar.style.display = 'none';
    if (btn) btn.classList.toggle('hm-active', show);

    if (show) {
      lastRenderSignature = '';
      detectGroupName();
      ensureMessengerParticipantsVisible();
      ensureMediaPlaying();
      startAudioKeepAlive();
      activateMediaSession();
      harvestAvatars();
      renderGrid();
      syncControlStates();
    }
  }

  window.__hmToggleOverlay = toggleOverlay;

  function tick() {
    injectStyles();
    createOverlayElements();
    installBackgroundCallGuard();
    detectGroupName();
    harvestAvatars();

    const inCall = isInCall();
    const btn = document.getElementById('hm-top-dots-btn');
    const miniBar = document.getElementById('hm-mini-bar');

    if (btn) {
      btn.style.display = inCall ? 'flex' : 'none';
    }
    if (inCall) {
      ensureMediaPlaying();
      activateMediaSession();
      if (minimizedMode && miniBar) {
        miniBar.style.display = 'flex';
      }
    } else {
      autoOpenedPeopleDrawer = false;
      if (minimizedMode) {
        minimizedMode = false;
        if (miniBar) miniBar.style.display = 'none';
      }
      if (overlayActive) {
        toggleOverlay(false);
      }
    }

    if (overlayActive || minimizedMode) {
      renderGrid();
      syncControlStates();
    }
  }

  setInterval(tick, 750);

  const observer = new MutationObserver((mutations) => {
    const hasExternalChange = mutations.some((m) => {
      const target = m.target;
      return !(
        target &&
        target.closest &&
        (target.closest('#hm-call-overlay') ||
          target.closest('#hm-top-dots-btn') ||
          target.closest('#hm-mini-bar'))
      );
    });
    if (hasExternalChange) {
      scheduleRender();
    }
  });

  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }
})();

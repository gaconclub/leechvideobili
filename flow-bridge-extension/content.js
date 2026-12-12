(() => {
  if (window.__FLOW_AUTO_BRIDGE_LOADED_V220__) return;
  window.__FLOW_AUTO_BRIDGE_LOADED_V220__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED_V211__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED_V210__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED_V200__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED_V141__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED_V140__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED_V131__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED_V13__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED__ = true;

  const LEARNED_SUBMIT_KEY = 'flow_bridge_learned_submit_v1';
  const HUD_POS_KEY = 'flow_bridge_hud_pos_v1';

  let hudEl = null;
  let hudBodyEl = null;
  let hudToggleBtn = null;
  let hudStatusEl = null;
  let hudSubEl = null;
  let hudCaptureBtn = null;
  let hudLearnBtn = null;
  let hudCollapsed = false;
  let activeJobRef = null;
  let activeJobRunning = false;
  let activeJobStartedAtMs = 0;
  let activeBaselineUrlsRef = new Set();
  let manualResolveFn = null;
  let isLearningSubmit = false;
  let learnedSubmitCache = null;
  const apiCapturedMedia = [];

  function normalizeMediaUrl(u) {
    if (!u || typeof u !== 'string') return '';
    try {
      if (u.startsWith('https://') || u.startsWith('http://')) {
        const parsed = new URL(u);
        if (parsed.searchParams.has('range')) {
          parsed.searchParams.delete('range');
          return parsed.toString();
        }
      }
    } catch {
      // keep raw
    }
    return u;
  }

  function recordApiCapturedMedia(kind, url, mimeType) {
    const clean = normalizeMediaUrl(url);
    if (!clean || (!clean.startsWith('https://') && !clean.startsWith('http://'))) return;
    const entry = {
      kind: kind === 'image' ? 'image' : 'video',
      url: clean,
      mimeType: mimeType || (kind === 'image' ? 'image/png' : 'video/mp4'),
      at: Date.now(),
    };
    const existingIdx = apiCapturedMedia.findIndex((x) => x.url === clean);
    if (existingIdx >= 0) apiCapturedMedia.splice(existingIdx, 1);
    apiCapturedMedia.unshift(entry);
    if (apiCapturedMedia.length > 80) apiCapturedMedia.length = 80;

    if (
      activeJobRef &&
      activeJobRunning &&
      manualResolveFn &&
      activeJobRef.kind === entry.kind &&
      !activeBaselineUrlsRef.has(clean) &&
      !activeBaselineUrlsRef.has(url) &&
      Date.now() - activeJobStartedAtMs >= 3000
    ) {
      const fn = manualResolveFn;
      manualResolveFn = null;
      fn({ ok: true, mediaUrl: clean, mimeType: entry.mimeType, source: 'api-sniffer' });
    }
  }

  window.addEventListener('message', (ev) => {
    try {
      const data = ev && ev.data;
      if (!data || data.__FLOW_BRIDGE_API_MEDIA__ !== true || typeof data.url !== 'string') return;
      recordApiCapturedMedia(data.kind, data.url, data.mimeType);
    } catch {
      // ignore
    }
  });

  function isFlowPageUrl() {
    const host = (location.hostname || '').toLowerCase();
    return (
      host === 'labs.google' ||
      host.endsWith('.labs.google') ||
      host === 'labs.google.com' ||
      host.endsWith('.labs.google.com') ||
      host === 'flow.google' ||
      host.endsWith('.flow.google') ||
      host === 'flow.google.com' ||
      host.endsWith('.flow.google.com') ||
      host.endsWith('.withgoogle.com')
    );
  }

  function safeSendRuntimeMessage(payload) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (res) => {
          const err = chrome.runtime.lastError;
          if (err) resolve({ ok: false, _err: err.message });
          else resolve(res || { ok: false });
        });
      } catch (e) {
        resolve({ ok: false, _err: String(e?.message || e) });
      }
    });
  }

  async function sendRuntimeWithRetry(payload, retries = 2) {
    let last = { ok: false };
    for (let i = 0; i <= retries; i += 1) {
      last = await safeSendRuntimeMessage(payload);
      if (last && !last._err) return last;
      await sleep(700);
    }
    return last;
  }

  async function loadLearnedSubmitSignature() {
    try {
      const stored = await chrome.storage.local.get(LEARNED_SUBMIT_KEY);
      if (stored && stored[LEARNED_SUBMIT_KEY]) {
        learnedSubmitCache = stored[LEARNED_SUBMIT_KEY];
        return learnedSubmitCache;
      }
    } catch {
      // fallback to localStorage
    }
    try {
      const raw = localStorage.getItem(LEARNED_SUBMIT_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        learnedSubmitCache = parsed;
        try {
          await chrome.storage.local.set({ [LEARNED_SUBMIT_KEY]: parsed });
        } catch {
          // ignore
        }
        return parsed;
      }
    } catch {
      // ignore
    }
    return learnedSubmitCache;
  }

  async function saveLearnedSubmitSignature(sig) {
    learnedSubmitCache = sig;
    try {
      await chrome.storage.local.set({ [LEARNED_SUBMIT_KEY]: sig });
    } catch {
      // ignore
    }
    try {
      localStorage.setItem(LEARNED_SUBMIT_KEY, JSON.stringify(sig));
    } catch {
      // ignore
    }
  }

  function queryAllDeep(selector, root = document) {
    const results = [];
    const seen = new Set();
    const visit = (node) => {
      if (!node || !node.querySelectorAll) return;
      try {
        node.querySelectorAll(selector).forEach((el) => {
          if (!seen.has(el)) {
            seen.add(el);
            results.push(el);
          }
        });
      } catch {
        // ignore invalid selector in sub-root
      }
      try {
        const all = node.querySelectorAll('*');
        for (const el of all) {
          if (el.shadowRoot) visit(el.shadowRoot);
          if (el.tagName === 'IFRAME') {
            try {
              if (el.contentDocument) visit(el.contentDocument);
            } catch {
              // cross-origin iframe
            }
          }
        }
      } catch {
        // ignore
      }
    };
    visit(root);
    return results;
  }

  function loadHudPrefs() {
    try {
      const raw = localStorage.getItem(HUD_POS_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function saveHudPrefs(patch) {
    try {
      const prev = loadHudPrefs() || {};
      localStorage.setItem(HUD_POS_KEY, JSON.stringify({ ...prev, ...patch }));
    } catch {
      // ignore
    }
  }

  function clampHudPosition(left, top) {
    if (!hudEl) return { left, top };
    const pad = 8;
    const w = hudEl.offsetWidth || 288;
    const h = hudEl.offsetHeight || 48;
    const maxL = Math.max(pad, window.innerWidth - w - pad);
    const maxT = Math.max(pad, window.innerHeight - h - pad);
    return {
      left: Math.min(Math.max(pad, Math.round(left)), maxL),
      top: Math.min(Math.max(pad, Math.round(top)), maxT),
    };
  }

  function applyHudPosition(left, top) {
    if (!hudEl) return;
    const pos = clampHudPosition(left, top);
    hudEl.style.left = pos.left + 'px';
    hudEl.style.top = pos.top + 'px';
    hudEl.style.right = 'auto';
    hudEl.style.bottom = 'auto';
    return pos;
  }

  function applyHudCollapsedState() {
    if (!hudEl || !hudBodyEl || !hudToggleBtn) return;
    hudBodyEl.style.display = hudCollapsed ? 'none' : 'block';
    hudEl.style.width = hudCollapsed ? 'auto' : '288px';
    hudEl.style.padding = hudCollapsed ? '7px 10px' : '10px 12px';
    hudToggleBtn.textContent = hudCollapsed ? '+' : '−';
    hudToggleBtn.title = hudCollapsed ? 'Mở rộng bảng trạng thái' : 'Thu gọn bảng trạng thái';
    if (hudEl.style.left && hudEl.style.left !== 'auto') {
      const curL = parseFloat(hudEl.style.left) || 16;
      const curT = parseFloat(hudEl.style.top) || 68;
      applyHudPosition(curL, curT);
    }
  }

  function ensureHud() {
    if (hudEl && document.body && document.body.contains(hudEl)) return;
    if (!document.body) return;
    const oldHud = document.getElementById('n3on-flow-bridge-hud');
    if (oldHud) oldHud.remove();

    const prefs = loadHudPrefs();
    hudCollapsed = Boolean(prefs && prefs.collapsed);

    hudEl = document.createElement('div');
    hudEl.id = 'n3on-flow-bridge-hud';
    hudEl.style.cssText = [
      'position:fixed',
      'top:68px',
      'right:16px',
      'z-index:2147483647',
      'width:288px',
      'padding:10px 12px',
      'border-radius:12px',
      'background:rgba(10,14,28,0.92)',
      'color:#e2e8f0',
      'font-family:system-ui,-apple-system,sans-serif',
      'font-size:12px',
      'border:1px solid rgba(34,211,238,0.45)',
      'box-shadow:0 10px 28px rgba(0,0,0,0.45)',
      'backdrop-filter:blur(8px)',
    ].join(';');

    const header = document.createElement('div');
    header.style.cssText = [
      'display:flex',
      'align-items:center',
      'justify-content:space-between',
      'gap:8px',
      'cursor:grab',
      'user-select:none',
      'touch-action:none',
    ].join(';');
    header.title = 'Kéo thả để di chuyển vị trí bất kỳ trên màn hình';

    const titleWrap = document.createElement('div');
    titleWrap.style.cssText = 'display:flex;align-items:center;gap:6px;font-weight:700;color:#22d3ee;font-size:11.5px;white-space:nowrap;';

    const grip = document.createElement('span');
    grip.textContent = '⋮⋮';
    grip.style.cssText = 'color:#64748b;font-size:13px;letter-spacing:-1px;line-height:1;';

    const titleText = document.createElement('span');
    titleText.textContent = 'Flow Bridge v2.2.4';

    titleWrap.appendChild(grip);
    titleWrap.appendChild(titleText);

    hudToggleBtn = document.createElement('button');
    hudToggleBtn.type = 'button';
    hudToggleBtn.textContent = '−';
    hudToggleBtn.style.cssText = [
      'width:22px',
      'height:22px',
      'border-radius:6px',
      'border:1px solid rgba(148,163,184,0.3)',
      'background:rgba(30,41,59,0.85)',
      'color:#e2e8f0',
      'font-weight:700',
      'font-size:13px',
      'line-height:1',
      'cursor:pointer',
      'display:flex',
      'align-items:center',
      'justify-content:center',
      'flex-shrink:0',
      'padding:0',
    ].join(';');
    hudToggleBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    hudToggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      hudCollapsed = !hudCollapsed;
      applyHudCollapsedState();
      saveHudPrefs({ collapsed: hudCollapsed });
    });

    header.appendChild(titleWrap);
    header.appendChild(hudToggleBtn);

    let dragging = false;
    let dragOffsetX = 0;
    let dragOffsetY = 0;

    header.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      dragging = true;
      header.style.cursor = 'grabbing';
      const rect = hudEl.getBoundingClientRect();
      dragOffsetX = e.clientX - rect.left;
      dragOffsetY = e.clientY - rect.top;
      applyHudPosition(rect.left, rect.top);
      try {
        header.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      e.preventDefault();
    });

    header.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      applyHudPosition(e.clientX - dragOffsetX, e.clientY - dragOffsetY);
    });

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      header.style.cursor = 'grab';
      try {
        header.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      const rect = hudEl.getBoundingClientRect();
      saveHudPrefs({ left: Math.round(rect.left), top: Math.round(rect.top) });
    };
    header.addEventListener('pointerup', endDrag);
    header.addEventListener('pointercancel', endDrag);

    hudBodyEl = document.createElement('div');
    hudBodyEl.style.cssText = 'margin-top:6px;';

    hudStatusEl = document.createElement('div');
    hudStatusEl.style.cssText = 'font-weight:600;color:#f8fafc;line-height:1.35;font-size:11.5px;';
    hudStatusEl.textContent = 'Đang trực chờ lệnh từ Trung Tâm Điều Phối AI...';

    hudSubEl = document.createElement('div');
    hudSubEl.style.cssText = 'margin-top:4px;font-size:11px;color:#94a3b8;line-height:1.35;';
    hudSubEl.textContent = 'Kéo thanh tiêu đề ⋮⋮ để di chuyển bảng này sang vị trí bất kỳ.';

    hudCaptureBtn = document.createElement('button');
    hudCaptureBtn.type = 'button';
    hudCaptureBtn.textContent = 'Gửi video/ảnh mới nhất về App';
    hudCaptureBtn.style.cssText = [
      'display:block',
      'margin-top:8px',
      'width:100%',
      'padding:7px 10px',
      'border-radius:8px',
      'border:none',
      'background:#0891b2',
      'color:#fff',
      'font-weight:700',
      'font-size:11px',
      'cursor:pointer',
    ].join(';');
    hudCaptureBtn.addEventListener('click', async () => {
      let targetJob = activeJobRef;
      if (!targetJob) {
        const activeRes = await sendRuntimeWithRetry({ type: 'FLOW_GET_ACTIVE_JOB' }, 1);
        targetJob = activeRes?.active?.job || null;
      }

      const preferredKind = targetJob ? targetJob.kind : 'video';
      setHud(
        'Đang quét 4 lớp tìm ' + (preferredKind === 'image' ? 'ảnh' : 'video') + ' mới nhất...',
        'Quét API Flow, WebRequest, Performance & DOM...',
        true,
        false
      );

      let capturedKind = preferredKind;
      let captured = await captureLatestMedia(preferredKind, new Set(), [], 0, 0);
      if ((!captured || !captured.ok) && !targetJob) {
        capturedKind = 'image';
        captured = await captureLatestMedia('image', new Set(), [], 0, 0);
      }

      if (!captured || !captured.ok) {
        setHud(
          'Chưa thấy video/ảnh mới trên trang Flow.',
          'Mẹo: Bấm phát (Play) hoặc bấm nút Tải xuống (Download) trên video Flow — tiện ích v2.1 sẽ tự bắt và gửi về App ngay!',
          true,
          false
        );
        return;
      }

      if (manualResolveFn && targetJob) {
        const fn = manualResolveFn;
        manualResolveFn = null;
        fn(captured);
        return;
      }

      setHud(
        'Đang đẩy ' + (capturedKind === 'image' ? 'ảnh' : 'video MP4') + ' về App...',
        'Đang tải lên phân đoạn tốc độ cao (chống lỗi quá dung lượng)...',
        true,
        false
      );
      const res = await sendRuntimeWithRetry({
        type: 'MANUAL_CAPTURE_SUBMIT',
        job: targetJob || null,
        kind: capturedKind,
        dataUrl: captured.dataUrl,
        mediaUrl: captured.mediaUrl,
        mimeType: captured.mimeType,
      });
      if (res && res.ok) {
        setHud(
          'Đã gửi [' + (res.taskCode || targetJob?.taskCode || 'Flow') + '] về App thành công!',
          'App đã nhận tệp — đang tự động chuyển sang bước tiếp theo...',
          true,
          false
        );
      } else {
        setHud(
          'Chưa gửi được tệp về App',
          res?.error || res?._err || 'Hãy kiểm tra App có cảnh Flow đang chờ nhận hoặc bấm nút Download trên Flow.',
          true,
          false
        );
      }
    });

    hudLearnBtn = document.createElement('button');
    hudLearnBtn.type = 'button';
    hudLearnBtn.textContent = 'Ghi nhớ nút Gửi trên Flow (1 lần)';
    hudLearnBtn.style.cssText = [
      'display:block',
      'margin-top:6px',
      'width:100%',
      'padding:6px 10px',
      'border-radius:8px',
      'border:1px solid rgba(245,158,11,0.55)',
      'background:rgba(245,158,11,0.18)',
      'color:#fde68a',
      'font-weight:700',
      'font-size:11px',
      'cursor:pointer',
    ].join(';');
    hudLearnBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    hudLearnBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (isLearningSubmit) {
        isLearningSubmit = false;
        hideLearnHighlight();
        refreshLearnButtonUi();
        setHud('Đã hủy chế độ chọn nút Gửi.', 'Bạn có thể bấm lại bất cứ lúc nào để dạy tiện ích nút Gửi.', true, true, true);
        return;
      }
      isLearningSubmit = true;
      refreshLearnButtonUi();
      setHud(
        'ĐANG HỌC: Hãy bấm 1 lần vào nút Gửi/Tạo trên Flow!',
        'Di chuột lên nút mũi tên / nút Gửi sẽ thấy viền vàng — bấm 1 lần để lưu vĩnh viễn (bấm ESC để hủy).',
        true,
        true,
        true
      );
    });

    const hudSilentBtn = document.createElement('button');
    hudSilentBtn.type = 'button';
    hudSilentBtn.textContent = 'Tách & thu nhỏ cửa sổ Flow chạy ngầm';
    hudSilentBtn.style.cssText = [
      'display:block',
      'margin-top:6px',
      'width:100%',
      'padding:6px 10px',
      'border-radius:8px',
      'border:1px solid rgba(99,102,241,0.55)',
      'background:rgba(99,102,241,0.18)',
      'color:#c7d2fe',
      'font-weight:700',
      'font-size:11px',
      'cursor:pointer',
    ].join(';');
    hudSilentBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    hudSilentBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      void sendRuntimeWithRetry({ type: 'FLOW_MINIMIZE_TO_SILENT_WINDOW', minimize: true }, 1);
    });

    hudBodyEl.appendChild(hudStatusEl);
    hudBodyEl.appendChild(hudSubEl);
    hudBodyEl.appendChild(hudCaptureBtn);
    hudBodyEl.appendChild(hudLearnBtn);
    hudBodyEl.appendChild(hudSilentBtn);

    hudEl.appendChild(header);
    hudEl.appendChild(hudBodyEl);
    document.body.appendChild(hudEl);

    applyHudCollapsedState();
    refreshLearnButtonUi();
    if (prefs && typeof prefs.left === 'number' && typeof prefs.top === 'number') {
      applyHudPosition(prefs.left, prefs.top);
    }
  }

  let learnHighlightEl = null;
  let lastLearnedCaptureAt = 0;

  function ensureLearnHighlightEl() {
    if (learnHighlightEl && document.body && document.body.contains(learnHighlightEl)) return learnHighlightEl;
    if (!document.body) return null;
    const old = document.getElementById('n3on-flow-learn-highlight');
    if (old) old.remove();
    learnHighlightEl = document.createElement('div');
    learnHighlightEl.id = 'n3on-flow-learn-highlight';
    learnHighlightEl.style.cssText = [
      'position:fixed',
      'pointer-events:none',
      'z-index:2147483646',
      'border:3px solid #f59e0b',
      'background:rgba(245,158,11,0.18)',
      'border-radius:10px',
      'box-shadow:0 0 0 2px rgba(0,0,0,0.45)',
      'display:none',
      'transition:all 60ms ease-out',
    ].join(';');
    document.body.appendChild(learnHighlightEl);
    return learnHighlightEl;
  }

  function showLearnHighlightForEl(el, color) {
    const box = ensureLearnHighlightEl();
    if (!box || !el) return;
    try {
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) {
        box.style.display = 'none';
        return;
      }
      box.style.left = Math.max(0, Math.round(r.left - 3)) + 'px';
      box.style.top = Math.max(0, Math.round(r.top - 3)) + 'px';
      box.style.width = Math.round(r.width + 6) + 'px';
      box.style.height = Math.round(r.height + 6) + 'px';
      if (color === 'emerald') {
        box.style.borderColor = '#10b981';
        box.style.background = 'rgba(16,185,129,0.22)';
      } else {
        box.style.borderColor = '#f59e0b';
        box.style.background = 'rgba(245,158,11,0.18)';
      }
      box.style.display = 'block';
    } catch {
      box.style.display = 'none';
    }
  }

  function hideLearnHighlight() {
    if (learnHighlightEl) learnHighlightEl.style.display = 'none';
  }

  function refreshLearnButtonUi() {
    if (!hudLearnBtn) return;
    hudLearnBtn.style.display = 'block';
    if (isLearningSubmit) {
      hudLearnBtn.textContent = 'ĐANG CHỌN — Bấm nút Gửi trên Flow (Bấm để hủy)';
      hudLearnBtn.style.background = 'rgba(239,68,68,0.28)';
      hudLearnBtn.style.borderColor = 'rgba(248,113,113,0.85)';
      hudLearnBtn.style.color = '#fecaca';
      return;
    }
    if (learnedSubmitCache) {
      const lbl = (
        learnedSubmitCache.displayLabel ||
        learnedSubmitCache.ariaLabel ||
        learnedSubmitCache.title ||
        learnedSubmitCache.text ||
        learnedSubmitCache.iconText ||
        'Nút đã lưu'
      ).slice(0, 20);
      hudLearnBtn.textContent = '✓ Đã nhớ nút Gửi (' + lbl + ') · Học lại';
      hudLearnBtn.style.background = 'rgba(16,185,129,0.20)';
      hudLearnBtn.style.borderColor = 'rgba(52,211,153,0.65)';
      hudLearnBtn.style.color = '#a7f3d0';
      return;
    }
    hudLearnBtn.textContent = 'Ghi nhớ nút Gửi trên Flow (1 lần)';
    hudLearnBtn.style.background = 'rgba(245,158,11,0.18)';
    hudLearnBtn.style.borderColor = 'rgba(245,158,11,0.55)';
    hudLearnBtn.style.color = '#fde68a';
  }

  function normalizeInlineText(str, maxLen) {
    const cleaned = String(str || '').replace(/\s+/g, ' ').trim();
    return maxLen ? cleaned.slice(0, maxLen) : cleaned;
  }

  function isInsideHudPath(path, target) {
    if (Array.isArray(path)) {
      for (const n of path) {
        if (n && n.id === 'n3on-flow-bridge-hud') return true;
      }
    }
    return Boolean(target && target.closest && target.closest('#n3on-flow-bridge-hud'));
  }

  function resolveClickableFromEvent(ev) {
    const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
    if (isInsideHudPath(path, ev.target)) return null;

    // 1. Strict pass across composedPath (works inside Shadow DOM!)
    for (const node of path) {
      if (!node || node.nodeType !== 1) continue;
      const tag = (node.tagName || '').toUpperCase();
      const role = (node.getAttribute ? node.getAttribute('role') || '' : '').toLowerCase();
      if (tag === 'BUTTON' || role === 'button' || (tag === 'INPUT' && (node.getAttribute('type') || '').toLowerCase() === 'submit')) {
        return node;
      }
    }

    // 2. Fallback: closest on ev.target
    if (ev.target && ev.target.closest) {
      const btn = ev.target.closest('button, [role="button"], input[type="submit"]');
      if (btn && !btn.closest('#n3on-flow-bridge-hud')) return btn;
    }

    // 3. Fallback for custom React clickable <div>/<span>/<a> icon buttons
    for (const node of path) {
      if (!node || node.nodeType !== 1) continue;
      const tag = (node.tagName || '').toUpperCase();
      if (tag === 'HTML' || tag === 'BODY' || tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SVG' || tag === 'PATH') continue;
      if (node.isContentEditable) continue;
      try {
        const r = node.getBoundingClientRect();
        if (r.width < 16 || r.height < 16 || r.width > 320 || r.height > 110) continue;
        const cs = window.getComputedStyle(node);
        const hasInteractiveHint =
          cs.cursor === 'pointer' ||
          node.tabIndex >= 0 ||
          Boolean(node.getAttribute('aria-label')) ||
          Boolean(node.getAttribute('data-testid')) ||
          Boolean(node.querySelector && node.querySelector('svg, i, .google-symbols, .material-icons, .material-symbols-outlined'));
        if (hasInteractiveHint) return node;
      } catch {
        // ignore
      }
    }
    return null;
  }

  function buildShortCssSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    try {
      if (el.id && /^[A-Za-z][A-Za-z0-9_-]{1,60}$/.test(el.id)) {
        return '#' + el.id;
      }
      const parts = [];
      let cur = el;
      for (let depth = 0; depth < 5 && cur && cur.nodeType === 1 && cur !== document.body; depth += 1) {
        const tag = cur.tagName.toLowerCase();
        const dtid = cur.getAttribute('data-testid');
        if (dtid && dtid.length <= 60 && !dtid.includes('"')) {
          parts.unshift(tag + '[data-testid="' + dtid + '"]');
          break;
        }
        const parent = cur.parentElement;
        if (!parent) {
          parts.unshift(tag);
          break;
        }
        const sameTagSiblings = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (sameTagSiblings.length > 1) {
          const idx = sameTagSiblings.indexOf(cur) + 1;
          parts.unshift(tag + ':nth-of-type(' + idx + ')');
        } else {
          parts.unshift(tag);
        }
        cur = parent;
      }
      return parts.join(' > ');
    } catch {
      return '';
    }
  }

  function getButtonSvgSignature(el) {
    if (!el || !el.querySelector) return '';
    try {
      const paths = el.querySelectorAll('svg path, svg polygon, svg polyline');
      if (paths && paths.length > 0) {
        const dList = [];
        for (let i = 0; i < Math.min(paths.length, 3); i += 1) {
          const d = (paths[i].getAttribute('d') || paths[i].getAttribute('points') || '').replace(/\s+/g, ' ').trim();
          if (d) dList.push(d.slice(0, 60));
        }
        if (dList.length > 0) return dList.join('|').slice(0, 140);
      }
      const svg = el.querySelector('svg');
      if (svg) {
        const cls = typeof svg.className === 'string' ? svg.className : svg.getAttribute('class') || '';
        const vb = svg.getAttribute('viewBox') || '';
        const name = svg.getAttribute('data-icon') || svg.getAttribute('aria-label') || '';
        return normalizeInlineText(name + ' ' + vb + ' ' + cls, 100);
      }
    } catch {
      // ignore
    }
    return '';
  }

  function getButtonIconText(el) {
    if (!el || !el.querySelector) return '';
    try {
      const iconEl = el.querySelector('i, .google-symbols, .material-icons, .material-symbols-outlined, .material-symbols-rounded');
      if (iconEl) return normalizeInlineText(iconEl.textContent, 32);
    } catch {
      // ignore
    }
    return '';
  }

  function buildLearnedSignature(target) {
    const ariaLabel = normalizeInlineText(target.getAttribute('aria-label'), 80);
    const title = normalizeInlineText(target.getAttribute('title'), 80);
    const text = normalizeInlineText(target.textContent, 64);
    const dataTestId = normalizeInlineText(target.getAttribute('data-testid'), 80);
    const type = normalizeInlineText(target.getAttribute('type'), 32);
    const id = normalizeInlineText(target.id, 64);
    const tagName = (target.tagName || 'BUTTON').toUpperCase();
    const svgPath = getButtonSvgSignature(target);
    const iconText = getButtonIconText(target);
    const cssSelector = buildShortCssSelector(target);

    const rect = target.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    let relToPrompt = null;
    try {
      const promptEl = findPromptInput();
      if (promptEl) {
        const pr = promptEl.getBoundingClientRect();
        relToPrompt = {
          dxFromRight: Math.round(cx - pr.right),
          dyFromBottom: Math.round(cy - pr.bottom),
          dxFromCenter: Math.round(cx - (pr.left + pr.width / 2)),
          dyFromCenter: Math.round(cy - (pr.top + pr.height / 2)),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
      }
    } catch {
      // ignore
    }

    const viewportRatio = {
      x: window.innerWidth > 0 ? Number((cx / window.innerWidth).toFixed(3)) : 0,
      y: window.innerHeight > 0 ? Number((cy / window.innerHeight).toFixed(3)) : 0,
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };

    const displayLabel = ariaLabel || title || text || iconText || (svgPath ? 'Nút mũi tên SVG' : tagName);

    return {
      version: 2,
      tagName,
      id,
      dataTestId,
      ariaLabel,
      title,
      text,
      type,
      svgPath,
      iconText,
      cssSelector,
      relToPrompt,
      viewportRatio,
      displayLabel: displayLabel.slice(0, 32),
      savedAt: Date.now(),
    };
  }

  window.addEventListener('resize', () => {
    if (!hudEl || !hudEl.style.left || hudEl.style.left === 'auto') return;
    applyHudPosition(parseFloat(hudEl.style.left) || 16, parseFloat(hudEl.style.top) || 68);
  });

  function setHud(mainText, subText, _showManualBtn, _showLearnBtn, forceOverride) {
    ensureHud();
    if (isLearningSubmit && !forceOverride) return;
    if (hudStatusEl) hudStatusEl.textContent = mainText;
    if (hudSubEl && subText !== undefined) hudSubEl.textContent = subText;
    if (hudCaptureBtn) {
      hudCaptureBtn.style.display = 'block';
    }
    refreshLearnButtonUi();
  }

  window.addEventListener(
    'pointermove',
    (ev) => {
      if (!isLearningSubmit) return;
      const cand = resolveClickableFromEvent(ev);
      if (cand) showLearnHighlightForEl(cand, 'amber');
      else hideLearnHighlight();
    },
    true
  );

  window.addEventListener(
    'keydown',
    (ev) => {
      if (isLearningSubmit && ev.key === 'Escape') {
        isLearningSubmit = false;
        hideLearnHighlight();
        refreshLearnButtonUi();
        setHud('Đã hủy chọn nút Gửi.', 'Bấm lại "Ghi nhớ nút Gửi trên Flow" khi cần.', true, true, true);
      }
    },
    true
  );

  function captureLearnedSubmitFromEvent(ev) {
    if (!isLearningSubmit) return;
    if (Date.now() - lastLearnedCaptureAt < 400) return;
    const target = resolveClickableFromEvent(ev);
    if (!target) return;

    lastLearnedCaptureAt = Date.now();
    isLearningSubmit = false;
    const sig = buildLearnedSignature(target);
    showLearnHighlightForEl(target, 'emerald');
    setTimeout(() => hideLearnHighlight(), 1300);

    void saveLearnedSubmitSignature(sig).then(() => {
      refreshLearnButtonUi();
    });
    refreshLearnButtonUi();
    setHud(
      'Đã ghi nhớ nút Gửi [' + sig.displayLabel + ']!',
      'Đã lưu cố định (ID/SVG/vị trí). Mọi cảnh ảnh & video về sau sẽ tự động bấm đúng nút này!',
      true,
      true,
      true
    );
  }

  // Capture on pointerdown FIRST (before Google Flow disables/unmounts button on submit) + click backup
  window.addEventListener('pointerdown', captureLearnedSubmitFromEvent, true);
  window.addEventListener('click', captureLearnedSubmitFromEvent, true);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function isVisible(el) {
    if (!el) return false;
    try {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return (
        rect.width >= 16 &&
        rect.height >= 12 &&
        style.visibility !== 'hidden' &&
        style.display !== 'none' &&
        parseFloat(style.opacity || '1') > 0
      );
    } catch {
      return false;
    }
  }

  function getMediaUrlFromElement(el) {
    if (!el) return '';
    if (el.tagName === 'VIDEO') {
      return el.currentSrc || el.getAttribute('src') || el.src || el.querySelector('source')?.src || '';
    }
    if (el.tagName === 'IMG') {
      return el.currentSrc || el.getAttribute('src') || el.src || '';
    }
    return '';
  }

  function isLikelyVideoResourceUrl(u) {
    if (!u || typeof u !== 'string') return false;
    if (!u.startsWith('https://') && !u.startsWith('http://')) return false;
    const lower = u.toLowerCase();
    if (lower.includes('favicon') || lower.includes('.js') || lower.includes('.css') || lower.includes('.woff')) return false;
    return (
      lower.includes('ai-sandbox-videofx') ||
      lower.includes('videofx') ||
      lower.includes('/videoplayback') ||
      lower.includes('googlevideo.com') ||
      /\.(mp4|webm|mov)(\?|$)/i.test(lower) ||
      (lower.includes('storage.googleapis.com') && (lower.includes('video') || lower.includes('veo')))
    );
  }

  function isLikelyImageResourceUrl(u) {
    if (!u || typeof u !== 'string') return false;
    if (!u.startsWith('https://') && !u.startsWith('http://')) return false;
    const lower = u.toLowerCase();
    if (lower.includes('googleusercontent.com/a/') || lower.includes('/avatar') || lower.includes('favicon')) return false;
    return (
      lower.includes('imagefx') ||
      lower.includes('ai-sandbox-image') ||
      (lower.includes('storage.googleapis.com') && /\.(png|jpe?g|webp)(\?|$)/i.test(lower)) ||
      (lower.includes('googleusercontent.com') && !lower.includes('=s32') && !lower.includes('=s48') && !lower.includes('=s64'))
    );
  }

  function snapshotExistingMedia() {
    const urls = new Set();
    queryAllDeep('video, video source').forEach((el) => {
      const s = normalizeMediaUrl(el.currentSrc || el.getAttribute('src') || el.src || '');
      if (s) urls.add(s);
    });
    queryAllDeep('img').forEach((img) => {
      const s = normalizeMediaUrl(img.currentSrc || img.getAttribute('src') || img.src || '');
      if (s) urls.add(s);
    });
    queryAllDeep('a[href]').forEach((a) => {
      const href = normalizeMediaUrl(a.getAttribute('href') || a.href || '');
      if (isLikelyVideoResourceUrl(href) || isLikelyImageResourceUrl(href)) urls.add(href);
    });
    for (const item of apiCapturedMedia) {
      if (item && item.url) urls.add(item.url);
    }
    try {
      const entries = performance.getEntriesByType('resource') || [];
      for (const e of entries) {
        const name = normalizeMediaUrl(e && e.name ? e.name : '');
        if (isLikelyVideoResourceUrl(name) || isLikelyImageResourceUrl(name)) {
          urls.add(name);
        }
      }
    } catch {
      // ignore
    }
    return urls;
  }

  function startMediaObserver(observedList) {
    const recordNode = (node) => {
      if (!node || node.nodeType !== 1) return;
      if (node.closest && node.closest('#n3on-flow-bridge-hud')) return;
      if (node.tagName === 'IMG' || node.tagName === 'VIDEO') {
        observedList.unshift(node);
      } else if (node.querySelectorAll) {
        node.querySelectorAll('img, video').forEach((child) => {
          observedList.unshift(child);
        });
      }
      if (observedList.length > 160) {
        observedList.length = 160;
      }
    };

    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'childList') {
          m.addedNodes.forEach(recordNode);
        } else if (m.type === 'attributes' && m.target) {
          recordNode(m.target);
        }
      }
    });

    try {
      observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src', 'srcset'],
      });
    } catch {
      // ignore
    }
    return observer;
  }

  async function blobUrlToDataUrl(url, fallbackMime) {
    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const blob = await res.blob();
    if (blob.size < 2048) throw new Error('Tệp quá nhỏ (' + blob.size + ' bytes)');
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve({ dataUrl: reader.result, mimeType: blob.type || fallbackMime });
      reader.onerror = () => reject(new Error('Không đọc được Blob media'));
      reader.readAsDataURL(blob);
    });
  }

  function isValidGeneratedImage(img, src) {
    if (!img || !src) return false;
    if (img.closest && img.closest('#n3on-flow-bridge-hud')) return false;
    if (src.startsWith('data:image/svg')) return false;
    if (src.includes('googleusercontent.com/a/') || src.includes('/avatar') || src.includes('favicon')) return false;
    if (!img.complete || img.naturalWidth < 240 || img.naturalHeight < 240) return false;
    return true;
  }

  function isValidGeneratedVideo(v, src) {
    if (!v || !src) return false;
    if (v.closest && v.closest('#n3on-flow-bridge-hud')) return false;
    if (!src.startsWith('blob:') && !src.startsWith('https://') && !src.startsWith('http://')) return false;
    return v.readyState >= 1 || v.videoWidth >= 120 || v.duration > 0 || src.startsWith('https://') || src.startsWith('blob:');
  }

  async function captureLatestMedia(kind, baselineUrls, observedNodes, sinceAtMs = 0, sincePerfTime = 0) {
    const base = baselineUrls instanceof Set ? baselineUrls : new Set();
    const checkedUrls = new Set();

    // LAYER 1: MAIN-world API JSON sniffer (captures Veo signed URLs directly from Google Flow API responses!)
    for (const item of apiCapturedMedia) {
      if (!item || item.kind !== kind || !item.url) continue;
      if (sinceAtMs > 0 && item.at < sinceAtMs - 1500) continue;
      const clean = normalizeMediaUrl(item.url);
      if (base.has(clean) || base.has(item.url)) continue;
      return { ok: true, mediaUrl: clean, mimeType: item.mimeType || (kind === 'video' ? 'video/mp4' : 'image/png'), source: 'api-sniffer' };
    }

    // LAYER 2: background.js chrome.webRequest network capture (bypasses MSE blob: & lazy DOM cards!)
    try {
      const netRes = await safeSendRuntimeMessage({
        type: 'FLOW_GET_NET_CAPTURED_MEDIA',
        kind,
        sinceAt: sinceAtMs > 0 ? Math.max(0, sinceAtMs - 1500) : 0,
        excludeUrls: Array.from(base),
      });
      if (netRes && netRes.ok && Array.isArray(netRes.items) && netRes.items.length > 0) {
        const newest = netRes.items[0];
        if (newest && newest.url) {
          const clean = normalizeMediaUrl(newest.url);
          if (!base.has(clean) && !base.has(newest.url)) {
            return {
              ok: true,
              mediaUrl: clean,
              mimeType: newest.mimeType || (kind === 'video' ? 'video/mp4' : 'image/png'),
              source: 'webRequest',
            };
          }
        }
      }
    } catch {
      // ignore
    }

    // LAYER 3: Performance Resource Timing API (catches GCS / Veo media fetches already completed in page)
    try {
      const perfEntries = performance.getEntriesByType('resource') || [];
      for (let i = perfEntries.length - 1; i >= 0; i -= 1) {
        const entry = perfEntries[i];
        if (!entry || !entry.name) continue;
        if (sincePerfTime > 0 && entry.startTime < sincePerfTime - 500) continue;
        const clean = normalizeMediaUrl(entry.name);
        if (base.has(clean) || base.has(entry.name)) continue;
        if (kind === 'video' && isLikelyVideoResourceUrl(clean)) {
          return { ok: true, mediaUrl: clean, mimeType: 'video/mp4', source: 'performance' };
        }
        if (kind === 'image' && isLikelyImageResourceUrl(clean)) {
          return { ok: true, mediaUrl: clean, mimeType: 'image/png', source: 'performance' };
        }
      }
    } catch {
      // ignore
    }

    // LAYER 4: DOM MutationObserver + <video> / <a download> / <img>
    if (kind === 'video') {
      // Check direct download links (<a href="https://...mp4">) first
      const links = queryAllDeep('a[href]');
      for (let i = links.length - 1; i >= 0; i -= 1) {
        const a = links[i];
        const href = normalizeMediaUrl(a.getAttribute('href') || a.href || '');
        if (!href || checkedUrls.has(href) || base.has(href)) continue;
        if (isLikelyVideoResourceUrl(href)) {
          checkedUrls.add(href);
          return { ok: true, mediaUrl: href, mimeType: 'video/mp4', source: 'dom-link' };
        }
      }

      const domVideos = queryAllDeep('video');
      const ordered = [
        ...(Array.isArray(observedNodes) ? observedNodes.filter((n) => n && n.tagName === 'VIDEO' && document.contains(n)) : []),
        ...[...domVideos].reverse(),
        ...domVideos,
      ];

      for (const v of ordered) {
        const rawSrc = getMediaUrlFromElement(v);
        const src = normalizeMediaUrl(rawSrc);
        if (!src || checkedUrls.has(src) || base.has(src) || base.has(rawSrc)) continue;
        checkedUrls.add(src);
        if (!isValidGeneratedVideo(v, src)) continue;

        if (src.startsWith('https://') || src.startsWith('http://')) {
          return { ok: true, mediaUrl: src, mimeType: 'video/mp4', source: 'dom-video' };
        }
        if (src.startsWith('blob:')) {
          try {
            const payload = await blobUrlToDataUrl(src, 'video/mp4');
            return { ok: true, ...payload, source: 'dom-blob' };
          } catch {
            // MediaSource blob: cannot be fetched directly; Layers 1-3 will catch the real CDN URL
          }
        }
      }
      return null;
    }

    // kind === 'image'
    const domImgs = queryAllDeep('img');
    const ordered = [
      ...(Array.isArray(observedNodes) ? observedNodes.filter((n) => n && n.tagName === 'IMG' && document.contains(n)) : []),
      ...[...domImgs].reverse(),
      ...domImgs,
    ];

    for (const img of ordered) {
      const rawSrc = getMediaUrlFromElement(img);
      const src = normalizeMediaUrl(rawSrc);
      if (!src || checkedUrls.has(src) || base.has(src) || base.has(rawSrc)) continue;
      checkedUrls.add(src);
      if (!isValidGeneratedImage(img, src)) continue;

      if (src.startsWith('data:image/') && src.length > 3000) {
        const mimeMatch = src.match(/^data:([^;]+);base64,/);
        return { ok: true, dataUrl: src, mimeType: mimeMatch ? mimeMatch[1] : 'image/png', source: 'dom-dataurl' };
      }

      if (src.startsWith('https://') || src.startsWith('http://')) {
        return { ok: true, mediaUrl: src, mimeType: 'image/png', source: 'dom-img' };
      }

      if (src.startsWith('blob:')) {
        try {
          const payload = await blobUrlToDataUrl(src, 'image/png');
          return { ok: true, ...payload, source: 'dom-blob' };
        } catch {
          try {
            const canvas = document.createElement('canvas');
            canvas.width = img.naturalWidth;
            canvas.height = img.naturalHeight;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0);
            const dataUrl = canvas.toDataURL('image/png');
            if (dataUrl && dataUrl.length > 3000) {
              return { ok: true, dataUrl, mimeType: 'image/png', source: 'dom-canvas' };
            }
          } catch {
            // continue to next candidate
          }
        }
      }
    }
    return null;
  }

  function scorePromptElement(el) {
    if (!el || !isVisible(el)) return -1;
    if (el.closest && el.closest('#n3on-flow-bridge-hud')) return -1;
    if (el.disabled || el.readOnly || el.getAttribute('aria-disabled') === 'true') return -1;
    if (el.getAttribute('contenteditable') === 'false') return -1;

    const rect = el.getBoundingClientRect();
    if (rect.width < 60 || rect.height < 16) return -1;

    const hint = (
      (el.getAttribute('placeholder') || '') +
      ' ' +
      (el.getAttribute('aria-label') || '') +
      ' ' +
      (el.getAttribute('data-placeholder') || '') +
      ' ' +
      (el.getAttribute('name') || '') +
      ' ' +
      (el.id || '') +
      ' ' +
      (el.parentElement?.textContent?.slice(0, 120) || '')
    ).toLowerCase();

    if (/search|tìm kiếm|filter|lọc|rename|đổi tên|project title|tên dự án|email|password/.test(hint)) {
      return 10;
    }

    let score = Math.min(rect.width * rect.height, 200000) / 500;
    if (el.tagName === 'TEXTAREA') score += 600;
    else if (el.hasAttribute('contenteditable') || el.getAttribute('role') === 'textbox') score += 550;
    else if (el.tagName === 'INPUT') score += 200;

    if (/prompt|generate|describe|video|image|scene|frame|tạo|mô tả|nhập|cảnh|write|type|what do you want|make|imagine|story/.test(hint)) {
      score += 1000;
    }

    if (rect.top >= window.innerHeight * 0.35) {
      score += 250;
    }

    return score;
  }

  function findPromptInput() {
    const selector = [
      'textarea',
      '[contenteditable]:not([contenteditable="false"])',
      '[role="textbox"]',
      'div[data-slate-editor="true"]',
      'div[data-lexical-editor="true"]',
      '.ProseMirror',
      'input[type="text"]',
      'input:not([type])',
    ].join(', ');

    const scored = queryAllDeep(selector)
      .map((el) => ({ el, score: scorePromptElement(el) }))
      .filter((x) => x.score > 20)
      .sort((a, b) => b.score - a.score);

    return scored.length > 0 ? scored[0].el : null;
  }

  async function waitForPromptInput(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = findPromptInput();
      if (found) return found;
      await sleep(450);
    }
    return findPromptInput();
  }

  async function tryAutoEnterFlowProject() {
    const enterPatterns = [
      /^\+?\s*new project$/i,
      /new project/i,
      /dự án mới/i,
      /create with flow/i,
      /tạo dự án/i,
      /start creating/i,
      /open flow/i,
      /add to scene/i,
      /thêm vào cảnh/i,
    ];
    const clickables = queryAllDeep('button, a, [role="button"]').filter(
      (el) => isVisible(el) && !el.disabled && !el.closest('#n3on-flow-bridge-hud')
    );
    for (const pat of enterPatterns) {
      const hit = clickables.find((el) => {
        const txt = ((el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '')).trim();
        if (txt.length > 80) return false;
        return pat.test(txt);
      });
      if (hit) {
        realClick(hit);
        const found = await waitForPromptInput(7500);
        if (found) return found;
      }
    }
    return null;
  }

  function getPromptValue(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return String(el.value || '');
    return String(el.innerText || el.textContent || '');
  }

  function realClick(el) {
    if (!el) return;
    try {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
    } catch {
      // ignore
    }
    const rect = el.getBoundingClientRect();
    const cx = Math.round(rect.left + rect.width / 2);
    const cy = Math.round(rect.top + rect.height / 2);
    const commonMouse = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: cx,
      clientY: cy,
      button: 0,
      buttons: 1,
    };
    const commonPointer = {
      ...commonMouse,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
    };
    try {
      el.dispatchEvent(new PointerEvent('pointerover', commonPointer));
      el.dispatchEvent(new MouseEvent('mouseover', commonMouse));
      el.dispatchEvent(new PointerEvent('pointerenter', { ...commonPointer, bubbles: false }));
      el.dispatchEvent(new PointerEvent('pointerdown', commonPointer));
      el.dispatchEvent(new MouseEvent('mousedown', commonMouse));
      if (typeof el.focus === 'function') el.focus();
      el.dispatchEvent(new PointerEvent('pointerup', { ...commonPointer, buttons: 0 }));
      el.dispatchEvent(new MouseEvent('mouseup', { ...commonMouse, buttons: 0 }));
      if (typeof el.click === 'function') {
        el.click();
      } else {
        el.dispatchEvent(new MouseEvent('click', { ...commonMouse, buttons: 0 }));
      }
    } catch {
      try {
        el.click();
      } catch {
        // ignore
      }
    }
  }

  function fireEnterKey(el, withCtrl) {
    if (!el) return;
    el.focus();
    const opts = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      ctrlKey: Boolean(withCtrl),
      metaKey: false,
      shiftKey: false,
      bubbles: true,
      cancelable: true,
      composed: true,
    };
    el.dispatchEvent(new KeyboardEvent('keydown', opts));
    el.dispatchEvent(new KeyboardEvent('keypress', opts));
    el.dispatchEvent(new KeyboardEvent('keyup', opts));
  }

  async function fillPrompt(el, text) {
    realClick(el);
    el.focus();
    await sleep(220);

    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      const prevVal = el.value;
      if (setter) setter.call(el, text);
      else el.value = text;
      if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
        el._valueTracker.setValue(prevVal === text ? '' : prevVal);
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      const hasEmbeddedMedia = Boolean(
        el.querySelector && el.querySelector('img, figure, [data-attachment], [data-testid*="attachment"], [data-testid*="image"]')
      );
      const curText = getPromptValue(el).trim();

      if (!hasEmbeddedMedia && curText.length > 0) {
        try {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(el);
          sel.removeAllRanges();
          sel.addRange(range);
        } catch {
          // ignore
        }
        document.execCommand('selectAll', false);
        document.execCommand('delete', false);
        await sleep(80);
      } else {
        try {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        } catch {
          // ignore
        }
      }

      let pastedOk = false;
      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        const pasteEvt = new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
          composed: true,
        });
        el.dispatchEvent(pasteEvt);
        await sleep(160);
        pastedOk = getPromptValue(el).trim().length >= Math.min(10, text.trim().length);
      } catch {
        pastedOk = false;
      }

      if (!pastedOk) {
        if (!hasEmbeddedMedia) document.execCommand('selectAll', false);
        document.execCommand('insertText', false, text);
        await sleep(140);
      }

      if (getPromptValue(el).trim().length < Math.min(10, text.trim().length)) {
        el.dispatchEvent(
          new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertText',
            data: text,
          })
        );
        if (hasEmbeddedMedia) {
          el.appendChild(document.createTextNode((curText ? '\n' : '') + text));
        } else {
          el.textContent = text;
        }
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      }
    }
    await sleep(420);
  }

  async function trySwitchFlowMode(kind, hasKeyframe, hasRefs) {
    const modePatterns =
      kind === 'image'
        ? [/^images?$/i, /create image/i, /text to image/i, /tạo ảnh/i, /hình ảnh/i]
        : hasKeyframe
        ? [/frames to video/i, /ingredients to video/i, /image to video/i, /khung hình thành video/i, /text to video/i, /^videos?$/i, /tạo video/i]
        : hasRefs
        ? [/ingredients to video/i, /thành phần thành video/i, /text to video/i, /frames to video/i, /^videos?$/i, /tạo video/i]
        : [/text to video/i, /ingredients to video/i, /frames to video/i, /^videos?$/i, /tạo video/i];

    const forbidden = /add|upload|delete|remove|download|settings|close|xóa|tải|lưu|export|project|dự án|scene builder/i;

    const findMatchingControl = (selector) => {
      const els = queryAllDeep(selector).filter((b) => isVisible(b) && !b.disabled && !b.closest('#n3on-flow-bridge-hud'));
      for (const pat of modePatterns) {
        const hit = els.find((b) => {
          const txt = ((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '')).replace(/\s+/g, ' ').trim();
          if (!txt || txt.length > 42 || forbidden.test(txt)) return false;
          return pat.test(txt);
        });
        if (hit) return hit;
      }
      return null;
    };

    // 1. Check directly visible mode tabs/buttons first
    const directHit = findMatchingControl('button:not([aria-haspopup]), [role="tab"], [role="radio"]');
    if (directHit) {
      if (directHit.getAttribute('aria-selected') !== 'true' && directHit.getAttribute('aria-checked') !== 'true') {
        realClick(directHit);
        await sleep(650);
      }
      return true;
    }

    // 2. Check mode selector dropdown / combobox (common in Google Flow composer!)
    const dropdownTriggers = queryAllDeep(
      'button[aria-haspopup="listbox"], button[aria-haspopup="menu"], button[aria-haspopup="true"], [role="combobox"]'
    ).filter((b) => isVisible(b) && !b.disabled && !b.closest('#n3on-flow-bridge-hud'));

    const modeTrigger = dropdownTriggers.find((b) => {
      const txt = ((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '')).replace(/\s+/g, ' ').trim();
      if (!txt || txt.length > 52) return false;
      return /text to video|frames to video|ingredients|create image|text to image|^image|^video|tạo ảnh|tạo video/i.test(txt);
    });

    if (modeTrigger) {
      const currentTxt = ((modeTrigger.textContent || '') + ' ' + (modeTrigger.getAttribute('aria-label') || '')).trim();
      const alreadyMatches = modePatterns.some((pat) => pat.test(currentTxt));
      if (alreadyMatches) return true;

      realClick(modeTrigger);
      await sleep(420);
      const optionHit = findMatchingControl('[role="option"], [role="menuitem"], [role="menuitemradio"], li, button');
      if (optionHit && optionHit !== modeTrigger) {
        realClick(optionHit);
        await sleep(700);
        return true;
      }
      // Close menu cleanly if nothing matched
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await sleep(180);
    }

    return false;
  }

  function findComposerRoot(promptEl) {
    if (!promptEl) return document.body;
    let best = promptEl.parentElement || document.body;
    let cur = promptEl.parentElement;
    for (let depth = 0; depth < 8 && cur && cur !== document.body; depth += 1) {
      try {
        const r = cur.getBoundingClientRect();
        if (r.width >= 200 && r.height > 0 && r.height <= 560) {
          best = cur;
        }
        if (cur.tagName === 'FORM') {
          best = cur;
          break;
        }
      } catch {
        // ignore
      }
      cur = cur.parentElement;
    }
    return best;
  }

  function snapshotComposerAttachments(composerRoot) {
    const tokens = new Set();
    const root = composerRoot || document;
    queryAllDeep('img', root).forEach((img, idx) => {
      if (img.closest && img.closest('#n3on-flow-bridge-hud')) return;
      const src = normalizeMediaUrl(img.currentSrc || img.getAttribute('src') || img.src || '');
      if (!src || src.startsWith('data:image/svg') || src.includes('googleusercontent.com/a/') || src.includes('/avatar')) return;
      const r = img.getBoundingClientRect();
      if (r.width > 0 && r.width <= 20 && r.height <= 20 && !src.startsWith('blob:') && !src.startsWith('data:image/')) return;
      tokens.add('img:' + src + ':' + idx);
    });
    queryAllDeep('[style*="background-image"], [role="img"]', root).forEach((el, idx) => {
      if (el.closest && el.closest('#n3on-flow-bridge-hud')) return;
      const bg = (el.style && el.style.backgroundImage) || '';
      if (bg.includes('blob:') || bg.includes('data:image/')) {
        tokens.add('bg:' + bg.slice(0, 96) + ':' + idx);
      }
    });
    queryAllDeep('button, [role="button"], [data-testid], [class*="chip" i], [class*="attach" i], [class*="preview" i]', root).forEach((el, idx) => {
      if (el.closest && el.closest('#n3on-flow-bridge-hud')) return;
      const hint = (
        (el.getAttribute('aria-label') || '') +
        ' ' +
        (el.getAttribute('title') || '') +
        ' ' +
        (el.getAttribute('data-testid') || '') +
        ' ' +
        (typeof el.className === 'string' ? el.className : '')
      ).toLowerCase();
      if (
        /remove.*(image|frame|attachment|file|media|photo|ingredient)|delete.*(image|frame|attachment|file)|xóa.*ảnh|attachment-preview|image-preview|uploaded-image|frame-thumbnail|ingredient-chip|media-chip/.test(
          hint
        )
      ) {
        tokens.add('chip:' + hint.slice(0, 64) + ':' + idx);
      }
    });
    return { count: tokens.size, tokens };
  }

  function countComposerSpinners(composerRoot) {
    if (!composerRoot) return 0;
    let c = 0;
    queryAllDeep('[role="progressbar"], [aria-busy="true"], progress', composerRoot).forEach((el) => {
      if (!el.closest || !el.closest('#n3on-flow-bridge-hud')) c += 1;
    });
    return c;
  }

  function hasAttachmentIncrease(beforeSig, afterSig) {
    if (afterSig.count > beforeSig.count) return true;
    for (const t of afterSig.tokens) {
      if (!beforeSig.tokens.has(t)) return true;
    }
    return false;
  }

  async function waitForAttachmentAndSettle(composerRoot, beforeSig, timeoutMs = 2600) {
    const deadline = Date.now() + timeoutMs;
    let sawUploadActivity = false;
    while (Date.now() < deadline) {
      const afterSig = snapshotComposerAttachments(composerRoot);
      const spinners = countComposerSpinners(composerRoot);
      if (spinners > 0) sawUploadActivity = true;
      if (hasAttachmentIncrease(beforeSig, afterSig)) {
        // Wait briefly if upload spinner inside composer is still active
        const settleDeadline = Date.now() + 3500;
        while (Date.now() < settleDeadline && countComposerSpinners(composerRoot) > 0) {
          await sleep(220);
        }
        await sleep(320);
        const finalSig = snapshotComposerAttachments(composerRoot);
        let added = 0;
        for (const t of finalSig.tokens) {
          if (!beforeSig.tokens.has(t)) added += 1;
        }
        return Math.max(added, finalSig.count - beforeSig.count, 1);
      }
      await sleep(200);
    }
    return sawUploadActivity ? 1 : 0;
  }

  function getFileInputContextLabel(inp) {
    const parts = [
      inp.getAttribute('aria-label') || '',
      inp.getAttribute('title') || '',
      inp.getAttribute('name') || '',
      inp.id || '',
    ];
    let p = inp.parentElement;
    for (let i = 0; i < 3 && p && p !== document.body; i += 1) {
      parts.push((p.textContent || '').slice(0, 80));
      parts.push(p.getAttribute('aria-label') || '');
      p = p.parentElement;
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function findBestImageFileInputs(promptEl, composerRoot) {
    const promptRect = promptEl ? promptEl.getBoundingClientRect() : null;
    const all = queryAllDeep('input[type="file"]').filter((inp) => {
      if (inp.disabled) return false;
      if (inp.closest && inp.closest('#n3on-flow-bridge-hud')) return false;
      const accept = String(inp.getAttribute('accept') || '').toLowerCase();
      if (accept && !/image|\*|\.(png|jpe?g|webp|gif|bmp)/.test(accept)) return false;
      return true;
    });

    return all
      .map((inp) => {
        let score = 0;
        const inComposer = Boolean(composerRoot && composerRoot.contains && composerRoot.contains(inp));
        if (inComposer) score += 5000;
        else if (composerRoot && composerRoot.parentElement && composerRoot.parentElement.contains(inp)) score += 2000;

        const accept = String(inp.getAttribute('accept') || '').toLowerCase();
        if (accept.includes('image')) score += 600;
        if (inp.multiple) score += 350;

        const ctx = getFileInputContextLabel(inp);
        const isEndFrame = /end\s*frame|last\s*frame|khung\s*(cuối|kết thúc)|outro/.test(ctx);
        const isStartFrame = /start\s*frame|first\s*frame|opening|khung\s*(đầu|mở đầu)|ingredient|reference|attach|upload|tải ảnh/.test(ctx);
        if (isStartFrame) score += 900;
        if (isEndFrame) score -= 2200;

        if (promptRect) {
          try {
            const anchor = inp.parentElement || inp;
            const r = anchor.getBoundingClientRect();
            const dy = Math.abs((r.top + r.bottom) / 2 - (promptRect.top + promptRect.bottom) / 2);
            if (r.width > 0 || r.height > 0) {
              score -= Math.min(1800, Math.round(dy));
            }
          } catch {
            // ignore
          }
        }
        return { inp, score, inComposer, isEndFrame };
      })
      .sort((a, b) => b.score - a.score);
  }

  function assignFilesToInput(targetInput, fileList) {
    const dt = new DataTransfer();
    for (const f of fileList) dt.items.add(f);
    targetInput.files = dt.files;
    targetInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    targetInput.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  }

  async function tryAttachReferenceImages(refs, promptEl) {
    if (!Array.isArray(refs) || refs.length === 0) {
      return { attachedCount: 0, eventAcceptedCount: 0, method: 'none' };
    }

    // Always put starting keyframe first, then character refs
    const orderedRefs = [
      ...refs.filter((r) => r && r.role === 'keyframe'),
      ...refs.filter((r) => r && r.role !== 'keyframe'),
    ].slice(0, 3);

    const files = [];
    for (const ref of orderedRefs) {
      try {
        const res = await fetch(ref.dataUrl);
        const blob = await res.blob();
        const file = new File([blob], ref.name || 'reference.png', {
          type: ref.mimeType || blob.type || 'image/png',
        });
        files.push(file);
      } catch {
        // skip invalid ref
      }
    }
    if (files.length === 0) {
      return { attachedCount: 0, eventAcceptedCount: 0, method: 'no_valid_files' };
    }

    const composerRoot = findComposerRoot(promptEl);
    let currentSig = snapshotComposerAttachments(composerRoot);
    let totalAttached = 0;
    let eventAcceptedCount = 0;

    // Strategy A: Composer-scoped or nearest image <input type="file">
    const rankedInputs = findBestImageFileInputs(promptEl, composerRoot).filter((x) => !x.isEndFrame);
    if (rankedInputs.length > 0) {
      const primary = rankedInputs[0].inp;
      if (primary.multiple || files.length === 1) {
        try {
          assignFilesToInput(primary, files);
          if (primary.files && primary.files.length > 0) eventAcceptedCount += primary.files.length;
          const added = await waitForAttachmentAndSettle(composerRoot, currentSig, 2600);
          if (added > 0) {
            totalAttached += added;
            return { attachedCount: totalAttached, eventAcceptedCount, method: 'input_multiple' };
          }
        } catch {
          // try single-file fallback below
        }
      }

      // Single-file input(s): attach keyframe (files[0]) first, then look for next input/slot
      try {
        assignFilesToInput(primary, [files[0]]);
        if (primary.files && primary.files.length > 0) eventAcceptedCount += 1;
        const added0 = await waitForAttachmentAndSettle(composerRoot, currentSig, 2600);
        if (added0 > 0) {
          totalAttached += added0;
          currentSig = snapshotComposerAttachments(composerRoot);
          for (let i = 1; i < files.length; i += 1) {
            const refreshedInputs = findBestImageFileInputs(promptEl, composerRoot).filter((x) => !x.isEndFrame);
            const nextInp =
              refreshedInputs.find((x) => x.inp !== primary)?.inp ||
              (refreshedInputs[0] ? refreshedInputs[0].inp : null);
            if (!nextInp) break;
            try {
              assignFilesToInput(nextInp, [files[i]]);
              const addedNext = await waitForAttachmentAndSettle(composerRoot, currentSig, 2000);
              if (addedNext > 0) {
                totalAttached += addedNext;
                currentSig = snapshotComposerAttachments(composerRoot);
              } else {
                break;
              }
            } catch {
              break;
            }
          }
          return { attachedCount: totalAttached, eventAcceptedCount, method: 'input_sequential' };
        }
      } catch {
        // continue to Paste strategy
      }
    }

    // Strategy B: Clipboard Paste (works on unified Flow / Gemini / ProseMirror / Lexical chat composers!)
    const pasteTargets = [promptEl, composerRoot].filter(Boolean);
    for (const target of pasteTargets) {
      const batchOptions = files.length > 1 ? [files, [files[0]]] : [files];
      for (const batch of batchOptions) {
        try {
          if (target === promptEl) {
            realClick(promptEl);
            promptEl.focus();
            try {
              const sel = window.getSelection();
              if (sel && promptEl.isContentEditable) {
                const r = document.createRange();
                r.selectNodeContents(promptEl);
                r.collapse(false);
                sel.removeAllRanges();
                sel.addRange(r);
              }
            } catch {
              // ignore
            }
            await sleep(120);
          }
          const dt = new DataTransfer();
          for (const f of batch) dt.items.add(f);
          const pasteEvt = new ClipboardEvent('paste', {
            clipboardData: dt,
            bubbles: true,
            cancelable: true,
            composed: true,
          });
          const notCancelled = target.dispatchEvent(pasteEvt);
          if (!notCancelled) eventAcceptedCount = Math.max(eventAcceptedCount, batch.length);
          const added = await waitForAttachmentAndSettle(composerRoot, currentSig, 2200);
          if (added > 0) {
            totalAttached += added;
            currentSig = snapshotComposerAttachments(composerRoot);
            // If only files[0] pasted and there are more refs, try pasting files[1..] individually
            if (batch.length === 1 && files.length > 1) {
              for (let i = 1; i < files.length; i += 1) {
                const dtOne = new DataTransfer();
                dtOne.items.add(files[i]);
                target.dispatchEvent(
                  new ClipboardEvent('paste', { clipboardData: dtOne, bubbles: true, cancelable: true, composed: true })
                );
                const addedOne = await waitForAttachmentAndSettle(composerRoot, currentSig, 1600);
                if (addedOne > 0) {
                  totalAttached += addedOne;
                  currentSig = snapshotComposerAttachments(composerRoot);
                }
              }
            }
            return { attachedCount: totalAttached, eventAcceptedCount, method: 'clipboard_paste' };
          }
        } catch {
          // try next target/batch
        }
      }
    }

    // Strategy C: Drag & Drop onto promptEl / composerRoot / dropzone
    const dropTargets = [promptEl, composerRoot].filter(Boolean);
    for (const target of dropTargets) {
      const batchOptions = files.length > 1 ? [files, [files[0]]] : [files];
      for (const batch of batchOptions) {
        try {
          const dt = new DataTransfer();
          dt.effectAllowed = 'all';
          dt.dropEffect = 'copy';
          for (const f of batch) dt.items.add(f);
          target.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true, composed: true }));
          target.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true, composed: true }));
          const notCancelled = target.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true, composed: true }));
          if (!notCancelled) eventAcceptedCount = Math.max(eventAcceptedCount, batch.length);
          const added = await waitForAttachmentAndSettle(composerRoot, currentSig, 2400);
          if (added > 0) {
            totalAttached += added;
            return { attachedCount: totalAttached, eventAcceptedCount, method: 'drag_drop' };
          }
        } catch {
          // continue
        }
      }
    }

    // Strategy D: Safely open popover menu buttons (aria-haspopup) inside composerRoot to mount lazy <input type="file">
    // NOTE: Only clicks menu openers (aria-haspopup), NEVER clicks <input type="file"> directly so no native OS file dialog opens!
    if (composerRoot) {
      const menuOpeners = queryAllDeep('button[aria-haspopup], [role="button"][aria-haspopup]', composerRoot).filter((b) => {
        if (!isVisible(b) || b.disabled || b.closest('#n3on-flow-bridge-hud')) return false;
        const txt = ((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '')).toLowerCase();
        return /\badd\b|\+|attach|upload|frame|ingredient|media|image|photo|thêm|đính kèm|tải ảnh/.test(txt);
      });
      for (const opener of menuOpeners.slice(0, 2)) {
        try {
          realClick(opener);
          await sleep(450);
          const mountedInputs = findBestImageFileInputs(promptEl, document.body).filter((x) => !x.isEndFrame);
          if (mountedInputs.length > 0) {
            const inp = mountedInputs[0].inp;
            const batch = inp.multiple ? files : [files[0]];
            assignFilesToInput(inp, batch);
            if (inp.files && inp.files.length > 0) eventAcceptedCount += inp.files.length;
            const added = await waitForAttachmentAndSettle(composerRoot, currentSig, 2400);
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            await sleep(160);
            if (added > 0) {
              totalAttached += added;
              return { attachedCount: totalAttached, eventAcceptedCount, method: 'menu_mounted_input' };
            }
          } else {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            await sleep(160);
          }
        } catch {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        }
      }
    }

    return {
      attachedCount: totalAttached,
      eventAcceptedCount,
      method: eventAcceptedCount > 0 ? 'event_accepted_unverified' : 'failed',
      reason: rankedInputs.length === 0 ? 'chưa thấy input[type=file] trong khung nhập Flow' : 'Flow chưa nhận tệp đính kèm',
    };
  }

  function snapshotFlowReplyTexts() {
    const seen = new Set();
    queryAllDeep('p, div, span, li, [role="alert"], [aria-live]').forEach((el) => {
      if (!isVisible(el) || (el.closest && el.closest('#n3on-flow-bridge-hud'))) return;
      if (el.closest && el.closest('textarea, [contenteditable="true"], [role="textbox"]')) return;
      const t = normalizeInlineText(el.textContent, 360);
      if (t.length >= 24 && t.length <= 360) {
        seen.add(t);
      }
    });
    return seen;
  }

  function detectFlowAssistantRejection(baselineTexts) {
    const rejectRegex =
      /i don't see an attached|please attach the starting keyframe|only supports \d+s videos|unable to generate|couldn't generate|can't generate|something went wrong|violates? (?:our|the) (?:policies|guidelines)|not enough credits|out of credits|insufficient credits|daily limit|quota exceeded|rate limit|switch to omni/i;
    const candidates = queryAllDeep('p, div, span, li, [role="alert"], [aria-live]');
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const el = candidates[i];
      if (!isVisible(el) || (el.closest && el.closest('#n3on-flow-bridge-hud'))) continue;
      if (el.closest && el.closest('textarea, [contenteditable="true"], [role="textbox"]')) continue;
      // Prefer leaf/message-sized blocks rather than the entire document wrapper
      const raw = normalizeInlineText(el.textContent, 420);
      if (raw.length < 24 || raw.length > 400) continue;
      if (baselineTexts && baselineTexts.has(raw)) continue;
      if (rejectRegex.test(raw)) {
        return raw;
      }
    }
    return '';
  }

  function describeButton(b) {
    if (!b) return '';
    return (
      (b.getAttribute('aria-label') || '') +
      ' ' +
      (b.textContent || '') +
      ' ' +
      (b.getAttribute('title') || '')
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 32);
  }

  function scoreLearnedButtonMatch(el, learned, promptRect) {
    if (!el || !learned || !isVisible(el)) return 0;
    if (el.closest && el.closest('#n3on-flow-bridge-hud')) return 0;

    let score = 0;
    const id = normalizeInlineText(el.id, 64);
    const dataTestId = normalizeInlineText(el.getAttribute('data-testid'), 80);
    const aria = normalizeInlineText(el.getAttribute('aria-label'), 80);
    const title = normalizeInlineText(el.getAttribute('title'), 80);
    const txt = normalizeInlineText(el.textContent, 64);
    const svgPath = getButtonSvgSignature(el);
    const iconText = getButtonIconText(el);

    if (learned.id && id && id === learned.id) score += 5000;
    if (learned.dataTestId && dataTestId && dataTestId === learned.dataTestId) score += 5000;
    if (learned.ariaLabel && aria && aria.toLowerCase() === learned.ariaLabel.toLowerCase()) score += 4500;
    if (learned.title && title && title.toLowerCase() === learned.title.toLowerCase()) score += 4000;
    if (learned.svgPath && svgPath && svgPath === learned.svgPath) score += 4200;
    if (learned.iconText && iconText && iconText.toLowerCase() === learned.iconText.toLowerCase()) score += 3600;
    if (learned.text && txt && txt.toLowerCase() === learned.text.toLowerCase()) score += 3500;

    if (learned.tagName && el.tagName && el.tagName.toUpperCase() === learned.tagName) {
      score += 250;
    }

    try {
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (learned.relToPrompt && promptRect) {
        const dxR = Math.abs((cx - promptRect.right) - learned.relToPrompt.dxFromRight);
        const dyB = Math.abs((cy - promptRect.bottom) - learned.relToPrompt.dyFromBottom);
        if (dxR <= 45 && dyB <= 45) score += 3200;
        else if (dxR <= 95 && dyB <= 95) score += 1800;
      } else if (learned.viewportRatio && window.innerWidth > 0 && window.innerHeight > 0) {
        const dxV = Math.abs(cx / window.innerWidth - learned.viewportRatio.x);
        const dyV = Math.abs(cy / window.innerHeight - learned.viewportRatio.y);
        if (dxV <= 0.04 && dyV <= 0.05) score += 2400;
      }
    } catch {
      // ignore
    }

    return score;
  }

  function findLearnedSubmitButton(promptEl, learned, includeDisabled = false) {
    if (!learned) return null;
    const promptRect = promptEl ? promptEl.getBoundingClientRect() : null;
    const pool = new Set();

    // 1. Direct CSS selector match first
    if (learned.cssSelector) {
      try {
        queryAllDeep(learned.cssSelector).forEach((el) => pool.add(el));
      } catch {
        // ignore invalid selector
      }
    }

    // 2. All standard clickable elements + custom tag if user learned a <div>/<span>/<a>
    const baseSelector =
      learned.tagName && !['BUTTON', 'INPUT'].includes(learned.tagName)
        ? 'button, [role="button"], input[type="submit"], ' + learned.tagName.toLowerCase()
        : 'button, [role="button"], input[type="submit"]';
    queryAllDeep(baseSelector).forEach((el) => pool.add(el));

    let best = null;
    for (const el of pool) {
      if (!isVisible(el)) continue;
      if (el.closest && el.closest('#n3on-flow-bridge-hud')) continue;
      if (!includeDisabled && (el.disabled || el.getAttribute('aria-disabled') === 'true')) continue;

      let s = scoreLearnedButtonMatch(el, learned, promptRect);
      if (learned.cssSelector) {
        try {
          if (el.matches && el.matches(learned.cssSelector)) s += 3800;
        } catch {
          // ignore
        }
      }
      if (s >= 2600 && (!best || s > best.score)) {
        best = {
          el,
          score: s + 6000,
          label: 'Đã nhớ: ' + (learned.displayLabel || describeButton(el) || 'Submit'),
          isLearned: true,
        };
      }
    }
    return best;
  }

  async function waitForLearnedButtonEnabled(promptEl, learned, timeoutMs = 1500) {
    if (!learned) return null;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const enabledHit = findLearnedSubmitButton(promptEl, learned, false);
      if (enabledHit) return enabledHit;
      const disabledHit = findLearnedSubmitButton(promptEl, learned, true);
      if (!disabledHit) break; // button doesn't exist on page at all
      await sleep(150);
    }
    return findLearnedSubmitButton(promptEl, learned, false);
  }

  function findSubmitCandidates(promptEl) {
    const learned = learnedSubmitCache;
    const promptRect = promptEl ? promptEl.getBoundingClientRect() : null;

    const composerNodes = new Set();
    let p = promptEl?.parentElement;
    for (let depth = 0; depth < 7 && p && p !== document.body; depth += 1) {
      const r = p.getBoundingClientRect();
      if (r.height > 0 && r.height <= 460) {
        composerNodes.add(p);
      }
      p = p.parentElement;
    }

    const forbidden =
      /new project|dự án mới|sign in|đăng nhập|upgrade|nâng cấp|cancel|hủy|close|đóng|delete|xóa|remove|download|tải xuống|upload|attach|add_photo|add_a_photo|settings|tune|cài đặt|aspect|ratio|tỷ lệ|model|veo\s*\d|imagen\s*\d|expand|collapse|more_vert|more_horiz|menu|help|feedback|share|chia sẻ|mic|voice|record|history|lịch sử|undo|redo|zoom|crop|edit|chỉnh sửa|frames to video|text to video|ingredients|scene builder|trình dựng|jump to|outputs? per prompt/i;

    const scored = [];
    const learnedHit = findLearnedSubmitButton(promptEl, learned, false);
    if (learnedHit) {
      scored.push(learnedHit);
    }

    const allButtons = queryAllDeep('button, [role="button"], input[type="submit"]').filter((b) => {
      if (learnedHit && b === learnedHit.el) return false;
      if (!isVisible(b)) return false;
      if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
      if (b.closest && b.closest('#n3on-flow-bridge-hud')) return false;
      const role = (b.getAttribute('role') || '').toLowerCase();
      if (role === 'tab' || role === 'option' || role === 'menuitem' || role === 'combobox' || role === 'radio') {
        return false;
      }
      const hasPopup = (b.getAttribute('aria-haspopup') || '').toLowerCase();
      if (hasPopup === 'listbox' || hasPopup === 'menu' || hasPopup === 'dialog' || hasPopup === 'true') {
        return false;
      }
      return true;
    });

    for (const b of allButtons) {
      const aria = normalizeInlineText(b.getAttribute('aria-label'), 80);
      const title = normalizeInlineText(b.getAttribute('title'), 80);
      const txt = normalizeInlineText(b.textContent, 64);
      const dataTestId = normalizeInlineText(b.getAttribute('data-testid'), 80);
      const combined = (aria + ' ' + txt + ' ' + title + ' ' + dataTestId).trim();

      if (combined.length > 90) continue;
      if (forbidden.test(combined)) continue;

      let score = 0;

      if (b.getAttribute('type') === 'submit') score += 1200;

      if (/arrow_forward|arrow_upward|arrow_right_alt|send|generate|submit|\beast\b|\bnorth\b/i.test(combined)) {
        score += 1100;
      }

      if (/^(create|tạo|gửi|run|go)$/i.test(txt) || /^(create|generate|tạo|gửi)/i.test(aria)) {
        score += 950;
      } else if (/\b(create|tạo|gửi)\b/i.test(combined) && txt.length <= 28) {
        score += 500;
      }

      let inComposer = false;
      for (const node of composerNodes) {
        if (node.contains(b)) {
          inComposer = true;
          break;
        }
      }
      if (inComposer) {
        score += 550;
      }

      const br = b.getBoundingClientRect();
      if (promptRect) {
        const dy = Math.abs((br.top + br.bottom) / 2 - (promptRect.top + promptRect.bottom) / 2);
        const isRightSide = br.left >= promptRect.left + promptRect.width * 0.45;
        const isNearVertically = dy <= Math.max(180, promptRect.height + 110);
        if (isRightSide && isNearVertically) {
          score += 420;
          score += Math.min(180, Math.round((br.right - promptRect.left) / 10));
        } else if (!inComposer && dy > 260) {
          score -= 350;
        }
      }

      const hasIcon = Boolean(b.querySelector('svg, i, .google-symbols, .material-icons, .material-symbols-outlined'));
      if (inComposer && hasIcon && txt.length <= 24) {
        score += 200;
      }
      try {
        const cs = window.getComputedStyle(b);
        const bg = cs.backgroundColor || '';
        if (inComposer && bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') {
          score += 140;
        }
      } catch {
        // ignore
      }

      if (score >= 450) {
        scored.push({ el: b, score, label: describeButton(b) || 'SubmitBtn' });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored;
  }

  function countBusyIndicators() {
    let count = 0;
    queryAllDeep('[role="progressbar"], [aria-busy="true"], progress').forEach((el) => {
      if (isVisible(el) && !el.closest('#n3on-flow-bridge-hud')) count += 1;
    });
    return count;
  }

  function checkSubmissionAccepted(promptEl, initialPromptLen, initialBusyCount, initialMediaCount, clickedBtn) {
    const nowLen = getPromptValue(promptEl).trim().length;
    if (initialPromptLen >= 12 && nowLen <= Math.floor(initialPromptLen * 0.45)) {
      return { accepted: true, reason: 'prompt_cleared' };
    }
    if (clickedBtn) {
      if (!document.contains(clickedBtn) || clickedBtn.disabled || clickedBtn.getAttribute('aria-disabled') === 'true') {
        return { accepted: true, reason: 'button_disabled' };
      }
    }
    if (countBusyIndicators() > initialBusyCount) {
      return { accepted: true, reason: 'progressbar_appeared' };
    }
    if (snapshotExistingMedia().size > initialMediaCount) {
      return { accepted: true, reason: 'media_count_increased' };
    }
    return { accepted: false, reason: 'still_waiting' };
  }

  async function autoSubmitPrompt(promptEl, jobPrompt, baselineUrls) {
    await loadLearnedSubmitSignature();
    refreshLearnButtonUi();
    const initialPromptLen = getPromptValue(promptEl).trim().length;
    const initialBusyCount = countBusyIndicators();
    const initialMediaCount = baselineUrls.size;
    let lastSubmitInfo = 'Chưa bấm';

    // Stage 0: User-learned submit button gets absolute #1 priority (waits up to 1.5s for button to enable after fillPrompt)
    if (learnedSubmitCache) {
      const learnedBtn = await waitForLearnedButtonEnabled(promptEl, learnedSubmitCache, 1500);
      if (learnedBtn && learnedBtn.el) {
        lastSubmitInfo = learnedBtn.label;
        setHud('Đang bấm nút Gửi đã ghi nhớ...', '[' + learnedBtn.label + ']', true, true);
        showLearnHighlightForEl(learnedBtn.el, 'emerald');
        setTimeout(() => hideLearnHighlight(), 900);
        realClick(learnedBtn.el);
        await sleep(1500);
        const check0 = checkSubmissionAccepted(promptEl, initialPromptLen, initialBusyCount, initialMediaCount, learnedBtn.el);
        if (check0.accepted) return { confirmed: true, submitInfo: learnedBtn.label + ' (' + check0.reason + ')' };
      }
    }

    // Stage 1: Score all submit candidates and perform full pointer/mouse click on #1
    const candidates1 = findSubmitCandidates(promptEl);
    if (candidates1.length > 0) {
      const top = candidates1[0];
      lastSubmitInfo = top.label;
      setHud('Đang tự động bấm nút Gửi trên Flow...', 'Nút [' + top.label + '] (score ' + top.score + ')', true, true);
      realClick(top.el);
      await sleep(1400);
      const check1 = checkSubmissionAccepted(promptEl, initialPromptLen, initialBusyCount, initialMediaCount, top.el);
      if (check1.accepted) return { confirmed: true, submitInfo: top.label + ' (' + check1.reason + ')' };
    }

    // Stage 2: Focus prompt + Enter / form.requestSubmit()
    setHud('Thử gửi bằng phím Enter trên Google Flow...', 'Tự động thử cách 2/4...', true, false);
    fireEnterKey(promptEl, false);
    await sleep(900);
    const check2a = checkSubmissionAccepted(promptEl, initialPromptLen, initialBusyCount, initialMediaCount, null);
    if (check2a.accepted) return { confirmed: true, submitInfo: 'Enter (' + check2a.reason + ')' };

    const form = promptEl.closest ? promptEl.closest('form') : null;
    if (form && typeof form.requestSubmit === 'function') {
      try {
        form.requestSubmit();
      } catch {
        // ignore
      }
      await sleep(900);
      const check2b = checkSubmissionAccepted(promptEl, initialPromptLen, initialBusyCount, initialMediaCount, null);
      if (check2b.accepted) return { confirmed: true, submitInfo: 'FormSubmit (' + check2b.reason + ')' };
    }

    // Stage 3: Request tab focus, re-sync prompt input event, click #1 + Ctrl+Enter
    setHud('Đang kích hoạt tab Flow & gửi lại lệnh...', 'Tự động thử cách 3/4...', true, false);
    await safeSendRuntimeMessage({ type: 'FLOW_FOCUS_FOR_SUBMIT' });
    await sleep(350);
    if (getPromptValue(promptEl).trim().length < Math.min(10, jobPrompt.trim().length)) {
      await fillPrompt(promptEl, jobPrompt);
    }
    const candidates3 = findSubmitCandidates(promptEl);
    if (candidates3.length > 0) {
      const top3 = candidates3[0];
      lastSubmitInfo = top3.label;
      realClick(top3.el);
      await sleep(1200);
      const check3a = checkSubmissionAccepted(promptEl, initialPromptLen, initialBusyCount, initialMediaCount, top3.el);
      if (check3a.accepted) return { confirmed: true, submitInfo: top3.label + ' (' + check3a.reason + ')' };
    }
    fireEnterKey(promptEl, true);
    await sleep(1000);
    const check3b = checkSubmissionAccepted(promptEl, initialPromptLen, initialBusyCount, initialMediaCount, null);
    if (check3b.accepted) return { confirmed: true, submitInfo: 'Ctrl+Enter (' + check3b.reason + ')' };

    // Stage 4: Try 2nd-ranked candidate button inside the composer
    if (candidates3.length > 1) {
      const second = candidates3[1];
      lastSubmitInfo = second.label;
      setHud('Thử nút gửi dự phòng [' + second.label + ']...', 'Tự động thử cách 4/4...', true, false);
      realClick(second.el);
      await sleep(1300);
      const check4 = checkSubmissionAccepted(promptEl, initialPromptLen, initialBusyCount, initialMediaCount, second.el);
      if (check4.accepted) return { confirmed: true, submitInfo: second.label + ' (' + check4.reason + ')' };
    }

    return { confirmed: false, submitInfo: lastSubmitInfo };
  }

  async function runFlowJobOnPage(job) {
    if (!isFlowPageUrl()) {
      return {
        ok: false,
        error:
          'Tab hiện tại (' +
          location.hostname +
          ') không phải trang Google Flow (labs.google / flow.google). Hãy mở tab Google Flow và không gắn nhầm tab App.',
      };
    }

    activeJobRef = job;
    activeJobRunning = true;
    const observedNodes = [];
    const mediaObserver = startMediaObserver(observedNodes);

    const reportProgress = (phase, elapsedSec) => {
      void safeSendRuntimeMessage({
        type: 'FLOW_JOB_PROGRESS',
        jobId: job.jobId,
        sessionId: job.sessionId,
        taskCode: job.taskCode,
        phase,
        elapsedSec: elapsedSec || 0,
      });
    };

    try {
      setHud(
        'Đang chạy [' + job.taskCode + '] · ' + (job.kind === 'image' ? 'Tạo Ảnh Flow' : 'Tạo Video Veo'),
        'Phiên ' + job.sessionId + ' — Đang tìm khung nhập prompt...',
        true,
        false
      );
      reportProgress('Đang tìm khung nhập prompt', 0);

      let promptEl = await waitForPromptInput(3500);
      if (!promptEl) {
        setHud('[' + job.taskCode + '] Đang tự mở dự án Google Flow...', 'Tìm nút New project / Dự án mới...', true, false);
        promptEl = await tryAutoEnterFlowProject();
      }

      const hasKeyframe = Array.isArray(job.referenceImages) && job.referenceImages.some((r) => r && r.role === 'keyframe');
      const hasRefs = Array.isArray(job.referenceImages) && job.referenceImages.length > 0;
      if (promptEl) {
        reportProgress('Đang chọn chế độ ' + (job.kind === 'image' ? 'Tạo Ảnh' : 'Tạo Video'), 1);
        await trySwitchFlowMode(job.kind, hasKeyframe, hasRefs);
        promptEl = (await waitForPromptInput(1800)) || promptEl;
      }

      if (!promptEl) {
        const diagUrl = location.hostname + location.pathname.slice(0, 48);
        const editablesCount = queryAllDeep('textarea, [contenteditable], [role="textbox"], input[type="text"]').length;
        const errMsg =
          'Không tìm thấy ô nhập prompt trên tab Flow (' +
          diagUrl +
          ', inputs=' +
          editablesCount +
          '). Hãy mở sẵn 1 dự án (New project) trên Google Flow, đảm bảo thấy khung nhập mô tả rồi bấm Chạy lại.';
        setHud('Chưa thấy ô nhập prompt [' + job.taskCode + ']', 'URL: ' + diagUrl + ' — Hãy vào trong Dự án mới trên Flow.', false, false);
        return { ok: false, error: errMsg };
      }

      if (job.referenceImages && job.referenceImages.length > 0) {
        setHud(
          '[' + job.taskCode + '] Đang nạp ' + job.referenceImages.length + ' ảnh tham chiếu...',
          'Đang tải ảnh khóa nhân vật / keyframe lên Flow...',
          true,
          false
        );
        reportProgress('Đang tải ' + job.referenceImages.length + ' ảnh tham chiếu', 2);
        const attachRes = await tryAttachReferenceImages(job.referenceImages, promptEl);
        if (attachRes.attachedCount === 0 && attachRes.eventAcceptedCount === 0) {
          const errMsg =
            'Không thể đính kèm ảnh Keyframe/Nhân vật vào khung nhập Google Flow (' +
            (attachRes.reason || 'chưa thấy ô tải ảnh') +
            '). Hãy chuyển Flow sang chế độ Frames/Ingredients to Video hoặc kiểm tra khung đính kèm ảnh rồi bấm Chạy lại.';
          setHud('Lỗi đính kèm ảnh [' + job.taskCode + ']', errMsg, false, false);
          return { ok: false, error: errMsg };
        }
        promptEl = (await waitForPromptInput(1200)) || promptEl;
      }

      const baselineUrls = snapshotExistingMedia();
      const baselineReplyTexts = snapshotFlowReplyTexts();
      try {
        const existingNet = await safeSendRuntimeMessage({ type: 'FLOW_GET_NET_CAPTURED_MEDIA', kind: job.kind, sinceAt: 0 });
        if (existingNet && existingNet.ok && Array.isArray(existingNet.items)) {
          existingNet.items.forEach((it) => {
            if (it && it.url) baselineUrls.add(normalizeMediaUrl(it.url));
          });
        }
      } catch {
        // ignore
      }
      activeBaselineUrlsRef = baselineUrls;
      observedNodes.length = 0;

      setHud('[' + job.taskCode + '] Đang điền prompt vào Google Flow...', job.prompt.slice(0, 90) + '...', true, false);
      reportProgress('Đang điền prompt & bấm gửi', 3);
      await fillPrompt(promptEl, job.prompt);

      const jobStartedAtMs = Date.now();
      const jobStartPerfTime = typeof performance !== 'undefined' && performance.now ? performance.now() : 0;
      activeJobStartedAtMs = jobStartedAtMs;

      const submitOutcome = await autoSubmitPrompt(promptEl, job.prompt, baselineUrls);
      if (submitOutcome.confirmed) {
        void safeSendRuntimeMessage({ type: 'FLOW_SUBMIT_CONFIRMED' });
      }

      const maxWaitMs = job.kind === 'image' ? 210_000 : 420_000;
      const startedAt = Date.now();
      let lastPingAt = 0;

      const waitPromise = new Promise((resolve) => {
        let settled = false;
        const finish = (val) => {
          if (settled) return;
          settled = true;
          clearInterval(timer);
          manualResolveFn = null;
          resolve(val);
        };
        manualResolveFn = finish;

        const timer = setInterval(async () => {
          if (settled) return;
          const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
          if (Date.now() - lastPingAt >= 9500) {
            lastPingAt = Date.now();
            reportProgress(
              submitOutcome.confirmed
                ? 'Đang chờ Flow tạo ' + (job.kind === 'image' ? 'ảnh' : 'video')
                : 'Chờ bấm Gửi / Flow render',
              elapsedSec
            );
          }

          if (submitOutcome.confirmed) {
            setHud(
              '[' + job.taskCode + '] Google Flow đang render (' + elapsedSec + 's)...',
              'Đang theo dõi 4 lớp (API/Network/DOM). Tự gửi ' + (job.kind === 'image' ? 'ảnh' : 'video MP4') + ' về App ngay khi xong.',
              true,
              false
            );
          } else {
            setHud(
              '[' + job.taskCode + '] Chờ Flow render (' + elapsedSec + 's)...',
              'Đã điền prompt & thử [' + submitOutcome.submitInfo + ']. Nếu Flow chưa chạy, bấm "Ghi nhớ nút Gửi" 1 lần rồi bấm Gửi trên Flow.',
              true,
              true
            );
          }

          if (Date.now() - jobStartedAtMs >= 3000) {
            const found = await captureLatestMedia(job.kind, baselineUrls, observedNodes, jobStartedAtMs, jobStartPerfTime);
            if (found && found.ok) {
              finish(found);
              return;
            }
          }
          if (Date.now() - jobStartedAtMs >= 4500) {
            const rejectMsg = detectFlowAssistantRejection(baselineReplyTexts);
            if (rejectMsg) {
              finish({
                ok: false,
                error: 'Google Flow phản hồi từ chối/cảnh báo: ' + rejectMsg,
              });
              return;
            }
          }
          if (Date.now() - startedAt > maxWaitMs) {
            finish({
              ok: false,
              error: 'Quá thời gian chờ Google Flow render (' + Math.round(maxWaitMs / 1000) + 's).',
            });
          }
        }, 2500);
      });

      const outcome = await waitPromise;
      if (outcome?.ok) {
        setHud('Đã bắt được ' + (job.kind === 'image' ? 'Ảnh' : 'Video') + ' [' + job.taskCode + ']!', 'Đang tải và đẩy tệp về Trung Tâm Điều Phối AI...', true, false);
      } else {
        setHud('Tác vụ [' + job.taskCode + '] chưa hoàn tất', outcome?.error || '', true, false);
      }
      return outcome;
    } finally {
      try {
        mediaObserver.disconnect();
      } catch {
        // ignore
      }
      manualResolveFn = null;
      activeJobRunning = false;
      activeJobRef = null;
      activeJobStartedAtMs = 0;
      activeBaselineUrlsRef = new Set();
    }
  }

  async function runAndReportFlowJob(job) {
    if (activeJobRunning && activeJobRef && activeJobRef.jobId === job.jobId) return;
    try {
      const outcome = await runFlowJobOnPage(job);
      if (outcome && outcome.ok) {
        const uploadRes = await sendRuntimeWithRetry({
          type: 'FLOW_JOB_RESULT',
          job,
          result: outcome,
        });
        if (uploadRes && uploadRes.ok) {
          setHud(
            'Hoàn tất [' + job.taskCode + ']!',
            'Đã gửi về App thành công — tự động chờ lệnh kế tiếp...',
            false,
            false
          );
        } else {
          setHud(
            'Lỗi gửi [' + job.taskCode + '] về App',
            uploadRes?.error || uploadRes?._err || 'Kiểm tra kết nối tới App.',
            true,
            false
          );
        }
      } else {
        await sendRuntimeWithRetry({
          type: 'FLOW_JOB_FAILED',
          job,
          error: outcome?.error || 'Tab Google Flow không trả về tệp kết quả.',
        });
      }
    } catch (err) {
      await sendRuntimeWithRetry({
        type: 'FLOW_JOB_FAILED',
        job,
        error: String(err?.message || err || 'Lỗi không xác định trên tab Google Flow'),
      });
    }
  }

  if (isFlowPageUrl()) {
    ensureHud();
    void loadLearnedSubmitSignature().then(() => refreshLearnButtonUi());
    void sendRuntimeWithRetry({ type: 'FLOW_TAB_READY', url: location.href }, 1).then((res) => {
      if (res && res.activeJob && !activeJobRunning) {
        activeJobRef = res.activeJob;
        setHud(
          'Khôi phục theo dõi [' + res.activeJob.taskCode + ']',
          'Tác vụ đang chờ nhận ' + (res.activeJob.kind === 'image' ? 'ảnh' : 'video') + '. Khi Flow tạo xong, bấm nút dưới để gửi về App ngay.',
          true,
          false
        );
      }
    });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'FLOW_PING') {
      ensureHud();
      sendResponse({ ok: true, url: location.href, running: activeJobRunning, jobId: activeJobRef?.jobId || '' });
      return true;
    }
    if (msg?.type === 'FLOW_INSPECT') {
      ensureHud();
      const promptEl = findPromptInput();
      sendResponse({
        ok: true,
        url: location.href,
        title: document.title,
        hasPromptInput: Boolean(promptEl),
        promptTag: promptEl ? promptEl.tagName : '',
        running: activeJobRunning,
      });
      return true;
    }
    if (msg?.type === 'FLOW_NET_MEDIA_FOUND' && msg.media && msg.media.url) {
      if (
        manualResolveFn &&
        activeJobRef &&
        (!msg.jobId || msg.jobId === activeJobRef.jobId) &&
        activeJobRef.kind === msg.media.kind
      ) {
        const fn = manualResolveFn;
        manualResolveFn = null;
        fn({
          ok: true,
          mediaUrl: normalizeMediaUrl(msg.media.url),
          mimeType: msg.media.mimeType || (msg.media.kind === 'video' ? 'video/mp4' : 'image/png'),
          source: 'webRequest-push',
        });
      }
      sendResponse({ ok: true });
      return true;
    }
    if (msg?.type === 'FLOW_START_JOB' && msg.job) {
      // Immediate ACK (<50ms) so MV3 Service Worker never drops long-lived message ports!
      sendResponse({ ok: true, accepted: true, jobId: msg.job.jobId });
      void runAndReportFlowJob(msg.job);
      return true;
    }
    if (msg?.type === 'FLOW_RUN_JOB' && msg.job) {
      void runFlowJobOnPage(msg.job).then((res) => sendResponse(res));
      return true;
    }
  });
})();

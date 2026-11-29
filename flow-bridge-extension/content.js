(() => {
  if (window.__FLOW_AUTO_BRIDGE_LOADED_V140__) return;
  window.__FLOW_AUTO_BRIDGE_LOADED_V140__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED_V131__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED_V13__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED__ = true;

  const LEARNED_SUBMIT_KEY = 'flow_bridge_learned_submit_v1';

  let hudEl = null;
  let hudStatusEl = null;
  let hudSubEl = null;
  let hudCaptureBtn = null;
  let hudLearnBtn = null;
  let activeJobRef = null;
  let manualResolveFn = null;
  let isLearningSubmit = false;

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

  function ensureHud() {
    if (hudEl && document.body && document.body.contains(hudEl)) return;
    if (!document.body) return;
    const oldHud = document.getElementById('n3on-flow-bridge-hud');
    if (oldHud) oldHud.remove();

    hudEl = document.createElement('div');
    hudEl.id = 'n3on-flow-bridge-hud';
    hudEl.style.cssText = [
      'position:fixed',
      'right:16px',
      'bottom:16px',
      'z-index:2147483647',
      'width:320px',
      'padding:12px 14px',
      'border-radius:14px',
      'background:rgba(10,14,28,0.94)',
      'color:#e2e8f0',
      'font-family:system-ui,-apple-system,sans-serif',
      'font-size:12px',
      'border:1px solid rgba(34,211,238,0.45)',
      'box-shadow:0 12px 32px rgba(0,0,0,0.45)',
      'backdrop-filter:blur(8px)',
    ].join(';');

    const title = document.createElement('div');
    title.style.cssText = 'display:flex;align-items:center;justify-content:space-between;font-weight:700;color:#22d3ee;margin-bottom:6px;';
    title.textContent = 'Flow Auto-Bridge v1.4.0 · Đã kết nối';

    hudStatusEl = document.createElement('div');
    hudStatusEl.style.cssText = 'font-weight:600;color:#f8fafc;line-height:1.35;';
    hudStatusEl.textContent = 'Đang trực chờ lệnh từ Trung Tâm Điều Phối AI...';

    hudSubEl = document.createElement('div');
    hudSubEl.style.cssText = 'margin-top:4px;font-size:11px;color:#94a3b8;line-height:1.35;';
    hudSubEl.textContent = 'Giữ tab Google Flow này mở để tự động tạo ảnh & video.';

    hudCaptureBtn = document.createElement('button');
    hudCaptureBtn.type = 'button';
    hudCaptureBtn.textContent = 'Gửi ảnh/video mới nhất về App';
    hudCaptureBtn.style.cssText = [
      'display:none',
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
      if (!activeJobRef) return;
      setHud('Đang lấy tệp mới nhất trên trang...', 'Vui lòng chờ 2 giây');
      const captured = await captureLatestMedia(activeJobRef.kind, new Set());
      if (captured && manualResolveFn) {
        manualResolveFn(captured);
      } else {
        setHud('Chưa thấy ảnh/video mới trên trang Flow.', 'Hãy đợi Flow tạo xong rồi bấm lại.');
      }
    });

    hudLearnBtn = document.createElement('button');
    hudLearnBtn.type = 'button';
    hudLearnBtn.textContent = 'Ghi nhớ nút Gửi trên Flow (1 lần)';
    hudLearnBtn.style.cssText = [
      'display:none',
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
    hudLearnBtn.addEventListener('click', () => {
      isLearningSubmit = true;
      setHud('Hãy bấm 1 lần vào nút Gửi/Tạo trên Flow', 'Tiện ích sẽ tự ghi nhớ nút này cho mọi cảnh tiếp theo!', true);
    });

    hudEl.appendChild(title);
    hudEl.appendChild(hudStatusEl);
    hudEl.appendChild(hudSubEl);
    hudEl.appendChild(hudCaptureBtn);
    hudEl.appendChild(hudLearnBtn);
    document.body.appendChild(hudEl);
  }

  function setHud(mainText, subText, showManualBtn, showLearnBtn) {
    ensureHud();
    if (hudStatusEl) hudStatusEl.textContent = mainText;
    if (hudSubEl && subText !== undefined) hudSubEl.textContent = subText;
    if (hudCaptureBtn && showManualBtn !== undefined) {
      hudCaptureBtn.style.display = showManualBtn ? 'block' : 'none';
    }
    if (hudLearnBtn && showLearnBtn !== undefined) {
      hudLearnBtn.style.display = showLearnBtn ? 'block' : 'none';
    }
  }

  // Capture user's manual click when learning submit button
  document.addEventListener(
    'click',
    (ev) => {
      if (!isLearningSubmit) return;
      const target = ev.target?.closest ? ev.target.closest('button, [role="button"], input[type="submit"]') : null;
      if (!target || (target.closest && target.closest('#n3on-flow-bridge-hud'))) return;
      isLearningSubmit = false;
      const sig = {
        ariaLabel: (target.getAttribute('aria-label') || '').trim(),
        text: (target.textContent || '').trim().slice(0, 48),
        dataTestId: (target.getAttribute('data-testid') || '').trim(),
        type: (target.getAttribute('type') || '').trim(),
      };
      try {
        localStorage.setItem(LEARNED_SUBMIT_KEY, JSON.stringify(sig));
      } catch {
        // ignore
      }
      setHud('Đã ghi nhớ nút Gửi của Google Flow!', 'Các cảnh sau sẽ tự động bấm nút [' + (sig.ariaLabel || sig.text || 'Submit') + '].', true, false);
    },
    true
  );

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

  function snapshotExistingMedia() {
    const urls = new Set();
    queryAllDeep('video, video source').forEach((el) => {
      const s = el.currentSrc || el.getAttribute('src') || '';
      if (s) urls.add(s);
    });
    queryAllDeep('img').forEach((img) => {
      const s = img.currentSrc || img.src || '';
      if (s) urls.add(s);
    });
    return urls;
  }

  async function blobUrlToDataUrl(url, fallbackMime) {
    const res = await fetch(url, { credentials: 'include' });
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

  async function captureLatestMedia(kind, baselineUrls) {
    if (kind === 'video') {
      const videos = queryAllDeep('video').reverse();
      for (const v of videos) {
        const src = v.currentSrc || v.src || v.querySelector('source')?.src || '';
        if (!src || baselineUrls.has(src)) continue;
        if (src.startsWith('blob:') || src.startsWith('https://') || src.startsWith('http://')) {
          try {
            const payload = await blobUrlToDataUrl(src, 'video/mp4');
            return { ok: true, ...payload, mediaUrl: src };
          } catch {
            if (src.startsWith('https://')) {
              return { ok: true, mediaUrl: src, mimeType: 'video/mp4' };
            }
          }
        }
      }
      return null;
    }

    const imgs = queryAllDeep('img').reverse();
    for (const img of imgs) {
      const src = img.currentSrc || img.src || '';
      if (!src || baselineUrls.has(src)) continue;
      if (!img.complete || img.naturalWidth < 320 || img.naturalHeight < 320) continue;
      if (src.includes('googleusercontent.com/a/')) continue;
      try {
        const payload = await blobUrlToDataUrl(src, 'image/png');
        return { ok: true, ...payload, mediaUrl: src };
      } catch {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0);
          const dataUrl = canvas.toDataURL('image/png');
          return { ok: true, dataUrl, mimeType: 'image/png' };
        } catch {
          if (src.startsWith('https://')) {
            return { ok: true, mediaUrl: src, mimeType: 'image/png' };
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

    // Avoid top search bars / project rename fields unless nothing else exists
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

    // Flow's main composer is usually positioned in the lower portion of the workspace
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
        hit.click();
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
      el.dispatchEvent(new MouseEvent('click', { ...commonMouse, buttons: 0 }));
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
      // Reset React's internal value tracker so controlled onChange ALWAYS fires
      if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
        el._valueTracker.setValue(prevVal === text ? '' : prevVal);
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      // Modern Slate / Lexical / TipTap / ProseMirror contenteditable editors:
      // 1) Select all existing text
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

      // 2) Try synthetic ClipboardEvent('paste') — Slate/Lexical/ProseMirror all handle paste cleanly!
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

      // 3) Fallback to native execCommand('insertText')
      if (!pastedOk) {
        document.execCommand('selectAll', false);
        document.execCommand('insertText', false, text);
        await sleep(140);
      }

      // 4) Final fallback: beforeinput + textContent + input
      if (getPromptValue(el).trim().length < Math.min(10, text.trim().length)) {
        el.dispatchEvent(
          new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertText',
            data: text,
          })
        );
        el.textContent = text;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      }
    }
    await sleep(420);
  }

  async function trySwitchFlowMode(kind) {
    const exactOrModePatterns =
      kind === 'image'
        ? [/^images?$/i, /create image/i, /text to image/i, /tạo ảnh/i, /hình ảnh/i]
        : [/frames to video/i, /ingredients to video/i, /text to video/i, /^videos?$/i, /tạo video/i];
    const forbidden = /add|upload|delete|remove|download|settings|close|xóa|tải|lưu|export|project|dự án/i;

    const buttons = queryAllDeep('button, [role="tab"], [role="option"], [role="radio"]').filter(
      (b) => isVisible(b) && !b.disabled && !b.closest('#n3on-flow-bridge-hud')
    );

    for (const pat of exactOrModePatterns) {
      const hit = buttons.find((b) => {
        const txt = ((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '')).trim();
        if (!txt || txt.length > 36 || forbidden.test(txt)) return false;
        return pat.test(txt);
      });
      if (hit && hit.getAttribute('aria-selected') !== 'true' && hit.getAttribute('aria-checked') !== 'true') {
        realClick(hit);
        await sleep(600);
        return true;
      }
    }
    return false;
  }

  async function tryAttachReferenceImages(refs) {
    if (!Array.isArray(refs) || refs.length === 0) return 0;
    const fileInputs = queryAllDeep('input[type="file"]').filter(
      (inp) => !inp.disabled && !inp.closest('#n3on-flow-bridge-hud')
    );
    if (fileInputs.length === 0) return 0;

    const dt = new DataTransfer();
    for (const ref of refs.slice(0, 3)) {
      try {
        const res = await fetch(ref.dataUrl);
        const blob = await res.blob();
        const file = new File([blob], ref.name || 'reference.png', { type: ref.mimeType || blob.type || 'image/png' });
        dt.items.add(file);
      } catch {
        // skip invalid ref
      }
    }
    if (dt.files.length === 0) return 0;

    const targetInput = fileInputs[0];
    targetInput.files = dt.files;
    targetInput.dispatchEvent(new Event('input', { bubbles: true }));
    targetInput.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(1800);
    return dt.files.length;
  }

  function getLearnedSubmitSignature() {
    try {
      const raw = localStorage.getItem(LEARNED_SUBMIT_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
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

  function findSubmitCandidates(promptEl) {
    const learned = getLearnedSubmitSignature();
    const promptRect = promptEl ? promptEl.getBoundingClientRect() : null;

    // Locate composer container(s) up to 6 ancestors above promptEl (bounded height <= 420px)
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

    const allButtons = queryAllDeep('button, [role="button"], input[type="submit"]').filter((b) => {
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

    const scored = [];
    for (const b of allButtons) {
      const aria = (b.getAttribute('aria-label') || '').trim();
      const title = (b.getAttribute('title') || '').trim();
      const txt = (b.textContent || '').replace(/\s+/g, ' ').trim();
      const dataTestId = (b.getAttribute('data-testid') || '').trim();
      const combined = (aria + ' ' + txt + ' ' + title + ' ' + dataTestId).trim();

      if (combined.length > 90) continue;
      if (forbidden.test(combined)) continue;

      let score = 0;

      // User-taught submit button gets absolute highest priority
      if (learned) {
        if (
          (learned.dataTestId && dataTestId === learned.dataTestId) ||
          (learned.ariaLabel && aria === learned.ariaLabel) ||
          (learned.text && txt === learned.text && txt.length > 0)
        ) {
          score += 2200;
        }
      }

      if (b.getAttribute('type') === 'submit') score += 1200;

      // Exact Material Symbols / Flow submit labels (arrow_forward, arrow_upward, send, generate)
      if (/arrow_forward|arrow_upward|arrow_right_alt|send|generate|submit|\beast\b|\bnorth\b/i.test(combined)) {
        score += 1100;
      }

      // Standalone or icon+text Create / Tạo / Gửi
      if (/^(create|tạo|gửi|run|go)$/i.test(txt) || /^(create|generate|tạo|gửi)/i.test(aria)) {
        score += 950;
      } else if (/\b(create|tạo|gửi)\b/i.test(combined) && txt.length <= 28) {
        score += 500;
      }

      // Check if button belongs to the same composer container as promptEl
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
          // Tie-breaker: further right inside composer is almost always the Send arrow button!
          score += Math.min(180, Math.round((br.right - promptRect.left) / 10));
        } else if (!inComposer && dy > 260) {
          score -= 350;
        }
      }

      // Bonus for compact icon / primary circular submit buttons inside the composer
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
    // 1. Prompt box cleared or shrank dramatically (Google Flow clears the composer on submit!)
    const nowLen = getPromptValue(promptEl).trim().length;
    if (initialPromptLen >= 12 && nowLen <= Math.floor(initialPromptLen * 0.45)) {
      return { accepted: true, reason: 'prompt_cleared' };
    }
    // 2. Clicked submit button became disabled / removed / turned into Stop/Loading
    if (clickedBtn) {
      if (!document.contains(clickedBtn) || clickedBtn.disabled || clickedBtn.getAttribute('aria-disabled') === 'true') {
        return { accepted: true, reason: 'button_disabled' };
      }
    }
    // 3. New progress bar / spinner appeared
    if (countBusyIndicators() > initialBusyCount) {
      return { accepted: true, reason: 'progressbar_appeared' };
    }
    // 4. New image/video element already appeared
    if (snapshotExistingMedia().size > initialMediaCount) {
      return { accepted: true, reason: 'media_count_increased' };
    }
    return { accepted: false, reason: 'still_waiting' };
  }

  async function autoSubmitPrompt(promptEl, jobPrompt, baselineUrls) {
    const initialPromptLen = getPromptValue(promptEl).trim().length;
    const initialBusyCount = countBusyIndicators();
    const initialMediaCount = baselineUrls.size;
    let lastSubmitInfo = 'Chưa bấm';

    // Stage 1: Score all submit candidates and perform full human-like pointer/mouse click on #1
    const candidates1 = findSubmitCandidates(promptEl);
    if (candidates1.length > 0) {
      const top = candidates1[0];
      lastSubmitInfo = top.label;
      setHud('Đang tự động bấm nút Gửi trên Flow...', 'Nút [' + top.label + '] (score ' + top.score + ')', true, false);
      realClick(top.el);
      await sleep(1400);
      const check1 = checkSubmissionAccepted(promptEl, initialPromptLen, initialBusyCount, initialMediaCount, top.el);
      if (check1.accepted) return { confirmed: true, submitInfo: top.label + ' (' + check1.reason + ')' };
    }

    // Stage 2: Focus prompt + Enter / Ctrl+Enter / form.requestSubmit()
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

    // Stage 3: Request tab focus, re-sync prompt input event, then click top candidate + Ctrl+Enter
    setHud('Đang kích hoạt tab Flow & gửi lại lệnh...', 'Tự động thử cách 3/4...', true, false);
    await chrome.runtime.sendMessage({ type: 'FLOW_FOCUS_FOR_SUBMIT' }).catch(() => {});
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

    // Stage 4: Try 2nd-ranked candidate button inside the composer (if distinct from #1)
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
    setHud(
      'Đang chạy [' + job.taskCode + '] · ' + (job.kind === 'image' ? 'Tạo Ảnh Flow' : 'Tạo Video Veo'),
      'Phiên ' + job.sessionId + ' — Đang tìm khung nhập prompt...',
      true,
      false
    );

    let promptEl = await waitForPromptInput(3500);
    if (!promptEl) {
      setHud('[' + job.taskCode + '] Đang tự mở dự án Google Flow...', 'Tìm nút New project / Dự án mới...', true, false);
      promptEl = await tryAutoEnterFlowProject();
    }

    if (promptEl) {
      await trySwitchFlowMode(job.kind);
      promptEl = (await waitForPromptInput(1500)) || promptEl;
    }

    if (!promptEl) {
      const diagUrl = location.hostname + location.pathname.slice(0, 48);
      const editablesCount = queryAllDeep('textarea, [contenteditable], [role="textbox"], input[type="text"]').length;
      const errMsg =
        'Không tìm thấy ô nhập prompt trên tab Flow (' +
        diagUrl +
        ', inputs=' +
        editablesCount +
        '). Hãy mở sẵn 1 dự án (New project) trên Google Flow, đảm bảo thấy khung nhập mô tả ở đáy màn hình rồi bấm Chạy lại.';
      setHud('Chưa thấy ô nhập prompt [' + job.taskCode + ']', 'URL: ' + diagUrl + ' — Hãy vào trong Dự án mới trên Flow.', false, false);
      activeJobRef = null;
      return {
        ok: false,
        error: errMsg,
      };
    }

    if (job.referenceImages && job.referenceImages.length > 0) {
      setHud(
        '[' + job.taskCode + '] Đang nạp ' + job.referenceImages.length + ' ảnh tham chiếu...',
        'Đang tải ảnh khóa nhân vật / keyframe lên Flow',
        true,
        false
      );
      await tryAttachReferenceImages(job.referenceImages);
    }

    const baselineUrls = snapshotExistingMedia();

    setHud('[' + job.taskCode + '] Đang điền prompt vào Google Flow...', job.prompt.slice(0, 90) + '...', true, false);
    await fillPrompt(promptEl, job.prompt);

    const submitOutcome = await autoSubmitPrompt(promptEl, job.prompt, baselineUrls);
    if (submitOutcome.confirmed) {
      chrome.runtime.sendMessage({ type: 'FLOW_SUBMIT_CONFIRMED' }).catch(() => {});
    }

    const maxWaitMs = job.kind === 'image' ? 180_000 : 360_000;
    const startedAt = Date.now();

    const waitPromise = new Promise((resolve) => {
      manualResolveFn = resolve;
      const timer = setInterval(async () => {
        const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
        if (submitOutcome.confirmed) {
          setHud(
            '[' + job.taskCode + '] Google Flow đang render (' + elapsedSec + 's)...',
            'Đã gửi tự động [' + submitOutcome.submitInfo + ']. Sẽ tự bắt ' + (job.kind === 'image' ? 'ảnh' : 'video MP4') + ' khi xong.',
            true,
            false
          );
        } else {
          setHud(
            '[' + job.taskCode + '] Chờ Flow render (' + elapsedSec + 's)...',
            'Đã điền prompt & thử [' + submitOutcome.submitInfo + ']. Nếu Flow chưa chạy, hãy bấm nút "Ghi nhớ nút Gửi" dưới đây 1 lần rồi bấm Gửi trên Flow.',
            true,
            true
          );
        }

        const found = await captureLatestMedia(job.kind, baselineUrls);
        if (found && found.ok) {
          clearInterval(timer);
          manualResolveFn = null;
          resolve(found);
          return;
        }
        if (Date.now() - startedAt > maxWaitMs) {
          clearInterval(timer);
          manualResolveFn = null;
          resolve({
            ok: false,
            error: 'Quá thời gian chờ Google Flow render (' + Math.round(maxWaitMs / 1000) + 's).',
          });
        }
      }, 3000);
    });

    const outcome = await waitPromise;
    activeJobRef = null;
    if (outcome?.ok) {
      setHud('Đã hoàn tất [' + job.taskCode + ']!', 'Đang đẩy tệp về Trung Tâm Điều Phối AI...', false, false);
    } else {
      setHud('Tác vụ [' + job.taskCode + '] chưa hoàn tất', outcome?.error || '', false, false);
    }
    return outcome;
  }

  if (isFlowPageUrl()) {
    ensureHud();
    chrome.runtime.sendMessage({ type: 'FLOW_TAB_READY', url: location.href }).catch(() => {});
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'FLOW_PING') {
      ensureHud();
      sendResponse({ ok: true, url: location.href });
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
      });
      return true;
    }
    if (msg?.type === 'FLOW_RUN_JOB' && msg.job) {
      void runFlowJobOnPage(msg.job).then((res) => sendResponse(res));
      return true;
    }
  });
})();

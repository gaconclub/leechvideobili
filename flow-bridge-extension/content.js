(() => {
  if (window.__FLOW_AUTO_BRIDGE_LOADED_V131__) return;
  window.__FLOW_AUTO_BRIDGE_LOADED_V131__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED_V13__ = true;
  window.__FLOW_AUTO_BRIDGE_LOADED__ = true;

  let hudEl = null;
  let hudStatusEl = null;
  let hudSubEl = null;
  let hudCaptureBtn = null;
  let activeJobRef = null;
  let manualResolveFn = null;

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
    title.textContent = 'Flow Auto-Bridge v1.3.1 · Đã kết nối';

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

    hudEl.appendChild(title);
    hudEl.appendChild(hudStatusEl);
    hudEl.appendChild(hudSubEl);
    hudEl.appendChild(hudCaptureBtn);
    document.body.appendChild(hudEl);
  }

  function setHud(mainText, subText, showManualBtn) {
    ensureHud();
    if (hudStatusEl) hudStatusEl.textContent = mainText;
    if (hudSubEl && subText !== undefined) hudSubEl.textContent = subText;
    if (hudCaptureBtn && showManualBtn !== undefined) {
      hudCaptureBtn.style.display = showManualBtn ? 'block' : 'none';
    }
  }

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

  async function fillPrompt(el, text) {
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    el.click();
    el.focus();
    await sleep(180);

    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, text);
      else el.value = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      // Handle contenteditable / Slate / Lexical / ProseMirror cleanly
      try {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      } catch {
        // ignore selection errors
      }
      document.execCommand('selectAll', false);
      const inserted = document.execCommand('insertText', false, text);
      if (!inserted || !(el.textContent || '').includes(text.slice(0, 16))) {
        el.textContent = text;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      }
    }
    await sleep(300);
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
        hit.click();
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

  function findSubmitButton(promptEl) {
    const labelPatterns = [
      /generate/i,
      /arrow_forward/i,
      /arrow_upward/i,
      /send/i,
      /submit/i,
      /^create$/i,
      /^tạo$/i,
      /^gửi$/i,
    ];
    const forbidden = /new project|dự án mới|sign in|đăng nhập|upgrade|nâng cấp|cancel|hủy|close|đóng|add|upload|attach|settings|cài đặt/i;
    const isEnabledBtn = (b) =>
      isVisible(b) &&
      !b.disabled &&
      b.getAttribute('aria-disabled') !== 'true' &&
      !b.closest('#n3on-flow-bridge-hud');

    const matchInList = (list) => {
      for (const pat of labelPatterns) {
        const found = list.find((b) => {
          const txt = ((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '')).trim();
          if (forbidden.test(txt)) return false;
          return pat.test(txt);
        });
        if (found) return found;
      }
      return null;
    };

    // 1. Search inside ancestor containers near the prompt box first!
    let parent = promptEl?.parentElement;
    for (let depth = 0; depth < 6 && parent; depth += 1) {
      const localBtns = Array.from(parent.querySelectorAll('button, [role="button"]')).filter(isEnabledBtn);
      if (localBtns.length > 0) {
        const matched = matchInList(localBtns);
        if (matched) return matched;
        if (depth >= 1 && localBtns.length <= 12) {
          const sortedRight = [...localBtns].sort(
            (a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right
          );
          const candidate = sortedRight.find((b) => {
            const txt = ((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '')).trim();
            return !forbidden.test(txt) && !/aspect|ratio|model|expand|more|menu|help/i.test(txt);
          });
          if (candidate) return candidate;
        }
      }
      parent = parent.parentElement;
    }

    // 2. Fallback to whole page
    const allButtons = queryAllDeep('button, [role="button"]').filter(isEnabledBtn);
    return matchInList(allButtons);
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
      true
    );

    let promptEl = await waitForPromptInput(3500);
    if (!promptEl) {
      setHud('[' + job.taskCode + '] Đang tự mở dự án Google Flow...', 'Tìm nút New project / Dự án mới...', true);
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
      setHud('Chưa thấy ô nhập prompt [' + job.taskCode + ']', 'URL: ' + diagUrl + ' — Hãy vào trong Dự án mới trên Flow.', false);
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
        true
      );
      await tryAttachReferenceImages(job.referenceImages);
    }

    const baselineUrls = snapshotExistingMedia();

    setHud('[' + job.taskCode + '] Đang điền prompt & bấm Generate...', job.prompt.slice(0, 90) + '...', true);
    await fillPrompt(promptEl, job.prompt);
    // Give React time to enable the Generate button after prompt input event
    await sleep(450);

    const submitBtn = findSubmitButton(promptEl);
    let submitInfo = '';
    if (submitBtn) {
      submitBtn.click();
      submitInfo = (submitBtn.textContent || submitBtn.getAttribute('aria-label') || 'Generate').trim().slice(0, 28);
    } else {
      promptEl.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true })
      );
      promptEl.dispatchEvent(
        new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true })
      );
      submitInfo = 'Enter';
    }

    const maxWaitMs = job.kind === 'image' ? 180_000 : 360_000;
    const startedAt = Date.now();

    const waitPromise = new Promise((resolve) => {
      manualResolveFn = resolve;
      const timer = setInterval(async () => {
        const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
        setHud(
          '[' + job.taskCode + '] Đang chờ Google Flow render (' + elapsedSec + 's)...',
          'Đã gửi vào ' + promptEl.tagName + ' → nút [' + submitInfo + ']. Tự động bắt ' + (job.kind === 'image' ? 'ảnh' : 'video MP4') + ' khi xong.',
          true
        );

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
      setHud('Đã hoàn tất [' + job.taskCode + ']!', 'Đang đẩy tệp về Trung Tâm Điều Phối AI...', false);
    } else {
      setHud('Tác vụ [' + job.taskCode + '] chưa hoàn tất', outcome?.error || '', false);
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

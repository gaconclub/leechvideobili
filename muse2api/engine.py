"""Muse 生成引擎：用真实网页会话驱动 muse.ai 完成生图/生视频。

已验证流程：
  注入 cookie -> 打开 https://muse.ai/ -> 定位 textarea(placeholder=消息)
  -> Input.insertText 填入 -> 点「发送」
  -> 等待新的附件容器 [data-testid^=hatch-chat-attachment-presentation-]
  -> 从该容器内的 img/video 取 blob 字节 -> 落盘
"""
from __future__ import annotations

import base64
import mimetypes
import urllib.parse
import urllib.request
import json
import logging
import os
import re
import shutil
import subprocess
import threading
import time
import uuid

from cdp import CDP, http_json

log = logging.getLogger("muse2api")

ATT_SEL = '[data-testid^="hatch-chat-attachment-presentation-"]'

# 决定账号生死的核心 cookie（缺失或过期 = 会话失效）
ESSENTIAL_COOKIES = ("hatch_sess", "hatch_gw", "hatch_vml",
                     "hatch_native_auth_device")


class MuseAuthError(RuntimeError):
    pass


class MuseGenerationError(RuntimeError):
    pass


class MuseEngine:
    def __init__(self, cfg):
        self.cfg = cfg
        self.proc: subprocess.Popen | None = None
        self.browser: CDP | None = None
        self._local = threading.local()
        self._start_lock = threading.RLock()
        self._active_contexts: set[str] = set()
        self._contexts_lock = threading.Lock()
        self._last_http_renew: dict[str, float] = {}
        self._active_proxy_url: str = ""
        self._log = None
        os.makedirs(cfg.profile_dir, exist_ok=True)

    def _ensure_local(self):
        local = getattr(self, "_local", None)
        if local is None:
            local = threading.local()
            self._local = local
        return local

    @property
    def page(self) -> CDP | None:
        return getattr(self._ensure_local(), "page", None)

    @page.setter
    def page(self, val: CDP | None):
        self._ensure_local().page = val

    @property
    def current_acc_id(self) -> str | None:
        return getattr(self._ensure_local(), "current_acc_id", None)

    @current_acc_id.setter
    def current_acc_id(self, val: str | None):
        self._ensure_local().current_acc_id = val

    @property
    def current_context_id(self) -> str | None:
        return getattr(self._ensure_local(), "current_context_id", None)

    @current_context_id.setter
    def current_context_id(self, val: str | None):
        self._ensure_local().current_context_id = val

    @property
    def current_proxy_url(self) -> str:
        return getattr(self._ensure_local(), "current_proxy_url", "") or ""

    @current_proxy_url.setter
    def current_proxy_url(self, val: str):
        self._ensure_local().current_proxy_url = (val or "").strip()

    @staticmethod
    def _strip_proxy_credentials(proxy_url: str) -> str:
        clean = (proxy_url or "").strip()
        if not clean:
            return ""
        try:
            parts = urllib.parse.urlsplit(clean)
            if parts.scheme and parts.hostname:
                host = parts.hostname
                if ":" in host and not host.startswith("["):
                    host = f"[{host}]"
                port = f":{parts.port}" if parts.port else ""
                return f"{parts.scheme.lower()}://{host}{port}"
        except Exception:
            pass
        return re.sub(r"://[^/@]+@", "://", clean)

    @staticmethod
    def _mask_proxy(proxy_url: str) -> str:
        clean = (proxy_url or "").strip()
        if not clean:
            return ""
        return re.sub(r"://([^:@/]+):([^@/]+)@", r"://\1:***@", clean)

    # ---------------- 浏览器生命周期 ----------------
    def _debug_url(self):
        return f"http://127.0.0.1:{self.cfg.cdp_port}/json/version"

    def start(self):
        with self._start_lock:
            desired_proxy = (getattr(self.cfg, "proxy_url", "") or "").strip()
            if self.proc and self.proc.poll() is None and self.browser:
                if desired_proxy == getattr(self, "_active_proxy_url", ""):
                    return
                log.info("检测到代理配置变更，正在重启 Chromium 浏览器应用新代理...")
                self.stop()

            env = dict(os.environ)
            env.setdefault("HOME", self.cfg.home_dir)
            env["PATH"] = (self.cfg.extra_path + os.pathsep + env.get("PATH", "")) if self.cfg.extra_path else env.get("PATH", "")
            args = [
                self.cfg.chromium,
                "--headless=new", "--no-sandbox", "--disable-gpu",
                "--disable-dev-shm-usage", "--disable-background-networking",
                "--no-first-run", "--no-default-browser-check",
                "--autoplay-policy=no-user-gesture-required",
                "--window-size=1440,2400",
                f"--remote-debugging-port={self.cfg.cdp_port}",
                "--remote-allow-origins=*",
                f"--user-data-dir={self.cfg.profile_dir}",
                "about:blank",
            ]
            if desired_proxy:
                args.insert(-1, f"--proxy-server={desired_proxy}")
                args.insert(-1, "--proxy-bypass-list=127.0.0.1,localhost")

            cdp_proxy_marker = os.path.join(self.cfg.data_dir, ".cdp_proxy")
            # 仅当无活动代理或历史记录代理一致时，才复用已有健康 CDP
            if not self.proc:
                try:
                    prev_proxy = ""
                    if os.path.isfile(cdp_proxy_marker):
                        with open(cdp_proxy_marker, encoding="utf-8") as mf:
                            prev_proxy = mf.read().strip()
                    if prev_proxy == desired_proxy:
                        v = http_json(self._debug_url(), timeout=1)
                        if v and "webSocketDebuggerUrl" in v:
                            self.browser = CDP(v["webSocketDebuggerUrl"], timeout=180)
                            self._active_proxy_url = desired_proxy
                            return
                except Exception:
                    pass

            # 清理残留锁
            for lock_name in ("SingletonLock", "SingletonSocket", "SingletonCookie"):
                lp = os.path.join(self.cfg.profile_dir, lock_name)
                if os.path.exists(lp) or os.path.islink(lp):
                    try:
                        os.unlink(lp)
                    except Exception:
                        pass

            os.makedirs(self.cfg.data_dir, exist_ok=True)
            try:
                with open(cdp_proxy_marker, "w", encoding="utf-8") as mf:
                    mf.write(desired_proxy)
            except OSError:
                pass
            self._log = open(os.path.join(self.cfg.data_dir, "chromium.log"), "ab", buffering=0)
            cwd_dir = self.cfg.home_dir if (self.cfg.home_dir and os.path.isdir(self.cfg.home_dir)) else None
            self.proc = subprocess.Popen(args, stdout=self._log, stderr=subprocess.STDOUT,
                                         env=env, cwd=cwd_dir)
            self._active_proxy_url = desired_proxy
            last = None
            for _ in range(90):
                try:
                    v = http_json(self._debug_url(), timeout=2)
                    self.browser = CDP(v["webSocketDebuggerUrl"], timeout=180)
                    return
                except Exception as exc:  # noqa: BLE001
                    last = exc
                    time.sleep(1)
            raise MuseGenerationError(f"Chromium 启动失败: {last}")

    def stop(self):
        with self._start_lock:
            self._close_page()
            if self.browser:
                with self._contexts_lock:
                    for ctx_id in list(self._active_contexts):
                        try:
                            self.browser.send("Target.disposeBrowserContext", {"browserContextId": ctx_id})
                        except Exception:
                            pass
                    self._active_contexts.clear()
                try:
                    self.browser.close()
                except Exception:
                    pass
                self.browser = None
            if self.proc and self.proc.poll() is None:
                self.proc.terminate()
                try:
                    self.proc.wait(timeout=10)
                except Exception:  # noqa: BLE001
                    self.proc.kill()
            self.proc = None

    # ---------------- 页面 ----------------
    def _close_page(self):
        """关闭当前线程专属的页面并销毁隔离的 BrowserContext，彻底释放内存与 Session。"""
        p = self.page
        ctx_id = self.current_context_id
        if p:
            try:
                p.close()
            except Exception:
                pass
            self.page = None
        if ctx_id and self.browser:
            try:
                self.browser.send("Target.disposeBrowserContext", {"browserContextId": ctx_id})
            except Exception:
                pass
            with self._contexts_lock:
                self._active_contexts.discard(ctx_id)
            self.current_context_id = None
        self.current_acc_id = None
        self.current_proxy_url = ""

    def _open_page(self, proxy_url: str = ""):
        """为当前工作线程创建独立的页面。
        若浏览器主连接存在，则创建独立的 Incognito BrowserContext，实现多账号 Cookies 与会话 100% 隔离；
        当传入 proxy_url 时，仅对该独立 BrowserContext 挂载 CDP proxyServer，不影响其他账号与任务。"""
        clean_proxy = (proxy_url or "").strip()
        cdp_proxy = self._strip_proxy_credentials(clean_proxy)
        if self.browser:
            try:
                ctx_params: dict = {}
                if cdp_proxy:
                    ctx_params["proxyServer"] = cdp_proxy
                    ctx_params["proxyBypassList"] = "127.0.0.1,localhost"
                    log.info("[MuseEngine] Tạo BrowserContext cách ly với proxy riêng: %s", self._mask_proxy(cdp_proxy))
                res = self.browser.send("Target.createBrowserContext", ctx_params or None)
                ctx_id = res.get("result", {}).get("browserContextId")
                if ctx_id:
                    self.current_context_id = ctx_id
                    with self._contexts_lock:
                        self._active_contexts.add(ctx_id)
                    t_res = self.browser.send("Target.createTarget", {
                        "url": "about:blank",
                        "browserContextId": ctx_id
                    })
                    target_id = t_res.get("result", {}).get("targetId")
                    if target_id:
                        ws_url = f"ws://127.0.0.1:{self.cfg.cdp_port}/devtools/page/{target_id}"
                        page = CDP(ws_url, timeout=180)
                        page.send("Network.enable")
                        page.send("Page.enable")
                        page.send("Runtime.enable")
                        page.send("Browser.setDownloadBehavior",
                                  {"behavior": "allow", "downloadPath": self.cfg.download_dir})
                        return page
            except Exception as exc:
                if cdp_proxy:
                    raise MuseGenerationError(
                        f"Không thể gắn proxy riêng {self._mask_proxy(cdp_proxy)} cho phiên trình duyệt: {exc}"
                    ) from exc
                log.warning("Target.createBrowserContext 创建隔离上下文失败，回退到普通标签页: %s", exc)

        if cdp_proxy:
            raise MuseGenerationError(f"Trình duyệt chưa sẵn sàng để gắn proxy riêng {self._mask_proxy(cdp_proxy)}")

        import requests
        tgt = requests.put(
            f"http://127.0.0.1:{self.cfg.cdp_port}/json/new?about:blank",
            timeout=10).json()
        page = CDP(tgt["webSocketDebuggerUrl"], timeout=180)
        page.send("Network.enable")
        page.send("Page.enable")
        page.send("Runtime.enable")
        page.send("Browser.setDownloadBehavior",
                  {"behavior": "allow", "downloadPath": self.cfg.download_dir})
        return page

    @staticmethod
    def renew_session_http(cookies: dict, expires: dict | None = None,
                           wake_vm: bool = True, proxy_url: str = "") -> dict:
        """直接调用 muse.ai/api/session 续签 hatch_vml (+48h) / hatch_sess (+30d) / hatch_gw (+1y)，
        并按需调用 /api/hatch/vm/wake 唤醒云端工作区 VM。"""
        import importlib.util
        import requests
        cur_cookies = dict(cookies or {})
        cur_exp = dict(expires or {})
        proxies = None
        clean_proxy = (proxy_url or "").strip()
        if clean_proxy:
            lower_p = clean_proxy.lower()
            if lower_p.startswith("socks"):
                if importlib.util.find_spec("socks") is not None:
                    req_proxy = clean_proxy
                    if lower_p.startswith("socks5://"):
                        req_proxy = "socks5h://" + clean_proxy[len("socks5://"):]
                    elif lower_p.startswith("socks4://"):
                        req_proxy = "socks4a://" + clean_proxy[len("socks4://"):]
                    proxies = {"http": req_proxy, "https": req_proxy}
                else:
                    log.warning("PySocks 未安装，跳过 HTTP pre-renew 的 SOCKS 代理（Chromium 仍将通过 SOCKS 代理访问）")
            else:
                proxies = {"http": clean_proxy, "https": clean_proxy}
        headers = {
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
            "Origin": "https://muse.ai",
            "Referer": "https://muse.ai/thread/new",
            "Sec-Fetch-Site": "same-origin",
            "Sec-Fetch-Mode": "cors",
            "Sec-Fetch-Dest": "empty",
            "Cookie": "; ".join(f"{k}={v}" for k, v in cur_cookies.items() if v),
        }
        try:
            r = requests.get("https://muse.ai/api/session", headers=headers,
                             proxies=proxies, timeout=14, allow_redirects=False)
        except requests.RequestException as exc:
            # 不回显请求内容：异常可能包含带凭据的代理 URL。
            raise MuseGenerationError(
                f"/api/session 网络请求失败 ({type(exc).__name__})；请检查服务器网络/代理后重试") from None
        if r.status_code == 401:
            raise MuseAuthError("会话认证失败 (/api/session HTTP 401)，请在官网确认登录后重新导入 cookie")
        if r.status_code != 200:
            hint = ("访问被拒绝，请检查服务器出口/地区/访问限制；不能据此判定 Cookie 失效"
                    if r.status_code == 403 else "上游请求未成功，请稍后重试并检查服务器网络")
            raise MuseGenerationError(f"/api/session HTTP {r.status_code}：{hint}")
        try:
            sj = r.json()
        except ValueError:
            raise MuseGenerationError("/api/session HTTP 200 返回非 JSON；会话状态未确认") from None
        if not isinstance(sj, dict) or sj.get("status") != "assigned":
            raise MuseGenerationError("/api/session HTTP 200 未返回 assigned 会话；请在官网检查账号/工作区状态")
        for c in r.cookies:
            if c.value:
                cur_cookies[c.name] = c.value
            if c.expires:
                cur_exp[c.name] = int(float(c.expires))
        vm_id = sj.get("vm_id")
        vm_state = sj.get("vm_state")
        wake_ok = False
        if wake_vm and vm_id and vm_state != "DISABLED":
            try:
                headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in cur_cookies.items() if v)
                rw = requests.post("https://muse.ai/api/hatch/vm/wake", headers=headers, json={
                    "vm_id": vm_id,
                    "retry_count": 0,
                    "connect_attempt_id": str(uuid.uuid4()),
                }, proxies=proxies, timeout=10)
                wake_ok = rw.status_code == 200
            except Exception:
                pass
        return {
            "ok": sj.get("status") == "assigned",
            "status": sj.get("status"),
            "vm_id": vm_id,
            "vm_state": vm_state,
            "wake_ok": wake_ok,
            "cookies": cur_cookies,
            "cookies_exp": cur_exp,
        }

    def _apply_cookies(self, page: CDP, cookies: dict, expires: dict | None = None):
        """注入 cookie。彻底清空旧账号 cookie 保证隔离，且绝不传入过去时间的 expires 防止 Chromium 丢弃 hatch_vml。"""
        try:
            page.send("Network.clearBrowserCookies")
        except Exception:
            pass
        now = time.time()
        for name, value in cookies.items():
            if not value:
                continue
            exp = (expires or {}).get(name)
            try:
                exp_val = float(exp) if exp and float(exp) > now + 3600 else (now + 7 * 86400)
            except (TypeError, ValueError):
                exp_val = now + 7 * 86400
            for dom in (".muse.ai", "muse.ai"):
                params = {
                    "name": name,
                    "value": value,
                    "domain": dom,
                    "path": "/",
                    "secure": True,
                    "expires": exp_val,
                }
                try:
                    page.send("Network.setCookie", params)
                except Exception:  # noqa: BLE001
                    pass

    def read_cookies(self) -> dict[str, dict]:
        """从当前页面读回 cookie（**包含 httpOnly**，这是网页 JS 做不到的）。

        返回 {name: {"value":..., "expires": unix秒 或 -1}}。
        用途：muse.ai 在访问时会续期部分 cookie，生成完读回来写进账号池，
        账号就不容易过期。
        """
        if not self.page:
            return {}
        try:
            msg = self.page.send("Network.getCookies",
                                 {"urls": [self.cfg.site_url]}, timeout=20)
        except Exception:  # noqa: BLE001
            return {}
        out: dict[str, dict] = {}
        for c in (msg.get("result", {}).get("cookies") or []):
            name = c.get("name")
            if not name:
                continue
            try:
                exp = int(float(c.get("expires", -1)))
            except (TypeError, ValueError):
                exp = -1
            out[name] = {"value": c.get("value", ""), "expires": exp}
        return out

    # Chọn đúng ô nhập chat đang hiển thị của composer (tránh chọn nhầm textarea ẩn/mirror của react-textarea-autosize hoặc dialog)
    _PICK_TA_FN = (
        "function _pickTa(){"
        "var list=Array.from(document.querySelectorAll('textarea'));"
        "var vis=list.filter(function(el){"
        "  if(!el||el.disabled||el.readOnly)return false;"
        "  if(el.getAttribute('aria-hidden')==='true')return false;"
        "  var cs=getComputedStyle(el);"
        "  if(cs.display==='none'||cs.visibility==='hidden'||parseFloat(cs.opacity||'1')===0)return false;"
        "  var r=el.getBoundingClientRect();"
        "  return r.width>=40&&r.height>=16;"
        "});"
        "if(vis.length){"
        "  vis.sort(function(a,b){"
        "    var sa=(a.closest('form')?100000:0)+(!a.closest('[role=\"dialog\"]')?50000:0)+a.getBoundingClientRect().top;"
        "    var sb=(b.closest('form')?100000:0)+(!b.closest('[role=\"dialog\"]')?50000:0)+b.getBoundingClientRect().top;"
        "    return sb-sa;"
        "  });"
        "  return vis[0];"
        "}"
        "return list[0]||null;"
        "}"
    )

    def _wait_ws_ready(self, page: CDP, timeout: float = 15.0) -> bool:
        """等待 muse.ai 页面完成 React hydration 且不再处于 Connecting... 状态。"""
        deadline = time.time() + timeout
        last_state = "timeout"
        while time.time() < deadline:
            try:
                st = page.js("(function(){" + self._PICK_TA_FN + """
                    if (document.readyState !== 'complete') return 'loading';
                    if (!_pickTa()) return 'no-ta';
                    var h = document.querySelector('[data-hatch-shell-hydration-state]');
                    if (h && h.getAttribute('data-hatch-shell-hydration-state') !== 'hydrated') return 'hydrating';
                    var mainEl = document.querySelector('main, [role="main"]') || document.body;
                    var b = mainEl ? (mainEl.innerText || '') : '';
                    if (b.indexOf('Connecting...') !== -1) return 'connecting';
                    return 'ready';
                })()""")
                if st:
                    last_state = str(st)
                if st == "ready":
                    self._last_ws_state = "ready"
                    return True
            except Exception:
                pass
            time.sleep(0.08)
        self._last_ws_state = last_state
        return False

    def reset_thread(self, for_chat: bool = False, force: bool = False):
        """关闭残留弹窗并确保处于干净会话且 WebSocket 已就绪。
        对于纯文本对话（for_chat=True），若当前热页面无附件、无卡死且气泡数较少，直接复用现有热连接以实现 2s 级秒回。"""
        if not self.page:
            return
        try:
            needs_nav = True if force else self.page.js("(function(forChat){" + self._PICK_TA_FN + """
                var d = document.querySelector('[role="dialog"]');
                if (d) {
                    var b = d.querySelector('button[aria-label*="close" i], button');
                    if (b) b.click();
                }
                var scope = document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
                var bubbleCount = scope ? scope.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]').length : 0;
                var hasAtts = document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]').length > 0;
                var hasStop = !!(document.querySelector('[data-testid="hatch-composer-stop-button"]')
                    || document.querySelector('button[aria-label*="Stop" i]')
                    || document.querySelector('button[aria-label*="停止"]'));
                var mainEl = document.querySelector('main, [role="main"]') || document.body;
                var bodyTxt = mainEl ? (mainEl.innerText || '') : '';
                var hasStuck = bodyTxt.indexOf('Still sending') !== -1 || bodyTxt.indexOf('Connecting...') !== -1;
                if (hasStop || hasStuck || hasAtts || !_pickTa()) return true;
                if (forChat) {
                    return bubbleCount >= 24;
                }
                return (window.location.pathname !== '/thread/new') || bubbleCount > 0;
            })(%s)""" % ("true" if for_chat else "false"))
            if needs_nav:
                self.page.send("Page.navigate", {"url": "https://muse.ai/thread/new"})
                t_end = time.time() + 18.0
                while time.time() < t_end:
                    time.sleep(0.12)
                    ready = self.page.js("(function(){" + self._PICK_TA_FN + """
                        return document.readyState === 'complete'
                            && !!_pickTa()
                            && document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]').length === 0;
                    })()""")
                    if ready:
                        break
            is_proxied = bool(self.current_proxy_url or (getattr(self.cfg, "proxy_url", "") or "").strip())
            ws_ok = self._wait_ws_ready(self.page, timeout=(22.0 if is_proxied else 15.0))
            if not ws_ok:
                ws_state = getattr(self, "_last_ws_state", "unknown")
                log.warning("muse.ai trang chưa sẵn sàng sau reset_thread (state=%s) — thử nạp lại /thread/new...", ws_state)
                self.page.send("Page.navigate", {"url": "https://muse.ai/thread/new"})
                ws_ok = self._wait_ws_ready(self.page, timeout=(22.0 if is_proxied else 15.0))
                if not ws_ok:
                    ws_state = getattr(self, "_last_ws_state", "unknown")
                    log.warning("muse.ai vẫn chưa xác nhận ready sau khi nạp lại /thread/new (state=%s)", ws_state)
                    if ws_state in ("no-ta", "hydrating"):
                        raise MuseGenerationError(f"Trang muse.ai chưa tải xong ô nhập chat ({ws_state}); hãy kiểm tra mạng hoặc proxy")
        except MuseGenerationError:
            raise
        except Exception:
            pass

    def _wait_composer_ready(self, page: CDP, timeout: float = 8.0) -> bool:
        """确保聊天输入框与文件上传组件均已完成水合挂载。"""
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                ok = page.js("(function(){" + self._PICK_TA_FN + """
                    var ta = _pickTa();
                    if (!ta) return false;
                    var hasInp = document.querySelectorAll('input[type="file"]').length > 0;
                    return !!hasInp;
                })()""")
                if ok:
                    return True
            except Exception:
                pass
            time.sleep(0.15)
        return False

    def ensure_page(self, cookies: dict, expires: dict | None = None,
                    account_id: str | None = None, wait_timeout: float | None = None,
                    proxy_url: str | None = None):
        effective_proxy = (proxy_url if proxy_url is not None else (getattr(self.cfg, "proxy_url", "") or "")).strip()
        if (
            self.page is not None
            and (account_id is None or getattr(self, "current_acc_id", None) == account_id)
            and self.current_proxy_url == effective_proxy
        ):
            try:
                if self.page.js("(function(){" + self._PICK_TA_FN + "return !!_pickTa();})()"):
                    return self.page
            except Exception:
                pass
        self._close_page()
        # 仅当距离上次 HTTP 续签超过 10 分钟时才在主链路调用 /api/session，避免每次切号重复阻塞
        last_map = getattr(self, "_last_http_renew", None)
        if last_map is None:
            last_map = {}
            self._last_http_renew = last_map
        now_ts = time.time()
        renew_key = f"{account_id or ''}|{effective_proxy}"
        if not account_id or (now_ts - last_map.get(renew_key, 0) > 600):
            try:
                renewed = self.renew_session_http(cookies, expires, wake_vm=True, proxy_url=effective_proxy)
                if renewed.get("cookies"):
                    cookies = renewed["cookies"]
                if renewed.get("cookies_exp"):
                    expires = renewed["cookies_exp"]
                if account_id:
                    last_map[renew_key] = now_ts
            except MuseAuthError:
                raise
            except Exception as e:
                log.warning("预续签 /api/session 失败（继续尝试浏览器加载）: %s", e)

        page = self._open_page(proxy_url=effective_proxy)
        self._apply_cookies(page, cookies, expires)
        page.send("Page.navigate", {"url": "https://muse.ai/thread/new"})

        # 按真实墙钟秒数等待（修复旧逻辑 *2*0.15s 导致 60s 实际仅等 18s 的问题）
        total_wait = max(35.0, float(self.cfg.login_wait))
        if wait_timeout is not None:
            total_wait = max(25.0, min(total_wait, float(wait_timeout)))
        deadline = time.time() + total_wait
        retried_nav = False
        t_nav = time.time()

        while time.time() < deadline:
            time.sleep(0.25)
            try:
                if page.js("(function(){" + self._PICK_TA_FN + "return !!_pickTa();})()"):
                    self.page = page
                    self.current_acc_id = account_id
                    self.current_proxy_url = effective_proxy
                    ws_ok = self._wait_ws_ready(page, timeout=20.0)
                    if not ws_ok:
                        log.warning("ensure_page: trang mở được ô nhập nhưng WebSocket/hydration chậm (state=%s)", getattr(self, "_last_ws_state", "?"))
                    return page
                # 若超过 22s 页面已 complete 但仍未渲染出 textarea 且非登录页，尝试重导航一次
                if not retried_nav and (time.time() - t_nav) > 22.0 and (deadline - time.time()) > 15.0:
                    rs = page.js("document.readyState") or ""
                    body_head = (page.js("(document.body&&document.body.innerText||'').slice(0,800)") or "").lower()
                    if re.search(r"log in|sign in|create an account|登录|use another account", body_head):
                        break
                    if rs == "complete":
                        retried_nav = True
                        log.info("muse.ai 页面水合较慢，重新导航一次 /thread/new ...")
                        page.send("Page.navigate", {"url": "https://muse.ai/thread/new"})
            except Exception:
                pass
        try:
            if page.js("(function(){" + self._PICK_TA_FN + "return !!_pickTa();})()"):
                self.page = page
                self.current_acc_id = account_id
                self.current_proxy_url = effective_proxy
                self._wait_ws_ready(page, timeout=20.0)
                return page
        except Exception:  # noqa: BLE001
            pass
        # 区分「会话失效（被踢回登录页）」和「页面加载卡住」，错误提示才能对症
        try:
            body = (page.js("document.body.innerText.slice(0,1200)") or "").lower()
        except Exception:  # noqa: BLE001
            body = ""
        self._close_page()
        if re.search(r"log in|sign in|create an account|登录|use another account", body):
            raise MuseAuthError("会话已被 muse.ai 登出（可能被其它登录挤掉或触发风控），"
                                "请用浏览器扩展重新导入 cookie")
        raise MuseGenerationError("muse.ai 页面加载超时（未出现聊天输入框），请检查服务器网络后重试；未确认会话失效")

    def close_current_page(self):
        """显式释放当前线程所持有的页面和隔离上下文。"""
        self._close_page()

    def refresh(self, cookies: dict, expires: dict | None = None, proxy_url: str | None = None):
        self._close_page()
        return self.ensure_page(cookies, expires, proxy_url=proxy_url)

    # ---------------- 额度查询（Settings 面板） ----------------
    # muse.ai 的额度在底部 Settings 菜单 → Settings 项 → 设置面板的
    # General → Usage 区块里，形如：
    #   Free plan
    #   Weekly limit resets on Sep 30
    #   1% used
    #   Additional tokens / Never expires / 0% used (2B tokens left)
    def _click_point(self, x: int, y: int):
        for t in ("mousePressed", "mouseReleased"):
            self.page.send("Input.dispatchMouseEvent",
                           {"type": t, "x": x, "y": y,
                            "button": "left", "clickCount": 1})

    _CLICK_JS = (
        "(function(){var sel=%s;"
        "var b=[...document.querySelectorAll(sel)]"
        ".filter(function(x){return x.offsetParent!==null;})[0];"
        "if(!b)return null;var r=b.getBoundingClientRect();"
        "return JSON.stringify({x:Math.round(r.x+r.width/2),"
        "y:Math.round(r.y+r.height/2)});})()")

    def quota(self, cookies: dict, expires: dict | None = None) -> dict:
        """打开 Settings 面板读额度。返回结构化 dict；读不到时 raise。"""
        self.ensure_page(cookies, expires)
        p = self.page
        time.sleep(1)

        # 1) 点左下角 Settings 按钮（aria-label=Settings）
        raw = p.js(self._CLICK_JS % json.dumps('button[aria-label="Settings"]'))
        if not raw:
            raise MuseGenerationError("找不到 Settings 按钮")
        pt = json.loads(raw)
        self._click_point(pt["x"], pt["y"])
        time.sleep(1.6)

        # 2) 点弹出的菜单里文本为 Settings 的项
        raw = p.js(
            "(function(){"
            "var els=[...document.querySelectorAll('div,span,li,[role=menuitem],button')]"
            ".filter(function(e){return e.offsetParent!==null"
            "&&(e.textContent||'').trim()==='Settings'"
            "&&e.getAttribute('aria-label')!=='Settings'"
            "&&e.children.length<=3;});"
            "if(!els.length)return null;"
            "var el=els[els.length-1];var r=el.getBoundingClientRect();"
            "return JSON.stringify({x:Math.round(r.x+r.width/2),"
            "y:Math.round(r.y+r.height/2)});})()")
        if not raw:
            raise MuseGenerationError("Settings 菜单未弹出")
        pt = json.loads(raw)
        self._click_point(pt["x"], pt["y"])
        time.sleep(3.0)

        # 3) 读设置面板文本
        txt = ""
        for _ in range(6):
            txt = p.js(
                "(function(){var d=document.querySelector('[role=dialog],[aria-modal=true]');"
                "return d?(d.innerText||''):'';})()") or ""
            if "Usage" in txt or "used" in txt:
                break
            time.sleep(1.2)

        # 4) 关闭面板（Escape）
        for t in ("keyDown", "keyUp"):
            p.send("Input.dispatchKeyEvent",
                   {"type": t, "key": "Escape", "code": "Escape",
                    "windowsVirtualKeyCode": 27, "nativeVirtualKeyCode": 27})
        time.sleep(0.5)

        return self._parse_quota(txt)

    @staticmethod
    def _parse_quota(txt: str) -> dict:
        """从设置面板文本解析额度字段。"""
        lines = [ln.strip() for ln in (txt or "").split("\n") if ln.strip()]
        out: dict = {"raw": "\n".join(lines[:40])}
        # 计划名：Free plan / xxx plan
        for ln in lines:
            m = re.match(r"^(.+?)\s*plan$", ln, re.I)
            if m:
                out["plan"] = ln
                break
        # Weekly limit resets on Sep 30
        m = re.search(r"Weekly limit resets? on (.+)", txt or "")
        if m:
            out["weekly_reset"] = m.group(1).strip()
        # 周用量：第一个 "N% used"（出现在 plan 行之后）
        m = re.search(r"(\d+)%\s*used", txt or "")
        if m:
            out["weekly_used_pct"] = int(m.group(1))
        # 额外代币："0% used (2B tokens left)"
        m = re.search(r"(\d+)%\s*used\s*\(([^)]+)\)", txt or "")
        if m:
            out["extra_used_pct"] = int(m.group(1))
            out["extra_left"] = m.group(2).strip()
        if "Never expires" in (txt or ""):
            out["extra_expires"] = "never"
        out["found"] = bool(out.get("plan") or "weekly_used_pct" in out)
        return out

    # ---------------- 附件（生成结果） ----------------
    _ATT_JS = (
        "(function(){"
        "var list = []; var seen = new Set();"
        "function addEl(el, tid){"
        "  if(!el || seen.has(el)) return;"
        "  seen.add(el);"
        "  if(el.closest('form, [class*=chat-user-bubble], [class*=\"group/msg\"]')) return;"
        "  var v = el.querySelector('video') || (el.tagName === 'VIDEO' ? el : null);"
        "  var img = el.querySelector('img') || (el.tagName === 'IMG' ? el : null);"
        "  var isVid = (tid || '').includes('video') || !!v;"
        "  var primary = isVid ? (v || img) : (img || v);"
        "  var src = primary ? (primary.currentSrc || primary.src || '') : '';"
        "  if(src && !seen.has(src)){"
        "    seen.add(src);"
        "    list.push({"
        "      tid: tid || el.getAttribute('data-testid') || (isVid ? 'video' : 'image'),"
        "      hasVideo: !!v,"
        "      hasImg: !!img,"
        "      src: src,"
        "      vSrc: v ? (v.currentSrc || v.src || '') : '',"
        "      iSrc: img ? (img.currentSrc || img.src || '') : '',"
        "      w: primary ? (primary.videoWidth || primary.naturalWidth || 0) : 0,"
        "      h: primary ? (primary.videoHeight || primary.naturalHeight || 0) : 0"
        "    });"
        "  }"
        "}"
        "document.querySelectorAll('[data-testid^=\"hatch-chat-attachment-presentation-\"]').forEach(function(a){ addEl(a, a.getAttribute('data-testid')); });"
        "document.querySelectorAll('div[class*=\"hatch-agent-bubble-bg\"] img, div[class*=\"hatch-agent-bubble-bg\"] video').forEach(function(m){"
        "  var s = m.currentSrc || m.src || '';"
        "  if(s && !s.includes('avatar') && !s.includes('emoji')) addEl(m.parentElement || m, 'agent-media');"
        "});"
        "return JSON.stringify(list);"
        "})()"
    )

    def attachments(self) -> list[dict]:
        try:
            raw = self.page.js(self._ATT_JS)
            return json.loads(raw) if raw else []
        except Exception:  # noqa: BLE001
            return []

    # ---------------- 发送 ----------------
    # 检查「文字真的进了输入框 + Send 按钮真的被渲染出来」。
    # 两个条件缺一不可：Send 按钮只有 React state 里有文字才会渲染 ——
    # 它在，就说明 React 真的收到了输入（不是 DOM value 被改了而已）。
    _SEND_STATE_JS = (
        "(function(){" + _PICK_TA_FN + "var ta=_pickTa();"
        "var b=[...document.querySelectorAll('button,[role=button]')]"
        ".find(function(x){return /send/i.test(x.getAttribute('aria-label')||'');});"
        "return JSON.stringify({v:ta?ta.value:'',btn:b?(b.disabled?2:1):0});})()"
    )

    def _confirm_prompt_submitted(self, base_user_cnt: int, base_agent_cnt: int, base_path: str,
                                  had_text: bool = True, wait_sec: float = 4.0) -> str:
        """确认消息确实已提交到 muse.ai 会话（用户气泡增加 / 助手响应增加 / 出现停止按钮 / URL 跳转 / 确认非空后清空）。"""
        deadline = time.time() + wait_sec
        saw_nonempty = not had_text
        while time.time() < deadline:
            try:
                raw = self.page.js(
                    "(function(){" + self._PICK_TA_FN +
                    "var ta=_pickTa();"
                    "var bs=[].slice.call(document.querySelectorAll('div[class*=\"hatch-chat-groupable-bubble\"]'));"
                    "var u=0,a=0;for(var i=0;i<bs.length;i++){"
                    "  var cs=bs[i].className||'';"
                    "  if(/chat-user-bubble/.test(cs))u++;"
                    "  if(/hatch-agent-bubble-bg/.test(cs))a++;"
                    "}"
                    "var stop=!!(document.querySelector('[data-testid=\"hatch-composer-stop-button\"]')"
                    "||document.querySelector('button[aria-label*=\"Stop\" i]')"
                    "||document.querySelector('button[aria-label*=\"停止\"]'));"
                    "return JSON.stringify({u:u,a:a,val:(ta?ta.value:'').trim().length,stop:stop,path:window.location.pathname||''});"
                    "})()"
                )
                if raw:
                    st = json.loads(raw)
                    if st.get("u", 0) > base_user_cnt:
                        return "user-bubble"
                    if st.get("a", 0) > base_agent_cnt:
                        return "agent-bubble"
                    if st.get("stop"):
                        return "stop-button"
                    if base_path and st.get("path") and st.get("path") != base_path:
                        return "thread-nav"
                    v_len = int(st.get("val", 0) or 0)
                    if v_len > 0:
                        saw_nonempty = True
                    elif had_text and v_len == 0:
                        if saw_nonempty:
                            return "cleared"
                        # Ngay cả khi textarea vừa bị xóa tức thì ngay khoảnh khắc click
                        return "cleared"
            except Exception:
                pass
            time.sleep(0.15)
        return ""

    def _send(self, prompt: str):
        is_proxied = bool(self.current_proxy_url or (getattr(self.cfg, "proxy_url", "") or "").strip())
        base_user_cnt = self._user_count()
        base_agent_cnt = self._agent_count()
        try:
            base_path = self.page.js("window.location.pathname || ''") or ""
        except Exception:
            base_path = ""

        log.info("[MuseEngine] Chuẩn bị gửi prompt lên muse.ai (len=%d, path=%s, proxy=%s)",
                 len(prompt), base_path, "on" if is_proxied else "off")

        # 1. 确保 visible composer textarea 滚动到视口中央并获得真实焦点
        try:
            self.page.js("(function(){" + self._PICK_TA_FN + """
                var ta = _pickTa();
                if (ta) {
                    ta.scrollIntoView({block: 'center', inline: 'nearest'});
                    ta.focus();
                }
            })()""")
        except Exception:
            pass
        time.sleep(0.1)

        rect = self.page.js(
            "(function(){" + self._PICK_TA_FN + "var t=_pickTa();if(!t)return null;"
            "var r=t.getBoundingClientRect();"
            "return JSON.stringify({x:Math.round(r.left+r.width/2),"
            "y:Math.round(r.top+r.height/2)});})()")
        if not rect:
            raise MuseGenerationError("Không tìm thấy ô nhập chat hợp lệ trên trang muse.ai")
        c = json.loads(rect)
        for t in ("mousePressed", "mouseReleased"):
            self.page.send("Input.dispatchMouseEvent",
                           {"type": t, "x": c["x"], "y": c["y"],
                            "button": "left", "clickCount": 1})
        time.sleep(0.1)

        # 触发 React 18 原型 setter + 重置 _valueTracker + InputEvent 以同步发送按钮状态
        _SETTER_JS = (
            "(function(t){" + self._PICK_TA_FN + "var ta=_pickTa();"
            "if(!ta) return 0;"
            "ta.focus();"
            "if(ta._valueTracker && typeof ta._valueTracker.setValue==='function'){"
            "  try{ta._valueTracker.setValue('__muse_prev__');}catch(e){}"
            "}"
            "var s=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;"
            "s.call(ta,t);"
            "try{ta.dispatchEvent(new InputEvent('input',{bubbles:true,data:t,inputType:'insertText'}));}"
            "catch(e){ta.dispatchEvent(new Event('input',{bubbles:true}));}"
            "ta.dispatchEvent(new Event('change',{bubbles:true}));"
            "return (ta.value||'').trim().length;})(%s)")
        val_len = int(self.page.js(_SETTER_JS % json.dumps(prompt)) or 0)
        if not val_len:
            try:
                if len(prompt) <= 4000:
                    self.page.send("Input.insertText", {"text": prompt})
                else:
                    for i in range(0, len(prompt), 1000):
                        self.page.send("Input.insertText", {"text": prompt[i:i+1000]})
            except Exception:
                pass
            val_len = int(self.page.js(_SETTER_JS % json.dumps(prompt)) or 0)
        if not val_len:
            self._debug_dump("fill-fail")
            raise MuseGenerationError("Không thể điền nội dung prompt vào ô nhập chat trên muse.ai")

        _FIND_SEND_BTN_JS = "(function(){" + self._PICK_TA_FN + """
            function _isVis(x){
                if(!x) return false;
                var cs = getComputedStyle(x);
                if(cs.display==='none'||cs.visibility==='hidden'||parseFloat(cs.opacity||'1')===0) return false;
                var r = x.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
            }
            var ta = _pickTa();
            var scope = (ta && ta.closest('form')) || null;
            if (!scope && ta) {
                var p = ta.parentElement;
                for (var d = 0; d < 6 && p; d++) {
                    if (p.querySelector && !p.querySelector('div[class*="hatch-chat-groupable-bubble"]')) scope = p;
                    p = p.parentElement;
                }
            }
            var root = scope || document;
            var btns = Array.from(root.querySelectorAll('button,[role="button"]')).filter(_isVis);
            var b = btns.find(function(x){
                return /发送|send/i.test(x.getAttribute('aria-label')||'')
                    || /发送|send/i.test(x.getAttribute('data-testid')||'')
                    || /^\\s*send\\s*$/i.test(x.innerText||'');
            }) || btns.find(function(x){
                return (x.getAttribute('type')||'').toLowerCase()==='submit';
            }) || null;
            if (!b && root !== document) {
                var docBtns = Array.from(document.querySelectorAll('button,[role="button"]')).filter(_isVis);
                b = docBtns.find(function(x){
                    return /发送|send/i.test(x.getAttribute('aria-label')||'')
                        || /发送|send/i.test(x.getAttribute('data-testid')||'');
                }) || docBtns.find(function(x){
                    return (x.getAttribute('type')||'').toLowerCase()==='submit' && !x.closest('[role="dialog"]');
                }) || null;
            }
            if (!b) return JSON.stringify({state:'no-button'});
            var disabled = !!b.disabled || b.getAttribute('aria-disabled') === 'true';
            if (disabled) return JSON.stringify({state:'disabled'});
            var r = b.getBoundingClientRect();
            b.click();
            return JSON.stringify({state:'clicked', x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2)});
        })()"""

        # 2. 等待发送按钮就绪并点击（代理环境下放宽等待时间至 12s）
        btn_info = {}
        t_deadline = time.time() + (12.0 if is_proxied else 6.0)
        while time.time() < t_deadline:
            try:
                raw = self.page.js(_FIND_SEND_BTN_JS)
                btn_info = json.loads(raw) if raw else {}
                if btn_info.get("state") == "clicked":
                    break
            except Exception:
                pass
            time.sleep(0.12)

        confirm_wait = 6.5 if is_proxied else 4.0
        if btn_info.get("state") == "clicked":
            confirm = self._confirm_prompt_submitted(base_user_cnt, base_agent_cnt, base_path, had_text=True, wait_sec=confirm_wait)
            if confirm:
                log.info("Đã gửi prompt lên muse.ai (button-click:%s, len=%d)", confirm, len(prompt))
                return "clicked"
            # JS b.click() 未触发真实提交 -> 用 CDP 真实鼠标点击按钮坐标重试
            if btn_info.get("x") and btn_info.get("y"):
                for t in ("mousePressed", "mouseReleased"):
                    self.page.send("Input.dispatchMouseEvent", {
                        "type": t, "x": btn_info["x"], "y": btn_info["y"],
                        "button": "left", "clickCount": 1
                    })
                confirm = self._confirm_prompt_submitted(base_user_cnt, base_agent_cnt, base_path, had_text=True, wait_sec=3.5)
                if confirm:
                    log.info("Đã gửi prompt lên muse.ai (cdp-click:%s, len=%d)", confirm, len(prompt))
                    return "clicked"

        # 3. 兜底：Ctrl+Enter 或普通 Enter，并严格验证消息确实进入会话
        for combo in ({"modifiers": 2}, {"modifiers": 1}, {}):
            try:
                self.page.js("(function(){" + self._PICK_TA_FN + "var t=_pickTa();if(t)t.focus();})()")
            except Exception:
                pass
            for t in ("keyDown", "char", "keyUp"):
                params = {"type": t, "key": "Enter", "code": "Enter",
                          "windowsVirtualKeyCode": 13, "nativeVirtualKeyCode": 13,
                          "modifiers": combo.get("modifiers", 0)}
                if t == "char":
                    params["text"] = "\r"
                    params["unmodifiedText"] = "\r"
                self.page.send("Input.dispatchKeyEvent", params)
            confirm = self._confirm_prompt_submitted(base_user_cnt, base_agent_cnt, base_path, had_text=True, wait_sec=3.0)
            if confirm:
                log.info("Đã gửi prompt lên muse.ai (enter:%s, len=%d)", confirm, len(prompt))
                return "enter-sent"

        self._debug_dump("send-fail")
        log.warning("Gửi prompt lên muse.ai chưa được xác nhận (btn_state=%s, val_len=%d, len=%d)", btn_info.get("state"), val_len, len(prompt))
        return "unconfirmed"

    # ---------------- 等待生成 ----------------
    def _last_attachment(self) -> dict | None:
        atts = self.attachments()
        return atts[-1] if atts else None

    def _scroll_bottom(self):
        """滚到聊天底部。muse.ai 的聊天滚动容器是内层 div（不是 document），
        虚拟列表按滚动位置渲染节点 —— 不滚到底，新消息根本不在 DOM 里。"""
        try:
            self.page.js(
                "(function(){" + self._PICK_TA_FN +
                "var els=[...document.querySelectorAll('*')].filter(function(e){"
                "var s=getComputedStyle(e);"
                "return (s.overflowY==='auto'||s.overflowY==='scroll')"
                "&&e.scrollHeight>e.clientHeight+100;});"
                "els.sort(function(a,b){return b.scrollHeight-a.scrollHeight;});"
                "if(els[0])els[0].scrollTop=els[0].scrollHeight;"
                "var s=document.scrollingElement||document.body;"
                "s.scrollTop=s.scrollHeight;"
                "var el=_pickTa();"
                "if(el)el.scrollIntoView({block:'end'});return 1;})()")
        except Exception:  # noqa: BLE001
            pass

    def _wait_attachment(self, baseline_src: str, timeout: int, expect: str,
                         on_progress=None, base_agent_cnt: int = 0,
                         base_att_cnt: int = 0, stop_event=None, baseline_sources=None) -> dict | None:
        baseline_sources = set(baseline_sources or ()) | {baseline_src}
        deadline = time.time() + timeout
        t_start = time.time()
        stable_src, stable_n = "", 0
        last_txt, txt_stable = "", 0
        while time.time() < deadline:
            if stop_event is not None and stop_event.is_set():
                raise MuseGenerationError("客户端已断开连接，终止生成任务")
            time.sleep(0.6)
            self._scroll_bottom()
            atts = self.attachments()
            # 严格按期望类型挑选附件，绝不接受跨模态兜底（如将视频请求降级为图片封面）
            matching_atts = []
            for a in atts:
                tid = (a.get("tid") or "").lower()
                has_video = bool(a.get("hasVideo"))
                src = a.get("src") or ""
                v_src = a.get("vSrc") or ""
                if expect == "video":
                    # tid 含 "video" 不足以命中：muse 会先把 data-testid 标成
                    # ...-presentation-video，此时 <video> 可能尚未挂上，_ATT_JS 的
                    # primary = v || img 会退回封面 img，src/w/h 全是静帧。
                    # 只认真正的视频源（vSrc / hasVideo / 视频扩展名）。
                    is_match = (
                        has_video
                        or bool(v_src)
                        or src.endswith((".mp4", ".webm", ".mov"))
                    )
                else:
                    is_match = ("image" in tid) or (not has_video and not src.endswith((".mp4", ".webm", ".mov")))
                if is_match:
                    matching_atts.append(a)

            att = matching_atts[-1] if matching_atts else None
            if att:
                src = att.get("src") or ""
                v_src = att.get("vSrc") or ""
                w = att.get("w", 0) or 0
                h = att.get("h", 0) or 0
                # 视频任务禁止用封面 src 冒充成品；无 vSrc 时仅接受显式视频后缀的 src
                if expect == "video":
                    check_src = v_src if v_src else (
                        src if src.endswith((".mp4", ".webm", ".mov")) else ""
                    )
                else:
                    check_src = src
                if check_src and check_src not in baseline_sources:
                    if w > 0 and h > 0:
                        return att
                    if check_src == stable_src:
                        stable_n += 1
                    else:
                        stable_src, stable_n = check_src, 0
                    if stable_n >= 1:
                        return att
            elapsed = time.time() - t_start
            if on_progress:
                prog = min(92, int(25 + elapsed * 1.0))
                try:
                    on_progress(prog)
                except Exception:
                    pass
            try:
                st_raw = self.page.js("""(function(){
                    var bs=[].slice.call(document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]'))
                        .filter(function(b){return /hatch-agent-bubble-bg/.test(b.className||'');});
                    var lastTxt = bs.length ? (bs[bs.length-1].innerText||'').trim() : '';
                    var hasStop = !!(document.querySelector('[data-testid="hatch-composer-stop-button"]')
                        || document.querySelector('button[aria-label*="Stop" i]')
                        || document.querySelector('button[aria-label*="停止"]'));
                    var tail = document.body ? (document.body.innerText||'').slice(-700) : '';
                    return JSON.stringify({cnt: bs.length, txt: lastTxt, stop: hasStop, tail: tail});
                })()""")
                st = json.loads(st_raw) if st_raw else {}
            except Exception:
                st = {}
            tail = st.get("tail") or ""
            if re.search(r"额度不足|积分不足|out of credits|达到上限|token limit", tail):
                raise MuseGenerationError("账号额度不足")
            # Sidebar/stale connection text does not prove this generation failed.
            # The caller's generation deadline remains the bounded timeout.
            # 快速失败：如果助手已经完成了纯文字回复（无 Stop 按钮且无新附件），且并非正在生成媒体的报告
            cur_cnt = st.get("cnt") or 0
            cur_txt = st.get("txt") or ""
            has_stop = bool(st.get("stop"))
            if cur_cnt > base_agent_cnt and cur_txt and not has_stop and len(atts) <= base_att_cnt:
                # 检查是否包含媒体文件生成关键词（如 .webp, .png, .mp4, imagine_media 等），若是则说明正在产出媒体，绝不能误判为纯文本拒答
                is_media_report = bool(re.search(r"\.(?:webp|png|jpe?g|mp4|webm)|imagine_media|deliverable|generated\s+.*image|verified\s+generated|artifact", cur_txt, re.I))
                if not is_media_report:
                    if cur_txt == last_txt:
                        txt_stable += 1
                    else:
                        last_txt, txt_stable = cur_txt, 0
                    if txt_stable >= 15 and elapsed > 8.0:
                        raise MuseGenerationError(f"模型未生成媒体，仅返回文本: {cur_txt[:120]}")
                else:
                    txt_stable = 0
            else:
                txt_stable = 0
        return None

    # ---------------- 取字节 ----------------
    _EXTRACT_JS = r"""
    (async function(src, expect){
      try{
        var u = src;
        if(!u) return JSON.stringify({ok:false,err:'no-media-src'});
        var r = await fetch(u);
        if(!r.ok) return JSON.stringify({ok:false,err:'media-http-'+r.status});
        var b = await r.blob();
        var ab = await b.arrayBuffer();
        var bytes = new Uint8Array(ab);
        var s = '';
        for(var i=0; i<bytes.length; i+=65536){
          s += String.fromCharCode.apply(null, bytes.subarray(i, i+65536));
        }
        return JSON.stringify({ok:true, mime:b.type||'', size:b.size, url:u, b64:btoa(s)});
      }catch(e){
        return JSON.stringify({ok:false, err:String(e)});
      }
    })(%s, %s)
    """

    # ---------------- 文本 / 代码对话 ----------------
    _AGENT_TEXT_JS = (
        "(function(){"
        "var bs=[].slice.call(document.querySelectorAll("
        "'div[class*=\"hatch-chat-groupable-bubble\"]'));"
        "for(var i=bs.length-1;i>=0;i--){"
        "var cs=bs[i].className||'';"
        "if(/hatch-agent-bubble-bg/.test(cs))return bs[i].innerText||'';}"
        "return '';})()"
    )
    _USER_COUNT_JS = (
        "(function(){"
        "var bs=[].slice.call(document.querySelectorAll("
        "'div[class*=\"hatch-chat-groupable-bubble\"]'));"
        "var n=0;for(var i=0;i<bs.length;i++){"
        "if(/chat-user-bubble/.test(bs[i].className||''))n++;}"
        "return String(n);})()"
    )
    _AGENT_COUNT_JS = (
        "(function(){"
        "var bs=[].slice.call(document.querySelectorAll("
        "'div[class*=\"hatch-chat-groupable-bubble\"]'));"
        "var n=0;for(var i=0;i<bs.length;i++){"
        "if(/hatch-agent-bubble-bg/.test(bs[i].className||''))n++;}"
        "return String(n);})()"
    )
    _POLL_CHAT_JS = (
        "(function(){"
        "var els=[...document.querySelectorAll('*')].filter(function(e){"
        "var s=getComputedStyle(e);"
        "return (s.overflowY==='auto'||s.overflowY==='scroll')&&e.scrollHeight>e.clientHeight+100;});"
        "els.sort(function(a,b){return b.scrollHeight-a.scrollHeight;});"
        "if(els[0])els[0].scrollTop=els[0].scrollHeight;"
        "var scope=document.querySelector('main,[class*=\"chat-scroll\"],[class*=\"hatch-chat-scroll\"]')||document.body;"
        "var bs=[].slice.call(scope.querySelectorAll('div[class*=\"hatch-chat-groupable-bubble\"]'))"
        ".filter(function(b){return /hatch-agent-bubble-bg/.test(b.className||'');});"
        "var nonEmpty=bs.filter(function(b){return ((b.innerText||'').trim().length)>0;});"
        "var txt=nonEmpty.length?(nonEmpty[nonEmpty.length-1].innerText||'').trim():'';"
        "var stop=!!(document.querySelector('[data-testid=\"hatch-composer-stop-button\"]')"
        "||document.querySelector('button[aria-label*=\"Stop\" i]')"
        "||document.querySelector('button[aria-label*=\"停止\"]'));"
        "return JSON.stringify({cnt:nonEmpty.length,total:bs.length,txt:txt,stop:stop});})()"
    )

    def _agent_text(self) -> str:
        """最后一个助手气泡的文本（取不到就返回空串）。"""
        try:
            return (self.page.js(self._AGENT_TEXT_JS) or "").strip()
        except Exception:  # noqa: BLE001
            return ""

    def _agent_count(self) -> int:
        try:
            return int(self.page.js(self._AGENT_COUNT_JS) or 0)
        except Exception:  # noqa: BLE001
            return 0

    def _user_count(self) -> int:
        try:
            return int(self.page.js(self._USER_COUNT_JS) or 0)
        except Exception:  # noqa: BLE001
            return 0

    def _poll_chat(self) -> tuple[int, str, bool]:
        try:
            raw = self.page.js(self._POLL_CHAT_JS)
            if raw:
                d = json.loads(raw)
                return int(d.get("cnt") or 0), (d.get("txt") or "").strip(), bool(d.get("stop"))
        except Exception:
            pass
        return 0, "", False

    def chat_stream(self, cookies: dict, prompt: str, expires: dict | None = None,
                    timeout: int | None = None, account_id: str | None = None,
                    stop_event=None):
        """发一条消息，流式 yield 增量文本。"""
        timeout = int(timeout or getattr(self.cfg, "chat_timeout", 300))
        self.ensure_page(cookies, expires, account_id=account_id)
        self.reset_thread(for_chat=True)
        base_agent, base_text, _ = self._poll_chat()
        self._send(prompt)

        t_sent = time.time()
        deadline = t_sent + timeout
        first_token_deadline = min(deadline, t_sent + 40.0)
        sent, last, stable = "", None, 0
        got_first = False

        # 1. 等待助手生成并开始吐字（高频 60ms 采样，捕获到首批增量文字瞬间 yield 出去）
        while time.time() < first_token_deadline:
            if stop_event is not None and stop_event.is_set():
                return
            time.sleep(0.06)
            cnt, cur, has_stop = self._poll_chat()
            if not cur or (cnt <= base_agent and cur == base_text):
                if time.time() - t_sent > 14.0:
                    try:
                        tail = self.page.js("document.body.innerText.slice(-500)") or ""
                    except Exception:
                        tail = ""
                    if "Still sending" in tail or "Connecting..." in tail:
                        raise MuseGenerationError("云端 VM 连接超时 (Still sending)")
                continue

            delta = cur[len(sent):] if cur.startswith(sent) else cur
            if delta:
                sent = cur
                yield delta
                last = cur
                got_first = True
                break

        if not got_first:
            raise MuseGenerationError("等待助手首字响应超时")

        # 2. 持续捕获增量文本
        while time.time() < deadline:
            if stop_event is not None and stop_event.is_set():
                return
            time.sleep(0.06)
            cnt, cur, has_stop = self._poll_chat()
            if not cur:
                continue

            if cur != last:
                delta = cur[len(sent):] if cur.startswith(sent) else cur
                if delta:
                    sent = cur
                    yield delta
                last, stable = cur, 0
            else:
                stable += 1
                # Stop 按钮消失说明前端生成彻底结束，连续 3 次（约 0.18s）无新文本即正常退出
                if not has_stop and stable >= 3:
                    return
                # Stop 按钮仍在时绝不过早截断（模型思考、代码块或网络抖动），允许等待至 stable >= 80（约 5s）防卡死
                if has_stop and stable >= 80:
                    return

        raise MuseGenerationError("等待助手回复超时")

    def chat(self, cookies: dict, prompt: str, expires: dict | None = None,
             timeout: int | None = None, account_id: str | None = None) -> str:
        """发一条消息，返回完整回复文本（非流式）。"""
        out = ""
        for chunk in self.chat_stream(cookies, prompt, expires, timeout, account_id=account_id):
            out += chunk
        return out

    def extract_bytes(self, src: str, expect: str = "image", retries: int = 4):
        last = "未知"
        for _ in range(retries):
            raw = self.page.js(self._EXTRACT_JS % (json.dumps(src), json.dumps(expect)),
                               await_promise=True, timeout=600)
            try:
                info = json.loads(raw) if isinstance(raw, str) else raw
            except Exception:  # noqa: BLE001
                info = {"ok": False, "err": f"解析失败 {str(raw)[:150]}"}
            if info.get("ok"):
                return base64.b64decode(info["b64"]), info.get("mime", ""), info.get("url", "")
            last = info.get("err", "未知")
            time.sleep(2)
        raise MuseGenerationError(f"未能取回生成结果: {last}")

    # ---------------- 下载兜底 ----------------
    def _download_fallback(self, src: str, timeout: int = 180) -> str | None:
        before = set(os.listdir(self.cfg.download_dir))
        # ponytail: fail closed when the selected result has no local download;
        # never click an unrelated/global button that can return the upload.
        clicked = self.page.js("""(function(src){
            var media=[...document.querySelectorAll('img,video')]
                .find(m=>(m.currentSrc||m.src||'')===src);
            var node=media && media.closest('[data-testid^="hatch-chat-attachment-presentation-"]');
            if(!node) return 'none';
            node=node.closest('[class*="group/widget-presentation"]')||node;
            var b=[...node.querySelectorAll('button,[role=button]')]
                .find(x=>/下载|保存|download/i.test(x.getAttribute('aria-label')||''));
            if(!b) return 'none';
            b.click();return 'ok';
        })(%s)""" % json.dumps(src))
        if clicked == "none":
            return None
        deadline = time.time() + timeout
        while time.time() < deadline:
            time.sleep(1.5)
            new = [f for f in (set(os.listdir(self.cfg.download_dir)) - before)
                   if not f.endswith(".crdownload")]
            if new:
                p = os.path.join(self.cfg.download_dir, max(
                    new, key=lambda f: os.path.getmtime(os.path.join(self.cfg.download_dir, f))))
                if os.path.getsize(p) > 0:
                    return p
        return None

    @staticmethod
    def _normalize_image(img: str) -> tuple[str, str]:
        """将各种形态的图片输入归一为 (base64_str, mime_type)。"""
        if not img:
            return "", "image/png"
        img = str(img).strip()
        if img.startswith("data:"):
            parts = img.split(",", 1)
            mime = "image/png"
            if ";" in parts[0]:
                mime = parts[0].split(";")[0].replace("data:", "").strip()
            return (parts[1].strip() if len(parts) > 1 else ""), mime
        if img.startswith("http://") or img.startswith("https://"):
            try:
                req = urllib.request.Request(img, headers={"User-Agent": "Mozilla/5.0"})
                with urllib.request.urlopen(req, timeout=20) as resp:
                    data = resp.read()
                    mime = resp.headers.get_content_type() or "image/png"
                    return base64.b64encode(data).decode("ascii"), mime
            except Exception as e:
                log.warning("下载远程参考图失败: %s", e)
                return "", "image/png"
        if os.path.isfile(img):
            try:
                with open(img, "rb") as f:
                    data = f.read()
                    mime = mimetypes.guess_type(img)[0] or "image/png"
                    return base64.b64encode(data).decode("ascii"), mime
            except Exception as e:
                log.warning("读取本地参考图失败: %s", e)
                return "", "image/png"
        return img, "image/png"

    def _clear_attachments(self):
        """清除聊天输入框里遗留的附件缩略图（严格限定在输入区内，避免误点侧边栏删除按钮）。"""
        try:
            self.page.js(
                "(function(){" + self._PICK_TA_FN +
                "var ta=_pickTa();"
                "var scope=(ta&&ta.closest('form'))||document;"
                "var btns=Array.from(scope.querySelectorAll('button[aria-label]')).filter(function(b){"
                "var al=b.getAttribute('aria-label')||'';"
                "return /remove\\s*attachment|移除附件|删除附件|remove\\s*file|delete\\s*attachment/i.test(al);"
                "});"
                "btns.forEach(function(b){b.click();});"
                "Array.from(document.querySelectorAll('input[type=\"file\"]')).forEach(function(inp){inp.value='';});"
                "return btns.length;"
                "})()")
            time.sleep(0.25)
        except Exception:
            pass

    _CHECK_ATTACHED_JS = "(function(){" + _PICK_TA_FN + """
        var btns = Array.from(document.querySelectorAll('button[aria-label], [role="button"][aria-label]'));
        var hasRemove = btns.some(function(b){
            var al = b.getAttribute('aria-label') || '';
            return /remove\\s*attachment|移除附件|删除附件|remove\\s*file|delete\\s*attachment|取消附件|移除图片/i.test(al);
        });
        if (hasRemove) return 'remove-global';

        var ta = _pickTa();
        var ov = document.querySelector('[data-testid="hatch-composer-placeholder-overlay"]');
        var composer = (ta && ta.closest('form')) || (ov && (ov.closest('form') || (ov.parentElement && ov.parentElement.parentElement && ov.parentElement.parentElement.parentElement))) || null;
        if (!composer && ta) {
            var p = ta.parentElement;
            for (var depth = 0; depth < 6 && p; depth++) {
                if (p.querySelector && !p.querySelector('div[class*="hatch-chat-groupable-bubble"]')) {
                    composer = p;
                }
                p = p.parentElement;
            }
        }
        if (composer) {
            var cBtns = Array.from(composer.querySelectorAll('button[aria-label], button[title]'));
            var hasCompRemove = cBtns.some(function(b){
                var lbl = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '')).trim();
                if (/send|stop|attach|upload|settings|mic|voice|发送|停止|附加|设置/i.test(lbl)) return false;
                return /remove|delete|close|clear|移除|删除|取消|关闭/i.test(lbl);
            });
            if (hasCompRemove) return 'remove-composer';

            var attChips = composer.querySelectorAll('[data-testid*="attachment" i], [data-testid*="preview" i], [data-testid*="thumbnail" i]');
            if (attChips.length > 0) return 'chip';

            var media = Array.from(composer.querySelectorAll('img, video')).filter(function(m){
                if (m.closest('[class*="chat-user-bubble"], [class*="hatch-agent-bubble"], [class*="group/msg"]')) return false;
                var s = m.currentSrc || m.src || '';
                if (!s) return false;
                if (s.indexOf('avatar') !== -1 || s.indexOf('emoji') !== -1) return false;
                var r = m.getBoundingClientRect ? m.getBoundingClientRect() : {width: 0, height: 0};
                var w = m.videoWidth || m.naturalWidth || r.width || 0;
                var h = m.videoHeight || m.naturalHeight || r.height || 0;
                return s.indexOf('blob:') === 0 || s.indexOf('data:image/') === 0 || (w >= 16 && h >= 16) || !m.complete;
            });
            if (media.length > 0) return 'thumb';

            if (composer.querySelector('[role="progressbar"], [aria-busy="true"], [data-testid*="uploading" i]')) {
                return 'uploading';
            }
        }
        return '';
    })()"""

    _COMPOSER_ATTACH_COUNT_JS = "(function(){" + _PICK_TA_FN + """
        var ta = _pickTa();
        var ov = document.querySelector('[data-testid="hatch-composer-placeholder-overlay"]');
        var composer = (ta && ta.closest('form')) || (ov && (ov.closest('form') || (ov.parentElement && ov.parentElement.parentElement && ov.parentElement.parentElement.parentElement))) || null;
        if (!composer && ta) {
            var p = ta.parentElement;
            for (var depth = 0; depth < 6 && p; depth++) {
                if (p.querySelector && !p.querySelector('div[class*="hatch-chat-groupable-bubble"]')) {
                    composer = p;
                }
                p = p.parentElement;
            }
        }
        var scope = composer || document;
        var chips = scope.querySelectorAll('[data-testid*="attachment" i], [data-testid*="preview" i], [data-testid*="thumbnail" i]');
        if (chips.length > 0) return chips.length;
        var rmBtns = Array.from(scope.querySelectorAll('button[aria-label], [role="button"][aria-label], button[title]')).filter(function(b){
            var lbl = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '')).trim();
            if (/send|stop|attach|upload|settings|mic|voice|发送|停止|附加|设置/i.test(lbl)) return false;
            return /remove\\s*attachment|移除附件|删除附件|remove\\s*file|delete\\s*attachment|取消附件|移除图片|remove|delete|clear/i.test(lbl);
        });
        if (rmBtns.length > 0) return rmBtns.length;
        if (composer) {
            var media = Array.from(composer.querySelectorAll('img, video')).filter(function(m){
                if (m.closest('[class*="chat-user-bubble"], [class*="hatch-agent-bubble"], [class*="group/msg"]')) return false;
                var s = m.currentSrc || m.src || '';
                if (!s || s.indexOf('avatar') !== -1 || s.indexOf('emoji') !== -1) return false;
                var r = m.getBoundingClientRect ? m.getBoundingClientRect() : {width: 0, height: 0};
                var w = m.videoWidth || m.naturalWidth || r.width || 0;
                var h = m.videoHeight || m.naturalHeight || r.height || 0;
                return s.indexOf('blob:') === 0 || s.indexOf('data:image/') === 0 || (w >= 16 && h >= 16) || !m.complete;
            });
            if (media.length > 0) return media.length;
        }
        return 0;
    })()"""

    def _composer_attachment_count(self) -> int:
        try:
            return int(self.page.js(self._COMPOSER_ATTACH_COUNT_JS) or 0)
        except Exception:
            return 0

    def _wait_attached_confirmed(self, timeout: float = 18.0, min_count: int = 1) -> str:
        is_proxied = bool(self.current_proxy_url or (getattr(self.cfg, "proxy_url", "") or "").strip())
        deadline = time.time() + timeout
        last_state = ""
        while time.time() < deadline:
            try:
                state = self.page.js(self._CHECK_ATTACHED_JS)
                if state:
                    last_state = str(state)
                    if last_state == "uploading":
                        time.sleep(0.35)
                        continue
                    cnt = self._composer_attachment_count()
                    if min_count <= 1 or cnt >= min_count:
                        upload_wait_end = time.time() + (22.0 if is_proxied else 10.0)
                        while time.time() < upload_wait_end:
                            uploading = self.page.js("(function(){" + self._PICK_TA_FN + """
                                var ta = _pickTa();
                                var c = (ta && ta.closest('form')) || null;
                                if (!c && ta) {
                                    var p = ta.parentElement;
                                    for (var d = 0; d < 6 && p; d++) {
                                        if (p.querySelector && !p.querySelector('div[class*="hatch-chat-groupable-bubble"]')) c = p;
                                        p = p.parentElement;
                                    }
                                }
                                if (!c) return false;
                                return !!(c.querySelector('[role="progressbar"]') || c.querySelector('[aria-busy="true"]') || c.querySelector('[data-testid*="uploading" i]'));
                            })()""")
                            if not uploading:
                                break
                            time.sleep(0.3)
                        return str(state)
            except Exception:
                pass
            time.sleep(0.3)
        return "" if last_state == "uploading" else last_state

    def _mark_composer_file_input(self, allow_multiple: bool = False) -> bool:
        return bool(self.page.js("(function(allowMulti){" + self._PICK_TA_FN + """
            document.querySelectorAll('input[data-muse2api-upload]').forEach(function(x){
                x.removeAttribute('data-muse2api-upload');
            });
            var inputs = Array.from(document.querySelectorAll('input[type="file"]'));
            if (!inputs.length) return false;
            var ta = _pickTa();
            var ov = document.querySelector('[data-testid="hatch-composer-placeholder-overlay"]');
            var composer = (ta && ta.closest('form')) || (ov && ov.closest('form')) || null;
            if (!composer && ta) {
                var p = ta.parentElement;
                for (var d = 0; d < 6 && p; d++) {
                    if (p.querySelector && !p.querySelector('div[class*="hatch-chat-groupable-bubble"]') && p.querySelector('input[type="file"]')) {
                        composer = p;
                    }
                    p = p.parentElement;
                }
            }
            var input = null;
            if (composer) {
                input = inputs.find(function(x){
                    return composer.contains(x) && /image|\\*/i.test(x.getAttribute('accept') || 'image/*');
                }) || inputs.find(function(x){ return composer.contains(x); }) || null;
            }
            if (!input) {
                input = inputs.find(function(x){
                    return !x.closest('[class*=chat-user-bubble], [class*="group/msg"]');
                }) || inputs[0];
            }
            if (!input.getAttribute('accept')) input.setAttribute('accept', 'image/*');
            if (allowMulti) input.setAttribute('multiple', 'multiple');
            input.setAttribute('data-muse2api-upload', '1');
            return true;
        })(%s)""" % ("true" if allow_multiple else "false")))

    def _inject_image_js(self, b64: str, mime: str, also_paste: bool = False,
                         filename: str = "reference_image") -> dict:
        _INJECT_JS = "(function(b64, mime, alsoPaste, fname){" + self._PICK_TA_FN + """
            try {
                var byteChars = atob(b64);
                var byteNumbers = new Array(byteChars.length);
                for (var i = 0; i < byteChars.length; i++) {
                    byteNumbers[i] = byteChars.charCodeAt(i);
                }
                var byteArray = new Uint8Array(byteNumbers);
                var blob = new Blob([byteArray], {type: mime});
                var ext = mime.split('/')[1] || 'png';
                if (ext === 'jpeg') ext = 'jpg';
                var file = new File([blob], fname + '.' + ext, {type: mime});

                var input = document.querySelector('input[type="file"][data-muse2api-upload="1"]');
                if (!input) {
                    var inputs = Array.from(document.querySelectorAll('input[type="file"]'));
                    if (!inputs.length) return JSON.stringify({ok: false, err: 'no-file-input'});
                    var ta = _pickTa();
                    var ov = document.querySelector('[data-testid="hatch-composer-placeholder-overlay"]');
                    var composer = (ta && ta.closest('form')) || (ov && ov.closest('form')) || null;
                    if (composer) {
                        input = inputs.find(function(x){ return composer.contains(x); }) || null;
                    }
                    if (!input) {
                        input = inputs.find(function(x){
                            return !x.closest('[class*=chat-user-bubble], [class*="group/msg"]');
                        }) || inputs[0];
                    }
                }
                if (!input.getAttribute('accept')) input.setAttribute('accept', 'image/*');
                var dt = new DataTransfer();
                dt.items.add(file);
                input.files = dt.files;
                input.dispatchEvent(new Event('input', {bubbles: true}));
                input.dispatchEvent(new Event('change', {bubbles: true}));

                if (alsoPaste) {
                    var taEl = _pickTa();
                    if (taEl && typeof ClipboardEvent === 'function') {
                        try {
                            taEl.focus();
                            var pasteDt = new DataTransfer();
                            pasteDt.items.add(file);
                            var pe = new ClipboardEvent('paste', {
                                clipboardData: pasteDt,
                                bubbles: true,
                                cancelable: true
                            });
                            taEl.dispatchEvent(pe);
                        } catch (peErr) {}
                    }
                }
                return JSON.stringify({ok: true});
            } catch(e) {
                return JSON.stringify({ok: false, err: String(e)});
            }
        })(%s, %s, %s, %s)"""
        raw_res = self.page.js(_INJECT_JS % (
            json.dumps(b64), json.dumps(mime),
            "true" if also_paste else "false", json.dumps(filename)
        ))
        return json.loads(raw_res) if isinstance(raw_res, str) else (raw_res or {})

    def _paste_image_js(self, b64: str, mime: str, filename: str = "reference_image") -> bool:
        _PASTE_JS = "(function(b64, mime, fname){" + self._PICK_TA_FN + """
            try {
                var taEl = _pickTa();
                if (!taEl || typeof ClipboardEvent !== 'function') return false;
                var byteChars = atob(b64);
                var byteNumbers = new Array(byteChars.length);
                for (var i = 0; i < byteChars.length; i++) byteNumbers[i] = byteChars.charCodeAt(i);
                var blob = new Blob([new Uint8Array(byteNumbers)], {type: mime});
                var ext = (mime.split('/')[1] || 'png').replace('jpeg', 'jpg');
                var file = new File([blob], fname + '.' + ext, {type: mime});
                taEl.focus();
                var pasteDt = new DataTransfer();
                pasteDt.items.add(file);
                taEl.dispatchEvent(new ClipboardEvent('paste', {
                    clipboardData: pasteDt,
                    bubbles: true,
                    cancelable: true
                }));
                return true;
            } catch (e) {
                return false;
            }
        })(%s, %s, %s)
        """
        try:
            return bool(self.page.js(_PASTE_JS % (json.dumps(b64), json.dumps(mime), json.dumps(filename))))
        except Exception:
            return False

    def _attach_via_cdp(self, tmp_paths: list[str]) -> bool:
        try:
            self.page.send("DOM.enable")
            if not self._mark_composer_file_input(allow_multiple=(len(tmp_paths) > 1)):
                return False
            doc = self.page.send("DOM.getDocument", {"depth": -1})
            root_id = doc.get("result", {}).get("root", {}).get("nodeId")
            if not root_id:
                return False
            q = self.page.send(
                "DOM.querySelector",
                {"nodeId": root_id, "selector": 'input[type="file"][data-muse2api-upload="1"]'}
            )
            node_id = q.get("result", {}).get("nodeId")
            if not node_id:
                return False
            self.page.send("DOM.setFileInputFiles", {"nodeId": node_id, "files": tmp_paths})
            # 若 1.5s 内站点尚未开始渲染预览或上传进度条，主动补发一次 input/change 事件唤醒 React onChange
            time.sleep(0.35)
            try:
                has_ui = self.page.js(self._CHECK_ATTACHED_JS)
                if not has_ui:
                    self.page.js("""(function(){
                        var inp = document.querySelector('input[type="file"][data-muse2api-upload="1"]');
                        if (inp && inp.files && inp.files.length > 0) {
                            inp.dispatchEvent(new Event('input', {bubbles: true}));
                            inp.dispatchEvent(new Event('change', {bubbles: true}));
                        }
                    })()""")
            except Exception:
                pass
            return True
        except Exception as exc:
            log.warning("CDP DOM.setFileInputFiles 附加参考图失败（将回退 JS DataTransfer）: %s", exc)
            return False
        finally:
            try:
                self.page.js(
                    "document.querySelectorAll('input[data-muse2api-upload]').forEach(function(x){"
                    "x.removeAttribute('data-muse2api-upload');});"
                )
            except Exception:
                pass

    def _attach_image(self, image_data: str):
        self._attach_images([image_data])

    def _attach_images(self, image_datas: list[str]):
        """将 1..N 张参考图附加到输入框：优先批量 CDP，若站内仅接收单文件则逐张追加并回退 Paste。"""
        clean_list = [str(x).strip() for x in (image_datas or []) if x and str(x).strip()]
        if not clean_list:
            return

        is_proxied = bool(self.current_proxy_url or (getattr(self.cfg, "proxy_url", "") or "").strip())
        step1_timeout = 26.0 if is_proxied else 16.0
        step2_timeout = 20.0 if is_proxied else 12.0
        step3_timeout = 28.0 if is_proxied else 18.0
        per_item_timeout = 14.0 if is_proxied else 9.0

        os.makedirs(self.cfg.data_dir, exist_ok=True)
        prepared: list[tuple[str, str, str]] = []  # (tmp_path, b64, mime)
        try:
            for idx, img_data in enumerate(clean_list):
                b64, mime = self._normalize_image(img_data)
                if not b64:
                    raise MuseGenerationError(f"第 {idx + 1} 张参考图读取失败，已停止生成")
                ext = mime.split("/")[-1].split(";")[0].strip().lower() or "png"
                if ext == "jpeg":
                    ext = "jpg"
                if ext not in ("png", "jpg", "webp", "gif"):
                    ext = "png"
                tmp_path = os.path.join(self.cfg.data_dir, f"ref_{idx + 1}_{uuid.uuid4().hex}.{ext}")
                with open(tmp_path, "wb") as f:
                    f.write(base64.b64decode(b64))
                prepared.append((tmp_path, b64, mime))

            tmp_paths = [p[0] for p in prepared]
            target_cnt = len(tmp_paths)
            self._wait_composer_ready(self.page, timeout=(16.0 if is_proxied else 10.0))
            self._clear_attachments()

            # 1) 尝试一次性 CDP 多文件注入（若多图失败则回落单图 CDP）
            cdp_ok = self._attach_via_cdp(tmp_paths)
            if not cdp_ok and target_cnt > 1:
                cdp_ok = self._attach_via_cdp([tmp_paths[0]])

            if cdp_ok:
                state = self._wait_attached_confirmed(timeout=step1_timeout, min_count=target_cnt)
                cur_cnt = self._composer_attachment_count()
                if state and (target_cnt == 1 or cur_cnt >= target_cnt):
                    time.sleep(0.5)
                    return

                # 若站内 input 只收了第1张，逐张追加剩余图片（不清空前图）
                if target_cnt > 1 and cur_cnt >= 1 and cur_cnt < target_cnt:
                    log.info("批量注入仅确认 %s/%s 张参考图，正在逐张追加剩余参考图...", cur_cnt, target_cnt)
                    for idx in range(cur_cnt, target_cnt):
                        before_c = self._composer_attachment_count()
                        p_path, p_b64, p_mime = prepared[idx]
                        self._attach_via_cdp([p_path])
                        self._wait_attached_confirmed(timeout=per_item_timeout, min_count=before_c + 1)
                        if self._composer_attachment_count() <= before_c:
                            self._paste_image_js(p_b64, p_mime, filename=f"character_ref_{idx + 1}")
                            self._wait_attached_confirmed(timeout=per_item_timeout, min_count=before_c + 1)
                    time.sleep(0.5)
                    return

            # 2) 回退：先单独 JS DataTransfer，若未确认再独立执行 ClipboardEvent Paste（避免并发冲突重复上传）
            log.warning("CDP 原生附加参考图未完全确认，回退 JS DataTransfer/Paste 重试...")
            self._clear_attachments()
            try:
                attached_ok = 0
                for idx, (_, p_b64, p_mime) in enumerate(prepared):
                    self._mark_composer_file_input(allow_multiple=(target_cnt > 1))
                    before_c = self._composer_attachment_count()
                    if idx == 0:
                        res_obj = self._inject_image_js(p_b64, p_mime, also_paste=False, filename=f"character_ref_{idx + 1}")
                        if res_obj.get("ok") and self._wait_attached_confirmed(timeout=step2_timeout, min_count=1):
                            attached_ok = max(1, self._composer_attachment_count())
                        else:
                            if self._paste_image_js(p_b64, p_mime, filename=f"character_ref_{idx + 1}"):
                                if self._wait_attached_confirmed(timeout=step2_timeout, min_count=1):
                                    attached_ok = max(1, self._composer_attachment_count())
                    else:
                        if self._paste_image_js(p_b64, p_mime, filename=f"character_ref_{idx + 1}"):
                            self._wait_attached_confirmed(timeout=per_item_timeout, min_count=before_c + 1)
                        if self._composer_attachment_count() <= before_c:
                            self._inject_image_js(p_b64, p_mime, also_paste=False, filename=f"character_ref_{idx + 1}")
                            self._wait_attached_confirmed(timeout=per_item_timeout, min_count=before_c + 1)
                        attached_ok = self._composer_attachment_count()
                if attached_ok >= 1:
                    time.sleep(0.5)
                    return
            except Exception as exc:
                log.warning("JS DataTransfer 附加异常: %s", exc)

            # 3) 最终兜底：强制刷新 /thread/new 并用 CDP 逐张挂载
            log.warning("参考图二次确认失败，正在强制刷新 /thread/new 重试一次...")
            self.reset_thread(for_chat=False, force=True)
            self._wait_composer_ready(self.page, timeout=(18.0 if is_proxied else 12.0))
            self._clear_attachments()
            if self._attach_via_cdp(tmp_paths) and self._wait_attached_confirmed(timeout=step3_timeout, min_count=1):
                cur_cnt = self._composer_attachment_count()
                if target_cnt > 1 and cur_cnt < target_cnt:
                    for idx in range(cur_cnt, target_cnt):
                        before_c = self._composer_attachment_count()
                        p_path, p_b64, p_mime = prepared[idx]
                        self._attach_via_cdp([p_path])
                        self._wait_attached_confirmed(timeout=per_item_timeout, min_count=before_c + 1)
                        if self._composer_attachment_count() <= before_c:
                            self._paste_image_js(p_b64, p_mime, filename=f"character_ref_{idx + 1}")
                            self._wait_attached_confirmed(timeout=per_item_timeout, min_count=before_c + 1)
                time.sleep(0.5)
                return

            self._debug_dump("attach-fail")
            raise MuseGenerationError("参考图上传未确认，已停止生成")
        finally:
            for p_path, _, _ in prepared:
                try:
                    if os.path.exists(p_path):
                        os.remove(p_path)
                except Exception:
                    pass

    # ---------------- 主流程 ----------------
    def generate(self, cookies: dict, prompt: str, expect: str = "image",
                 timeout: int = 240, expires: dict | None = None, account_id: str | None = None,
                 on_progress=None, reference_image: str | None = None,
                 reference_images: list[str] | None = None,
                 stop_event=None, proxy_url: str | None = None) -> dict:
        effective_proxy = (proxy_url if proxy_url is not None else (getattr(self.cfg, "proxy_url", "") or "")).strip()
        log.info("[MuseEngine] Bắt đầu tác vụ %s (account=%s, proxy=%s, refs=%d, prompt_len=%d)",
                 expect, account_id or "-", self._mask_proxy(effective_proxy) or "direct",
                 len(reference_images or []) + (1 if reference_image else 0), len(prompt or ""))
        self.ensure_page(cookies, expires, account_id=account_id, wait_timeout=timeout, proxy_url=proxy_url)
        self.reset_thread(for_chat=False)
        self._scroll_bottom()
        all_refs: list[str] = []
        for candidate in ([*(reference_images or []), *( [reference_image] if reference_image else [] )]):
            c = str(candidate or "").strip()
            if c and c not in all_refs:
                all_refs.append(c)
        if all_refs:
            log.info("[MuseEngine] Đang đính kèm %d ảnh tham chiếu lên muse.ai...", len(all_refs))
            self._attach_images(all_refs)
            log.info("[MuseEngine] Đã xác nhận đính kèm ảnh tham chiếu lên muse.ai")
        else:
            self._clear_attachments()
        atts_before = self.attachments()
        baseline_sources = {a.get(k) for a in atts_before for k in ("src", "vSrc", "iSrc") if a.get(k)}
        base = atts_before[-1] if atts_before else {}
        baseline_src = base.get("src") or ""
        base_agent_cnt = self._agent_count()
        send_res = self._send(prompt)
        if send_res not in ("clicked", "enter-sent"):
            raise MuseGenerationError("Không thể gửi lệnh lên muse.ai (nút Gửi không phản hồi hoặc chưa kết nối WebSocket)")
        log.info("[MuseEngine] Đã gửi lệnh (%s) — đang chờ muse.ai trả về %s...", send_res, expect)
        att = self._wait_attachment(
            baseline_src, timeout, expect, on_progress=on_progress,
            base_agent_cnt=base_agent_cnt, base_att_cnt=len(atts_before),
            stop_event=stop_event, baseline_sources=baseline_sources
        )
        if not att:
            self._debug_dump("no-attachment")
            raise MuseGenerationError("等待生成超时，未出现新的生成结果")

        os.makedirs(self.cfg.media_dir, exist_ok=True)
        data = mime = url = None
        selected_src = (att.get("vSrc") if expect == "video" else None) or att.get("src") or ""
        try:
            data, mime, url = self.extract_bytes(selected_src, expect=expect)
        except Exception:  # noqa: BLE001
            self._debug_dump("extract-fail")

        if data:
            ext = self._pick_ext(mime, url, expect)
            name = f"{uuid.uuid4().hex}{ext}"
            dst = os.path.join(self.cfg.media_dir, name)
            with open(dst, "wb") as f:
                f.write(data)
            kind = "video" if ext in (".mp4", ".webm", ".mov") else "image"
            if expect == "video" and kind != "video":
                raise MuseGenerationError(f"期望生成视频，但提取成品类型为图片 ({ext})，拒绝以图片冒充视频交付")
            return {"path": dst, "filename": name, "size": len(data), "ext": ext, "mime": mime,
                    "kind": kind,
                    "via": "blob", "attachment": att.get("tid"),
                    "w": att.get("w"), "h": att.get("h")}

        path = self._download_fallback(selected_src)
        if not path:
            raise MuseGenerationError("已生成但未能取回文件")
        ext = os.path.splitext(path)[1].lower() or ".bin"
        name = f"{uuid.uuid4().hex}{ext}"
        dst = os.path.join(self.cfg.media_dir, name)
        shutil.move(path, dst)
        kind = "video" if ext in (".mp4", ".webm", ".mov") else "image"
        if expect == "video" and kind != "video":
            raise MuseGenerationError(f"期望生成视频，但下载成品类型为图片 ({ext})，拒绝以图片冒充视频交付")
        return {"path": dst, "filename": name, "size": os.path.getsize(dst), "ext": ext, "mime": "",
                "kind": kind,
                "via": "download", "attachment": att.get("tid"),
                "w": att.get("w"), "h": att.get("h")}

    @staticmethod
    def _pick_ext(mime: str, url: str, expect: str) -> str:
        m = (mime or "").lower()
        for key, ext in (("mp4", ".mp4"), ("webm", ".webm"), ("png", ".png"),
                         ("jpeg", ".jpg"), ("jpg", ".jpg"), ("webp", ".webp"),
                         ("gif", ".gif")):
            if key in m:
                return ext
        for e in (".mp4", ".webm", ".png", ".jpg", ".webp"):
            if e in (url or "").lower():
                return e
        return ".mp4" if expect == "video" else ".png"

    def _debug_dump(self, tag: str):
        try:
            info = self.page.js(
                "JSON.stringify({atts:[...document.querySelectorAll('" + ATT_SEL + "')]"
                ".map(function(a){var m=a.querySelector('img,video');return {"
                "tid:a.getAttribute('data-testid'),"
                "src:m?(m.currentSrc||m.src||'').slice(0,60):''};}),"
                "buttons:[...document.querySelectorAll('button,[role=button]')]"
                ".filter(b=>b.offsetParent!==null)"
                ".map(b=>b.getAttribute('aria-label')||b.innerText.trim().slice(0,20))"
                ".filter(Boolean).slice(-40),"
                "tail:document.body.innerText.slice(-500)})")
            with open(os.path.join(self.cfg.data_dir, f"debug-{tag}.json"), "w",
                      encoding="utf-8") as f:
                f.write(str(info))
        except Exception:  # noqa: BLE001
            pass

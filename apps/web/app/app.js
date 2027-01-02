/*
 * Rung app — shared client for the 4 screens (home, ladder, checkin, family).
 * Plain browser JS, no build step. Talks to the API in apps/api.
 *
 * Family language rule: everything shown to users is plain everyday words.
 * No seed/gas jargon — amounts are NOID, times are "days" (2880 blocks is
 * one nominal day), and a rung is "anak tangga".
 */
(function () {
  "use strict";

  var BLOCKS_PER_NOMINAL_DAY = 2880; // documented estimate basis in apps/api
  var MICRO_PER_NOID = 1_000_000;

  // ------------------------------------------------------------------
  // Navigation. body[data-page] picks the active tab; the same 4 tabs
  // render as a left sidebar on desktop and a bottom bar on mobile.
  // ------------------------------------------------------------------
  var NAV = [
    { id: "home", href: "home.html", label: "Beranda",
      icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 11.5 12 4l9 7.5"/><path d="M5.5 10.5V20h13v-9.5"/></svg>' },
    { id: "ladder", href: "ladder.html", label: "Tangga",
      icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M8 20V5"/><path d="M16 20V5"/><path d="M8 9h8"/><path d="M8 15h8"/></svg>' },
    { id: "checkin", href: "checkin.html", label: "Check-in",
      icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>' },
    { id: "family", href: "family.html", label: "Keluarga",
      icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.2"/><path d="M3.5 19c.6-3 2.8-4.7 5.5-4.7s4.9 1.7 5.5 4.7"/><circle cx="17" cy="9" r="2.4"/><path d="M15.7 14.6c2.4.1 4.2 1.5 4.8 4.4"/></svg>' },
  ];

  function svg(href) {
    // small external-link arrow used on links that leave the app
    return '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M9 7h8v8"/></svg>';
  }

  function buildNav(active) {
    return NAV.map(function (item) {
      var cls = item.id === active ? ' class="active"' : "";
      // aria-current="page" tells assistive tech which screen is open.
      var cur = item.id === active ? ' aria-current="page"' : "";
      return '<a href="' + item.href + '"' + cls + cur + ">" + item.icon +
        "<span>" + item.label + "</span></a>";
    }).join("");
  }

  function initShell() {
    var page = document.body.getAttribute("data-page") || "";
    var sidebar = document.getElementById("sidebar");
    if (sidebar) {
      sidebar.innerHTML =
        '<a class="side-brand" href="home.html">' +
        '<span class="logo"><svg viewBox="0 0 32 32" width="20" height="20"><g fill="none" stroke="#C9A86A" stroke-width="2.4" stroke-linecap="round"><path d="M9 23V13"/><path d="M16 23V8"/><path d="M23 23V16"/></g></svg></span>' +
        "<strong>Rung</strong></a>" +
        '<nav class="side-nav" aria-label="Navigasi utama">' + buildNav(page) + "</nav>" +
        '<div class="side-foot">' +
        '<button type="button" class="api-row" id="api-row">' +
        '<span class="dot" id="api-dot"></span>' +
        '<span id="api-label">Memeriksa API…</span></button>' +
        '<div class="small" style="opacity:.75">Ketuk untuk ganti alamat API</div>' +
        '<button type="button" class="api-row" id="api-key-row" style="margin-top:6px">' +
        '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 2l-2 2m-7.6 7.6a5.5 5.5 0 1 1-7.8 7.8 5.5 5.5 0 0 1 7.8-7.8zm0 0L19 4m-3.5 3.5L18 10"/></svg>' +
        "<span>" + (apiKey() ? "Kunci API terpasang — ketuk untuk ganti" : "Pasang kunci API") + "</span></button>" +
        "</div>";
      var row = document.getElementById("api-row");
      if (row) row.addEventListener("click", editApiBase);
      var keyBtn = document.getElementById("api-key-row");
      if (keyBtn) keyBtn.addEventListener("click", editApiKey);
    }
    var bottom = document.getElementById("bottomnav");
    if (bottom) {
      // Mobile entry point for the API settings (the sidebar is hidden
      // below 900px, so without this a phone user could never set the API
      // address or key). One small gear button, fixed above the nav.
      var gear = document.createElement("button");
      gear.type = "button";
      gear.className = "settings-fab";
      gear.setAttribute("aria-label", "Pengaturan API");
      gear.title = "Pengaturan API";
      gear.innerHTML =
        '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h0a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h0a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
      gear.addEventListener("click", function () { mobileSettings(); });
      bottom.innerHTML = buildNav(page);
      // The gear sits at the end of the row, after the 4 tabs.
      bottom.appendChild(gear);
    }
  }

  function mobileSettings() {
    // Minimal accessible mobile settings sheet: address + key, same
    // storage keys as the sidebar controls.
    var wrap = document.createElement("div");
    wrap.className = "settings-sheet";
    wrap.innerHTML =
      '<div class="settings-card" role="dialog" aria-modal="true" aria-label="Pengaturan API">' +
      "<h2>Pengaturan API</h2>" +
      '<div class="field"><label for="set-base">Alamat API</label>' +
      '<input class="input" id="set-base" type="url" value="' + esc(apiBase()) + '">' +
      '<p class="hint">Mis. http://127.0.0.1:8787</p></div>' +
      '<div class="field"><label for="set-key">Kunci API (opsional)</label>' +
      '<input class="input" id="set-key" type="password" value="' + esc(apiKey()) + '">' +
      '<p class="hint">Dikirim sebagai header x-rung-api-key</p></div>' +
      '<div class="row row-between"><button type="button" class="btn btn-secondary" id="set-cancel">Batal</button>' +
      '<button type="button" class="btn btn-primary" id="set-save">Simpan</button></div>' +
      "</div>";
    document.body.appendChild(wrap);
    var prevFocus = document.activeElement;
    wrap.querySelector("#set-cancel").addEventListener("click", close);
    wrap.addEventListener("click", function (e) { if (e.target === wrap) close(); });
    document.addEventListener("keydown", onKey);
    wrap.querySelector("#set-base").focus();
    // Keep Tab inside the dialog while it is open.
    wrap.addEventListener("keydown", function (e) {
      if (e.key !== "Tab") return;
      var focusables = wrap.querySelectorAll("button, input");
      var first = focusables[0];
      var last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    });
    function onKey(e) { if (e.key === "Escape") close(); }
    function close() {
      document.removeEventListener("keydown", onKey);
      wrap.remove();
      if (prevFocus && prevFocus.focus) prevFocus.focus();
    }
    wrap.querySelector("#set-save").addEventListener("click", function () {
      var nextBase = wrap.querySelector("#set-base").value.trim();
      var nextKey = wrap.querySelector("#set-key").value.trim();
      var dirty = false;
      try {
        if (nextBase === "") {
          localStorage.removeItem(LS_BASE);
          dirty = true;
        } else if (/^https?:\/\//i.test(nextBase)) {
          localStorage.setItem(LS_BASE, nextBase);
          dirty = true;
        } else {
          window.alert("Alamat harus diawali http:// atau https://");
          return;
        }
        if ("" === nextKey) {
          localStorage.removeItem(LS_KEY);
        } else {
          localStorage.setItem(LS_KEY, nextKey);
        }
      } catch (e) { /* private mode */ }
      close();
      window.location.reload();
    });
  }

  // ------------------------------------------------------------------
  // Settings: API address + optional API key, kept in localStorage.
  // ------------------------------------------------------------------
  var LS_BASE = "rung.apiBase";
  var LS_KEY = "rung.apiKey";

  function apiBase() {
    var stored = null;
    try { stored = localStorage.getItem(LS_BASE); } catch (e) { /* private mode */ }
    if (stored && /^https?:\/\//i.test(stored)) return stored;
    if (window.RUNG_API_BASE) return window.RUNG_API_BASE;
    return "http://127.0.0.1:8787";
  }

  function editApiBase() {
    var next = window.prompt(
      "Alamat API Rung (mis. http://127.0.0.1:8787).\nKosongkan untuk kembali ke bawaan.",
      apiBase()
    );
    if (next === null) return;
    try {
      if (next.trim() === "") localStorage.removeItem(LS_BASE);
      else if (/^https?:\/\//i.test(next.trim())) localStorage.setItem(LS_BASE, next.trim());
      else { window.alert("Alamat harus diawali http:// atau https://"); return; }
    } catch (e) { /* ignore */ }
    window.location.reload();
  }

  function apiKey() {
    try { return localStorage.getItem(LS_KEY) || window.RUNG_API_KEY || ""; } catch (e) { return window.RUNG_API_KEY || ""; }
  }

  function editApiKey() {
    var next = window.prompt(
      "Kunci API Rung (dikirim sebagai header x-rung-api-key).\nKosongkan untuk menghapus kunci yang tersimpan.",
      apiKey()
    );
    if (next === null) return;
    try {
      if (next.trim() === "") localStorage.removeItem(LS_KEY);
      else localStorage.setItem(LS_KEY, next.trim());
    } catch (e) { /* ignore */ }
    window.location.reload();
  }

  // ------------------------------------------------------------------
  // API client. Errors become Error objects with .code / .requestId /
  // .status so screens can show one friendly line via errText().
  // ------------------------------------------------------------------
  // Loopback addresses are exempt: plaintext HTTP to the machine itself
  // never leaves the device, so a dev API on 127.0.0.1 stays usable.
  function isLoopbackBase(base) {
    try {
      var host = new URL(base).hostname;
      return host === "127.0.0.1" || host === "localhost" || host === "[::1]" ||
        host === "::1" || host === "0.0.0.0";
    } catch (e) { return false; }
  }

  function request(path, opts) {
    opts = opts || {};
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, opts.timeoutMs || 12000);
    var headers = { "Accept": "application/json" };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    var key = apiKey();
    var base = apiBase();
    // A credential must not travel over plaintext HTTP to a remote host:
    // anyone on the path could read it. HTTPS base, or loopback HTTP, only.
    if (key && !/^https:\/\//i.test(base) && !isLoopbackBase(base)) {
      var refused = new Error(
        "Kunci API tidak dikirim: alamat API memakai http:// ke mesin lain. " +
        "Pakai https://, atau alamat 127.0.0.1 untuk percobaan lokal."
      );
      refused.code = "INSECURE_TRANSPORT";
      return Promise.reject(refused);
    }
    if (key) headers["x-rung-api-key"] = key;
    // A trailing slash on the stored base would double into "//path" and
    // the API would 404 it; strip it, keeping any configured path prefix.
    var url = base.replace(/\/+$/, "") + path;
    return fetch(url, {
      method: opts.method || "GET",
      headers: headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      // A cross-origin redirect could carry the API key to a plaintext or
      // hostile host; with a credential attached, redirects are refused.
      redirect: key ? "error" : "follow",
      signal: controller.signal,
    }).then(function (res) {
      // The timeout must stay armed until the BODY is consumed: fetch()
      // resolves on headers, and a stalled body would otherwise hang the
      // caller past opts.timeoutMs. Abort mid-body rejects res.json() with
      // AbortError, which the catch below converts to the TIMEOUT error.
      // Distinguish "empty body" (tolerated as {}) from "garbage body" (a
      // real failure): a silently-empty success would look like valid but
      // unusable data to every screen.
      return res.text().then(function (text) {
        var data;
        if (text === "") {
          data = {};
        } else {
          try {
            data = JSON.parse(text);
          } catch (e) {
            clearTimeout(timer);
            var bad = new Error("Jawaban API bukan JSON yang sah.");
            bad.code = "BAD_RESPONSE";
            throw bad;
          }
        }
        clearTimeout(timer);
        if (!res.ok) {
          var err = new Error((data && data.error && data.error.message) || ("HTTP " + res.status));
          err.status = res.status;
          err.code = (data && data.error && data.error.code) || "HTTP_" + res.status;
          err.requestId = data && data.error && data.error.requestId;
          throw err;
        }
        return data;
      });
    }).catch(function (e) {
      clearTimeout(timer);
      if (e.name === "AbortError") {
        var t = new Error("Waktu tunggu habis — API tidak menjawab.");
        t.code = "TIMEOUT";
        throw t;
      }
      if (e instanceof TypeError) {
        // The browser reports CORS blocks exactly like an unreachable
        // server (a TypeError with no status), so the hint covers both.
        var n = new Error(
          "Tidak bisa menghubungi API di " + apiBase() +
          " — pastikan API Rung berjalan, dan izinkan asal halaman ini lewat " +
          "RUNG_CORS_ORIGINS pada API."
        );
        n.code = "NETWORK";
        throw n;
      }
      throw e;
    });
  }

  function get(path) { return request(path, { method: "GET" }); }
  function post(path, body) { return request(path, { method: "POST", body: body }); }

  function errText(e) {
    if (!e) return "Terjadi kesalahan.";
    if (e.code === "NETWORK") return e.message + " — pastikan API Rung berjalan, lalu coba lagi.";
    if (e.code === "BAD_RESPONSE") return e.message + " Coba lagi, atau ganti alamat API.";
    if (e.code === "INSECURE_TRANSPORT") return e.message;
    if (e.code === "TIMEOUT") return e.message;
    if (e.code === "VALIDATION") return "Data belum lengkap: " + e.message;
    if (e.code === "NOT_FOUND") return "Tidak ditemukan: " + e.message;
    if (e.code === "CONFLICT") return e.message;
    if (e.code === "RATE_LIMITED") return "Terlalu banyak permintaan. Tunggu sebentar, lalu coba lagi.";
    if (e.code === "UNAUTHORIZED") return "API meminta kunci akses. Buka pengaturan kunci API di bawah, lalu coba lagi.";
    return e.message || "Terjadi kesalahan.";
  }

  // ------------------------------------------------------------------
  // Formatters. Amounts arrive in microNOID; people read NOID.
  // ------------------------------------------------------------------
  function fmtNum(n) {
    return new Intl.NumberFormat("id-ID", { maximumFractionDigits: 6 }).format(n);
  }

  function noid(micro) {
    var v = Number(micro) / MICRO_PER_NOID;
    return fmtNum(v);
  }

  // "40.000 microNOID" when small, "0,04 NOID" otherwise — both, so no
  // precision is ever hidden from the family.
  function amount(micro) {
    var m = Number(micro);
    if (m < MICRO_PER_NOID) return fmtNum(m) + " microNOID";
    return noid(m) + " NOID";
  }

  function amountLong(micro) {
    var m = Number(micro);
    if (m < MICRO_PER_NOID) return noid(m) + " NOID (" + fmtNum(m) + " microNOID)";
    return noid(m) + " NOID";
  }

  function blocksLabel(blocks) {
    var b = Number(blocks);
    if (!isFinite(b) || b < 0) return "—";
    var days = b / BLOCKS_PER_NOMINAL_DAY;
    if (days >= 1) return "± " + fmtNum(Math.round(days * 10) / 10) + " hari";
    var hours = b / (BLOCKS_PER_NOMINAL_DAY / 24);
    return "± " + fmtNum(Math.round(hours * 10) / 10) + " jam";
  }

  function dateMs(ms) {
    var d = new Date(Number(ms));
    if (isNaN(d.getTime())) return "—";
    return d.toLocaleString("id-ID", {
      day: "numeric", month: "short", year: "numeric",
      hour: "2-digit", minute: "2-digit",
    });
  }

  // ------------------------------------------------------------------
  // Status vocabulary — one plain label per API status everywhere.
  // ------------------------------------------------------------------
  var STATUS = {
    "funded": { label: "Tersetoran", pill: "pill-info" },
    "closed-by-owner": { label: "Diambil pemilik", pill: "pill-ok" },
    "closed-by-heir": { label: "Diambil keluarga", pill: "pill-muted" },
  };

  function pill(status) {
    var s = STATUS[status] || { label: status, pill: "pill-muted" };
    return '<span class="pill ' + s.pill + '">' + s.label + "</span>";
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // ------------------------------------------------------------------
  // Toasts.
  // ------------------------------------------------------------------
  var toastWrap = null;

  function toast(msg, kind) {
    if (!toastWrap) {
      toastWrap = document.createElement("div");
      toastWrap.className = "toast-wrap";
      document.body.appendChild(toastWrap);
    }
    var el = document.createElement("div");
    el.className = "toast" + (kind === "error" ? " error" : "");
    el.setAttribute("role", "status");
    el.textContent = msg;
    toastWrap.appendChild(el);
    setTimeout(function () { el.remove(); }, 5000);
  }

  // ------------------------------------------------------------------
  // Simulator data — clearly labeled example data used ONLY when the API
  // cannot be reached. Never mixed silently with real data.
  // ------------------------------------------------------------------
  var SIM_NOTE = "Data simulator — contoh tampilan, bukan data sungguhan.";

  function simBanner() {
    return '<div class="banner banner-warn" role="note"><p><span class="pill pill-sim">Simulator</span> ' +
      SIM_NOTE + "</p></div>";
  }

  var SIM = {
    height: 5000,
    ladders: [
      {
        id: "lddr-simulator-1",
        owner: "sim-pemilik",
        heir: "sim-keluarga",
        rungCount: 4,
        createdAtMs: Date.now() - 6 * 86400000,
        params: {
          owner: "sim-pemilik", heir: "sim-keluarga", startHeight: 1000,
          silenceBlocks: 2880, periodBlocks: 720, rungCount: 4,
          totalAmountMicroNoid: 40000, maxFeeMicroNoid: 5800,
        },
        rungs: [
          { index: 0, status: "closed-by-owner", expiryHeight: 3880, amountMicroNoid: 10000, closedAtHeight: 3500 },
          { index: 1, status: "closed-by-owner", expiryHeight: 4600, amountMicroNoid: 10000, closedAtHeight: 4400 },
          { index: 2, status: "funded", expiryHeight: 5320, amountMicroNoid: 10000 },
          { index: 3, status: "funded", expiryHeight: 6040, amountMicroNoid: 10000 },
        ],
      },
      {
        id: "lddr-simulator-2",
        owner: "sim-pemilik-2",
        heir: "sim-keluarga-2",
        rungCount: 3,
        createdAtMs: Date.now() - 20 * 86400000,
        params: {
          owner: "sim-pemilik-2", heir: "sim-keluarga-2", startHeight: 500,
          silenceBlocks: 2880, periodBlocks: 1440, rungCount: 3,
          totalAmountMicroNoid: 30000, maxFeeMicroNoid: 5800,
        },
        rungs: [
          { index: 0, status: "funded", expiryHeight: 3380, amountMicroNoid: 10000 },
          { index: 1, status: "funded", expiryHeight: 4820, amountMicroNoid: 10000 },
          { index: 2, status: "closed-by-heir", expiryHeight: 6260, amountMicroNoid: 10000, closedAtHeight: 6300 },
        ],
      },
    ],
  };

  // ------------------------------------------------------------------
  // Connection chip: check /health once and update sidebar + optional
  // header chip. Screens call ready() first; chip follows automatically.
  // ------------------------------------------------------------------
  function setChip(state, label) {
    var dot = document.getElementById("api-dot");
    var text = document.getElementById("api-label");
    if (dot) dot.className = "dot " + state;
    if (text) text.textContent = label;
  }

  // Last /health failure kind, exposed so screens can decide between the
  // simulator fallback (unreachable) and a real error screen (reachable
  // but refusing, e.g. a wrong API key). null when the API is healthy.
  var healthError = null;

  function checkHealth() {
    return get("/health").then(function (h) {
      healthError = null;
      setChip("ok", "API tersambung" + (h && h.version ? " · v" + h.version : ""));
      return true;
    }).catch(function (e) {
      // Connection problems mean the API is unreachable; an HTTP-level
      // failure (bad key, server error) means it IS reachable but refused.
      // The two need different labels and different next steps.
      healthError = (e && e.code) || "UNKNOWN";
      var reachable = e && e.status !== undefined && e.code !== "NETWORK" && e.code !== "TIMEOUT";
      setChip("bad", reachable ? "API menjawab dengan galat" : "API tidak terjangkau");
      return false;
    });
  }

  // ------------------------------------------------------------------
  // Boot + exports.
  // ------------------------------------------------------------------
  function ready() {
    initShell();
    return checkHealth().catch(function () {
      // checkHealth never rejects by design; guard anyway so an unexpected
      // throw cannot surface as an unhandled rejection in a screen.
      return false;
    });
  }

  window.Rung = {
    ready: ready,
    healthError: function () { return healthError; },
    get: get,
    post: post,
    request: request,
    errText: errText,
    apiBase: apiBase,
    noid: noid,
    amount: amount,
    amountLong: amountLong,
    blocksLabel: blocksLabel,
    dateMs: dateMs,
    pill: pill,
    esc: esc,
    toast: toast,
    SIM: SIM,
    SIM_NOTE: SIM_NOTE,
    simBanner: simBanner,
    BLOCKS_PER_NOMINAL_DAY: BLOCKS_PER_NOMINAL_DAY,
    svg: svg,
  };
})();

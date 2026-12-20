window.siteConsentConfig={policy:"/privacy",accent:"#4f5d2f"};
/* Cookie choice, shared by every Caspian website. 21 December 2026.
   Nothing that sets a cookie for statistics may start before the visitor says
   yes. Use: siteConsent(function () { ...start the tool... });
   Optional, before this file: window.siteConsentConfig = { policy, accent, text }.
   Any element with data-cookie-choices opens the question again. */
(function (w, d) {
  "use strict";
  if (w.siteConsent) return;
  var KEY = "cookie-choice", YEAR = 31536000000, waiting = [], box = null, ran = false;
  var cfg = w.siteConsentConfig || {};
  function read() {
    try {
      var v = JSON.parse(localStorage.getItem(KEY));
      return v && Date.now() - v.t < YEAR ? v.c : null;
    } catch (e) { return null; }
  }
  function write(c) { try { localStorage.setItem(KEY, JSON.stringify({ c: c, t: Date.now() })); } catch (e) { /* private mode: ask again next time */ } }
  function forget() {
    /* Clarity, Google Analytics, Meta and PostHog leave these behind. */
    var host = location.hostname.split("."), mine = /^(_clck|_clsk|_ga|_gid|_gat|_gcl|_fbp|_fbc|ph_)/;
    d.cookie.split(";").forEach(function (c) {
      var n = c.split("=")[0].trim();
      if (!mine.test(n)) return;
      for (var i = 0; i < host.length - 1; i++) d.cookie = n + "=;path=/;max-age=0;domain=." + host.slice(i).join(".");
      d.cookie = n + "=;path=/;max-age=0";
    });
    try { Object.keys(localStorage).forEach(function (k) { if (/^ph_/.test(k)) localStorage.removeItem(k); }); } catch (e) { /* ignore */ }
  }
  function run() { ran = true; while (waiting.length) { try { waiting.shift()(); } catch (e) { /* never break the page */ } } }
  function close() { if (box) { box.remove(); box = null; } }
  function choose(c) {
    write(c); close();
    if (c === "yes") run();
    else { forget(); if (ran) location.reload(); }
  }
  function ask(focus) {
    if (box) return;
    if (!d.body) { d.addEventListener("DOMContentLoaded", function () { ask(focus); }); return; }
    var accent = cfg.accent || "#0b5a9e";
    box = d.createElement("section");
    box.setAttribute("aria-label", "Cookie choice");
    box.setAttribute("data-no-capture", "");
    box.className = "site-consent noprint";
    box.style.cssText = "position:fixed;left:12px;right:12px;bottom:12px;z-index:2147483000;max-width:560px;margin:0 auto;background:#fff;color:#1b2b3a;border:1px solid #c5d1dc;border-radius:12px;box-shadow:0 10px 34px rgba(8,25,43,.22);padding:14px 16px;font-size:15px;line-height:1.5;text-align:left;box-sizing:border-box";
    var p = d.createElement("p");
    p.style.cssText = "margin:0 0 12px;color:#1b2b3a;font-size:15px;line-height:1.5";
    p.appendChild(d.createTextNode((cfg.text || "May we use cookies to see which parts of this website are hard to use? The website works the same if you say no.") + " "));
    var a = d.createElement("a");
    a.href = cfg.policy || "/privacy-policy"; a.textContent = "Privacy policy";
    a.style.cssText = "color:" + accent + ";text-decoration:underline";
    p.appendChild(a); box.appendChild(p);
    var row = d.createElement("div");
    row.style.cssText = "display:flex;gap:10px";
    [["no", "No, thank you"], ["yes", "Yes, allow"]].forEach(function (o) {
      var b = d.createElement("button");
      b.type = "button"; b.textContent = o[1];
      b.style.cssText = "flex:1 1 0;min-height:44px;padding:8px 10px;margin:0;border:1.5px solid " + accent + ";border-radius:8px;background:#fff;color:" + accent + ";font:inherit;font-weight:600;cursor:pointer;width:auto;text-transform:none;letter-spacing:0";
      b.addEventListener("click", function () { choose(o[0]); });
      row.appendChild(b);
    });
    box.appendChild(row); d.body.appendChild(box);
    if (focus) row.firstChild.focus();
  }
  w.siteConsent = function (fn) {
    if (ran) { fn(); return; }
    var c = read();
    /* A browser that sends "do not track me" for everyone has already answered. */
    if (!c && navigator.globalPrivacyControl) c = "no";
    waiting.push(fn); /* kept after a "no" too, in case the answer is changed on this page */
    if (c === "yes") run(); else if (c !== "no") ask(false);
  };
  d.addEventListener("click", function (e) {
    var t = e.target.closest && e.target.closest("[data-cookie-choices]");
    if (t) { e.preventDefault(); ask(true); }
  });
})(window, document);

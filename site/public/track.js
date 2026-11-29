"use strict";
// Page-view beacon. Sends what only the browser knows about this visit to the
// platform (POST /_ia/t), once per page load; the server adds the IP address, Host
// and User-Agent and logs the visit (src/traffic.ts). Nothing here is needed for the
// page to work, and a failure is silent.
(() => {
  try {
    let session = "";
    try {
      const v = JSON.parse(localStorage.getItem("ia.session.v1"));
      if (typeof v === "string") session = v; // the same id the Activity panel uses
    } catch {
      /* no storage */
    }
    let timezone = "";
    try {
      timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    } catch {
      /* old browser */
    }
    const n = navigator, s = screen;
    const body = JSON.stringify({
      path: location.pathname,
      referrer: document.referrer,
      session,
      language: n.language,
      languages: n.languages,
      timezone,
      screen_w: s.width,
      screen_h: s.height,
      viewport_w: innerWidth,
      viewport_h: innerHeight,
      dpr: devicePixelRatio,
      color_depth: s.colorDepth,
      platform: n.userAgentData?.platform || n.platform,
      cores: n.hardwareConcurrency,
      memory_gb: n.deviceMemory,
      touch: n.maxTouchPoints,
      cookies: n.cookieEnabled,
      dnt: n.doNotTrack ?? undefined,
      gpc: n.globalPrivacyControl,
    });
    if (!n.sendBeacon?.("/_ia/t", body)) {
      fetch("/_ia/t", { method: "POST", body, keepalive: true, credentials: "same-origin" }).catch(() => {});
    }
  } catch {
    /* never in the page's way */
  }
})();

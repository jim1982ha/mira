/* The page's glass layer: the sheet that pulls up over the plan (phones, small tablets), and how much
 * of the plan the glass covers, so the 2D and 3D views keep the home in the middle of what is left.
 *
 * The sheet rests at three heights: "peek" (the home's state and the tabs), "half" and "full". The
 * grabber or its header drags it; a tap or Enter on the grabber steps through them. "full" is the whole
 * screen, as a page: its button (in both headers), the grabber, a drag down or Back put it back as it was. Its close button
 * leaves the tabs alone on screen ("shut"), and any tab opens it again. On a tablet and on
 * a phone held sideways it is a card on the left, and the home sits beside it when the screen is wide. From 1000 px up there is no sheet: the same parts
 * are laid out by app.css. */
window.MIRA = window.MIRA || {};
MIRA.sheet = (() => {
  const $ = (id) => document.getElementById(id), root = document.documentElement, body = document.body;
  const el = $("sheet"), grab = $("grab"), top = document.querySelector("body > .top"), tabs = document.querySelector(".ptabs");
  const small = matchMedia("(max-width: 999px)");
  const STEPS = ["peek", "half", "full"];
  let at = "peek", before = "half", drag = null, back = null;
  const has = (c) => body.classList.contains(c);
  const on = () => small.matches && !has("wall") && !has("plain");

  /* The heights, from what is on screen now: "peek" is as tall as the header and the tabs need. */
  function heights() {
    const head = has("p-open") ? document.querySelector(".pt") : document.querySelector(".say");
    const peek = Math.ceil(grab.offsetHeight + head.offsetHeight + tabs.offsetHeight + 4);
    const full = innerHeight;
    return { shut: tabs.offsetHeight, peek, half: Math.min(full, Math.max(peek + 120, Math.round(innerHeight * 0.5))), full };
  }
  const icon = (d) => `<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
  const LARGER = icon("M14 4.5h5.5V10M19.5 4.5l-6.5 6.5M10 19.5H4.5V14M4.5 19.5 11 13"), SMALLER = icon("M19 10.5h-5.5V5M13.5 10.5 20 4M5 13.5h5.5V19M10.5 13.5 4 20");
  const smaller = () => to(before);
  const low = () => at === "peek" || at === "shut";
  function place(h) { el.style.setProperty("--sh", Math.round(h) + "px"); }
  function to(step) {
    const turned = (at === "shut") !== (step === "shut");
    if (step === "full" && at !== "full") before = at === "peek" ? "peek" : "half";
    at = step; body.dataset.sheet = at;
    for (const b of document.querySelectorAll(".sheet-full")) {
      const whole = at === "full", say = whole ? "Make it smaller" : "Fill the screen";
      b.innerHTML = whole ? SMALLER : LARGER; b.title = say; b.setAttribute("aria-label", say);
    }
    if (turned) dispatchEvent(new Event("mira:sheet"));            // app.js marks the current tab, or none
    if (on()) place(heights()[at]);
    const open = !low();
    grab.setAttribute("aria-expanded", String(open));
    grab.setAttribute("aria-label", at === "full" ? "Show less" : "Show more");
    watchBack(); cover();
  }
  /* Android's Back (and Esc) lowers the sheet, or leaves a tab, before it leaves MIRA. */
  function watchBack() {
    const want = on() && (!low() || has("p-open"));
    if (want && !back && window.CloseWatcher) {
      try {
        back = new CloseWatcher();
        back.onclose = () => { back = null; if (at === "full") smaller(); else if (has("p-open")) dispatchEvent(new Event("mira:panel-back")); else to("peek"); watchBack(); };
      } catch (e) { back = null; }
    } else if (!want && back) { const b = back; back = null; b.onclose = null; b.destroy(); }
  }

  const grip = (e) => e.target.closest("#grab, .say, .pt") && !e.target.closest("button:not(#grab), select, input, a");
  el.addEventListener("pointerdown", (e) => {
    if (!on() || e.button || !grip(e)) return;
    drag = { id: e.pointerId, y: e.clientY, h: el.offsetHeight, last: e.clientY, t: e.timeStamp, v: 0, moved: false };
  });
  addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dy = drag.y - e.clientY;
    if (!drag.moved && Math.abs(dy) < 6) return;
    if (!drag.moved) { drag.moved = true; el.classList.add("drag"); try { el.setPointerCapture(drag.id); } catch (err) { /* followed anyway */ } }
    const dt = Math.max(1, e.timeStamp - drag.t); drag.v = 0.6 * drag.v + 0.4 * ((drag.last - e.clientY) / dt); drag.last = e.clientY; drag.t = e.timeStamp;
    const H = heights(); place(Math.min(H.full, Math.max(H.peek - 24, drag.h + dy)));
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag; drag = null; el.classList.remove("drag");
    if (!d.moved) return;
    grab.dataset.quiet = String(Date.now());                      // the click that ends a drag is not a tap
    const H = heights(), aim = el.offsetHeight + d.v * 180;         // where a flick would carry it
    to(STEPS.reduce((a, b) => (Math.abs(H[b] - aim) < Math.abs(H[a] - aim) ? b : a)));
  };
  addEventListener("pointerup", end); addEventListener("pointercancel", end);
  grab.addEventListener("click", () => { if (Date.now() - (+grab.dataset.quiet || 0) > 350) to(at === "peek" ? "half" : at === "half" ? "full" : before); });
  for (const b of document.querySelectorAll(".sheet-full")) b.addEventListener("click", () => (at === "full" ? smaller() : to("full")));

  /* What the glass covers at each edge of the plan, in px. A sheet raised past half hides the plan anyway. */
  let was = "", soon = 0;
  const beside = () => innerWidth - document.querySelector(".tools").getBoundingClientRect().left;
  function measure() {
    const c = { top: 0, right: 0, bottom: 0, left: 0 }, box = document.querySelector(".planbox").getBoundingClientRect();
    if (!box.height || box.top > 1) return c;                      // the plan has a place of its own (the wall view in 2D)
    c.top = Math.max(0, top.getBoundingClientRect().bottom);
    if (has("wall")) return c;
    if (on()) {
      const r = el.getBoundingClientRect(), h = heights();
      if (getComputedStyle(el).getPropertyValue("--card-mode").trim() === "1" && innerWidth > innerHeight && at !== "shut") { c.left = r.right; c.right = beside(); }
      else {
        c.bottom = innerHeight - (r.bottom - Math.min(h.half, h[at]));
        if (innerHeight - c.top - c.bottom < 420) c.right = beside();   // little height left: the plan would lie under the buttons
      }
    } else if (!small.matches && !has("plain")) {
      // the headline and the panel stand in a column on the left; a small window gives it up only while the panel is open
      const say = document.querySelector(".say").getBoundingClientRect();
      if (innerWidth >= 1240 || has("p-open")) c.left = say.right; else c.top = say.bottom;
      c.bottom = innerHeight - document.querySelector(".timeline").getBoundingClientRect().top;
    }
    for (const k in c) c[k] = Math.round(c[k]);
    if (innerHeight - c.top - c.bottom < 120) c.bottom = Math.max(0, innerHeight - c.top - 120);
    return c;
  }
  function cover() {
    clearTimeout(soon);
    if (on() && at === "full" && was) return;                     // the plan is hidden: it waits as it was
    soon = setTimeout(() => {
      const c = measure(), key = JSON.stringify(c);
      if (key === was) return;
      was = key; MIRA.cover = c;
      const peek = on() ? innerHeight - (el.getBoundingClientRect().bottom - heights()[at === "shut" ? "shut" : "peek"]) : c.bottom;
      root.style.setProperty("--ct", c.top + "px"); root.style.setProperty("--cl", c.left + "px");
      root.style.setProperty("--cb", (on() && c.left ? 0 : Math.round(peek)) + "px");
      dispatchEvent(new Event("mira:cover"));
    }, 40);
  }
  const again = () => { if (on() && !drag) place(heights()[at]); watchBack(); cover(); };
  const seen = new ResizeObserver(again);
  for (const q of ["body > .top", ".say", ".timeline", ".pt", ".ptabs"]) seen.observe(document.querySelector(q));
  addEventListener("resize", again); small.addEventListener("change", again);
  new MutationObserver(again).observe(body, { attributes: true, attributeFilter: ["class"] });
  MIRA.cover = { top: 0, right: 0, bottom: 0, left: 0 };
  to("peek");
  return { on, to, smaller, get at() { return at; }, raise() { if (on() && low()) to("half"); } };
})();

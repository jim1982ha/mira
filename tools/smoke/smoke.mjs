// Read-only browser check of the running dashboard: visits every view, takes a
// screenshot of each and fails if the page reports an error.
//
//   cd tools/smoke && npm install      (once)
//   node smoke.mjs [screenshot dir]     MIRA_URL overrides the address
//
// It only looks: it opens Settings and leaves with the same button, and never presses Save,
// Calibrate or anything else that acts on the home.
//
// Firefox on this machine is the snap: it can't read /tmp, so its profile lives under
// ~/snap/firefox/common, and local pages must be served over HTTP, not file://.
import puppeteer from "puppeteer-core";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";

const url = process.env.MIRA_URL || "http://localhost:8099/";
const out = process.argv[2] || "shots";
mkdirSync(out, { recursive: true });
const browser = await puppeteer.launch({
  browser: "firefox", executablePath: process.env.FIREFOX || "/usr/bin/firefox", headless: true,
  userDataDir: `${homedir()}/snap/firefox/common/mira-smoke-profile`, args: ["--width=1440", "--height=900"],
});
const errs = [];
const page = await browser.newPage();
page.on("console", (m) => { if (m.type() === "error") errs.push("console: " + m.text()); });
page.on("pageerror", (e) => errs.push("page: " + e.message));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const js = (f, ...a) => page.evaluate(f, ...a);
// a control the picture (or anything else) lies over can't be clicked, though a scripted click still works: look at what is on top
const covered = () => js(() => [...document.querySelectorAll("body > .top button, #sheet :is(button, select, input, canvas), #visit button")].filter((e) => {
  const r = e.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
  if (!r.width || !e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || x < 0 || y < 0 || x > innerWidth || y > innerHeight) return false;
  const box = e.closest(".rooms, .pbody, .pair"), c = box && box.getBoundingClientRect();
  if (c && (y > c.bottom || y < c.top || x > c.right)) return false;                 // scrolled out of its list
  const t = document.elementFromPoint(x, y);
  return !t || !(e === t || e.contains(t) || t.contains(e) && t.tagName === "LABEL" || t.closest("button") && t.closest("button").contains(e));
}).map((e) => e.id || e.textContent.trim().slice(0, 30)));
const shot = async (name) => {
  await page.screenshot({ path: `${out}/${name}.png` }); console.log("·", name);
  if (await js(() => !document.querySelector("dialog[open]"))) for (const c of await covered()) errs.push(`${name}: something lies over "${c}"`);
};

try {
  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(url, { waitUntil: "load" }); await wait(5000);
  await shot("1-live");
  if (await js(() => document.querySelector(".rooms").checkVisibility())) errs.push("the rooms bar should start hidden");
  await js(() => document.getElementById("roomsBtn").click()); await wait(700); await shot("1-live-rooms");
  await js(() => document.querySelector(".rm")?.click()); await wait(2000);
  await shot("2-room");
  await js(() => document.querySelector('.ptabs [data-p="devices"]').click()); await wait(800);
  await js(() => document.querySelector("#devList summary")?.click()); await wait(600);
  await shot("3-devices");
  const b = await page.$eval("#lanes", (g) => { const r = g.getBoundingClientRect(); return [r.right, r.top, r.width]; });
  await page.mouse.click(b[0] - b[2] / 12, b[1] + 8); await wait(2500);          // a minute about 30 min ago
  await js(() => document.querySelector(".rm")?.click()); await wait(1500);
  await shot("4-replay");
  const why = await js(() => [...document.querySelectorAll("#sayTitle, #roomDetail .why li, .rm .st")].map((e) => e.textContent).join(" "));
  if (why.trim() === "…") errs.push("replay: the room explanation never arrived");
  await js(() => document.getElementById("liveBtn").click());
  for (const p of ["events", "week"]) { await js((k) => document.querySelector(`.ptabs [data-p="${k}"]`).click(), p); await wait(900); await shot(`4-${p}`); }
  await js(() => document.getElementById("panelClose").click());
  await js(() => document.querySelector('[data-view="3d"]').click()); await wait(6000);
  await shot("5-3d");
  await page.mouse.move(700, 350); for (let i = 0; i < 9; i++) { await page.mouse.wheel({ deltaY: -120 }); await wait(80); }
  await wait(1200); await shot("5-3d-close");                                        // the home now reaches every edge of the window
  const at = await page.$eval(".rm", (e) => { const r = e.getBoundingClientRect(); return [r.left + 20, r.top + 20]; });
  await page.mouse.click(...at); await wait(900);
  if (await js(() => document.getElementById("panel").hidden)) errs.push("3D: a click on a room in the rooms bar opened nothing");
  else await js(() => document.getElementById("panelClose").click());
  await js(() => document.querySelector('[data-view="2d"]').click());
  await js(() => dispatchEvent(new Event("mira:find-devices"))); await wait(6000);
  await shot("6-find-devices");
  for (const tab of ["devices", "plan", "detection", "connections"]) {
    await js((t) => document.querySelector(`[data-st="${t}"]`).click(), tab); await wait(1000);
    await shot(`7-settings-${tab}`);
    if (tab === "plan" && await js(() => { const side = document.querySelector(".pe-side").getBoundingClientRect(); return [...document.querySelectorAll("#peDevHome .pe-foot .btn")].some((b) => b.getBoundingClientRect().bottom > side.bottom - 8); })) errs.push("plan editor: the buttons under the device list are cut off");
  }
  // the one top bar: the logo and the last button stand where they stand on the live page, and only what serves Settings is left
  const bar = () => js(() => [document.getElementById("infoBtn").getBoundingClientRect().left, document.querySelector(".sys").getBoundingClientRect().right, document.getElementById("setBtn").getBoundingClientRect().top].map(Math.round).join());
  const inSet = await bar(); if (await js(() => [...document.querySelectorAll(".ptabs, #viewSeg, #dispBtn, #calibBtn")].some((e) => e.checkVisibility()))) errs.push("the plan's own menus show in Settings");
  await js(() => document.getElementById("setBtn").click()); await wait(500);
  if (await js(() => document.getElementById("setDlg").open)) errs.push("the button of the top bar did not lead out of Settings");
  if (await bar() !== inSet) errs.push(`the top bar moves between Settings (${inSet}) and the plan (${await bar()})`);
  await js(() => document.getElementById("setBtn").click()); await wait(1200);
  await js(() => document.querySelector('[data-st="plan"]').click()); await page.setViewport({ width: 1000, height: 700 }); await wait(500);
  if (await js(() => !document.querySelector(".pe-side #peMode") || document.querySelector(".pe-bar").offsetHeight > 70)) errs.push("plan editor: the switch left its panel, or the tools take two rows");
  await js(() => document.getElementById("setBtn").click());
  await page.setViewport({ width: 390, height: 844 }); await wait(2500);
  await shot("8-phone");
  await js(() => MIRA.sheet.to("half")); await wait(700); await shot("8-phone-half");
  for (const [tab, x] of [["rooms", "sayClose"], ["devices", "panelClose"], ["events", "panelClose"], ["week", "panelClose"]]) {
    await js((t) => { const b = document.querySelector(`.ptabs [data-p="${t}"]`); if (MIRA.sheet.at !== "half" || !b.hasAttribute("aria-current")) b.click(); }, tab); await wait(700);
    if (await js((t) => MIRA.sheet.at !== "half" || !document.querySelector(`.ptabs [data-p="${t}"]`).hasAttribute("aria-current"), tab)) errs.push(`phone: the ${tab} tab opened nothing`);
    await shot(`9-phone-${tab}`);
    const size = () => js(() => { const r = document.getElementById("sheet").getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round).join(); });
    const half = await size(), whole = () => js(() => [...document.querySelectorAll(".sheet-full")].find((b) => b.checkVisibility()).click());
    await whole(); await wait(700); await shot(`9-phone-${tab}-whole`);
    if (await size() !== "0,0,390,844") errs.push(`phone: ${tab} does not fill the screen (${await size()})`);
    if (await js(() => !document.querySelector(".ptabs").checkVisibility({ visibilityProperty: true }))) errs.push(`phone: ${tab} on the whole screen has no tabs`);
    await whole(); await wait(700); if (await size() !== half) errs.push(`phone: ${tab} did not come back as it was`);
    await page.click("#" + x); await wait(700);
    const left = await js(() => [document.getElementById("sheet").offsetHeight, document.querySelector(".ptabs").offsetHeight, document.querySelectorAll(".ptabs [aria-current]").length]);
    if (left[0] > left[1] + 2 || left[2]) errs.push(`phone: the close button of ${tab} left more than the bar (${left})`);
  }
  await shot("9-phone-shut");
  await js(() => document.getElementById("setBtn").click()); await wait(700); await js(() => document.querySelector('[data-st="plan"]').click()); await wait(900); await shot("9-phone-plan");
  if (await js(() => document.querySelector(".pe-tools").offsetHeight > 80 || document.querySelector(".pe-stage").getBoundingClientRect().top > 300)) errs.push("phone: the plan editor's buttons take more than their rows");
} catch (e) {
  errs.push("smoke: " + e.message);
} finally {
  await browser.close();
}
if (errs.length) { console.error("✗ " + errs.join("\n✗ ")); process.exit(1); }
console.log(`✓ no page errors · screenshots in ${out}/`);

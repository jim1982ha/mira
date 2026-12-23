// Read-only browser check of the running dashboard: visits every view, takes a
// screenshot of each and fails if the page reports an error.
//
//   cd tools/smoke && npm install      (once)
//   node smoke.mjs [screenshot dir]     MIRA_URL overrides the address
//
// It only looks: it opens Settings and leaves with Back to the plan, and never presses Save,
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
const shot = async (name) => { await page.screenshot({ path: `${out}/${name}.png` }); console.log("·", name); };

try {
  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(url, { waitUntil: "load" }); await wait(5000);
  await shot("1-live");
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
  await js(() => document.querySelector('[data-view="2d"]').click());
  await js(() => dispatchEvent(new Event("mira:find-devices"))); await wait(6000);
  await shot("6-find-devices");
  for (const tab of ["devices", "plan", "detection", "connections"]) {
    await js((t) => document.querySelector(`[data-st="${t}"]`).click(), tab); await wait(1000);
    await shot(`7-settings-${tab}`);
  }
  await js(() => document.getElementById("stBack").click());
  await page.setViewport({ width: 390, height: 844 }); await wait(2500);
  await shot("8-phone");
} catch (e) {
  errs.push("smoke: " + e.message);
} finally {
  await browser.close();
}
if (errs.length) { console.error("✗ " + errs.join("\n✗ ")); process.exit(1); }
console.log(`✓ no page errors · screenshots in ${out}/`);

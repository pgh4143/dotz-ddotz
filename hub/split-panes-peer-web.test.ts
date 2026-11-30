import { afterAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ev, fakeHub, idleState, json, run, waitFor, type View } from "./test-web.ts";

// A split pane that shows another computer (web/js/43-panes.js paneSplitPc, kind "pc"): computer A's page keeps its own conversation in one pane and
// frames computer B's own web app in the other, so each pane talks to its own gateway. Two fake gateways stand for the two computers; B's answers are
// counted to show the frame reads B, never A. Names and texts are placeholders.
const SHOTS = process.env.PANE_PC_SHOTS ?? "";
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const at = (i: number) => new Date(Date.UTC(2026, 9, 20, 1, i)).toISOString();
const history = (target: string, who: string) => Array.from({ length: 4 }, (_, i) => ({ ts: at(i), kind: "out", source: "orchestrator", target, text: `${who} ${target} 답변 ${i}` }));
const peers: { a: string; b: string; c: string } = { a: "", b: "", c: "" };
const list = (self: "a" | "b" | "c") => [
	{ name: "컴퓨터 A", url: peers.a, self: self === "a", online: true },
	{ name: "컴퓨터 B", url: peers.b, self: self === "b", online: true },
	{ name: "컴퓨터 C", url: peers.c, self: self === "c", online: true },
	{ name: "메신저 컴퓨터", url: `${peers.a}/relay/x`, self: false, online: true, via: "jandi", key: "x" },
	{ name: "공개 컴퓨터", url: "https://public.example", self: false, online: true, public: true },
];
// Resolves on B's next answer to `path` (the frame's own requests), registered before the click that opens the frame.
let bWait: { path: string; resolve: () => void } | null = null;
const onB = (path: string) => new Promise<void>((resolve, reject) => { bWait = { path, resolve }; AbortSignal.timeout(10_000).addEventListener("abort", () => reject(new Error(`B never answered ${path}`))); });
const gateway = (who: "a" | "b" | "c") => fakeHub({
	stream: "fake",
	state: () => idleState({ lanes: [{ name: "프로젝트A", status: "working", live: true, session: "프로젝트A" }] }),
	api: (_req, url) => {
		const p = url.pathname;
		if (who === "b" && bWait && bWait.path === p) { bWait.resolve(); bWait = null; }
		if (p === "/api/peers") return json(list(who));
		if (p === "/api/history") { const t = url.searchParams.get("target") ?? "main"; return json({ target: t, events: history(t, who === "a" ? "A" : "B") }); }
		if (p === "/api/activity") return json({ items: [], more: false, history: false });
		if (p === "/api/conversations" || p === "/api/monitors") return json({ items: [] });
		if (p === "/api/notices") return json({ unread: 0, items: [] });
		return undefined;
	},
});
const a = gateway("a"), b = gateway("b"), c = gateway("c");
peers.a = a.origin; peers.b = b.origin; peers.c = c.origin;
afterAll(() => { a.stop(); b.stop(); c.stop(); });

// One view for the file, emptied between tests: a framed page from the last test would otherwise still be closing while the next one starts.
// Each test loads a new address (a hash change alone keeps the page), after the storage of the last one (the saved panes) is cleared.
let shared: View | undefined, fresh = 0;
const open = async (width = 1280, height = 800) => {
	shared ??= await a.view({ width, height });
	const v = shared;
	await v.navigate(`${a.origin}/?t=${++fresh}`);
	await v.resize(width, height);
	await run(v, `localStorage.clear(); sessionStorage.clear()`);
	await v.navigate(`${a.origin}/?t=${++fresh}#chat`);
	await waitFor(v, `target === "main" && CV.placed && PR.list.length === 5`);
	return v;
};
// The computer sheet's 옆 칸에 button of computer B, or null.
const BESIDE = `[...document.querySelectorAll(".pr-sheet button")].find(x => x.textContent === TX("misc.pr.beside") && x.getAttribute("aria-label").includes("컴퓨터 B"))`;
const besides = `[...document.querySelectorAll(".pr-sheet button")].filter(x => x.textContent === TX("misc.pr.beside")).length`;
const pcPane = `paneList().find(p => p.kind === "pc")`;
async function openBeside(v: View) {
	await run(v, `prOpen()`);
	await waitFor(v, `!!${BESIDE}`);
	await run(v, `${BESIDE}.click()`);
	await waitFor(v, `paneCount() === 2 && !!document.querySelector("#split .pane-pc .pane-frame")`);
}
const shot = async (v: View, name: string) => { if (SHOTS) await Bun.write(join(SHOTS, `${name}.png`), await v.screenshot()); };

test("computer B opens beside computer A's conversation, framed from B's own address, and A's page keeps its pane", async () => {
	const v = await open();
	await run(v, `prOpen()`);
	await waitFor(v, `!!${BESIDE}`);
	await waitFor(v, `document.getAnimations().length === 0`);
	await shot(v, "pc-1280-sheet");
	expect(await ev(v, besides)).toBe(2);   // B and C; the relay row and the public row get no button: no app of their own to frame / their own login
	const framed = onB("/api/state");
	await run(v, `${BESIDE}.click()`);
	await waitFor(v, `paneCount() === 2 && !!document.querySelector("#split .pane-pc .pane-frame")`);
	await framed;   // the frame is B's app on B's gateway
	expect(await ev(v, `paneList().map(p => [p.kind, p.active])`)).toEqual([["chat", true], ["pc", false]]);
	expect(await ev(v, `[target, document.querySelectorAll("#v-chat").length, $("#split .pane.on").contains($("#v-chat"))]`)).toEqual(["main", 1, true]);
	const src = new URL(await ev<string>(v, `$("#split .pane-pc .pane-frame").src`));
	expect(src.origin).toBe(b.origin);
	expect(src.searchParams.get("did")).toBe(await ev<string>(v, `DEVICE_ID`));
	expect(await ev(v, `$("#split .pane-pc .pane-hd .cv-hd-t").textContent.trim()`)).toBe("컴퓨터 B");
	// the page's own pane still answers as A, and pressing the pc pane does not move the page's state there
	expect(await ev(v, `tl.textContent.includes("A main 답변 3") && !tl.textContent.includes("B main")`)).toBe(true);
	await run(v, `paneFocus(${pcPane}.id)`);
	expect(await ev(v, `[paneList().find(p => p.active).kind, target]`)).toEqual(["chat", "main"]);
	// a row of A's list still opens in A's pane
	await run(v, `paneRowOpen("chat", "lane:프로젝트A")`);
	await waitFor(v, `target === "lane:프로젝트A" && CV.placed`);
	expect(await ev(v, `paneList().map(p => p.kind)`)).toEqual(["chat", "pc"]);
	await shot(v, "pc-1280");
	await waitFor(v, `!PR.node && !document.querySelector(".pr-sheet")`);
	await run(v, `prOpen()`);
	await waitFor(v, `!!document.querySelector(".pr-sheet .pr-row")`);
	expect(await ev(v, `[!!${BESIDE}, ${besides}]`)).toEqual([false, 1]);   // B is already beside; C would take its pane
});

test("B's own computer sheet inside the pane: another computer takes the pane, picking A closes it; a message from outside the list or the pane changes nothing", async () => {
	const v = await open();
	await openBeside(v);
	const pick = (url: string, from: string, source = `$("#split .pane-pc .pane-frame").contentWindow`) => run(v, `window.dispatchEvent(new MessageEvent("message", { data: { dotz: "peer-pick", url: ${JSON.stringify(url)} }, origin: ${JSON.stringify(from)}, source: ${source} }))`);
	const shown = `[paneCount(), ${pcPane}.t, $("#split .pane-pc .pane-frame").src.startsWith(${pcPane}.t)]`;
	await pick(c.origin, "http://elsewhere.example");
	await pick(c.origin, b.origin, "window");
	expect(await ev(v, shown)).toEqual([2, b.origin, true]);
	await pick(b.origin, b.origin);
	expect(await ev(v, shown)).toEqual([2, b.origin, true]);
	await pick(c.origin, b.origin);
	await waitFor(v, `${pcPane}.t === ${JSON.stringify(c.origin)} && $("#split .pane-pc .pane-frame").src.startsWith(${JSON.stringify(c.origin)})`);
	expect(await ev(v, `[paneCount(), $("#split .pane-pc .pane-hd .cv-hd-t").textContent.trim()]`)).toEqual([2, "컴퓨터 C"]);
	await pick(a.origin, c.origin);
	await waitFor(v, `paneCount() < 2 && !document.querySelector("#split")`);
	expect(await ev(v, `[target, !!$("#views > #v-chat")]`)).toEqual(["main", true]);
});
test("closing A's pane ends the split and A's page stays; the layout with B survives a reload", async () => {
	const v = await open();
	await openBeside(v);
	await v.navigate(`${a.origin}/?t=${++fresh}#chat`);   // a new load that navigate() awaits: reload() would let the next wait read the old page
	await waitFor(v, `CV.placed && paneCount() === 2 && !!document.querySelector("#split .pane-pc .pane-frame")`);
	expect(await ev(v, `paneList().map(p => [p.kind, p.active])`)).toEqual([["chat", true], ["pc", false]]);
	await run(v, `paneClose(PN.active)`);
	await waitFor(v, `paneCount() === 0 && !document.querySelector("#split")`);
	expect(await ev(v, `[target, localStorage.getItem("dotz-panes")]`)).toEqual(["main", null]);
	// a layout of other computers only opens as the page alone (a pc pane is never the active one)
	expect(await ev(v, `panePrune({ root: { id: "p1", kind: "pc", t: ${JSON.stringify(b.origin)} }, active: "p1", seq: 1 })`)).toBe(null);
});

test("a narrow window offers no pane beside: the phone switches computers as before", async () => {
	const v = await open(390, 844);
	await run(v, `prOpen()`);
	await waitFor(v, `!!document.querySelector(".pr-sheet .pr-row")`);
	expect(await ev(v, besides)).toBe(0);
	expect(await ev(v, `paneSplitPc(${JSON.stringify(b.origin)})`)).toBe("");
	await waitFor(v, `document.getAnimations().length === 0`);
	await shot(v, "pc-390-sheet");
});

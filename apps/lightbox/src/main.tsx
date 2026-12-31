// Lightbox: every screen of an app as live frames on one canvas, with pins.
// A scene source (src/source.ts) serves the registry and the pages; each
// frame is one of its pages in an iframe, at a device's size, in a scheme.
// Pan by scrolling or dragging, zoom with ⌘/Ctrl-scroll or a pinch (trackpad
// or touch). Press C (or Comment) and click a frame to pin a comment there:
// the page's reporter says what is under the point and sends a crop, and the
// pin goes to the source's feedback endpoint. Pins lists every pin by scene
// with its state.
// The bar, the forms and Pins are React on alto-ui, as nomOS and the Board are.
// The canvas (frames, their pages and pins) is drawn straight into the DOM:
// it moves with every pointer event, and its pages load a few at a time.
import "./styles.css";
import { alto } from "@alto-os/sdk";
import { errorText } from "alto-ui/error-text";
import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Bar } from "./bar";
import { listenCanvas } from "./canvas-input";
import {
  bounds,
  DEVICES,
  fit,
  frameId,
  frameSrc,
  keepLoaded,
  layout,
  LAYOUT,
  LIVE_ZOOM,
  newPinId,
  normalizeUrl,
  parseRegistry,
  visible,
  type Camera,
  type PinState,
  type Placed,
  type Registry,
  type Scheme,
  type Section,
} from "./model";
import { Draft, OpenForm } from "./overlays";
import { Pins } from "./pins";
import { createPinsController, type InspectReport } from "./pins-controller";
import { fromUrl, openSource, type Opened, type Source } from "./source";

const KEEP = 24;

let opened: Opened | undefined;
/** What is open: the URL it was opened with, the source there (a signed one renews) and its registry. Set in one step as its scenes are drawn, so that a comment on them goes to the server they came from. */
let current: { url: string; source: Source; registry: Registry } | undefined;
/** Loads begun: only the last one opens anything. */
let loads = 0;
let schemes: Scheme[] = readSchemes();
let sections: Section[] = [];
let frames: Placed[] = [];
let camera: Camera = { x: 0, y: 0, zoom: 0.2 };
let recent: string[] = [];
let using: string | undefined;
/** Pages loading now, and how each one gives its slot back. */
let loading = 0;
const pendingLoad = new WeakMap<HTMLIFrameElement, () => void>();

/** What the bar, the forms and Pins show. */
let title = "Lightbox";
let status = "Loading…";
let asking = false;
/** What the open form shows: what was typed into it (kept when the source it named didn't load), else the file's URL. */
let typedUrl = "";

const pinsController = createPinsController({
  getViewport: () => viewport,
  getWorld: () => world,
  getRegistry: () => current?.registry,
  getSource: () => current?.url ?? "",
  sourceFetch,
  inspect,
  say,
  redraw,
  el,
});

const snapshot = () => ({ title, status, asking, ...pinsController.snapshot(), schemes, registry: current?.registry, typed: !!current && !current.source.refresh });
let shown = snapshot();
const redraws = new Set<() => void>();
function redraw() {
  shown = snapshot();
  for (const r of redraws) r();
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string)[]) {
  const { style, ...rest } = props;
  const node = Object.assign(document.createElement(tag), rest);
  if (typeof style === "string") node.style.cssText = style;
  node.append(...kids);
  return node;
}

function say(text: string) {
  status = text;
  redraw();
}

function readSchemes(): Scheme[] {
  try {
    const v = localStorage.getItem("lightbox:schemes");
    if (v === "dark") return ["dark"];
    if (v === "both") return ["light", "dark"];
  } catch {
    /* default */
  }
  return ["light"];
}

// --- The source

/** A request to the source; once more with a fresh URL when a LiveWorker's has expired. */
async function fetchFrom(holder: { source: Source }, path: string, init: RequestInit = {}): Promise<Response> {
  const go = () => fetch(new URL(path, holder.source.url), { ...init, credentials: "omit", cache: "no-store" });
  const res = await go();
  if (res.status === 401 && holder.source.refresh) {
    holder.source = await holder.source.refresh();
    keepFresh(holder);
    return go();
  }
  return res;
}

function sourceFetch(path: string, init?: RequestInit) {
  return fetchFrom(current!, path, init);
}

async function load(src: Source) {
  const n = ++loads;
  const holder = { url: src.url, source: src };
  // A URL the file keeps (not a host's signed one): the form starts from it, to fix it or point at another.
  if (!src.refresh) typedUrl ||= src.url;
  if (!current) title = src.name;
  asking = false;
  say(`Loading ${src.name}…`);
  let registry: Registry;
  try {
    const res = await fetchFrom(holder, "lightbox.json");
    if (!res.ok) throw new Error(`${src.name} answered ${res.status} for lightbox.json.`);
    registry = parseRegistry(await res.json(), holder.url);
  } catch (e) {
    if (n !== loads) return;
    // A fetch that never got an answer: on Chrome, most often Local Network Access (the source is on a private
    // address and the browser's "local network" prompt was declined or never shown).
    const blocked = e instanceof TypeError;
    asking = true;
    say(
      blocked
        ? `Couldn't reach ${src.name}. If it's on your local network, allow local network access for Alto, then reload.`
        : `Couldn't load the scenes: ${errorText(e)}`,
    );
    return;
  }
  if (n !== loads) return;
  const changed = current?.url !== holder.url;
  current = Object.assign(holder, { registry });
  title = registry.name;
  if (changed) pinsController.forget();
  // What it doesn't take isn't left on: its button is off or gone.
  if (!registry.pins) pinsController.showPanel(false);
  if (!registry.feedback) pinsController.setCommenting(false);
  void alto.setTitle(registry.name).catch(() => {});
  say(registry.scenes.length ? "" : "This source has no scenes.");
  draw(true);
  void pinsController.refresh();
  keepFresh(holder);
}

/** A LiveWorker's source URL expires: a new one ten minutes before, so frames that load later still can. */
function keepFresh(holder: { source: Source }) {
  const src = holder.source;
  if (holder !== current || !src.expires || !src.refresh) return;
  const stillOpen = () => holder === current && holder.source === src;
  setTimeout(() => {
    if (!stillOpen()) return;
    void src.refresh!().then(
      (next) => {
        if (!stillOpen()) return;
        holder.source = next;
        keepFresh(holder);
      },
      () => setTimeout(() => {
        if (stillOpen()) keepFresh(holder);
      }, 60_000),
    );
  }, Math.max(60_000, src.expires - Date.now() - 10 * 60_000));
}

// --- The canvas: the viewport, the world it moves, and the zoom in the bar (set on every move, so not redrawn by React).

let viewport!: HTMLElement;
let world!: HTMLElement;
let zoomLabel!: HTMLElement;

function draw(refit: boolean) {
  if (!current) return;
  sections = layout(current.registry.scenes, schemes);
  frames = sections.flatMap((s) => s.frames);
  for (const iframe of world.querySelectorAll("iframe")) pendingLoad.get(iframe)?.();
  world.replaceChildren(
    ...sections.map((s) => el("div", { className: "section-title", style: `left:${s.x}px;top:${s.y + LAYOUT.header / 2}px` }, s.surface)),
    ...frames.map((f) => {
      const box = el("div", { className: "frame", style: `left:${f.x}px;top:${f.y}px;width:${f.width}px;height:${f.height}px` });
      box.dataset.frame = f.id;
      box.dataset.scheme = f.scheme;
      const label = el("div", { className: "frame-label", style: `max-width:${f.width}px` }, el("strong", {}, f.scene.title), el("span", {}, `${DEVICES[f.device].label} · ${f.scheme}`));
      const hit = el("button", { type: "button", className: "hit", title: f.scene.note ?? f.scene.title, ariaLabel: `${f.scene.title}, ${DEVICES[f.device].label}, ${f.scheme}` });
      hit.dataset.hit = f.id;
      box.append(label, el("div", { className: "placeholder" }, f.scene.title), hit);
      return box;
    }),
  );
  // The frame in use keeps its place in the new boxes, or stops being in use when it isn't drawn now.
  const usedBox = using && world.querySelector(`[data-frame="${CSS.escape(using)}"]`);
  if (usedBox) usedBox.classList.add("using");
  else using = undefined;
  if (refit && frames[0]) {
    // The first row's first few scenes, readable; the rest is a scroll away.
    const first = frames.filter((f) => f.y === frames[0]!.y && f.x < frames[0]!.x + 6000);
    camera = fit(bounds(first), viewport.clientWidth, viewport.clientHeight);
  }
  pinsController.draw();
  apply();
}

let queued = false;
function apply() {
  world.style.transform = `translate(${-camera.x * camera.zoom}px, ${-camera.y * camera.zoom}px) scale(${camera.zoom})`;
  world.style.setProperty("--inv", String(1 / camera.zoom));
  zoomLabel.textContent = current ? `${Math.round(camera.zoom * 100)}%` : "";
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    loadVisible();
  });
}

/** Pages loading at once: a canvas of live pages starts a few at a time, nearest the middle of the screen first. */
const AT_ONCE = 6;

function loadVisible() {
  if (!current) return;
  const { source } = current;
  const vw = viewport.clientWidth;
  const vh = viewport.clientHeight;
  const mid = { x: camera.x + vw / 2 / camera.zoom, y: camera.y + vh / 2 / camera.zoom };
  const near = (f: Placed) => Math.hypot(f.x + f.width / 2 - mid.x, f.y + f.height / 2 - mid.y);
  const onScreen = camera.zoom < LIVE_ZOOM ? [] : visible(camera, vw, vh, frames).sort((a, b) => near(a) - near(b)).map((f) => f.id);
  recent = [...new Set([...onScreen, ...recent])].slice(0, 200);
  const keep = keepLoaded(onScreen, recent, KEEP);
  if (using && !keep.includes(using)) keep.unshift(using);
  const wanted = new Set(keep);
  for (const box of world.querySelectorAll<HTMLElement>(".frame[data-loaded]")) {
    if (wanted.has(box.dataset.frame!)) continue;
    const iframe = box.querySelector("iframe");
    if (iframe) pendingLoad.get(iframe)?.();
    iframe?.remove();
    delete box.dataset.loaded;
    delete box.dataset.ready;
  }
  for (const id of keep) {
    if (loading >= AT_ONCE) break;
    const box = world.querySelector<HTMLElement>(`[data-frame="${CSS.escape(id)}"]`);
    const f = frames.find((x) => x.id === id);
    if (!box || !f || box.dataset.loaded !== undefined) continue;
    // A page off the source's origin stays a placeholder.
    const src = frameSrc(source.url, f.scene, f.device, f.scheme);
    if (!src) continue;
    const iframe = el("iframe", { src, title: `${f.scene.title}, ${f.device}, ${f.scheme}`, referrerPolicy: "no-referrer" });
    iframe.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
    // Out of the tab order and the pointer's way until the frame is in use (use()).
    iframe.inert = f.id !== using;
    // A host's source on a private address (nomOS on a tailnet): the frame's navigation is a local network request too.
    // Only a host-served source (one with refresh) gets it: a link can name any host, so a URL is never taken as local.
    if (source.refresh) iframe.allow = "local-network-access";
    iframe.width = String(f.width);
    iframe.height = String(f.height);
    loading++;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      pendingLoad.delete(iframe);
      loading--;
      if (iframe.isConnected) box.dataset.ready = "";
      apply();
    };
    pendingLoad.set(iframe, done);
    iframe.addEventListener("load", done, { once: true });
    setTimeout(done, 20_000);
    box.insertBefore(iframe, box.querySelector(".hit"));
    box.dataset.loaded = "";
  }
}

function fitAll() {
  camera = fit(bounds(frames), viewport.clientWidth, viewport.clientHeight);
  apply();
}

function focusOn(f: Placed, point?: { x: number; y: number }) {
  // On a narrow screen Pins covers the bottom of the canvas: center in what is left above it.
  const r = viewport.getBoundingClientRect();
  const panel = document.querySelector("aside[aria-label=Pins]")?.getBoundingClientRect();
  const covered = panel && panel.left < r.right && panel.right > r.left && panel.top > r.top ? Math.max(0, r.bottom - panel.top) : 0;
  const height = viewport.clientHeight - covered;
  // 48px of margin a side, but never more than half of what is left (a short window): the zoom stays above zero.
  const room = (n: number) => Math.max(1, n / 2, n - 96);
  const zoom = Math.max(0.02, Math.min(1, room(viewport.clientWidth) / f.width, room(height) / f.height));
  const cx = f.x + (point?.x ?? f.width / 2);
  const cy = f.y + (point?.y ?? f.height / 2);
  camera = { x: cx - viewport.clientWidth / 2 / zoom, y: cy - height / 2 / zoom, zoom };
  apply();
}

function setSchemes(next: Scheme[]) {
  schemes = next;
  try {
    localStorage.setItem("lightbox:schemes", schemes.length === 2 ? "both" : schemes[0]!);
  } catch {
    /* this launch only */
  }
  redraw();
  draw(false);
}

// --- Pins

/** Asks the frame's page (its reporter) what is under the point, and for a crop; {} when it doesn't answer. */
function inspect(iframe: HTMLIFrameElement, x: number, y: number, timeout = 15_000): Promise<InspectReport> {
  const id = newPinId();
  const target = iframe.contentWindow;
  if (!target) return Promise.resolve({});
  return new Promise((resolve) => {
    const done = (r: InspectReport) => {
      removeEventListener("message", on);
      clearTimeout(timer);
      resolve(r);
    };
    const on = (e: MessageEvent) => {
      const d = e.data as { type?: string; id?: string; element?: Record<string, unknown>; crop?: unknown } | null;
      if (e.source !== target || d?.type !== "lightbox:inspected" || d.id !== id) return;
      const el = d.element;
      const element = el && typeof el.element === "string" ? { element: el.element.slice(0, 200), text: String(el.text ?? "").slice(0, 200), path: String(el.path ?? "").slice(0, 600) } : undefined;
      const crop = typeof d.crop === "string" && d.crop.startsWith("data:image/png;base64,") && d.crop.length < 5_000_000 ? d.crop : undefined;
      done({ ...(element && { element }), ...(crop && { crop }) });
    };
    const timer = setTimeout(() => done({}), timeout);
    addEventListener("message", on as EventListener);
    target.postMessage({ type: "lightbox:inspect", id, x, y }, new URL(iframe.src).origin);
  });
}

function openTyped(typed: string) {
  typedUrl = typed;
  const url = normalizeUrl(typed);
  if (!url) return say("Enter a URL that starts with http:// or https://.");
  opened?.save(url);
  void load(fromUrl(url));
}

// --- Input on the canvas

/** Uses a frame's page: it takes the pointer and the keys until Esc, or a press or focus outside it. */
function use(hit: HTMLElement) {
  leaveUsing();
  using = hit.dataset.hit;
  hit.parentElement!.classList.add("using");
  loadVisible();
  const iframe = hit.parentElement!.querySelector("iframe");
  if (!iframe) return;
  iframe.inert = false;
  iframe.focus();
}

function leaveUsing() {
  const box = world.querySelector(".frame.using");
  box?.classList.remove("using");
  const iframe = box?.querySelector("iframe");
  if (iframe) iframe.inert = true;
  using = undefined;
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void pinsController.refresh();
});
setInterval(() => document.visibilityState === "visible" && pinsController.isPanelOpen() && void pinsController.refresh(), 60_000);

// --- The page

function focusPin(p: PinState) {
  const id = frameId(p.scene, p.device, p.scheme);
  // A pin on a scheme the canvas hides shows both, so its frame is there to go to.
  if (!frames.some((x) => x.id === id) && !schemes.includes(p.scheme)) setSchemes(["light", "dark"]);
  const f = frames.find((x) => x.id === id);
  if (f) focusOn(f, p);
}

const subscribe = (r: () => void) => (redraws.add(r), () => void redraws.delete(r));

function Lightbox() {
  const v = useSyncExternalStore(subscribe, () => shown);
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-sidebar">
      <Bar
        v={v}
        onSchemes={setSchemes}
        onToggleCommenting={() => pinsController.setCommenting(!pinsController.isCommenting())}
        onPanel={() => pinsController.showPanel()}
        onFit={fitAll}
        onChangeSource={() => ((asking = true), redraw())}
        zoomRef={(e) => {
          if (e) zoomLabel = e;
        }}
      />
      <div className="flex min-h-0 flex-1">
        {/* Not a scroll container: a scene page focusing its own input mustn't scroll the canvas. */}
        <main className="viewport relative min-w-0 flex-1" ref={(e) => void (e && (viewport = e))}>
          {/* The canvas's own: React never draws inside it. */}
          <div className="world" ref={(e) => void (e && (world = e))} />
          {v.asking && <OpenForm defaultUrl={typedUrl} onOpen={openTyped} />}
          {v.draft && <Draft key={v.draft.n} d={v.draft} sending={v.sending} onSend={(comment) => void pinsController.send(comment)} onCancel={pinsController.closeDraft} />}
        </main>
        {v.panelOpen && <Pins registry={v.registry} pins={v.pins} pinsFailed={v.pinsFailed} onSelect={focusPin} />}
      </div>
    </div>
  );
}

// Drawn at once, so the canvas's elements are there for what follows.
flushSync(() => createRoot(document.getElementById("root")!).render(<Lightbox />));
listenCanvas({
  viewport,
  world,
  getCamera: () => camera,
  setCamera: (next) => {
    camera = next;
  },
  apply,
  getFrames: () => frames,
  isCommenting: pinsController.isCommenting,
  isUsing: () => !!using,
  onUse: use,
  onLeaveUsing: leaveUsing,
  onFocusFrame: (f) => focusOn(f),
  onOpenDraft: pinsController.openDraft,
  onToggleCommenting: () => pinsController.setCommenting(!pinsController.isCommenting()),
  onEscape: () => {
    if (pinsController.hasDraft()) {
      if (!pinsController.keepDraft()) pinsController.closeDraft();
    } else if (using) leaveUsing();
    else pinsController.setCommenting(false);
  },
});

// --- Start

openSource().then(
  (o) => {
    opened = o;
    if (o.source) return load(o.source);
    asking = true;
    say("");
  },
  (e: unknown) => {
    asking = true;
    say(`Couldn't open the scenes: ${errorText(e)}`);
  },
);

// Pin loading, canvas marker rendering, and comment draft submission for Lightbox.
import { errorText } from "alto-ui/error-text";
import { DEVICES, frameId, newPinId, parsePins, type PinState, type Placed, type Registry } from "./model";
import type { DraftBox } from "./overlays";

export type InspectReport = { element?: { element: string; text: string; path: string }; crop?: string };

export interface PinsControllerDeps {
  getViewport: () => HTMLElement;
  getWorld: () => HTMLElement;
  getRegistry: () => Registry | undefined;
  /** The URL the source was opened with. A signed one renews; this stays. */
  getSource: () => string;
  sourceFetch: (path: string, init?: RequestInit) => Promise<Response>;
  inspect: (iframe: HTMLIFrameElement, x: number, y: number) => Promise<InspectReport>;
  say: (text: string) => void;
  redraw: () => void;
  el: <K extends keyof HTMLElementTagNameMap>(tag: K, props?: Record<string, unknown>, ...kids: (Node | string)[]) => HTMLElementTagNameMap[K];
}

export function createPinsController(deps: PinsControllerDeps) {
  let commenting = false;
  let pins: PinState[] = [];
  /** The spot being commented on, the source it is on, and the last comment sent from it: sent again unchanged, it goes as the same pin. */
  let pending: { source: string; frame: Placed; x: number; y: number; report?: Promise<InspectReport>; sent?: { comment: string; id: string } } | undefined;
  /** Pins this page sent: a read of the source's pins that started before one is older than what shows. */
  let pinsSent = 0;
  /** Reads of the source's pins started, and the one whose list shows: an older read that finishes later doesn't. */
  let pinsRead = 0;
  let pinsShown = 0;
  /** The newest read that has answered, which `pinsFailed` is from. */
  let pinsAnswered = 0;
  /** The latest read of the pins failed: with none shown, Pins says so rather than that there are none. */
  let pinsFailed = false;
  let panelOpen = false;
  let sending = false;
  /** The comment being written: where its box stands in the viewport, and what it's on. */
  let draft: DraftBox | undefined;
  let drafts = 0;

  async function refreshPins() {
    const registry = deps.getRegistry();
    if (!registry?.pins) return;
    const sentBefore = pinsSent;
    const read = ++pinsRead;
    try {
      const res = await deps.sourceFetch(registry.pins);
      const list = res.ok ? parsePins(await res.json()) : undefined;
      // Whether the pins could be read is told by the newest read that has answered, as the list is: an older one
      // answering late says nothing about now.
      if (read > pinsAnswered) [pinsAnswered, pinsFailed] = [read, !list];
      // Checked once its body is in, which can come long after its headers: by then this page may have sent a pin, or a
      // newer read may show already.
      if (list && pinsSent === sentBefore && read > pinsShown) {
        pins = list;
        pinsShown = read;
      }
    } catch {
      /* keep what we have */
      if (read > pinsAnswered) [pinsAnswered, pinsFailed] = [read, true];
    }
    drawPins();
  }

  /** The pins on the canvas, and each frame's count; Pins (React) reads `pins` too. */
  function drawPins() {
    const world = deps.getWorld();
    for (const m of world.querySelectorAll(".pin")) m.remove();
    for (const p of pins) {
      const box = world.querySelector<HTMLElement>(`[data-frame="${CSS.escape(frameId(p.scene, p.device, p.scheme))}"]`);
      if (!box) continue;
      const marker = deps.el("button", { type: "button", className: `pin ${p.state}`, style: `left:${p.x}px;top:${p.y}px`, title: `${p.comment}\n${p.label}` });
      marker.dataset.pin = p.id;
      marker.addEventListener("click", (e) => {
        e.stopPropagation();
        showPanel(true);
        requestAnimationFrame(() => document.querySelector(`[data-pin-item="${CSS.escape(p.id)}"]`)?.scrollIntoView({ block: "nearest" }));
      });
      box.append(marker);
    }
    for (const box of world.querySelectorAll<HTMLElement>(".frame")) {
      const n = pins.filter((p) => frameId(p.scene, p.device, p.scheme) === box.dataset.frame).length;
      box.querySelector(".frame-pins")?.remove();
      if (n) box.querySelector(".frame-label")!.append(deps.el("span", { className: "frame-pins" }, ` · ${n} ${n === 1 ? "pin" : "pins"}`));
    }
    deps.redraw();
  }

  function showPanel(open = !panelOpen) {
    panelOpen = open;
    deps.redraw();
    if (open) void refreshPins();
  }

  /** The comment's text box, while one is open. */
  const draftBox = () => document.querySelector<HTMLTextAreaElement>("[data-over-canvas] textarea[name=comment]");

  /** Esc and the Comment toggle only step out of a comment with words in it: Cancel is what throws it away. */
  function keepDraft() {
    const box = draftBox();
    if (!box?.value.trim()) return false;
    box.blur();
    return true;
  }

  function setCommenting(on: boolean) {
    const taken = !!deps.getRegistry()?.feedback;
    const kept = !(on && taken) && keepDraft();
    // On a source that takes no comments, the words stay without the mode.
    if (kept && taken) return;
    commenting = on && taken;
    document.body.classList.toggle("commenting", commenting);
    if (!commenting && !kept) closeDraft();
    deps.redraw();
  }

  function openDraft(f: Placed, x: number, y: number, clientX: number, clientY: number) {
    const world = deps.getWorld();
    // The spot is read as it is now, so the element and crop sent are what the comment was written about, even when the
    // scene changes while it is typed.
    const iframe = world.querySelector<HTMLIFrameElement>(`[data-frame="${CSS.escape(f.id)}"][data-ready] iframe`);
    pending = { source: deps.getSource(), frame: f, x, y, ...(iframe && { report: deps.inspect(iframe, x, y) }) };
    world.querySelector(".pin.pending")?.remove();
    const box = world.querySelector<HTMLElement>(`[data-frame="${CSS.escape(f.id)}"]`)!;
    box.append(deps.el("div", { className: "pin pending", style: `left:${x}px;top:${y}px` }));
    const r = deps.getViewport().getBoundingClientRect();
    // The open box moves with its pin and keeps what's written (its key); otherwise a new one, empty.
    draft = {
      n: draft?.n ?? ++drafts,
      left: Math.max(8, Math.min(clientX - r.left + 16, r.width - 328)),
      top: Math.max(8, Math.min(clientY - r.top + 16, r.height - 200)),
      where: `${f.scene.title} · ${DEVICES[f.device].label} · ${f.scheme} · ${x},${y}`,
    };
    deps.redraw();
    // After the press that placed the pin has moved focus to the frame.
    requestAnimationFrame(() => draftBox()?.focus());
  }

  function closeDraft() {
    pending = undefined;
    draft = undefined;
    deps.getWorld().querySelector(".pin.pending")?.remove();
    deps.redraw();
  }

  async function send(comment: string) {
    const registry = deps.getRegistry();
    if (!pending || !registry || !comment.trim() || sending) return;
    if (!registry.feedback) return deps.say("This source takes no pins.");
    const spot = pending;
    // The words stay when another source opens, and its scenes can have the same names.
    if (spot.source !== deps.getSource()) return deps.say("This comment is about another source. Click its spot here first.");
    const { frame: f, x, y } = spot;
    // A retry of the same words (its answer was lost) keeps the pin's id, so the source keeps it once.
    const id = spot.sent?.comment === comment.trim() ? spot.sent.id : newPinId();
    spot.sent = { comment: comment.trim(), id };
    sending = true;
    // The person may have started another comment meanwhile: only this one's box closes.
    const sentDraft = draft?.n;
    deps.say("Reading the spot…");
    try {
      // Read when the pin was placed; now only if its page hadn't loaded by then.
      const iframe = deps.getWorld().querySelector<HTMLIFrameElement>(`[data-frame="${CSS.escape(f.id)}"] iframe`);
      const report: InspectReport = await (spot.report ?? (iframe ? deps.inspect(iframe, x, y) : {}));
      if (spot.source !== deps.getSource()) throw new Error("another source is open now.");
      deps.say("Sending…");
      const pin = { id, scene: f.scene.id, device: f.device, scheme: f.scheme, x, y, comment: comment.trim(), ...(report.element && { element: report.element }) };
      const res = await deps.sourceFetch(registry.feedback, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pin, ...(report.crop && { crop: report.crop }) }) });
      const body = (await res.json().catch(() => ({}))) as { pin?: unknown; error?: string };
      if (!res.ok) throw new Error(body.error ?? `${registry.name} answered ${res.status}.`);
      const [sent] = parsePins({ pins: [body.pin ?? { ...pin, state: "open", label: "Sent" }] });
      if (spot.source === deps.getSource()) {
        if (sent) pins = [sent, ...pins.filter((p) => p.id !== sent.id)];
        pinsSent++;
      }
      // Its box closes, unless the person added to it while it went: that text stays, to send as a pin of its own.
      const now = draftBox()?.value.trim();
      if (draft?.n === sentDraft && (now === undefined || now === comment.trim())) closeDraft();
      else if (pending === spot) pending.sent = undefined;
      drawPins();
      deps.say(`Sent to ${registry.name}${report.crop ? ", with a crop" : ""}.`);
    } catch (e) {
      deps.say(`Couldn't send: ${errorText(e)}`);
    } finally {
      sending = false;
      deps.redraw();
    }
  }

  return {
    snapshot: () => ({ panelOpen, sending, draft, commenting, pins, pinsFailed }),
    isCommenting: () => commenting,
    isPanelOpen: () => panelOpen,
    hasDraft: () => !!draft,
    refresh: refreshPins,
    /** Another source is open: these pins, and what is still being read of them, are not its. */
    forget() {
      pins = [];
      pinsFailed = false;
      pinsShown = pinsAnswered = pinsRead;
    },
    draw: drawPins,
    showPanel,
    setCommenting,
    openDraft,
    closeDraft,
    keepDraft,
    send,
  };
}

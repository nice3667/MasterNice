/**
 * TradingView-style drawing tools for lines, channels, Fibonacci, shapes and trade planning.
 *
 * Drawings belong to a symbol and are kept at their prices and times (UTC seconds), so they stay put on every
 * timeframe and in history, replay and live. They are saved on the server (data/drawings/<SYMBOL>.json), with
 * their style.
 *
 * Mouse: pick a tool, click to place (lines and rectangles: two clicks, or drag). With the pointer tool: drag a
 * drawing to move it, drag a handle to reshape it, Delete removes the selected one, Esc deselects / cancels.
 * A selected drawing shows a small style bar (colour, thickness, line style; fill and its opacity for rectangles; size and
 * bold for notes). A new drawing gets the style last used for its tool.
 *
 * Magnet (can be switched off): a point goes to the middle of the candle under the mouse (where the wick is) and,
 * when it is within a few pixels of it, to that candle's open, high, low or close.
 */
import type { IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, SeriesType, Time } from "lightweight-charts";
import type { CanvasRenderingTarget2D } from "fancy-canvas";
import { ui } from "./ui";

export type Kind =
  | "trend" | "ray" | "extended" | "hline" | "hray" | "vline" | "crossline"
  | "parallel" | "pitchfork" | "fib" | "fibext" | "fibchannel"
  | "rect" | "ellipse" | "arrow" | "path" | "brush" | "text" | "callout"
  | "ruler" | "long" | "short";
export type Tool = "select" | Kind;
export interface Pt { t: number; p: number }
export type Dash = "solid" | "dashed" | "dotted" | "none";
export interface Style {
  color: string;      // line / border / text colour
  width: number;      // 1..4 px
  dash: Dash;         // "none" only for rectangle borders
  fill: string;       // rectangles
  fillOpacity: number;
  size: number;       // notes: font size (px at Normal text size)
  bold: boolean;
}
export interface Drawing { id: string; kind: Kind; a: Pt; b?: Pt; c?: Pt; points?: Pt[]; text?: string; color: string; style?: Partial<Style> }

export const COLORS: Record<Kind, string> = {
  trend: "#58a6ff", ray: "#58a6ff", extended: "#58a6ff", hline: "#e3b341", hray: "#d2a8ff", vline: "#e3b341",
  crossline: "#d2a8ff", parallel: "#58a6ff", pitchfork: "#58a6ff", fib: "#e3b341", fibext: "#e3b341",
  fibchannel: "#e3b341", rect: "#3fb950", ellipse: "#3fb950", arrow: "#58a6ff", path: "#58a6ff",
  brush: "#58a6ff", text: "#e6edf3", callout: "#e6edf3", ruler: "#e3b341", long: "#3fb950", short: "#f85149",
};

const BASE: Style = { color: "#58a6ff", width: 2, dash: "solid", fill: "#3fb950", fillOpacity: 0.12, size: 12, bold: false };
export const DEFAULT_STYLE: Record<Kind, Style> = {
  trend: { ...BASE, color: COLORS.trend },
  ray: { ...BASE, color: COLORS.ray },
  extended: { ...BASE, color: COLORS.extended },
  hline: { ...BASE, color: COLORS.hline },
  hray: { ...BASE, color: COLORS.hray },
  vline: { ...BASE, color: COLORS.vline },
  crossline: { ...BASE, color: COLORS.crossline },
  parallel: { ...BASE, color: COLORS.parallel, fill: COLORS.parallel },
  pitchfork: { ...BASE, color: COLORS.pitchfork },
  fib: { ...BASE, color: COLORS.fib },
  fibext: { ...BASE, color: COLORS.fibext },
  fibchannel: { ...BASE, color: COLORS.fibchannel },
  rect: { ...BASE, color: COLORS.rect, width: 1, fill: COLORS.rect },
  ellipse: { ...BASE, color: COLORS.ellipse, fill: COLORS.ellipse },
  arrow: { ...BASE, color: COLORS.arrow },
  path: { ...BASE, color: COLORS.path },
  brush: { ...BASE, color: COLORS.brush, width: 3 },
  text: { ...BASE, color: COLORS.text },
  callout: { ...BASE, color: COLORS.callout },
  ruler: { ...BASE, color: COLORS.ruler },
  long: { ...BASE, color: COLORS.long, fill: COLORS.long },
  short: { ...BASE, color: COLORS.short, fill: COLORS.short },
};

/** A drawing's full style (drawings saved before m18 have only a colour). */
export function styleOf(d: Drawing): Style {
  return { ...DEFAULT_STYLE[d.kind], color: d.color, ...d.style };
}

function pointCount(kind: Kind): number {
  if (["parallel", "pitchfork", "fibext", "fibchannel", "long", "short"].includes(kind)) return 3;
  if (["hline", "hray", "vline", "crossline", "text", "callout"].includes(kind)) return 1;
  return 2;
}

function structuredCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const STYLE_KEY = "orderflow.drawStyle";

/** What the drawings need from the chart (all in CSS pixels of the price pane). */
export interface DrawingHost {
  x(t: number): number | null;
  y(p: number): number | null;
  t(x: number): number | null;
  p(y: number): number | null;
  /** the candle at time t (the one whose time span holds t): [open time, open, high, low, close, length in s] */
  candleAt(t: number): [number, number, number, number, number, number] | null;
  paneHeight(): number;
  symbol(): string;
}

type RectHandle =
  | "rect-nw" | "rect-n" | "rect-ne" | "rect-e"
  | "rect-se" | "rect-s" | "rect-sw" | "rect-w";
type DragPart = "a" | "b" | "c" | "body" | "path" | RectHandle;
type Drag = { id: string; part: DragPart; from: { x: number; y: number }; orig: Drawing } | null;

function isRectHandle(part: DragPart): part is RectHandle {
  return part === "rect-nw" || part === "rect-n" || part === "rect-ne" || part === "rect-e"
    || part === "rect-se" || part === "rect-s" || part === "rect-sw" || part === "rect-w";
}

export class Drawings {
  items: Drawing[] = [];
  tool: Tool = "select";
  magnet = true;
  selected: string | null = null;
  /** the style last used per tool (a new drawing starts with it); remembered in this browser */
  lastStyle: Record<Kind, Style>;
  private drag: Drag = null;
  private pending: Drawing | null = null;      // a line / rectangle waiting for its second point
  private pendingStage = 0;
  private ctrlCrosshair = false;
  private prim: DrawPrimitive;
  private saveTimer: number | undefined;
  private loadedFor = "";
  private undo: Drawing[] | null = null;
  private bar: StyleBar;
  onChange: () => void = () => {};             // toolbar state (selected tool, undo button)

  constructor(private chart: IChartApi, private wrap: HTMLElement, private host: DrawingHost) {
    this.prim = new DrawPrimitive(this);
    wrap.addEventListener("pointerdown", this.down, true);
    wrap.addEventListener("pointermove", this.move, true);
    wrap.addEventListener("pointerup", this.up, true);
    wrap.addEventListener("mousemove", this.syncCrosshair, true);
    wrap.addEventListener("dblclick", this.dbl, true);
    wrap.addEventListener("contextmenu", this.context, true);
    wrap.addEventListener("pointerleave", this.pointerLeave);
    window.addEventListener("keydown", this.key);
    window.addEventListener("keyup", this.keyUp);
    window.addEventListener("blur", this.clearCtrlCrosshair);
    this.lastStyle = { ...DEFAULT_STYLE };
    try {
      const saved = JSON.parse(localStorage.getItem(STYLE_KEY) ?? "{}");
      for (const k of Object.keys(DEFAULT_STYLE) as Kind[]) if (saved[k]) this.lastStyle[k] = { ...DEFAULT_STYLE[k], ...saved[k] };
    } catch { /* defaults */ }
    this.bar = new StyleBar(wrap, (patch) => this.restyle(patch));
  }

  /** The drawings ride on the candle series that is shown (plain candles or footprint), so they are drawn on top
   * of it: drawn on the pane they would end up under the footprint cells. */
  private carrier: ISeriesApi<SeriesType, Time> | null = null;
  setCarrier(series: ISeriesApi<SeriesType, Time>) {
    if (series === this.carrier) return;
    this.carrier?.detachPrimitive(this.prim);
    this.carrier = series;
    series.attachPrimitive(this.prim);
  }
  redraw() { this.prim.requestUpdate(); }

  // ---------------------------------------------------------------- saving (per symbol, on the server)
  async load(symbol: string) {
    if (symbol === this.loadedFor) return;
    this.loadedFor = symbol;
    this.items = [];
    this.select(null);
    this.undo = null;
    try {
      const r = await fetch(`/api/drawings?${new URLSearchParams({ symbol })}`);
      if (r.ok && this.loadedFor === symbol) this.items = await r.json();
    } catch { /* none */ }
    this.redraw();
    this.onChange();
  }

  private save() {
    const symbol = this.loadedFor, body = JSON.stringify(this.items);
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      fetch(`/api/drawings?${new URLSearchParams({ symbol })}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body })
        .catch(() => {});
    }, 300);
  }

  private changed() { this.save(); this.redraw(); this.onChange(); this.syncBar(); }

  setTool(t: Tool) {
    if (t === "select") this.clearCtrlCrosshair();
    this.tool = t;
    this.pending = null;
    this.pendingStage = 0;
    this.wrap.classList.toggle("drawing-tool", t !== "select");
    this.redraw();
    this.onChange();
  }

  clearAll() {
    if (!this.items.length) return;
    this.undo = this.items;
    this.items = [];
    this.select(null);
    this.changed();
  }

  canUndo() { return this.undo !== null; }
  undoClear() { if (this.undo) { this.items = this.undo; this.undo = null; this.changed(); } }
  forgetUndo() { this.undo = null; this.onChange(); }

  remove(id: string) { this.items = this.items.filter((d) => d.id !== id); if (this.selected === id) this.select(null); this.changed(); }

  // ---------------------------------------------------------------- selection and style
  select(id: string | null) {
    this.selected = id;
    this.syncBar();
  }

  private syncBar() {
    const d = this.selected ? this.items.find((z) => z.id === this.selected) : undefined;
    this.bar.show(d && !this.drag ? d : null);
  }

  /** Change the selected drawing's style; it also becomes the style for the next drawing of that tool. */
  restyle(patch: Partial<Style>) {
    const d = this.items.find((z) => z.id === this.selected);
    if (!d) return;
    const s = { ...styleOf(d), ...patch };
    delete (s as Partial<Style> & { opacity?: number }).opacity; // (m18 had line opacity; lines are always opaque now)
    d.style = s;
    d.color = s.color;
    this.lastStyle[d.kind] = { ...s };
    try { localStorage.setItem(STYLE_KEY, JSON.stringify(this.lastStyle)); } catch { /* not remembered */ }
    this.changed();
  }

  // ---------------------------------------------------------------- mouse
  private local(e: PointerEvent | MouseEvent) {
    const r = this.wrap.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  /** Ctrl forces the nearest candle OHLC; `keepTime` keeps the cursor's time for horizontal guides. */
  point(x: number, y: number, keepTime = false, forceSnap = false): Pt | null {
    const t = this.host.t(x), p = this.host.p(y);
    if (t === null || p === null) return null;
    const c = this.host.candleAt(t);
    if (forceSnap && c) {
      const mid = keepTime ? t : c[0] + c[5] / 2;
      let nearest = c[1], bestD = Number.POSITIVE_INFINITY;
      for (const v of c.slice(1, 5)) {
        const yy = this.host.y(v);
        if (yy !== null && Math.abs(yy - y) < bestD) { nearest = v; bestD = Math.abs(yy - y); }
      }
      this.showCtrlCrosshair(c[0], nearest);
      return { t: mid, p: nearest };
    }
    if (!this.magnet) return { t, p };
    if (!c) return { t, p };
    const mid = keepTime ? t : c[0] + c[5] / 2;
    let best: Pt = { t: mid, p }, bestD = 12 * ui.ts;
    for (const v of c.slice(1, 5)) {
      const yy = this.host.y(v);
      if (yy !== null && Math.abs(yy - y) < bestD) { bestD = Math.abs(yy - y); best = { t: mid, p: v }; }
    }
    return best;
  }

  private lock45(start: Pt, end: Pt): Pt {
    const ax = this.host.x(start.t), ay = this.host.y(start.p);
    const bx = this.host.x(end.t), by = this.host.y(end.p);
    if (ax === null || ay === null || bx === null || by === null) return end;
    const dx = bx - ax, dy = by - ay, length = Math.hypot(dx, dy);
    if (!length) return end;
    const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
    const t = this.host.t(ax + Math.cos(angle) * length);
    const p = this.host.p(ay + Math.sin(angle) * length);
    return t === null || p === null ? end : { t, p };
  }

  private showCtrlCrosshair = (time: number, price: number) => {
    if (!this.carrier) return;
    this.chart.setCrosshairPosition(price, time as Time, this.carrier);
    this.ctrlCrosshair = true;
  };

  private clearCtrlCrosshair = () => {
    if (!this.ctrlCrosshair) return;
    this.chart.clearCrosshairPosition();
    this.ctrlCrosshair = false;
  };

  private keyUp = (e: KeyboardEvent) => {
    if (e.key === "Control") this.clearCtrlCrosshair();
  };

  private pointerLeave = () => this.clearCtrlCrosshair();

  private syncCrosshair = (e: MouseEvent) => {
    const { x, y } = this.local(e);
    const target = e.target as HTMLElement;
    const overDrawingSurface = y >= 0 && y <= this.host.paneHeight()
      && !target.closest(".draw-bar, .draw-style, .draw-input, .auto-scale, .lv-latest, .overlay")
      && !this.otherMode();
    if (this.tool !== "select" && e.ctrlKey && overDrawingSurface) {
      this.point(x, y, false, true);
      if (this.ctrlCrosshair) e.stopPropagation();
    } else if (!e.ctrlKey) {
      this.clearCtrlCrosshair();
    }
  };

  private context = (e: MouseEvent) => {
    if (this.tool === "select") return;
    e.preventDefault();
    e.stopPropagation();
    if (this.pending) {
      this.items = this.items.filter((d) => d !== this.pending);
      this.pending = null;
      this.pendingStage = 0;
      this.drag = null;
      this.release();
      this.setTool("select");
      this.changed();
    } else {
      if (this.drag) { this.drag = null; this.release(); }
      this.setTool("select");
    }
  };

  private capture(e: PointerEvent) {
    e.preventDefault();
    e.stopPropagation();
    this.wrap.setPointerCapture(e.pointerId);
    this.chart.applyOptions({ handleScroll: false, handleScale: false });
  }

  private release() { this.chart.applyOptions({ handleScroll: true, handleScale: true }); }

  /** Picking a replay start or drawing a custom profile: those get the clicks, not the drawings. */
  private otherMode() { return this.wrap.classList.contains("picking") || this.wrap.classList.contains("drawing"); }

  private down = (e: PointerEvent) => {
    if (e.button !== 0 || (this.otherMode() && !this.pending)) return;
    const { x, y } = this.local(e);
    if (y > this.host.paneHeight() || (e.target as HTMLElement).closest(".draw-bar, .draw-style, .draw-input, .auto-scale, .lv-latest, .overlay")) return;
    if (this.tool !== "select") {
      let pt = this.point(x, y, this.tool === "hline", e.ctrlKey);
      if (!pt) return;
      this.capture(e);
      if (this.pending) {
        if (this.pendingStage === 0) {
          this.pending.b = this.pending.kind === "trend" && e.shiftKey ? this.lock45(this.pending.a, pt) : pt;
          if (pointCount(this.pending.kind) === 2) this.finishPending();
          else this.pendingStage = 1;
        } else {
          this.pending.c = pt;
          this.finishPending();
        }
        return;
      }
      const kind = this.tool, style = { ...this.lastStyle[kind] };
      const d: Drawing = { id: Math.random().toString(36).slice(2, 10), kind, a: pt, color: style.color, style };
      if (pointCount(kind) > 1) {
        if (kind === "path" || kind === "brush") {
          d.points = [{ ...pt }];
          this.items.push(d);
          this.select(d.id);
          this.drag = { id: d.id, part: "path", from: { x, y }, orig: structuredCopy(d) };
          this.redraw();
          return;
        }
        d.b = { ...pt };
        if (pointCount(kind) === 3) d.c = { ...pt };
        this.pending = d;
        this.pendingStage = 0;
        this.drag = { id: d.id, part: "b", from: { x, y }, orig: structuredCopy(d) };
        this.items.push(d);
        this.redraw();
        return;
      }
      if (kind === "text" || kind === "callout") {
        this.items.push(d);
        this.select(d.id);
        this.setTool("select");
        this.editText(d, true);
        return;
      }
      this.items.push(d);
      this.select(d.id);
      this.setTool("select");
      this.changed();
      return;
    }
    const hit = this.hit(x, y);
    if (!hit) { if (this.selected) { this.select(null); this.redraw(); } return; }
    this.capture(e);
    this.selected = hit.id;
    const d = this.items.find((z) => z.id === hit.id)!;
    this.drag = { id: d.id, part: hit.part, from: { x, y }, orig: JSON.parse(JSON.stringify(d)) };
    this.syncBar();
    this.redraw();
  };

  private move = (e: PointerEvent) => {
    const { x, y } = this.local(e);
    this.syncCrosshair(e);
    if (this.pending && !this.drag) { // second point follows the mouse
      let pt = this.point(x, y, false, e.ctrlKey);
      if (pt) {
        if (this.pendingStage === 0 && this.pending.kind === "trend" && e.shiftKey) pt = this.lock45(this.pending.a, pt);
        if (this.pendingStage === 0) this.pending.b = pt; else this.pending.c = pt;
        this.redraw();
      }
      return;
    }
    if (!this.drag) {
      if (this.tool === "select") this.wrap.classList.toggle("over-drawing", !this.otherMode() && !!(y < this.host.paneHeight() && this.hit(x, y)));
      return;
    }
    e.stopPropagation();
    const d = this.items.find((z) => z.id === this.drag!.id);
    if (!d) return;
    if (this.drag.part === "path") {
      const pt = this.point(x, y, false, e.ctrlKey);
      if (pt && d.points) {
        const last = d.points[d.points.length - 1];
        const lx = this.host.x(last.t), ly = this.host.y(last.p);
        if (lx === null || ly === null || Math.hypot(x - lx, y - ly) >= 2 * ui.ts) d.points.push(pt);
      }
      this.redraw();
      return;
    }
    if (d.kind === "rect" && isRectHandle(this.drag.part)) {
      const o = this.drag.orig;
      if (!o.b) return;
      const pt = this.point(x, y, false, e.ctrlKey);
      const ax = this.host.x(o.a.t), bx = this.host.x(o.b.t);
      const ay = this.host.y(o.a.p), by = this.host.y(o.b.p);
      if (pt && ax !== null && bx !== null && ay !== null && by !== null) {
        const part = this.drag.part;
        const west = part.includes("-w"), east = part.includes("-e");
        const north = part.includes("-n"), south = part.includes("-s");
        const xKey = west ? (ax <= bx ? "a" : "b") : east ? (ax >= bx ? "a" : "b") : null;
        const yKey = north ? (ay <= by ? "a" : "b") : south ? (ay >= by ? "a" : "b") : null;
        const a = { ...o.a }, b = { ...o.b };
        if (xKey === "a") a.t = pt.t;
        else if (xKey === "b") b.t = pt.t;
        if (yKey === "a") a.p = pt.p;
        else if (yKey === "b") b.p = pt.p;
        d.a = a;
        d.b = b;
      }
      this.redraw();
      return;
    }
    if (this.drag.part === "body") {
      const o = this.drag.orig, dx = x - this.drag.from.x, dy = y - this.drag.from.y;
      const shift = (pt: Pt): Pt => {
        const xa = this.host.x(pt.t), ya = this.host.y(pt.p);
        const t = xa === null ? pt.t : this.host.t(xa + dx), p = ya === null ? pt.p : this.host.p(ya + dy);
        return { t: t ?? pt.t, p: p ?? pt.p };
      };
      d.a = shift(o.a);
      if (o.b) d.b = shift(o.b);
      if (o.c) d.c = shift(o.c);
      if (o.points) d.points = o.points.map(shift);
    } else {
      let pt = this.point(x, y, d.kind === "hline", e.ctrlKey);
      if (pt && this.pending?.id === d.id && d.kind === "trend" && this.drag.part === "b" && e.shiftKey) {
        pt = this.lock45(d.a, pt);
      }
      if (pt) {
        if (this.drag.part === "a") d.a = pt;
        else if (this.drag.part === "b") d.b = pt;
        else d.c = pt;
      }
    }
    this.redraw();
  };

  private up = (e: PointerEvent) => {
    if (!this.drag) return;
    e.stopPropagation();
    const { x, y } = this.local(e);
    const moved = Math.hypot(x - this.drag.from.x, y - this.drag.from.y) > 4;
    if (this.pending?.kind === "trend" && this.drag.part === "b") {
      let pt = this.point(x, y, false, e.ctrlKey);
      if (pt && e.shiftKey) pt = this.lock45(this.pending.a, pt);
      if (pt) this.pending.b = pt;
    }
    const path = this.drag.part === "path";
    this.drag = null;
    this.release();
    if (path) { this.changed(); return; }
    if (this.pending) {
      if (moved && pointCount(this.pending.kind) === 2) this.finishPending();
      else if (moved) this.pendingStage = 1;
      return;
    }
    this.changed();
  };

  private finishPending() {
    const d = this.pending!;
    this.pending = null;
    this.pendingStage = 0;
    this.drag = null;
    this.release();
    const xa = this.host.x(d.a.t), xb = this.host.x(d.b!.t), ya = this.host.y(d.a.p), yb = this.host.y(d.b!.p);
    const xc = d.c ? this.host.x(d.c.t) : null, yc = d.c ? this.host.y(d.c.p) : null;
    const tooSmall = xa !== null && xb !== null && ya !== null && yb !== null && Math.hypot(xa - xb, ya - yb) < 3;
    const missingThird = pointCount(d.kind) === 3 && (xc === null || yc === null);
    if (tooSmall || missingThird) {
      this.items = this.items.filter((z) => z !== d); // a click without a second point: nothing
    } else {
      this.selected = d.id;
    }
    this.setTool("select");
    this.changed();
  }

  private dbl = (e: MouseEvent) => {
    if (this.otherMode()) return;
    const { x, y } = this.local(e);
    const hit = this.hit(x, y);
    const d = hit && this.items.find((z) => z.id === hit.id);
    if (d?.kind === "text" || d?.kind === "callout") { e.stopPropagation(); this.editText(d, false); }
  };

  private key = (e: KeyboardEvent) => {
    if (/^(INPUT|SELECT|TEXTAREA)$/.test((e.target as HTMLElement).tagName)) return;
    if ((e.key === "Delete" || e.key === "Backspace") && this.selected) { e.preventDefault(); this.remove(this.selected); }
    if (e.key === "Escape") {
      if (this.pending) { this.items = this.items.filter((z) => z !== this.pending); this.pending = null; this.drag = null; this.release(); }
      this.select(null);
      if (this.tool !== "select") this.setTool("select"); else this.redraw();
    }
  };

  /** A small text box over the chart to type or change a note. */
  private editText(d: Drawing, isNew: boolean) {
    const x = this.host.x(d.a.t), y = this.host.y(d.a.p);
    if (x === null || y === null) return;
    const input = document.createElement("input");
    input.className = "draw-input";
    input.value = d.text ?? "";
    input.placeholder = "Note (Enter to place)";
    input.style.left = `${x}px`;
    input.style.top = `${y - 14 * ui.ts}px`;
    this.wrap.appendChild(input);
    // focus once the click that placed the note is over (the mouse press would take the focus away again)
    setTimeout(() => { input.focus(); input.onblur = () => finish(true); }, 0);
    let done = false;
    const finish = (keep: boolean) => {
      if (done) return;
      done = true;
      const text = input.value.trim();
      input.remove();
      if (keep && text) d.text = text;
      else if (isNew || (keep && !text)) { this.items = this.items.filter((z) => z !== d); this.select(null); }
      this.changed();
    };
    input.onkeydown = (ev) => { ev.stopPropagation(); if (ev.key === "Enter") finish(true); if (ev.key === "Escape") finish(!isNew); };
  }

  // ---------------------------------------------------------------- geometry
  /** Screen geometry of a drawing (null if off screen in a way that cannot be drawn). */
  geom(d: Drawing) {
    const h = this.host;
    const xa = h.x(d.a.t), ya = h.y(d.a.p);
    const xb = d.b ? h.x(d.b.t) : null, yb = d.b ? h.y(d.b.p) : null;
    return { xa, ya, xb, yb };
  }

  private hit(x: number, y: number): { id: string; part: DragPart } | null {
    const hr = 7 * ui.ts;
    for (let i = this.items.length - 1; i >= 0; i--) {
      const d = this.items[i], g = this.geom(d), tol = Math.max(6 * ui.ts, styleOf(d).width / 2 + 3);
      if (g.ya === null) continue;
      if (d.kind === "rect" && g.xa !== null && g.xb !== null && g.yb !== null) {
        const x0 = Math.min(g.xa, g.xb), x1 = Math.max(g.xa, g.xb);
        const y0 = Math.min(g.ya, g.yb), y1 = Math.max(g.ya, g.yb);
        const handles: [RectHandle, number, number][] = [
          ["rect-nw", x0, y0], ["rect-n", (x0 + x1) / 2, y0], ["rect-ne", x1, y0],
          ["rect-e", x1, (y0 + y1) / 2], ["rect-se", x1, y1], ["rect-s", (x0 + x1) / 2, y1],
          ["rect-sw", x0, y1], ["rect-w", x0, (y0 + y1) / 2],
        ];
        const handle = handles.find(([, hx, hy]) => Math.hypot(x - hx, y - hy) <= hr);
        if (handle) return { id: d.id, part: handle[0] };
      }
      if (g.xa !== null && Math.hypot(x - g.xa, y - g.ya) <= hr && d.kind !== "hline") return { id: d.id, part: "a" };
      if (g.xb !== null && g.yb !== null && Math.hypot(x - g.xb, y - g.yb) <= hr) return { id: d.id, part: "b" };
      const gc = d.c ? { x: this.host.x(d.c.t), y: this.host.y(d.c.p) } : null;
      if (gc?.x !== null && gc?.x !== undefined && gc.y !== null && Math.hypot(x - gc.x, y - gc.y) <= hr) return { id: d.id, part: "c" };
      switch (d.kind) {
        case "hline": if (Math.abs(y - g.ya) <= tol) return { id: d.id, part: "body" }; break;
        case "vline": if (g.xa !== null && Math.abs(x - g.xa) <= tol) return { id: d.id, part: "body" }; break;
        case "crossline": if (g.xa !== null && (Math.abs(x - g.xa) <= tol || Math.abs(y - g.ya) <= tol)) return { id: d.id, part: "body" }; break;
        case "hray": if (g.xa !== null && x >= g.xa - tol && Math.abs(y - g.ya) <= tol) return { id: d.id, part: "body" }; break;
        case "trend":
        case "ray":
        case "extended":
        case "arrow":
        case "ruler":
          if (g.xa !== null && g.xb !== null && g.yb !== null &&
              segDist(x, y, lineStartX(d.kind, g.xa, g.ya, g.xb, g.yb, this.wrap.clientWidth),
                lineStartY(d.kind, g.xa, g.ya, g.xb, g.yb, this.wrap.clientWidth),
                lineEnd(d.kind, g.xa, g.ya, g.xb, g.yb, this.wrap.clientWidth),
                lineEndY(d.kind, g.xa, g.ya, g.xb, g.yb, this.wrap.clientWidth)) <= tol)
            return { id: d.id, part: "body" };
          break;
        case "rect":
        case "ellipse":
        case "parallel":
        case "pitchfork":
        case "fib":
        case "fibext":
        case "fibchannel":
        case "long":
        case "short": {
          if (g.xa === null || g.xb === null || g.yb === null) break;
          const x0 = Math.min(g.xa, g.xb), x1 = Math.max(g.xa, g.xb), y0 = Math.min(g.ya, g.yb), y1 = Math.max(g.ya, g.yb);
          if (d.kind === "ellipse") {
            const rx = Math.max(tol, (x1 - x0) / 2), ry = Math.max(tol, (y1 - y0) / 2);
            const q = ((x - (x0 + x1) / 2) / rx) ** 2 + ((y - (y0 + y1) / 2) / ry) ** 2;
            if (Math.abs(q - 1) < tol / Math.max(rx, ry) || q < 1) return { id: d.id, part: "body" };
          } else if (x >= x0 - tol && x <= x1 + tol && y >= y0 - tol && y <= y1 + tol) return { id: d.id, part: "body" };
          break;
        }
        case "path":
        case "brush": {
          const pts = (d.points ?? []).map((p) => [this.host.x(p.t), this.host.y(p.p)] as const)
            .filter((p): p is readonly [number, number] => p[0] !== null && p[1] !== null);
          if (pts.some((p, j) => j > 0 && segDist(x, y, pts[j - 1][0], pts[j - 1][1], p[0], p[1]) <= tol)) return { id: d.id, part: "body" };
          break;
        }
        case "text": {
          if (g.xa === null) break;
          const b = noteBox(d);
          if (x >= g.xa && x <= g.xa + b.w && y >= g.ya - b.h / 2 && y <= g.ya + b.h / 2) return { id: d.id, part: "body" };
          break;
        }
        case "callout": {
          if (g.xa === null) break;
          const b = noteBox(d);
          if (x >= g.xa && x <= g.xa + b.w && y >= g.ya - b.h / 2 && y <= g.ya + b.h / 2) return { id: d.id, part: "body" };
          break;
        }
      }
    }
    return null;
  }

  // ---------------------------------------------------------------- drawing
  draw(target: CanvasRenderingTarget2D) {
    if (!this.items.length) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const W = mediaSize.width, k = ui.ts;
      ctx.save();
      for (const d of this.items) {
        const g = this.geom(d), sel = d.id === this.selected, s = styleOf(d);
        if (g.ya === null) continue;
        ctx.strokeStyle = s.color;
        ctx.lineWidth = s.width;
        ctx.globalAlpha = 1; // (lines and borders are always fully opaque)
        setDash(ctx, s.dash, s.width);
        ctx.beginPath();
        switch (d.kind) {
          case "hline": ctx.moveTo(0, g.ya); ctx.lineTo(W, g.ya); ctx.stroke(); this.priceTag(ctx, W, g.ya, d, s); break;
          case "hray": if (g.xa === null) break; ctx.moveTo(g.xa, g.ya); ctx.lineTo(W, g.ya); ctx.stroke(); this.priceTag(ctx, W, g.ya, d, s); break;
          case "vline":
            if (g.xa === null) break;
            ctx.moveTo(g.xa, 0); ctx.lineTo(g.xa, this.host.paneHeight()); ctx.stroke(); break;
          case "crossline":
            if (g.xa === null) break;
            ctx.moveTo(g.xa, 0); ctx.lineTo(g.xa, this.host.paneHeight());
            ctx.moveTo(0, g.ya); ctx.lineTo(W, g.ya); ctx.stroke(); break;
          case "trend":
          case "ray":
          case "extended":
          case "arrow":
          case "ruler":
            if (g.xa === null || g.xb === null || g.yb === null) break;
            ctx.moveTo(lineStartX(d.kind, g.xa, g.ya, g.xb, g.yb, W), lineStartY(d.kind, g.xa, g.ya, g.xb, g.yb, W));
            ctx.lineTo(lineEnd(d.kind, g.xa, g.ya, g.xb, g.yb, W), lineEndY(d.kind, g.xa, g.ya, g.xb, g.yb, W));
            ctx.stroke();
            if (d.kind === "arrow") drawArrowHead(ctx, g.xa, g.ya, g.xb, g.yb, s.width);
            if (d.kind === "ruler") drawRulerLabel(ctx, d, g.xa, g.ya, g.xb, g.yb, W, this.fmt);
            break;
          case "rect": {
            if (g.xa === null || g.xb === null || g.yb === null) break;
            const x0 = Math.min(g.xa, g.xb), y0 = Math.min(g.ya, g.yb), w = Math.abs(g.xb - g.xa), h = Math.abs(g.yb - g.ya);
            if (s.fillOpacity > 0) { ctx.globalAlpha = s.fillOpacity; ctx.fillStyle = s.fill; ctx.fillRect(x0, y0, w, h); }
            ctx.globalAlpha = 1;
            if (s.dash !== "none") ctx.strokeRect(x0, y0, w, h);
            else if (sel) { ctx.globalAlpha = 0.6; ctx.lineWidth = 1; ctx.strokeStyle = "#58a6ff"; ctx.setLineDash([3, 3]); ctx.strokeRect(x0, y0, w, h); }
            break;
          }
          case "ellipse": {
            if (g.xa === null || g.xb === null || g.yb === null) break;
            const x0 = Math.min(g.xa, g.xb), x1 = Math.max(g.xa, g.xb), y0 = Math.min(g.ya, g.yb), y1 = Math.max(g.ya, g.yb);
            ctx.beginPath(); ctx.ellipse((x0 + x1) / 2, (y0 + y1) / 2, Math.max(1, (x1 - x0) / 2), Math.max(1, (y1 - y0) / 2), 0, 0, Math.PI * 2);
            if (s.fillOpacity > 0) { ctx.globalAlpha = s.fillOpacity; ctx.fillStyle = s.fill; ctx.fill(); }
            ctx.globalAlpha = 1; ctx.stroke(); break;
          }
          case "parallel":
          case "pitchfork":
          case "fib":
          case "fibext":
          case "fibchannel":
          case "long":
          case "short":
            drawAdvanced(ctx, d, g, this.host, W, this.host.paneHeight(), s, this.fmt);
            break;
          case "path":
          case "brush": {
            const pts = (d.points ?? []).map((p) => [this.host.x(p.t), this.host.y(p.p)] as const)
              .filter((p): p is readonly [number, number] => p[0] !== null && p[1] !== null);
            if (pts.length < 2) break;
            ctx.lineCap = "round"; ctx.lineJoin = "round";
            ctx.moveTo(pts[0][0], pts[0][1]);
            for (const [px, py] of pts.slice(1)) ctx.lineTo(px, py);
            ctx.stroke(); break;
          }
          case "text": {
            if (g.xa === null) break;
            const b = noteBox(d);
            ctx.globalAlpha = 1;
            ctx.setLineDash([]);
            ctx.fillStyle = "rgba(13,17,23,0.85)";
            ctx.strokeStyle = sel ? "#58a6ff" : "rgba(230,237,243,0.35)";
            ctx.lineWidth = Math.max(1, k);
            ctx.beginPath();
            ctx.roundRect(g.xa, g.ya - b.h / 2, b.w, b.h, 4 * k);
            ctx.fill(); ctx.stroke();
            ctx.fillStyle = s.color;
            ctx.font = b.font;
            ctx.textBaseline = "middle";
            ctx.textAlign = "left";
            ctx.fillText(d.text ?? "", g.xa + 6 * k, g.ya + 0.5);
            break;
          }
          case "callout": {
            if (g.xa === null) break;
            const b = noteBox(d);
            ctx.setLineDash([]);
            ctx.beginPath(); ctx.moveTo(g.xa, g.ya); ctx.lineTo(g.xa + 10 * k, g.ya - b.h / 2); ctx.stroke();
            ctx.fillStyle = "rgba(13,17,23,0.9)";
            ctx.strokeStyle = sel ? "#58a6ff" : s.color;
            ctx.beginPath(); ctx.roundRect(g.xa + 8 * k, g.ya - b.h / 2, b.w, b.h, 4 * k); ctx.fill(); ctx.stroke();
            ctx.fillStyle = s.color; ctx.font = b.font; ctx.textBaseline = "middle"; ctx.textAlign = "left";
            ctx.fillText(d.text ?? "", g.xa + 14 * k, g.ya + 0.5); break;
          }
        }
        if (sel) { // handles
          ctx.globalAlpha = 1;
          ctx.setLineDash([]);
          ctx.lineWidth = 1.5 * k;
          ctx.fillStyle = "#0d1117";
          ctx.strokeStyle = s.color;
          if (d.kind === "rect" && g.xa !== null && g.xb !== null && g.yb !== null) {
            const x0 = Math.min(g.xa, g.xb), x1 = Math.max(g.xa, g.xb);
            const y0 = Math.min(g.ya, g.yb), y1 = Math.max(g.ya, g.yb), r = 4.5 * k;
            const handles = [
              [x0, y0, true], [(x0 + x1) / 2, y0, false], [x1, y0, true],
              [x1, (y0 + y1) / 2, false], [x1, y1, true], [(x0 + x1) / 2, y1, false],
              [x0, y1, true], [x0, (y0 + y1) / 2, false],
            ] as const;
            for (const [hx, hy, corner] of handles) {
              ctx.beginPath();
              if (corner) ctx.arc(hx, hy, r, 0, Math.PI * 2);
              else ctx.rect(hx - r, hy - r, r * 2, r * 2);
              ctx.fill(); ctx.stroke();
            }
          } else {
            const gc = d.c ? [this.host.x(d.c.t), this.host.y(d.c.p)] as const : [null, null] as const;
            for (const [hx, hy] of [[g.xa, g.ya], [g.xb, g.yb], gc] as const) {
              if (hx === null || hy === null || ["hline", "vline", "crossline"].includes(d.kind)) continue;
              ctx.beginPath(); ctx.arc(hx, hy, 4.5 * k, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
            }
            if (d.kind === "hline") { ctx.beginPath(); ctx.arc(W / 2, g.ya, 4.5 * k, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
          }
        }
      }
      ctx.restore();
    });
  }

  private priceTag(ctx: CanvasRenderingContext2D, W: number, y: number, d: Drawing, s: Style) {
    const k = ui.ts, fs = Math.round(10.5 * k), text = this.fmt(d.a.p);
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.setLineDash([]);
    ctx.font = `600 ${fs}px Inter, "Segoe UI", system-ui, sans-serif`;
    const w = ctx.measureText(text).width + 8 * k, h = 16 * k;
    ctx.fillStyle = s.color;
    ctx.fillRect(W - w - 2, y - h / 2, w, h);
    ctx.fillStyle = readableOn(s.color);
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillText(text, W - 6 * k, y + 0.5);
    ctx.restore();
  }

  fmt: (p: number) => string = (p) => p.toFixed(2);
}

const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.272, 1.618, 2.618];

function lineStartX(kind: Kind, ax: number, _ay: number, _bx: number, _by: number, _width: number) {
  return kind === "extended" ? 0 : ax;
}

function lineStartY(kind: Kind, ax: number, ay: number, bx: number, by: number, _width: number) {
  if (kind !== "extended" || bx === ax) return ay;
  return ay + (by - ay) * (0 - ax) / (bx - ax);
}

function lineEnd(kind: Kind, ax: number, _ay: number, bx: number, _by: number, width: number) {
  if (kind === "extended") return width;
  if (kind !== "ray" || bx === ax) return bx;
  const end = bx > ax ? width : 0;
  return end;
}

function lineEndY(kind: Kind, ax: number, ay: number, bx: number, by: number, width: number) {
  const ex = lineEnd(kind, ax, ay, bx, by, width);
  if ((kind !== "ray" && kind !== "extended") || bx === ax) return by;
  return ay + (by - ay) * (ex - ax) / (bx - ax);
}

function drawArrowHead(ctx: CanvasRenderingContext2D, ax: number, ay: number, bx: number, by: number, width: number) {
  const angle = Math.atan2(by - ay, bx - ax), size = Math.max(8, width * 4);
  ctx.beginPath();
  ctx.moveTo(bx, by);
  ctx.lineTo(bx - size * Math.cos(angle - Math.PI / 6), by - size * Math.sin(angle - Math.PI / 6));
  ctx.lineTo(bx - size * Math.cos(angle + Math.PI / 6), by - size * Math.sin(angle + Math.PI / 6));
  ctx.closePath(); ctx.fillStyle = ctx.strokeStyle; ctx.fill();
}

function drawRulerLabel(ctx: CanvasRenderingContext2D, d: Drawing, ax: number, ay: number, bx: number, by: number,
  width: number, fmt: (p: number) => string) {
  if (!d.b) return;
  const diff = d.b.p - d.a.p, pct = d.a.p ? diff / d.a.p * 100 : 0;
  const secs = Math.abs(d.b.t - d.a.t);
  const days = Math.floor(secs / 86400), hours = Math.floor(secs % 86400 / 3600), mins = Math.floor(secs % 3600 / 60);
  const duration = days ? `${days}d ${hours}h` : hours ? `${hours}h ${mins}m` : `${mins}m`;
  const label = `${diff >= 0 ? "+" : ""}${fmt(diff)} (${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%) · ${duration}`;
  ctx.save(); ctx.font = "11px system-ui, sans-serif"; ctx.textAlign = "left"; ctx.textBaseline = "bottom";
  ctx.fillStyle = "rgba(13,17,23,.9)"; ctx.fillRect(Math.min(ax, bx) + 4, Math.min(ay, by) - 19, ctx.measureText(label).width + 10, 17);
  ctx.fillStyle = ctx.strokeStyle; ctx.fillText(label, Math.min(ax, bx) + 9, Math.min(ay, by) - 6); ctx.restore();
}

function drawAdvanced(ctx: CanvasRenderingContext2D, d: Drawing, g: { xa: number | null; ya: number | null; xb: number | null; yb: number | null },
  host: DrawingHost, width: number, height: number, s: Style, fmt: (p: number) => string) {
  if (g.xa === null || g.ya === null || g.xb === null || g.yb === null) return;
  const xa = g.xa, ya = g.ya, xb = g.xb, yb = g.yb;
  const c = d.c ? { x: host.x(d.c.t), y: host.y(d.c.p) } : null;
  const line = (x1: number, y1: number, x2: number, y2: number) => { ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke(); };
  const label = (text: string, y: number) => {
    ctx.save(); ctx.font = "10px system-ui, sans-serif"; ctx.textAlign = "right"; ctx.textBaseline = "middle";
    ctx.fillStyle = s.color; ctx.fillText(text, width - 5, y); ctx.restore();
  };
  if (d.kind === "fib") {
    for (const level of FIB_LEVELS.slice(0, 7)) {
      const y = ya + (yb - ya) * level;
      ctx.globalAlpha = level === 0 || level === 1 ? 1 : 0.72;
      line(xa, y, width, y); label(`${level.toFixed(3)}  ${fmt(d.a.p + (d.b!.p - d.a.p) * level)}`, y);
    }
    ctx.globalAlpha = 1; return;
  }
  if (d.kind === "fibext" && c?.x !== null && c?.x !== undefined && c.y !== null) {
    const impulse = ya - yb;
    for (const level of FIB_LEVELS) {
      const y = c.y - impulse * level;
      line(c.x, y, width, y); label(`${level.toFixed(3)}  ${fmt(d.c!.p + (d.b!.p - d.a.p) * level)}`, y);
    }
    return;
  }
  if (d.kind === "fibchannel" && c?.x !== null && c?.x !== undefined && c.y !== null) {
    const dx = xb - xa, dy = yb - ya, ox = c.x - xa, oy = c.y - ya;
    line(xa, ya, xb, yb);
    for (const level of FIB_LEVELS.slice(1, 7)) {
      const y1 = ya + oy * level, y2 = yb + oy * level;
      line(xa + ox * level, y1, width, y2 + (width - xb) * (dy / Math.max(1, dx)));
      label(level.toFixed(3), y2);
    }
    return;
  }
  if ((d.kind === "parallel" || d.kind === "pitchfork") && c?.x !== null && c?.x !== undefined && c.y !== null) {
    if (d.kind === "parallel") {
      const ox = c.x - xa, oy = c.y - ya;
      ctx.globalAlpha = s.fillOpacity;
      ctx.beginPath(); ctx.moveTo(xa, ya); ctx.lineTo(xb, yb); ctx.lineTo(xb + ox, yb + oy); ctx.lineTo(xa + ox, ya + oy); ctx.closePath();
      ctx.fillStyle = s.fill; ctx.fill(); ctx.globalAlpha = 1;
      line(xa, ya, xb, yb); line(xa + ox, ya + oy, xb + ox, yb + oy); line(xa, ya, xa + ox, ya + oy); line(xb, yb, xb + ox, yb + oy);
    } else {
      const mx = (xb + c.x) / 2, my = (yb + c.y) / 2, dx = mx - xa, dy = my - ya;
      const endX = width, endY = my + (dx ? (width - mx) * dy / dx : 0);
      line(xa, ya, endX, endY);
      line(xb, yb, width, yb + (dx ? (width - xb) * dy / dx : 0));
      line(c.x, c.y, width, c.y + (dx ? (width - c.x) * dy / dx : 0));
    }
    return;
  }
  if (d.kind === "long" || d.kind === "short") {
    if (!c || c.y === null) return;
    const x1 = Math.min(xa, xb), x2 = Math.max(xa, xb), isLong = d.kind === "long";
    const targetY = yb, stopY = c.y;
    ctx.globalAlpha = s.fillOpacity;
    ctx.fillStyle = isLong ? "#3fb950" : "#f85149";
    ctx.fillRect(x1, Math.min(ya, targetY), Math.max(1, x2 - x1), Math.abs(ya - targetY));
    ctx.fillStyle = isLong ? "#f85149" : "#3fb950";
    ctx.fillRect(x1, Math.min(ya, stopY), Math.max(1, x2 - x1), Math.abs(ya - stopY));
    ctx.globalAlpha = 1; line(x1, ya, x2, ya);
    const risk = Math.abs(d.a.p - d.c!.p), reward = Math.abs(d.b!.p - d.a.p), rr = risk ? (reward / risk).toFixed(2) : "∞";
    ctx.fillStyle = s.color; ctx.font = "11px system-ui, sans-serif"; ctx.textAlign = "left";
    ctx.fillText(`${isLong ? "Long" : "Short"} · R:R ${rr}`, x1 + 4, Math.min(targetY, stopY) - 5);
    return;
  }
  if (d.kind === "rect") {
    const x0 = Math.min(xa, xb), y0 = Math.min(ya, yb), w = Math.abs(xb - xa), h = Math.abs(yb - ya);
    ctx.globalAlpha = s.fillOpacity; ctx.fillStyle = s.fill; ctx.fillRect(x0, y0, w, h); ctx.globalAlpha = 1;
    ctx.strokeRect(x0, y0, w, h); return;
  }
  void height;
}

function setDash(ctx: CanvasRenderingContext2D, dash: Dash, w: number) {
  ctx.lineCap = dash === "dotted" ? "round" : "butt";
  ctx.setLineDash(dash === "dashed" ? [4 * w + 2, 3 * w + 1] : dash === "dotted" ? [0.01, 2 * w + 2] : []);
}

/** Dark text on light colours, light text on dark ones (price tags). */
function readableOn(hex: string) {
  const n = parseInt(hex.slice(1), 16), r = n >> 16, g = (n >> 8) & 255, b = n & 255;
  return 0.299 * r + 0.587 * g + 0.114 * b > 140 ? "#0d1117" : "#f0f6fc";
}

/** A note's box: its font and size on screen (the font follows the note's size and the app's text size). */
function noteBox(d: Drawing) {
  const s = styleOf(d), k = ui.ts, fs = Math.round(s.size * k);
  const font = `${s.bold ? 700 : 400} ${fs}px Inter, "Segoe UI", system-ui, sans-serif`;
  measure ??= document.createElement("canvas").getContext("2d");
  measure!.font = font;
  return { font, w: measure!.measureText(d.text ?? "").width + 12 * k, h: fs + 8 * k };
}
let measure: CanvasRenderingContext2D | null = null;

// ---------------------------------------------------------------- the style bar of the selected drawing
const FILL_OPACITY = [0, 0.06, 0.12, 0.2, 0.3, 0.5, 0.7];
const SIZES = [10, 12, 14, 16, 20, 24, 32];
const pct = (v: number) => `${Math.round(v * 100)}%`;

class StyleBar {
  private el: HTMLDivElement;
  private shownFor: Drawing | null = null;

  constructor(wrap: HTMLElement, private apply: (patch: Partial<Style>) => void) {
    this.el = document.createElement("div");
    this.el.className = "draw-style hidden";
    this.el.id = "draw-style";
    // (clicks and keys in the bar must not reach the chart)
    for (const ev of ["pointerdown", "mousedown", "wheel", "dblclick"]) this.el.addEventListener(ev, (e) => e.stopPropagation());
    wrap.appendChild(this.el);
  }

  show(d: Drawing | null) {
    if (!d) { this.el.classList.add("hidden"); this.shownFor = null; return; }
    const s = styleOf(d);
    if (this.shownFor !== d || this.el.dataset.kind !== d.kind) this.build(d.kind);
    this.shownFor = d;
    this.el.classList.remove("hidden");
    const set = (name: string, v: string) => { const e = this.el.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-k="${name}"]`); if (e && document.activeElement !== e) e.value = v; };
    set("color", s.color); set("width", String(s.width)); set("dash", s.dash);
    set("fill", s.fill); set("fillOpacity", String(s.fillOpacity)); set("size", String(s.size));
    this.el.querySelector('[data-k="bold"]')?.classList.toggle("active", s.bold);
  }

  private build(kind: Kind) {
    const sel = (k: string, title: string, opts: [string, string][]) =>
      `<select data-k="${k}" title="${title}">${opts.map(([v, t]) => `<option value="${v}">${t}</option>`).join("")}</select>`;
    const color = (k: string, title: string) => `<input type="color" data-k="${k}" title="${title}" />`;
    const label = (t: string) => `<span class="ds-label">${t}</span>`;
    const widths = sel("width", "Thickness", [1, 2, 3, 4].map((w) => [String(w), `${w} px`]));
    const dashes: [string, string][] = [["solid", "Solid"], ["dashed", "Dashed"], ["dotted", "Dotted"]];
    let html = "";
    if (["rect", "ellipse", "parallel", "long", "short"].includes(kind)) {
      html = label("Border") + color("color", "Border colour") + widths + sel("dash", "Border style", [...dashes, ["none", "No border"]]) +
        label("Fill") + color("fill", "Fill colour") + sel("fillOpacity", "Fill opacity", FILL_OPACITY.map((v) => [String(v), v ? pct(v) : "None"]));
    } else if (kind === "text" || kind === "callout") {
      html = color("color", "Text colour") + sel("size", "Font size", SIZES.map((v) => [String(v), `${v} px`])) +
        `<button class="btn small ds-bold" data-k="bold" title="Bold">B</button>`;
    } else {
      html = color("color", "Colour") + widths + sel("dash", "Line style", dashes);
    }
    this.el.innerHTML = html;
    this.el.dataset.kind = kind;
    for (const e of this.el.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-k]")) {
      const k = e.dataset.k as keyof Style;
      if (k === "bold") { e.addEventListener("click", () => this.apply({ bold: !(this.shownFor && styleOf(this.shownFor).bold) })); continue; }
      const read = () => (k === "color" || k === "fill" || k === "dash" ? e.value : Number(e.value));
      e.addEventListener(e.type === "color" ? "input" : "change", () => { this.apply({ [k]: read() } as Partial<Style>); if (e.tagName === "SELECT") e.blur(); });
    }
  }
}

class DrawPrimitive implements ISeriesPrimitive<Time> {
  private req: (() => void) | null = null;
  private view: IPrimitivePaneView;
  constructor(owner: Drawings) {
    const renderer: IPrimitivePaneRenderer = { draw: (t) => owner.draw(t) };
    this.view = { zOrder: () => "top", renderer: () => renderer };
  }
  attached(p: { requestUpdate: () => void }) { this.req = p.requestUpdate; }
  detached() { this.req = null; }
  paneViews() { return [this.view]; }
  requestUpdate() { this.req?.(); }
}

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

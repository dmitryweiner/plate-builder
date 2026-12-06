// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { modalOpen } from 'maker-kit/ui/modal';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startApp, PREVIEW_DELAY_MS, PROGRESS_DELAY_MS, type AppOptions, type Timers } from './app';
import { LOCALE_NAMES, LOCALES, messages, staticText } from './i18n';
import type { CameraPreset, SceneHandle, ViewMesh } from './render/view';
import { DEFAULT_SETTINGS, loadSettings, saveSettings, type KeyValueStorage } from './storage';
import { defaultImage, defaultState } from './geo/state';
import { BUILT_IN_PRESETS } from './state/presets';
import type { Raster } from './geo/heightmap';
import type { JobDone } from './worker/client';
import type { Job, JobResult, MeshResult } from './worker/protocol';

const html = readFileSync(resolve(__dirname, '../index.html'), 'utf8');
const head = html.slice(html.indexOf('<head>') + 6, html.indexOf('</head>')).replace(/<script[^>]*><\/script>/g, '');
const body = html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>'));

function $<T extends Element>(selector: string, type: abstract new () => T): T {
  const el = document.querySelector(selector);
  if (!(el instanceof type)) throw new Error(`missing ${selector}`);
  return el;
}
const text = (selector: string) => $(selector, HTMLElement).textContent;
function selectLocale(locale: string) {
  const select = $('.lang-field select', HTMLSelectElement);
  select.value = locale;
  select.dispatchEvent(new Event('change'));
}
function setInput(selector: string, value: string, event = 'change') {
  const input = $(selector, HTMLInputElement);
  input.value = value;
  input.dispatchEvent(new Event(event));
}

class MemoryStorage implements KeyValueStorage {
  data = new Map<string, string>();
  getItem(key: string) {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.data.set(key, value);
  }
  removeItem(key: string) {
    this.data.delete(key);
  }
}

/** A worker client double: jobs wait until the test answers them. */
class FakeCsg {
  jobs: { job: Job; settle: (done: JobDone<JobResult> | null) => void; fail: (error: Error) => void }[] = [];
  run(job: Job): Promise<JobDone<JobResult> | null> {
    return new Promise((settle, fail) => this.jobs.push({ job, settle, fail }));
  }
  /** The last mesh job (outline jobs run beside them). */
  last() {
    const last = this.jobs.findLast((j) => j.job.kind === 'mesh');
    if (!last) throw new Error('no mesh job');
    return last;
  }
  meshJobs() {
    return this.jobs.filter((j) => j.job.kind === 'mesh');
  }
}

class FakeScene implements SceneHandle {
  meshes: (ViewMesh | null)[] = [];
  cameras: CameraPreset[] = [];
  setMesh(mesh: ViewMesh | null) {
    this.meshes.push(mesh);
  }
  setCamera(preset: CameraPreset) {
    this.cameras.push(preset);
  }
  dispose() {}
}

/** Timers that run only when the test says so. */
class ManualTimers implements Timers {
  private next = 1;
  pending = new Map<number, { fn: () => void; ms: number }>();
  set(fn: () => void, ms: number) {
    const id = this.next++;
    this.pending.set(id, { fn, ms });
    return id;
  }
  clear(id: number) {
    this.pending.delete(id);
  }
  flush() {
    const due = [...this.pending.values()];
    this.pending.clear();
    for (const { fn } of due) fn();
  }
  /** Runs only the timers set for `ms`. */
  run(ms: number) {
    for (const [id, timer] of this.pending) {
      if (timer.ms !== ms) continue;
      this.pending.delete(id);
      timer.fn();
    }
  }
}

function meshResult(over: Partial<MeshResult> = {}): MeshResult {
  return {
    kind: 'mesh',
    quality: 'preview',
    positions: new Float32Array(9),
    indices: new Uint32Array([0, 1, 2]),
    report: {
      finite: true,
      indicesValid: true,
      watertight: true,
      volume: 18000,
      bbox: { min: [-50, -30, 0], max: [50, 30, 3] },
      degenerateTriangles: 0,
      triangleCount: 12,
      vertexCount: 8,
      extents: [100, 60, 3],
    },
    problems: [],
    stl: null,
    warnings: [],
    ...over,
  };
}

/** Fonts the test has "loaded"; a text raster is a block as wide as the text is long. */
let loadedFonts: Set<string>;
const texts: AppOptions['texts'] = {
  fontReady: (font) => loadedFonts.has(font),
  loadFont: (font) => {
    loadedFonts.add(font);
    return Promise.resolve();
  },
  rasterize: (block) => {
    const width = 10 * block.size * block.text.length;
    const height = 10 * block.size + 20;
    return {
      width,
      height,
      data: new Uint8Array(width * height).fill(255),
      pxPerMm: 10,
      originX: width / 2,
      originY: height / 2,
      cap: block.size,
    };
  },
};

const vignette = (id: string) => ({
  id,
  file: `${id}.svg`,
  names: { en: `${id} en`, ru: id, uk: id, he: id },
  source: 'x',
  author: 'x',
  licence: 'CC0-1.0' as const,
});
/** SVGs the test has "loaded", with their proportions */
let loadedSvgs: Map<string, number>;
const silhouettes: AppOptions['silhouettes'] = {
  catalog: () => Promise.resolve([vignette('cartouche'), vignette('oval')]),
  load: (url) => {
    loadedSvgs.set(url, 2);
    return Promise.resolve(2);
  },
  raster: (url, w, h) =>
    loadedSvgs.has(url)
      ? {
          width: Math.round(w),
          height: Math.round(h),
          data: new Uint8Array(Math.round(w) * Math.round(h)),
          pxPerMm: 1,
          originX: w / 2,
          originY: h / 2,
          cap: 0,
        }
      : null,
  readFile: (file) =>
    file.name.endsWith('.svg') ? Promise.resolve('data:image/svg+xml;base64,PHN2Zy8+') : Promise.reject(new Error('not an SVG')),
};

let stop: () => void = () => {};
let storage: MemoryStorage;
let csg: FakeCsg;
let scene: FakeScene;
let timers: ManualTimers;
let downloads: { name: string; bytes: number }[];
/** decodes waiting for the test, by data URL */
let decodes: Map<string, (raster: Raster) => void>;
const PNG = 'data:image/png;base64,AAAA';
const raster2x1: Raster = { width: 2, height: 1, data: new Uint8Array([255, 255, 0, 255]) };
const pictures: AppOptions['pictures'] = {
  importFile: (file) =>
    file.name === 'broken.png'
      ? Promise.reject(new Error('not a picture'))
      : Promise.resolve({ src: PNG, width: 200, height: 100, raster: raster2x1 }),
  decode: (src) => new Promise((done) => decodes.set(src, done)),
};

function start(languages: readonly string[] = ['en-US'], over: Partial<AppOptions> = {}) {
  stop = startApp({
    storage,
    languages,
    csg,
    createScene: () => scene,
    download: (name, data) => downloads.push({ name, bytes: typeof data === 'string' ? data.length : data.byteLength }),
    timers,
    pictures,
    texts,
    silhouettes,
    ...over,
  });
}

/** Lets the promise callbacks of answered jobs run. */
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  // jsdom draws nothing on a canvas; the 2D view handles that
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  document.head.innerHTML = head;
  document.body.innerHTML = body;
  // a returning visitor with the default plate: the premise of most tests here
  storage = new MemoryStorage();
  saveSettings(storage, { ...DEFAULT_SETTINGS, project: defaultState() });
  csg = new FakeCsg();
  scene = new FakeScene();
  timers = new ManualTimers();
  downloads = [];
  decodes = new Map();
  loadedFonts = new Set();
  loadedSvgs = new Map();
});
afterEach(() => {
  stop();
  // a dialog left open by one test would hold the next one's keys
  if (modalOpen()) throw new Error('a dialog is still open after stop()');
  vi.restoreAllMocks();
});

describe('language', () => {
  it('lists every locale in the switcher by its own name', () => {
    start();
    const options = [...$('.lang-field select', HTMLSelectElement).options].map((o) => [o.value, o.textContent]);
    expect(options).toEqual(LOCALES.map((l) => [l, LOCALE_NAMES[l]]));
  });

  it('follows the browser when nothing is saved', () => {
    start(['ru-RU', 'en']);
    expect(document.documentElement.lang).toBe('ru');
    expect(document.title).toBe('Конструктор табличек');
    expect(text('#plateCard h2')).toBe('Табличка');
    expect($('.lang-field select', HTMLSelectElement).getAttribute('aria-label')).toBe('Язык');
  });

  it('falls back to English', () => {
    start(['de-DE']);
    expect(document.documentElement.lang).toBe('en');
    expect(text('.brand')).toBe('Plate Builder');
  });

  it('saves the switcher choice and prefers it over the browser', () => {
    start(['en-US']);
    selectLocale('he');
    expect(loadSettings(storage).locale).toBe('he');
    stop();
    document.body.innerHTML = body;
    start(['ru-RU']);
    expect(document.documentElement.lang).toBe('he');
    expect($('.lang-field select', HTMLSelectElement).value).toBe('he');
  });

  it('turns the page right-to-left for Hebrew and back', () => {
    start();
    selectLocale('he');
    expect(document.documentElement.dir).toBe('rtl');
    selectLocale('en');
    expect(document.documentElement.dir).toBe('ltr');
  });

  it('keeps the plate and redraws its card when the language changes', () => {
    start();
    setInput('#plate_width', '120');
    selectLocale('uk');
    expect($('#plate_width_n', HTMLInputElement).value).toBe('120');
    expect(text('label[for="plate_width"]')).toBe('Ширина');
  });
});

describe('preview', () => {
  it('builds the plate at start and shows the mesh with its size', async () => {
    start();
    timers.flush();
    const { job, settle: answer } = csg.last();
    expect(job).toMatchObject({ kind: 'mesh', quality: 'preview', state: { plate: { kind: 'rectangle', width: 100 } } });
    expect(text('#status')).toBe('Building…');
    const result = meshResult();
    answer({ result, ms: 40 });
    await settle();
    expect(scene.meshes).toEqual([{ positions: result.positions, indices: result.indices }]);
    expect(text('#meshInfo')).toBe('100 × 60 × 3 mm · 12 triangles');
    expect(text('#status')).toBe('built in 40 ms');
  });

  it('waits for a pause in the edits and builds once', () => {
    start();
    timers.flush();
    const before = csg.meshJobs().length;
    for (const value of ['110', '120', '130']) setInput('#plate_width', value, 'input');
    // one preview waits (the project's save waits beside it)
    expect([...timers.pending.values()].filter((p) => p.ms === PREVIEW_DELAY_MS)).toHaveLength(1);
    timers.flush();
    expect(csg.meshJobs().length).toBe(before + 1);
    expect(csg.last().job).toMatchObject({ state: { plate: { width: 130 } } });
  });

  it('sanitises what the controls give', () => {
    start();
    setInput('#plate_rounding_n', '999');
    timers.flush();
    expect(csg.last().job).toMatchObject({ state: { plate: { rounding: 30 } } });
  });

  it('keeps the previous mesh when a fresher job replaced the build', async () => {
    start();
    timers.flush();
    csg.last().settle(null);
    await settle();
    expect(scene.meshes).toEqual([]);
    expect(text('#status')).toBe('Building…');
  });

  it('says when the geometry engine fails', async () => {
    start();
    timers.flush();
    csg.last().fail(new Error('no WASM'));
    await settle();
    expect(text('#status')).toBe('The geometry engine failed: no WASM');
  });
});

describe('plate card', () => {
  it('offers every primitive outline and shows only the parameters of the chosen one', () => {
    start();
    const kinds = [...$('#plate_kind', HTMLSelectElement).options].map((o) => o.value);
    expect(kinds).toEqual(['rectangle', 'ellipse', 'triangle', 'polygon', 'star', 'heart', 'shield', 'tag', 'vignette', 'svg', 'crop']);
    const sidesRow = () => $('#plate_sides', HTMLInputElement).closest('.row');
    expect(sidesRow()?.hasAttribute('hidden')).toBe(true);
    const select = $('#plate_kind', HTMLSelectElement);
    select.value = 'polygon';
    select.dispatchEvent(new Event('change'));
    expect(sidesRow()?.hasAttribute('hidden')).toBe(false);
    expect($('#plate_points', HTMLInputElement).closest('.row')?.hasAttribute('hidden')).toBe(true);
  });

  it('limits the rounding by the plate size', () => {
    start();
    setInput('#plate_height_n', '20');
    expect($('#plate_rounding', HTMLInputElement).max).toBe('10');
  });

  it('has the edges for every outline: the size up to half the wall, the profile once there is an edge', () => {
    start();
    const row = (selector: string) => $(selector, HTMLElement).closest('.row');
    const kind = $('#plate_kind', HTMLSelectElement);
    for (const value of [...kind.options].map((o) => o.value)) {
      kind.value = value;
      kind.dispatchEvent(new Event('change'));
      expect(row('#plate_edgeSize')?.hasAttribute('hidden')).toBe(false);
    }
    kind.value = 'rectangle';
    kind.dispatchEvent(new Event('change'));
    expect($('#plate_edgeSize', HTMLInputElement).max).toBe('1.5');
    $('#plate_rim', HTMLInputElement).click();
    expect($('#plate_edgeSize', HTMLInputElement).max).toBe('2');
    expect(row('#plate_edgeProfile')?.hasAttribute('hidden')).toBe(true);
    expect(row('#plate_edgeSides')?.hasAttribute('hidden')).toBe(true);
    setInput('#plate_edgeSize_n', '1');
    expect(row('#plate_edgeProfile')?.hasAttribute('hidden')).toBe(false);
    expect(row('#plate_edgeSides')?.hasAttribute('hidden')).toBe(false);
    expect([...$('#plate_edgeSides', HTMLSelectElement).options].map((o) => [o.value, o.text])).toEqual([
      ['both', 'Top and bottom'],
      ['top', 'Top only'],
      ['bottom', 'Bottom only'],
    ]);
    expect([...$('#plate_edgeProfile', HTMLSelectElement).options].map((o) => [o.value, o.text])).toEqual([
      ['fillet', 'Rounded'],
      ['chamfer', 'Chamfer 45°'],
    ]);
    const profile = $('#plate_edgeProfile', HTMLSelectElement);
    profile.value = 'chamfer';
    profile.dispatchEvent(new Event('change'));
    timers.flush();
    expect(csg.last().job).toMatchObject({ state: { plate: { edgeSize: 1, edgeProfile: 'chamfer' } } });
    const sides = $('#plate_edgeSides', HTMLSelectElement);
    sides.value = 'top';
    sides.dispatchEvent(new Event('change'));
    timers.flush();
    expect(csg.last().job).toMatchObject({ state: { plate: { edgeSize: 1, edgeProfile: 'chamfer', edgeSides: 'top' } } });
    // each change is one step back
    $('#undo', HTMLButtonElement).click();
    expect(sides.value).toBe('both');
    $('#undo', HTMLButtonElement).click();
    expect(profile.value).toBe('fillet');
    $('#undo', HTMLButtonElement).click();
    expect($('#plate_edgeSize_n', HTMLInputElement).value).toBe('0');
  });
});

describe('export', () => {
  it('builds the export and downloads the STL named after the project', async () => {
    start();
    $('#downloadStl', HTMLButtonElement).click();
    expect($('#downloadStl', HTMLButtonElement).disabled).toBe(true);
    expect(text('#exportStatus')).toBe('Building the STL…');
    await settle();
    const { job, settle: answer } = csg.last();
    expect(job).toMatchObject({ kind: 'mesh', quality: 'export' });
    answer({ result: meshResult({ quality: 'export', stl: new ArrayBuffer(684) }), ms: 120 });
    await settle();
    expect(downloads).toEqual([{ name: 'plate.stl', bytes: 684 }]);
    expect(text('#exportStatus')).toBe('plate.stl saved, built in 120 ms');
    expect($('#downloadStl', HTMLButtonElement).disabled).toBe(false);
  });

  it('blocks the export of a broken mesh and says why', async () => {
    start();
    timers.flush();
    csg.last().settle({ result: meshResult({ problems: [{ code: 'kit.mesh.open' }, { code: 'kit.mesh.inverted' }] }), ms: 5 });
    await settle();
    expect($('#meshBlocked', HTMLElement).hidden).toBe(false);
    expect(text('#meshBlocked')).toBe(
      'The mesh is not closed — a slicer would not print it. The mesh is inside out. The STL cannot be exported.',
    );
    expect($('#downloadStl', HTMLButtonElement).disabled).toBe(true);
  });
});

describe('3D view', () => {
  it('moves the camera to a preset', () => {
    start();
    $('[data-camera="back"]', HTMLButtonElement).click();
    $('[data-camera="front"]', HTMLButtonElement).click();
    expect(scene.cameras).toEqual(['back', 'front']);
  });

  it('works without a view (no WebGL) and without storage', () => {
    start([], { createScene: () => null, storage: null });
    timers.flush();
    expect(csg.meshJobs()).toHaveLength(1);
    $('[data-camera="iso"]', HTMLButtonElement).click();
  });
});

/** The open element card (the selected element's), its title, the titles of a group's list. */
const openRow = () => document.querySelector<HTMLElement>('.item-row.open');
const openTitle = () => openRow()?.querySelector('.item-title')?.textContent ?? null;
const headHints = () => [...document.querySelectorAll('.item-hint')].map((n) => n.textContent);
const titles = (list: string) => [...document.querySelectorAll(`#${list} .item-title`)].map((n) => n.textContent);

const press = (key: string, over: KeyboardEventInit = {}) =>
  document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...over }));
const holes = () => {
  const job = csg.last().job;
  return job.kind === 'mesh' ? job.state.holes : [];
};

describe('elements', () => {
  it('adds a hole, selects it and shows its card', () => {
    start();
    expect(document.querySelectorAll('.item-row')).toHaveLength(0);
    $('#addHole', HTMLButtonElement).click();
    expect(titles('holeList')).toEqual(['Hole 1']);
    expect(openRow()).not.toBeNull();
    expect(openTitle()).toBe('Hole 1');
    expect($('#element_diameter_n', HTMLInputElement).value).toBe('4');
    timers.flush();
    expect(holes()).toHaveLength(1);
  });

  it('edits the selected hole by its card and changes the rows with its kind', () => {
    start();
    $('#addHole', HTMLButtonElement).click();
    setInput('#element_x_n', '20');
    const kind = $('#element_holeKind', HTMLSelectElement);
    kind.value = 'keyhole';
    kind.dispatchEvent(new Event('change'));
    expect($('#element_keySlot', HTMLInputElement).closest('.row')?.hasAttribute('hidden')).toBe(false);
    expect($('#element_diameter', HTMLInputElement).closest('.row')?.hasAttribute('hidden')).toBe(true);
    timers.flush();
    expect(holes()[0]).toMatchObject({ x: 20, kind: 'keyhole' });
  });

  it('duplicates, hides and deletes from the list', () => {
    start();
    $('#addHole', HTMLButtonElement).click();
    $('.item-row [aria-label^="Duplicate"]', HTMLButtonElement).click();
    expect(openTitle()).toBe('Hole 2');
    const eye = document.querySelectorAll<HTMLInputElement>('.item-visible')[1];
    eye?.click();
    expect(document.querySelectorAll('.hidden-item')).toHaveLength(1);
    $('.item-row [aria-label="Delete: Hole 1"]', HTMLButtonElement).click();
    expect(titles('holeList')).toEqual(['Hole 1']);
  });

  it('gives each row and its buttons an id of the group and the element', () => {
    start();
    $('#addText', HTMLButtonElement).click();
    $('#addHole', HTMLButtonElement).click();
    expect([...document.querySelectorAll('.item-row')].map((row) => row.id)).toEqual(['text_t1', 'hole_h1']);
    expect([...document.querySelectorAll('#hole_h1 .item-head [id]')].map((b) => b.id)).toEqual([
      'hole_h1_visible',
      'hole_h1_duplicate',
      'hole_h1_remove',
    ]);
    $('#hole_h1_remove', HTMLButtonElement).click();
    expect(titles('holeList')).toEqual([]);
  });

  it('selects from the list', () => {
    start();
    $('#addHole', HTMLButtonElement).click();
    $('#addHole', HTMLButtonElement).click();
    $('.item-row[data-id="h1"] .item-name', HTMLButtonElement).click();
    expect(openTitle()).toBe('Hole 1');
    expect(openRow()?.dataset.id).toBe('h1');
  });
  it('puts each element into the group of its kind, the selected one open with its controls', () => {
    start();
    $('#addText', HTMLButtonElement).click();
    $('#addHole', HTMLButtonElement).click();
    $('#addHole', HTMLButtonElement).click();
    expect([titles('textList'), titles('imageList'), titles('holeList')]).toEqual([['Text 1'], [], ['Hole 1', 'Hole 2']]);
    expect([...document.querySelectorAll('.item-row.open')].map((r) => r instanceof HTMLElement && r.dataset.id)).toEqual(['h2']);
    expect($('#selectedControls', HTMLElement).closest('.item-row')).toBe(openRow());
    expect([text('#textsCount'), text('#imagesCount'), text('#holesCount')]).toEqual(['1 / 10', '0 / 8', '2 / 16']);
  });

  it('opens a closed card by its head and closes the open one, selecting and deselecting', () => {
    start();
    $('#addText', HTMLButtonElement).click();
    $('#addHole', HTMLButtonElement).click();
    $('.item-row[data-id="t1"] .item-name', HTMLButtonElement).click();
    expect(openTitle()).toBe('Text 1');
    expect($('.item-row[data-id="t1"] .item-name', HTMLButtonElement).getAttribute('aria-expanded')).toBe('true');
    $('.item-row[data-id="t1"] .item-name', HTMLButtonElement).click();
    expect(openRow()).toBeNull();
    expect($('#selectedControls', HTMLElement).closest('.item-row')).toBeNull();
    expect($('.item-row[data-id="t1"] .item-name', HTMLButtonElement).getAttribute('aria-expanded')).toBe('false');
  });

  it('shows a hint after the name: a text by its first line, a hole by its kind', () => {
    start();
    $('#addText', HTMLButtonElement).click();
    $('#addHole', HTMLButtonElement).click();
    expect(headHints()).toEqual(['Text', 'Round']);
    $('.item-row[data-id="t1"] .item-name', HTMLButtonElement).click();
    const area = $('#element_text', HTMLTextAreaElement);
    area.focus();
    area.value = 'Room 12\nKitchen';
    area.dispatchEvent(new Event('input'));
    expect(headHints()).toEqual(['Room 12', 'Round']);
    // typing does not rebuild the list: the field keeps its focus
    expect(document.activeElement).toBe(area);
  });

  it("disables a group's add button at its limit and enables it again below", () => {
    start();
    for (let i = 0; i < 10; i++) $('#addText', HTMLButtonElement).click();
    expect($('#addText', HTMLButtonElement).disabled).toBe(true);
    expect(text('#textsCount')).toBe('10 / 10');
    press('Delete');
    expect($('#addText', HTMLButtonElement).disabled).toBe(false);
  });

  it('scrolls the panel alone to the head of an element selected elsewhere', () => {
    start();
    $('#addHole', HTMLButtonElement).click();
    // jsdom lays nothing out: the panel ends at 844 px and every element head lies below it
    const panel = $('#panel', HTMLElement);
    Object.defineProperty(panel, 'scrollTop', { value: 0, writable: true });
    const rects = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this === panel) return DOMRect.fromRect({ x: 0, y: 300, width: 360, height: 544 });
      if (this.classList.contains('item-head')) return DOMRect.fromRect({ x: 0, y: 900, width: 360, height: 40 });
      return DOMRect.fromRect();
    });
    press('d', { ctrlKey: true });
    expect(panel.scrollTop).toBe(96);
    rects.mockRestore();
  });

  it('keeps the open card through a change of language', () => {
    start();
    $('#addHole', HTMLButtonElement).click();
    selectLocale('ru');
    expect(openTitle()).toBe('Отверстие 1');
    expect(text('#holesCard h2')).toBe('Отверстия 1 / 16');
    expect($('#selectedControls', HTMLElement).closest('.item-row')).toBe(openRow());
  });
});

describe('history', () => {
  it('undoes and redoes with the buttons and the keys, a slider drag being one step', () => {
    start();
    expect($('#undo', HTMLButtonElement).disabled).toBe(true);
    for (const value of ['110', '120', '130']) setInput('#plate_width', value, 'input');
    setInput('#plate_width', '130', 'change');
    $('#undo', HTMLButtonElement).click();
    expect($('#plate_width_n', HTMLInputElement).value).toBe('100');
    expect($('#redo', HTMLButtonElement).disabled).toBe(false);
    press('z', { ctrlKey: true, shiftKey: true });
    expect($('#plate_width_n', HTMLInputElement).value).toBe('130');
    press('z', { metaKey: true });
    expect($('#plate_width_n', HTMLInputElement).value).toBe('100');
    press('y', { ctrlKey: true });
    expect($('#plate_width_n', HTMLInputElement).value).toBe('130');
  });

  it('undoes with Ctrl+Z on a non-Latin keyboard layout', () => {
    start();
    setInput('#plate_width_n', '130');
    press('я', { code: 'KeyZ', ctrlKey: true });
    expect($('#plate_width_n', HTMLInputElement).value).toBe('100');
    press('н', { code: 'KeyY', ctrlKey: true });
    expect($('#plate_width_n', HTMLInputElement).value).toBe('130');
    $('#addHole', HTMLButtonElement).click();
    press('в', { code: 'KeyD', ctrlKey: true });
    expect(document.querySelectorAll('.item-row')).toHaveLength(2);
  });

  it('undoes with Ctrl+Z while a slider, a check box or a select has the focus', () => {
    start();
    setInput('#plate_width_n', '130');
    setInput('#plate_width_n', '140');
    setInput('#plate_width_n', '150');
    const keyOn = (selector: string) =>
      $(selector, HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    keyOn('#plate_width');
    expect($('#plate_width_n', HTMLInputElement).value).toBe('140');
    keyOn('#plate_kind');
    expect($('#plate_width_n', HTMLInputElement).value).toBe('130');
    keyOn('#snapping');
    expect($('#plate_width_n', HTMLInputElement).value).toBe('100');
  });

  it("leaves Ctrl+Z in a text or number field to the field's own undo", () => {
    start();
    setInput('#plate_width_n', '130');
    $('#plate_width_n', HTMLInputElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    expect($('#plate_width_n', HTMLInputElement).value).toBe('130');
  });

  it('undo of an added hole removes it and its selection', () => {
    start();
    $('#addHole', HTMLButtonElement).click();
    press('z', { ctrlKey: true });
    expect(document.querySelectorAll('.item-row')).toHaveLength(0);
    expect(openRow()).toBeNull();
  });
});

describe('keyboard', () => {
  it('nudges, duplicates, deletes and deselects the selected element', () => {
    start();
    $('#addHole', HTMLButtonElement).click();
    press('ArrowRight');
    press('ArrowUp', { shiftKey: true });
    expect($('#element_x_n', HTMLInputElement).value).toBe('0.5');
    expect($('#element_y_n', HTMLInputElement).value).toBe('5');
    press('d', { ctrlKey: true });
    expect(document.querySelectorAll('.item-row')).toHaveLength(2);
    press('Delete');
    expect(document.querySelectorAll('.item-row')).toHaveLength(1);
    $('.item-name', HTMLButtonElement).click();
    press('Escape');
    expect(openRow()).toBeNull();
  });

  it('leaves keys typed into a field alone', () => {
    start();
    $('#addHole', HTMLButtonElement).click();
    $('#element_x_n', HTMLInputElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    expect(document.querySelectorAll('.item-row')).toHaveLength(1);
  });
});

const outlines = () => csg.jobs.filter((j) => j.job.kind === 'outline').length;

describe('warnings and outline', () => {
  it('lists a warning with the element name and hides the card when it is gone', () => {
    start();
    $('#addHole', HTMLButtonElement).click();
    setInput('#element_x_n', '47');
    expect($('#warningsCard', HTMLElement).hidden).toBe(false);
    expect(text('#warningList li span')).toBe('Hole 1: only 1 mm of material to the edge; 2 mm or more holds better.');
    // the kit's message line: a warning in the warn colour, found by its code
    expect($('#warningList li[data-code="hole.nearEdge"]', HTMLElement).className).toBe('message warn');
    $('#warningList button', HTMLButtonElement).click();
    setInput('#element_x_n', '0');
    expect($('#warningsCard', HTMLElement).hidden).toBe(true);
  });

  it('asks the worker for the outline when the plate changes, not when an element does', () => {
    start();
    expect(outlines()).toBe(1);
    $('#addHole', HTMLButtonElement).click();
    expect(outlines()).toBe(1);
    setInput('#plate_rounding_n', '10');
    expect(outlines()).toBe(2);
  });

  it('switches the phone view between 2D and 3D', () => {
    start();
    $('.view-tabs [data-show="3d"]', HTMLButtonElement).click();
    expect($('#views', HTMLElement).dataset.show).toBe('3d');
  });
});

/** Picks a file in the hidden input as the browser would. */
function chooseFile(name: string) {
  const input = $('#imageFile', HTMLInputElement);
  Object.defineProperty(input, 'files', { value: [new File(['x'], name, { type: 'image/png' })], configurable: true });
  input.dispatchEvent(new Event('change'));
}

describe('images', () => {
  it('adds an image from a file, fitted to the plate, selected, its raster sent with the preview', async () => {
    start();
    chooseFile('logo.png');
    await settle();
    expect(openTitle()).toBe('Image 1');
    expect($('#element_size_n', HTMLInputElement).value).toBe('60');
    expect($('#element_height_n', HTMLInputElement).value).toBe('1.5');
    // the crop's own rows wait for the crop outline
    expect($('#element_threshold', HTMLInputElement).closest('.row')?.hasAttribute('hidden')).toBe(true);
    timers.flush();
    const job = csg.last().job;
    expect(job.kind === 'mesh' && job.rasters).toEqual([raster2x1]);
  });

  it('says when a file cannot be read', async () => {
    start();
    chooseFile('broken.png');
    await settle();
    expect($('#elementsStatus', HTMLElement).hidden).toBe(false);
    expect(text('#elementsStatus')).toBe('The picture could not be read: not a picture');
    expect(document.querySelectorAll('.item-row')).toHaveLength(0);
  });

  it('a duplicate shares the decoded picture: nothing to decode again', async () => {
    start();
    chooseFile('logo.png');
    await settle();
    $('.item-row [aria-label^="Duplicate"]', HTMLButtonElement).click();
    timers.flush();
    const preview = csg.last().job;
    expect(preview.kind === 'mesh' && preview.rasters).toEqual([raster2x1, raster2x1]);
    expect(decodes.size).toBe(0);
  });

  it('waits for every picture before an export', async () => {
    start();
    chooseFile('logo.png');
    await settle();
    $('#downloadStl', HTMLButtonElement).click();
    await settle();
    const job = csg.last().job;
    expect(job).toMatchObject({ kind: 'mesh', quality: 'export' });
    expect(job.kind === 'mesh' && job.rasters).toEqual([raster2x1]);
  });
});

describe('texts', () => {
  it('adds a text, waits for its font, then sends its raster with the preview', async () => {
    start();
    $('#addText', HTMLButtonElement).click();
    expect(openTitle()).toBe('Text 1');
    expect($('#element_text', HTMLTextAreaElement).value).toBe('Text');
    expect([...$('#element_text-font', HTMLSelectElement).options].map((o) => o.textContent)).toEqual([
      'Rubik',
      'Oswald',
      'PT Serif',
      'Comfortaa',
      'Marck Script',
      'Frank Ruhl Libre',
      'Lobster',
      'Playfair Display',
      'Russo One',
      'Rubik Bubbles',
      'Pacifico',
      'Bona Nova',
      'Press Start 2P',
    ]);
    // the font was asked for when the text was first drawn
    expect(loadedFonts.has('rubik')).toBe(true);
    await settle();
    timers.flush();
    const job = csg.last().job;
    expect(job.kind === 'mesh' && job.textRasters?.[0]?.width).toBe(10 * 8 * 4);
  });

  it('puts the focus into a new text, its words selected, so typing replaces them', () => {
    start();
    $('#addText', HTMLButtonElement).click();
    const area = $('#element_text', HTMLTextAreaElement);
    expect(document.activeElement).toBe(area);
    expect([area.selectionStart, area.selectionEnd]).toEqual([0, 'Text'.length]);
  });

  it('does not put the focus into a text that is selected or duplicated', () => {
    start();
    $('#addText', HTMLButtonElement).click();
    $('#addHole', HTMLButtonElement).click();
    $('.item-row[data-id="t1"] .item-name', HTMLButtonElement).click();
    expect(openTitle()).toBe('Text 1');
    expect(document.activeElement).not.toBe($('#element_text', HTMLTextAreaElement));
    $('#text_t1_duplicate', HTMLButtonElement).click();
    expect(openTitle()).toBe('Text 2');
    expect(document.activeElement).not.toBe($('#element_text', HTMLTextAreaElement));
  });

  it('steps the text size by 0.1 mm', () => {
    start();
    $('#addText', HTMLButtonElement).click();
    $('#element_text-size_inc', HTMLButtonElement).click();
    expect($('#element_text-size_n', HTMLInputElement).value).toBe('8.1');
    expect($('#element_text-size', HTMLInputElement).step).toBe('0.1');
  });

  it('rounds a raised text’s letters: the size up to half its height, the profile once above 0, one undo step each', () => {
    start();
    $('#addText', HTMLButtonElement).click();
    const row = (id: string) => $(`#${id}`, HTMLElement).closest('.row');
    expect(row('element_text-edgeSize')?.textContent).toContain('Letter edges');
    expect(row('element_text-edgeSize')?.hasAttribute('hidden')).toBe(false);
    expect(row('element_text-edgeProfile')?.hasAttribute('hidden')).toBe(true);
    // the text stands 1 mm high: its tops and its feet take half of it each
    expect($('#element_text-edgeSize', HTMLInputElement).max).toBe('0.5');
    setInput('#element_text-edgeSize_n', '0.5');
    expect(row('element_text-edgeProfile')?.hasAttribute('hidden')).toBe(false);
    expect([...$('#element_text-edgeProfile', HTMLSelectElement).options].map((o) => o.textContent)).toEqual(['Rounded', 'Chamfer 45°']);
    pick('#element_text-edgeProfile', 'chamfer');
    timers.flush();
    expect(csg.last().job).toMatchObject({ state: { texts: [{ edgeSize: 0.5, edgeProfile: 'chamfer' }] } });
    pick('#element_text-mode', 'engraved');
    expect(row('element_text-edgeSize')?.hasAttribute('hidden')).toBe(true);
    expect(row('element_text-edgeProfile')?.hasAttribute('hidden')).toBe(true);
    $('#undo', HTMLButtonElement).click();
    $('#undo', HTMLButtonElement).click();
    expect($('#element_text-edgeProfile', HTMLSelectElement).value).toBe('fillet');
    $('#undo', HTMLButtonElement).click();
    expect($('#element_text-edgeSize_n', HTMLInputElement).value).toBe('0');
  });

  it('shows the rows of the text’s kind and arc', async () => {
    start();
    $('#addText', HTMLButtonElement).click();
    const row = (id: string) => $(`#${id}`, HTMLElement).closest('.row');
    expect(row('element_text-depth')?.hasAttribute('hidden')).toBe(true);
    const mode = $('#element_text-mode', HTMLSelectElement);
    mode.value = 'engraved';
    mode.dispatchEvent(new Event('change'));
    expect(row('element_text-depth')?.hasAttribute('hidden')).toBe(false);
    expect(row('element_text-height')?.hasAttribute('hidden')).toBe(true);
    expect(row('element_text-arcRadius')?.hasAttribute('hidden')).toBe(true);
    $('#element_text-arc', HTMLInputElement).click();
    expect(row('element_text-arcRadius')?.hasAttribute('hidden')).toBe(false);
    expect($('#element_text-arcRadius_n', HTMLInputElement).value).toBe('50');
  });

  it('types into the text as one step per edit and warns about joined arc lines', () => {
    start();
    $('#addText', HTMLButtonElement).click();
    const area = $('#element_text', HTMLTextAreaElement);
    area.value = 'Kitchen\nDoor';
    area.dispatchEvent(new Event('input'));
    // a text area's change comes when it loses the focus (a new text has it)
    area.blur();
    area.dispatchEvent(new Event('change'));
    $('#element_text-arc', HTMLInputElement).click();
    expect(text('#warningList')).toContain('Text 1: an arc takes one line; the lines are joined.');
    $('#undo', HTMLButtonElement).click();
    $('#undo', HTMLButtonElement).click();
    expect($('#element_text', HTMLTextAreaElement).value).toBe('Text');
  });

  it('shows the warnings the worker found', async () => {
    start();
    $('#addText', HTMLButtonElement).click();
    timers.flush();
    csg.last().settle({ result: meshResult({ warnings: [{ code: 'text.thin', ids: ['t1'], spot: [0, 0] }] }), ms: 5 });
    await settle();
    expect(text('#warningList')).toContain('Text 1 has strokes thinner than 0.8 mm');
  });
});

const outlineJobs = () => csg.jobs.filter((j) => j.job.kind === 'outline');

describe('crop and rim', () => {
  it('crops around the elements: the size gives way to the padding, the outline job gets the rasters', async () => {
    start();
    $('#addText', HTMLButtonElement).click();
    await settle();
    const kind = $('#plate_kind', HTMLSelectElement);
    kind.value = 'crop';
    kind.dispatchEvent(new Event('change'));
    const row = (id: string) => $(`#${id}`, HTMLElement).closest('.row');
    expect(row('plate_width')?.hasAttribute('hidden')).toBe(true);
    expect(row('plate_padding')?.hasAttribute('hidden')).toBe(false);
    const job = outlineJobs().at(-1)?.job;
    expect(job?.kind === 'outline' && job.textRasters?.[0]?.width).toBe(10 * 8 * 4);
    expect($('#element_text-inOutline', HTMLInputElement).closest('.row')?.hasAttribute('hidden')).toBe(false);
  });

  it('asks again when an element of the crop moves, and shows the outline’s warnings', async () => {
    start();
    $('#addText', HTMLButtonElement).click();
    await settle();
    setInput('#plate_padding_n', '1');
    const kind = $('#plate_kind', HTMLSelectElement);
    kind.value = 'crop';
    kind.dispatchEvent(new Event('change'));
    const before = outlineJobs().length;
    setInput('#element_x_n', '10');
    expect(outlineJobs().length).toBe(before + 1);
    outlineJobs()
      .at(-1)
      ?.settle({
        result: { kind: 'outline', rings: [], warnings: [{ code: 'outline.islands', ids: [], params: { count: 2 }, spot: [0, 0] }] },
        ms: 1,
      });
    await settle();
    expect(text('#warningList')).toContain('The outline falls into 2 pieces');
  });

  it('shows the rim’s sizes only with the rim on', () => {
    start();
    const row = (id: string) => $(`#${id}`, HTMLElement).closest('.row');
    expect(row('plate_rimWidth')?.hasAttribute('hidden')).toBe(true);
    $('#plate_rim', HTMLInputElement).click();
    expect(row('plate_rimWidth')?.hasAttribute('hidden')).toBe(false);
    timers.flush();
    expect(csg.last().job).toMatchObject({ state: { plate: { rim: true } } });
  });
});

function pick(selector: string, value: string) {
  const select = $(selector, HTMLSelectElement);
  select.value = value;
  select.dispatchEvent(new Event('change'));
}
const magnetRow = (id: string) => $(`#${id}`, HTMLElement).closest('.row');
const layouts = () => [...$('#magnet_layout', HTMLSelectElement).options].map((o) => o.value);

describe('magnets card', () => {
  it('shows the number alone at none; with magnets, their sizes, the layouts of the number and the pocket', () => {
    start();
    expect([...$('#magnet_count', HTMLSelectElement).options].map((o) => o.textContent)).toEqual(['None', '1', '2', '3', '4']);
    for (const id of ['magnet_layout', 'magnet_diameter', 'magnet_thickness', 'magnet_fit', 'magnet_edge']) {
      expect(magnetRow(id)?.hasAttribute('hidden')).toBe(true);
    }
    expect($('#magnetPocket', HTMLElement).hidden).toBe(true);
    pick('#magnet_count', '4');
    for (const id of ['magnet_layout', 'magnet_diameter', 'magnet_thickness', 'magnet_fit', 'magnet_edge']) {
      expect(magnetRow(id)?.hasAttribute('hidden')).toBe(false);
    }
    expect(layouts()).toEqual(['corners', 'diamond', 'row', 'column']);
    expect($('#magnet_layout', HTMLSelectElement).value).toBe('corners');
    expect(text('#magnetPocket')).toBe('Pocket ⌀ 10.2 mm, 2.1 mm deep, open at the back.');
    setInput('#magnet_diameter_n', '12');
    expect(text('#magnetPocket')).toBe('Pocket ⌀ 12.2 mm, 2.1 mm deep, open at the back.');
    timers.flush();
    expect(csg.last().job).toMatchObject({ state: { magnets: { count: 4, layout: 'corners', diameter: 12 } } });
  });

  it('keeps the layout the new number has, else takes its first', () => {
    start();
    pick('#magnet_count', '3');
    pick('#magnet_layout', 'row');
    pick('#magnet_count', '4');
    expect($('#magnet_layout', HTMLSelectElement).value).toBe('row');
    pick('#magnet_count', '1');
    expect(layouts()).toEqual(['centre', 'top']);
    expect($('#magnet_layout', HTMLSelectElement).value).toBe('centre');
  });

  it('is one undo step a change, says to glue the magnets in and warns about a thin plate', () => {
    start();
    pick('#magnet_count', '2');
    expect(hints()).toContain('After printing, glue the magnets (2 × ⌀ 10 × 2 mm) into the pockets on the back.');
    setInput('#plate_thickness_n', '2.5');
    expect(text('#warningList li span')).toBe('The magnets need a plate at least 2.9 mm thick, to leave 0.8 mm over their pockets.');
    $('#undo', HTMLButtonElement).click();
    $('#undo', HTMLButtonElement).click();
    expect($('#magnet_count', HTMLSelectElement).value).toBe('0');
    expect(hints()).toEqual(['Print with the back on the bed; no supports needed.']);
  });

  it('seals the magnets in: their depth only then, a closed pocket, a pause in the hints, one undo step each', () => {
    start();
    pick('#magnet_count', '2');
    expect([...$('#magnet_mount', HTMLSelectElement).options].map((o) => o.textContent)).toEqual([
      'Glued in from the back',
      'Sealed (print pause)',
    ]);
    expect(magnetRow('magnet_cover')?.hasAttribute('hidden')).toBe(true);
    pick('#magnet_mount', 'sealed');
    expect(magnetRow('magnet_cover')?.hasAttribute('hidden')).toBe(false);
    expect($('#magnet_cover_n', HTMLInputElement).value).toBe('0.4');
    expect(text('#magnetPocket')).toBe('Closed pocket ⌀ 10.2 mm, 2.2 mm high, 0.4 mm over the back face.');
    expect(hints()).toContain(
      'Pause the print at Z = 2.6 mm (the first layer above it), put the magnets (2 × ⌀ 10 × 2 mm) into the pockets and resume.',
    );
    expect(hints().some((hint) => hint?.includes('glue'))).toBe(false);
    setInput('#magnet_cover_n', '0.8');
    expect(hints()).toContain(
      'Pause the print at Z = 3 mm (the first layer above it), put the magnets (2 × ⌀ 10 × 2 mm) into the pockets and resume.',
    );
    timers.flush();
    expect(csg.last().job).toMatchObject({ state: { magnets: { mount: 'sealed', cover: 0.8 } } });
    $('#undo', HTMLButtonElement).click();
    expect($('#magnet_cover_n', HTMLInputElement).value).toBe('0.4');
    $('#undo', HTMLButtonElement).click();
    expect($('#magnet_mount', HTMLSelectElement).value).toBe('glued');
    expect(magnetRow('magnet_cover')?.hasAttribute('hidden')).toBe(true);
  });

  it('translates its rows and layouts', () => {
    start(['ru']);
    pick('#magnet_count', '2');
    expect(text('#magnetsCard h2')).toBe('Магниты');
    expect([...$('#magnet_layout', HTMLSelectElement).options].map((o) => o.textContent)).toEqual(['В ряд', 'Столбиком', 'Верхние углы']);
  });
});

describe('cards', () => {
  it('give every control its own id', () => {
    start();
    $('#addText', HTMLButtonElement).click();
    const ids = [...document.querySelectorAll('[id]')].map((e) => e.id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });
});

function chooseKind(kind: string) {
  const select = $('#plate_kind', HTMLSelectElement);
  select.value = kind;
  select.dispatchEvent(new Event('change'));
}

describe('vignettes and own SVG', () => {
  it('shows the catalog, takes its first entry, and sends the silhouette once the SVG is in', async () => {
    start();
    await settle();
    chooseKind('vignette');
    expect($('#vignettePicker', HTMLElement).hidden).toBe(false);
    expect([...document.querySelectorAll('.vignette')].map((b) => b.getAttribute('aria-label'))).toEqual(['cartouche en', 'oval en']);
    expect($('.vignette[data-id="cartouche"]', HTMLElement).getAttribute('aria-selected')).toBe('true');
    await settle();
    const job = outlineJobs().at(-1)?.job;
    // 2:1 kept inside 100 × 60: 100 × 50
    expect(job?.kind === 'outline' && [job.silhouette?.width, job.silhouette?.height]).toEqual([100, 50]);
    $('.vignette[data-id="oval"]', HTMLButtonElement).click();
    expect($('.vignette[data-id="oval"]', HTMLElement).getAttribute('aria-selected')).toBe('true');
    timers.flush();
    expect(csg.last().job).toMatchObject({ state: { plate: { kind: 'vignette', vignette: 'oval' } } });
  });

  it('stretches the silhouette when proportions are not kept, and shows the frame rows', async () => {
    start();
    await settle();
    chooseKind('vignette');
    await settle();
    $('#plate_keepProportions', HTMLInputElement).click();
    await settle();
    const job = outlineJobs().at(-1)?.job;
    expect(job?.kind === 'outline' && [job.silhouette?.width, job.silhouette?.height]).toEqual([100, 60]);
    expect($('#plate_frameHeight', HTMLElement).closest('.row')?.hasAttribute('hidden')).toBe(false);
  });

  it('reads an own SVG into the plate, or says why not', async () => {
    start();
    const input = $('#svgFile', HTMLInputElement);
    const choose = (name: string) => {
      Object.defineProperty(input, 'files', { value: [new File(['<svg/>'], name)], configurable: true });
      input.dispatchEvent(new Event('change'));
    };
    choose('frame.svg');
    await settle();
    expect($('#plate_kind', HTMLSelectElement).value).toBe('svg');
    expect($('#svgChooser', HTMLElement).hidden).toBe(false);
    choose('frame.png');
    await settle();
    expect(text('#plateStatus')).toBe('The SVG could not be read: not an SVG');
  });
});

const hints = () => [...document.querySelectorAll('#printHints li')].map((li) => li.textContent);

describe('export card and warnings', () => {
  it('keeps the list buttons through an edit that does not change the lists, so a click that blurs a field lands', () => {
    start();
    $('#addHole', HTMLButtonElement).click();
    setInput('#element_x_n', '47');
    const row = $('.item-row .item-name', HTMLButtonElement);
    const show = $('#warningList button', HTMLButtonElement);
    setInput('#element_y_n', '1');
    expect(document.querySelector('.item-row .item-name')).toBe(row);
    expect(document.querySelector('#warningList button')).toBe(show);
  });

  it('gives the print hints and the colour changes of the flat reliefs', () => {
    start();
    expect(hints()).toEqual(['Print with the back on the bed; no supports needed.']);
    $('#plate_rim', HTMLInputElement).click();
    expect(hints()).toEqual([
      'Print with the back on the bed; no supports needed.',
      'Change filament at Z = 3 mm (the first layer above it).',
      'Change filament at Z = 4 mm (the first layer above it).',
    ]);
  });

  it('notes that images are a gradient', async () => {
    start();
    chooseFile('logo.png');
    await settle();
    expect(hints().at(-1)).toBe('Images are a gradient: a colour change across them gives bands, not a picture.');
  });

  it('lists a broken mesh among the warnings, without a place to show', async () => {
    start();
    timers.flush();
    csg.last().settle({ result: meshResult({ problems: [{ code: 'kit.mesh.empty' }] }), ms: 1 });
    await settle();
    const item = $('#warningList li[data-code="mesh.invalid"]', HTMLElement);
    expect(item.textContent).toBe('The part is empty. The STL cannot be exported.');
    expect(item.querySelector('button')).toBeNull();
    // it blocks the export: a blocker's colour
    expect(item.className).toBe('message bad');
  });

  it('shows a bar over the 3D view once a build or an outline has run a while, never for a quick one', async () => {
    start();
    const bar = $('#buildProgress', HTMLElement);
    const answerOutlines = async () => {
      for (const job of outlineJobs()) job.settle(null);
      await settle();
    };
    await answerOutlines();
    // the first preview, at once
    timers.run(0);
    expect(bar.hidden).toBe(true);
    timers.run(PROGRESS_DELAY_MS);
    expect(bar.hidden).toBe(false);
    csg.last().settle({ result: meshResult(), ms: 1 });
    await settle();
    timers.run(0);
    expect(bar.hidden).toBe(true);
    // a quick build ends before the delay: nothing is left to show the bar
    setInput('#plate_width', '120');
    await answerOutlines();
    timers.run(PREVIEW_DELAY_MS);
    csg.last().settle({ result: meshResult(), ms: 1 });
    await settle();
    timers.run(PROGRESS_DELAY_MS);
    expect(bar.hidden).toBe(true);
    // the outline (a crop's new edges) alone, before its preview starts
    setInput('#plate_width', '130');
    timers.run(PROGRESS_DELAY_MS);
    expect(bar.hidden).toBe(false);
    await answerOutlines();
    timers.run(0);
    expect(bar.hidden).toBe(true);
    $('#downloadStl', HTMLButtonElement).click();
    expect($('#exportProgress', HTMLElement).hidden).toBe(false);
  });
});

class RefusingStorage extends MemoryStorage {
  refuse = true;
  error: Error = new DOMException('quota', 'QuotaExceededError');
  override setItem(key: string, value: string) {
    if (this.refuse) throw this.error;
    super.setItem(key, value);
  }
}

describe('projects, presets, storage', () => {
  it('opens the first preset on a first visit', () => {
    storage = new MemoryStorage();
    start();
    expect($('#projectName', HTMLInputElement).value).toBe('Door sign');
    expect(document.querySelectorAll('.item-row')).toHaveLength(3);
  });

  it('keeps the project across a reload, saved after a pause', () => {
    start();
    setInput('#plate_width_n', '140');
    expect(loadSettings(storage).project?.plate.width).toBe(100);
    timers.flush();
    expect(loadSettings(storage).project?.plate.width).toBe(140);
    stop();
    document.body.innerHTML = body;
    start();
    expect($('#plate_width_n', HTMLInputElement).value).toBe('140');
  });

  it('says when the browser does not keep the project, and why, until a save works', () => {
    const refusing = new RefusingStorage();
    storage = refusing;
    start();
    setInput('#plate_width_n', '120');
    timers.flush();
    const banner = $('#storageBanner', HTMLElement);
    expect(banner.hidden).toBe(false);
    expect(banner.textContent).toBe(
      'Your latest changes are not kept in this browser: its storage is full. Delete presets you no longer need, or save the project to a file with ⬇️.',
    );
    expect(banner.classList.contains('bad')).toBe(false);
    refusing.error = new Error('denied');
    setInput('#plate_width_n', '125');
    timers.flush();
    expect(banner.textContent).toBe(
      'This browser does not keep your project: its storage is unavailable (a private window or blocked site data). Save the project to a file with ⬇️ before closing the page.',
    );
    expect(banner.classList.contains('bad')).toBe(true);
    refusing.refuse = false;
    setInput('#plate_width_n', '130');
    timers.flush();
    expect($('#storageBanner', HTMLElement).hidden).toBe(true);
  });

  it('saves the project file named after the project and reads one back', async () => {
    start();
    setInput('#projectName', 'Front door');
    $('#saveProject', HTMLButtonElement).click();
    expect(downloads.at(-1)?.name).toBe('front-door.plate.json');
    const file = new File(
      [
        JSON.stringify({
          app: 'plate-builder',
          version: 1,
          state: { ...defaultState(), name: 'Gate', plate: { ...defaultState().plate, width: 77 } },
        }),
      ],
      'gate.plate.json',
    );
    const input = $('#projectFile', HTMLInputElement);
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change'));
    await settle();
    expect($('#projectName', HTMLInputElement).value).toBe('Gate');
    expect($('#plate_width_n', HTMLInputElement).value).toBe('77');
    // undo brings the project back that was open before
    $('#undo', HTMLButtonElement).click();
    expect($('#projectName', HTMLInputElement).value).toBe('Front door');
  });

  it('refuses a foreign or broken file with a message', async () => {
    start();
    const input = $('#projectFile', HTMLInputElement);
    const tryFile = async (content: string) => {
      Object.defineProperty(input, 'files', { value: [new File([content], 'x.json')], configurable: true });
      input.dispatchEvent(new Event('change'));
      await settle();
      return text('#projectStatus');
    };
    expect(await tryFile('{"app":"other"}')).toBe('This file is not a project of this app.');
    expect(await tryFile('{broken')).toBe('This file is not a readable project.');
    expect($('#plate_width_n', HTMLInputElement).value).toBe('100');
  });

  it('opens the presets dialog from the top bar and closes it by its button, Esc and the backdrop', () => {
    start();
    const opener = $('#presetsOpen', HTMLButtonElement);
    const dialog = $('#presets', HTMLElement);
    expect(dialog.hidden).toBe(true);
    for (const close of [
      () => $('#presetsClose', HTMLButtonElement).click(),
      () => press('Escape'),
      () => dialog.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    ]) {
      opener.click();
      expect(dialog.hidden).toBe(false);
      expect(opener.getAttribute('aria-expanded')).toBe('true');
      close();
      expect(dialog.hidden).toBe(true);
      expect(document.activeElement).toBe(opener);
    }
    // a click inside the box is not one on the backdrop
    opener.click();
    $('#presetsTitle', HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(dialog.hidden).toBe(false);
  });

  it('Esc in the open dialog closes only the dialog, the selection stays', () => {
    start();
    $('#addHole', HTMLButtonElement).click();
    $('#presetsOpen', HTMLButtonElement).click();
    press('Escape');
    expect($('#presets', HTMLElement).hidden).toBe(true);
    expect(openTitle()).toBe('Hole 1');
  });

  it('names the project on the presets button of the top bar', () => {
    storage = new MemoryStorage();
    start();
    expect(text('#presetsOpen')).toBe('Door sign');
    expect($('#presetsOpen', HTMLButtonElement).getAttribute('aria-label')).toBe('Presets: Door sign');
    setInput('#projectName', 'Gate');
    expect(text('#presetsOpen')).toBe('Gate');
  });

  it('opens a built-in preset from the dialog, closing it, and marks it changed once edited', () => {
    start();
    $('#presetsOpen', HTMLButtonElement).click();
    expect([...document.querySelectorAll('.preset-group')].map((h) => h.textContent)).toEqual(['My presets', 'Built-in']);
    expect([...document.querySelectorAll('.preset-row[data-ref^="b:"] .preset-name')].map((r) => r.textContent)).toEqual(
      BUILT_IN_PRESETS.map((p) => staticText(messages.en, `preset.${p.id}.name`)),
    );
    $('.preset-row[data-ref="b:medal"] .preset-pick', HTMLButtonElement).click();
    expect($('#presets', HTMLElement).hidden).toBe(true);
    expect($('#projectName', HTMLInputElement).value).toBe('Medal');
    expect($('.preset-row[data-ref="b:medal"] .preset-pick', HTMLElement).getAttribute('aria-current')).toBe('true');
    expect(document.querySelector('.preset-changed')).toBeNull();
    setInput('#plate_thickness_n', '4');
    expect($('.preset-row[data-ref="b:medal"] .preset-changed', HTMLElement).textContent).toBe('changed');
  });

  it('New opens an empty rectangle plate, one undo step', () => {
    storage = new MemoryStorage();
    start();
    const first = $('.topbar-tools button', HTMLButtonElement);
    expect(first.id).toBe('newPlate');
    expect(first.getAttribute('aria-label')).toBe('New plate');
    first.click();
    expect($('#projectName', HTMLInputElement).value).toBe('New plate');
    expect($('#plate_kind', HTMLSelectElement).value).toBe('rectangle');
    expect([$('#plate_width_n', HTMLInputElement).value, $('#plate_height_n', HTMLInputElement).value]).toEqual(['100', '60']);
    expect(document.querySelectorAll('.item-row')).toHaveLength(0);
    $('#undo', HTMLButtonElement).click();
    expect($('#projectName', HTMLInputElement).value).toBe('Door sign');
  });

  it('saves, renames, opens and deletes a user preset, kept in storage', () => {
    start();
    setInput('#plate_width_n', '111');
    $('#savePreset', HTMLButtonElement).click();
    expect(loadSettings(storage).presets.map((p) => [p.id, p.name, p.state.plate.width])).toEqual([['u1', 'plate', 111]]);
    const name = $('.preset-row[data-ref="u:u1"] input', HTMLInputElement);
    name.value = 'Wide';
    name.dispatchEvent(new Event('change'));
    expect(loadSettings(storage).presets[0]?.name).toBe('Wide');
    setInput('#plate_width_n', '50');
    $('.preset-row[data-ref="u:u1"] .preset-open', HTMLButtonElement).click();
    expect($('#plate_width_n', HTMLInputElement).value).toBe('111');
    // a destructive action in two taps: 🗑 asks, a second tap deletes
    $('#presetsOpen', HTMLButtonElement).click();
    const remove = () => $('.preset-row[data-ref="u:u1"] .preset-delete', HTMLButtonElement);
    remove().click();
    expect(remove().textContent).toBe('Delete?');
    expect(loadSettings(storage).presets).toHaveLength(1);
    remove().click();
    expect(loadSettings(storage).presets).toEqual([]);
    expect(document.querySelector('.preset-row[data-ref^="u:"]')).toBeNull();
  });

  it('decodes the pictures of a stored project before building them, and builds again once in', async () => {
    const state = defaultState();
    saveSettings(storage, { ...DEFAULT_SETTINGS, project: { ...state, images: [{ ...defaultImage(state, PNG, 2, 1), id: 'i1' }] } });
    start();
    timers.flush();
    const first = csg.last().job;
    expect(first.kind === 'mesh' && first.rasters).toEqual([null]);
    decodes.get(PNG)?.(raster2x1);
    await settle();
    timers.flush();
    const second = csg.last().job;
    expect(second.kind === 'mesh' && second.rasters).toEqual([raster2x1]);
  });
});

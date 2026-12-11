// Browser smoke of the real app: the plate built by the worker and shown in
// 3D, every primitive outline, slider extremes, a real STL download,
// language detection and memory, RTL, no horizontal scroll on a phone, no
// console errors. With --preview it runs against a fresh production build
// and also checks that the service worker makes the app work offline.
//
//   npm run smoke               # dev server
//   npm run smoke -- --preview  # production build + offline check
//   npm run smoke -- --shots    # also saves shots/<viewport>-<locale>.png
//   npm run smoke -- --measure  # also times images on small and large plates
//
// Prints one line per step; exits 1 on the first failed step or on any
// console error. New checks are new steps here, not new scripts.

import { binaryStl, check, download, launch, offline, parseArgs, VIEWPORTS } from './lib/harness.mjs';

const flags = parseArgs(process.argv.slice(2));
const preview = flags.has('preview');
const shots = flags.has('shots');
// --measure: the image timings of plan M3 (preview and export of a 512 px image on 100 × 60 and 300 × 300)
const measure = flags.has('measure');
const launched = await launch({ preview });
/**
 * Every step starts from the plain default plate, as a returning visitor
 * with an empty project would (a first visit opens the first preset: its own
 * step). `{}` is a project that sanitising turns into the default.
 */
const BLANK = { 'plate-builder': JSON.stringify({ version: 2, settings: { locale: null, project: {}, presets: [] } }) };
const app = {
  ...launched,
  open: (options = {}) => launched.open({ storage: BLANK, ...options }),
  first: (options = {}) => launched.open(options),
};

const { step } = launched;

/** Waits until the build after the last edit is shown; returns the size line and the worker's time. */
async function built(page, before = '') {
  // read in the same moment as the wait: a next build may start right after
  const handle = await page.waitForFunction(
    (old) => {
      const status = document.querySelector('#status')?.textContent ?? '';
      const info = document.querySelector('#meshInfo')?.textContent ?? '';
      const ms = status.match(/built in (\d+) ms/);
      return ms && info !== '' && info !== old ? { info, ms: Number(ms[1]) } : null;
    },
    before,
    { timeout: 20000 },
  );
  return handle.jsonValue();
}

/** Where a plate point is on the page in the 2D view, from the transform the editor publishes (data-view). */
async function plateToPage(page, [x, y]) {
  const box = await page.locator('#view2d').boundingBox();
  const [scale, cx, cy] = (await page.locator('#view2d').getAttribute('data-view')).split(' ').map(Number);
  return [box.x + cx + x * scale, box.y + cy - y * scale, scale];
}

/** A mouse drag between plate points, in steps. */
async function mouseDrag(page, from, to, { shift = false } = {}) {
  const [x0, y0] = await plateToPage(page, from);
  const [x1, y1] = await plateToPage(page, to);
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  if (shift) await page.keyboard.down('Shift');
  await page.mouse.move(x1, y1, { steps: 6 });
  await page.mouse.up();
  if (shift) await page.keyboard.up('Shift');
}

/**
 * Test pictures drawn in the page: a PNG disc fading out on a transparent
 * ground, or a JPEG of soft noise like a photo. Returns a file for setInputFiles.
 */
async function testPicture(page, kind, width = 512, height = 512) {
  const base64 = await page.evaluate(
    async ([type, w, h]) => {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (type === 'png') {
        const g = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
        g.addColorStop(0, 'rgba(255,255,255,1)');
        g.addColorStop(0.7, 'rgba(120,120,120,1)');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, w, h);
      } else {
        const img = ctx.createImageData(w, h);
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const v = 128 + 60 * Math.sin(x / 17) * Math.cos(y / 23) + 40 * Math.sin((x + y) / 7);
            img.data.set([v, v * 0.9, v * 0.8, 255], (y * w + x) * 4);
          }
        }
        ctx.putImageData(img, 0, 0);
      }
      const blob = await new Promise((r) => canvas.toBlob(r, type === 'png' ? 'image/png' : 'image/jpeg', 0.9));
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let s = '';
      for (const b of bytes) s += String.fromCharCode(b);
      return btoa(s);
    },
    [kind, width, height],
  );
  return {
    name: `test.${kind === 'png' ? 'png' : 'jpg'}`,
    mimeType: kind === 'png' ? 'image/png' : 'image/jpeg',
    buffer: Buffer.from(base64, 'base64'),
  };
}

/** An SVG file of the given body, 200 × 100 units. */
const svgFile = (body) => ({
  name: 'frame.svg',
  mimeType: 'image/svg+xml',
  buffer: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100">${body}</svg>`),
});

/** Clicks the download and returns the worker's time of the export. */
async function exportMs(page) {
  const before = await page.locator('#exportStatus').textContent();
  await download(page, '#downloadStl', { timeout: 180000 });
  await page.waitForFunction(
    (old) =>
      /saved/.test(document.querySelector('#exportStatus')?.textContent ?? '') &&
      document.querySelector('#exportStatus')?.textContent !== old,
    before,
  );
  return Number((await page.locator('#exportStatus').textContent()).match(/(\d+) ms/)[1]);
}

const fieldValue = async (page, id) => Number(await page.locator(`#${id}_n`).inputValue());

/** Waits until the shown build has this size line's start (a later build may land first). */
async function builtAs(page, prefix) {
  await page.waitForFunction(
    (p) =>
      (document.querySelector('#meshInfo')?.textContent ?? '').startsWith(p) &&
      /built in/.test(document.querySelector('#status')?.textContent ?? ''),
    prefix,
    { timeout: 20000 },
  );
  return page.locator('#meshInfo').textContent();
}

/** Sets a range control through its exact number field. */
async function setNumber(page, id, value) {
  await page.fill(`#${id}_n`, String(value));
  await page.locator(`#${id}_n`).dispatchEvent('change');
}

await app.run(
  async () => {
    for (const [name, viewport] of Object.entries(VIEWPORTS)) {
      await step(`English by default, the plate is built and shown in 3D (${name})`, async () => {
        const { page, context } = await app.open({ locale: 'de-DE', viewport });
        check((await page.locator('.brand').textContent()) === 'Plate Builder', 'brand is not English');
        const { info, ms } = await built(page);
        check(info.startsWith('100 × 60 × 3 mm'), `unexpected size: ${info}`);
        const editor = await page.locator('#view2d').boundingBox();
        check(editor && editor.width > 200 && editor.height > 200, 'the 2D view has no room');
        // a phone shows one view at a time
        if (name === 'phone') await page.click('.view-tabs [data-show="3d"]');
        const canvas = await page.locator('#view3d').boundingBox();
        check(canvas && canvas.width > 200 && canvas.height > 200, 'the 3D view has no room');
        for (const camera of ['front', 'back', 'iso']) await page.click(`[data-camera="${camera}"]`);
        console.log(`    first build: ${ms} ms in the worker; ${info}`);
        await context.close();
      });
    }

    await step('the 3D view on a phone fits a wide plate to its width, the first time it shows', async () => {
      const { page, context } = await app.open({ viewport: VIEWPORTS.phone });
      let { info } = await built(page);
      // the keychain: much wider than high, in a view much higher than wide
      await page.click('#presetsOpen');
      await page.click('.preset-row[data-ref="b:keychain"] .preset-pick');
      ({ info } = await built(page, info));
      await page.click('#sheetClose');
      await page.click('.view-tabs [data-show="3d"]');
      // two frames for the renderer to take the new size
      await page.waitForTimeout(300);
      const shot = (await page.locator('#view3d').screenshot()).toString('base64');
      // the plate is light, the page and the grid dark: no light pixel in the outer columns
      const touches = await page.evaluate(async (png) => {
        const image = new Image();
        image.src = `data:image/png;base64,${png}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 0, 0);
        const light = (x) => {
          const { data } = ctx.getImageData(x, 0, 3, image.height);
          for (let i = 0; i < data.length; i += 4) if (data[i] + data[i + 1] + data[i + 2] > 450) return true;
          return false;
        };
        return { left: light(0), right: light(image.width - 3) };
      }, shot);
      check(!touches.left && !touches.right, `the plate runs off the 3D view: ${JSON.stringify(touches)}`);
      if (shots) await page.screenshot({ path: 'shots/phone-3d-keychain.png' });
      await context.close();
    });

    await step('every primitive outline builds a valid mesh', async () => {
      const { page, context } = await app.open();
      let { info } = await built(page);
      for (const kind of ['ellipse', 'triangle', 'polygon', 'star', 'heart', 'shield', 'tag', 'rectangle']) {
        await page.selectOption('#plate_kind', kind);
        // the size stays, the triangle count changes: wait for any new line
        ({ info } = await built(page, info));
        check(info.startsWith('100 × 60 × 3 mm'), `${kind}: unexpected size ${info}`);
        check(await page.locator('#meshBlocked').isHidden(), `${kind}: the mesh is blocked`);
      }
      await context.close();
    });

    await step('slider extremes', async () => {
      const { page, context } = await app.open();
      let { info } = await built(page);
      const cases = [
        ['plate_width', 300, '300 × 60 × 3 mm'],
        ['plate_height', 300, '300 × 300 × 3 mm'],
        ['plate_thickness', 20, '300 × 300 × 20 mm'],
        ['plate_rounding', 150, '300 × 300 × 20 mm'],
        ['plate_width', 10, '10 × 300 × 20 mm'],
        ['plate_height', 10, '10 × 10 × 20 mm'],
        ['plate_thickness', 0.6, '10 × 10 × 0.6 mm'],
      ];
      for (const [id, value, size] of cases) {
        await setNumber(page, id, value);
        ({ info } = await built(page, info));
        check(info.startsWith(size), `${id} = ${value}: ${info}`);
        check(await page.locator('#meshBlocked').isHidden(), `${id} = ${value}: the mesh is blocked`);
      }
      for (const kind of ['star', 'polygon', 'heart']) {
        await page.selectOption('#plate_kind', kind);
        ({ info } = await built(page, info));
        check(await page.locator('#meshBlocked').isHidden(), `${kind} at 10 × 10 with full rounding: the mesh is blocked`);
      }
      await context.close();
    });

    await step('− and + step by a click and repeat while held, each one undo step', async () => {
      const { page, context } = await app.open();
      await built(page);
      const width = async () => Number(await page.inputValue('#plate_width_n'));
      await page.click('#plate_width_inc');
      check((await width()) === 100.5, `a click stepped to ${await width()}`);
      const box = await page.locator('#plate_width_inc').boundingBox();
      check(box, 'no + beside the width');
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(1000);
      await page.mouse.up();
      const held = await width();
      check(held >= 102.5, `a hold of 1 s stepped only to ${held}`);
      await page.click('#undo');
      check((await width()) === 100.5, `undo after a hold went to ${await width()}, not to before it`);
      await page.click('#undo');
      check((await width()) === 100, `undo after a click went to ${await width()}`);
      await context.close();
    });

    await step('each hole kind: add, drag, scale, turn, undo (desktop)', async () => {
      const { page, context } = await app.open();
      let { info } = await built(page);
      await page.uncheck('#snapping');
      for (const kind of ['round', 'slot', 'countersunk', 'keyhole']) {
        await page.click('#addHole');
        await page.selectOption('#element_holeKind', kind);
        // a keyhole needs a thicker plate; the warning says so, the mesh still builds
        await mouseDrag(page, [0, 0], [-20, 10]);
        check(Math.abs((await fieldValue(page, 'element_x')) + 20) < 0.3, `${kind}: drag did not move it`);
        // the top right corner of a round hole's box is at (r, r) from its centre
        if (kind === 'round') {
          await mouseDrag(page, [-18, 12], [-16, 14]);
          check((await fieldValue(page, 'element_diameter')) > 5, `round: the corner did not scale it`);
        }
        if (kind === 'slot') {
          // the rotation handle: 28 px above the top edge's middle
          const [, , scale] = await plateToPage(page, [0, 0]);
          const width = await fieldValue(page, 'element_width');
          const above = width / 2 + 28 / scale;
          await mouseDrag(page, [-20, 10 + above], [-20 - 30, 10], { shift: true });
          check((await fieldValue(page, 'element_rotation')) === 90, `slot: turned to ${await fieldValue(page, 'element_rotation')}`);
        }
        ({ info } = await built(page, info));
        check(await page.locator('#meshBlocked').isHidden(), `${kind}: the mesh is blocked`);
        await page.click('#undo');
        if (kind === 'round' || kind === 'slot') await page.click('#undo');
        check(
          Math.abs(await fieldValue(page, 'element_x')) < 1e-9,
          `${kind}: undo did not bring it back (x = ${await fieldValue(page, 'element_x')})`,
        );
        // move it out of the way of the next one
        await page.fill('#element_y_n', String(-20));
        await page.locator('#element_y_n').dispatchEvent('change');
        await page.fill('#element_x_n', String(-40 + 25 * ['round', 'slot', 'countersunk', 'keyhole'].indexOf(kind)));
        await page.locator('#element_x_n').dispatchEvent('change');
      }
      check((await page.locator('.item-row').count()) === 4, 'four holes in the list');
      await page.fill('#plate_thickness_n', '6');
      await page.locator('#plate_thickness_n').dispatchEvent('change');
      ({ info } = await built(page, info));
      check(await page.locator('#meshBlocked').isHidden(), 'four holes: the mesh is blocked');
      await page.click('[data-camera="back"]');
      if (shots) await page.screenshot({ path: 'shots/holes-desktop.png' });
      console.log(`    four holes: ${info}`);
      await context.close();
    });

    await step('a touch drag on a phone moves a hole', async () => {
      const { page, context } = await app.open({ viewport: VIEWPORTS.phone });
      await built(page);
      await page.click('#addHole');
      const [x0, y0] = await plateToPage(page, [0, 0]);
      const [x1, y1] = await plateToPage(page, [15, -10]);
      const canvas = page.locator('#view2d');
      const touch = (type, x, y) =>
        canvas.dispatchEvent(type, { pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y, bubbles: true });
      await touch('pointerdown', x0, y0);
      for (let i = 1; i <= 5; i++) await touch('pointermove', x0 + ((x1 - x0) * i) / 5, y0 + ((y1 - y0) * i) / 5);
      await touch('pointerup', x1, y1);
      const [x, y] = [await fieldValue(page, 'element_x'), await fieldValue(page, 'element_y')];
      check(Math.abs(x - 15) < 0.5 && Math.abs(y + 10) < 0.5, `touch drag landed at ${x}, ${y}`);
      if (shots) await page.screenshot({ path: 'shots/phone-2d.png' });
      await context.close();
    });

    await step('images: a transparent PNG and a JPEG, every parameter at its extremes', async () => {
      const { page, context } = await app.open();
      let { info } = await built(page);
      await page.setInputFiles('#imageFile', await testPicture(page, 'png'));
      ({ info } = await built(page, info));
      check((await page.locator('.item-row').count()) === 1, 'the PNG did not become an image');
      check(await page.locator('#selectedThumb').isVisible(), 'no height picture in the card');
      // the disc rises 1.5 mm over the 3 mm base
      check(info.includes('× 4.5 mm'), `PNG relief: ${info}`);
      const cases = [
        ['element_height', 10],
        ['element_height', 0.1],
        ['element_size', 300],
        ['element_size', 5],
        ['element_black', 254],
        ['element_black', 0],
        ['element_white', 1],
        ['element_blur', 5],
        ['element_rotation', 359],
      ];
      for (const [id, value] of cases) {
        await setNumber(page, id, value);
        ({ info } = await built(page, info).catch(() => ({ info })));
        check(await page.locator('#meshBlocked').isHidden(), `${id} = ${value}: the mesh is blocked`);
      }
      await page.check('#element_invert');
      await page.setInputFiles('#imageFile', await testPicture(page, 'jpeg', 640, 480));
      ({ info } = await built(page, info));
      check((await page.locator('.item-row').count()) === 2, 'the JPEG did not become an image');
      check(await page.locator('#meshBlocked').isHidden(), 'two images: the mesh is blocked');
      if (shots) await page.screenshot({ path: 'shots/images-desktop.png' });
      const ms = await exportMs(page);
      console.log(`    two images: ${info}; export ${ms} ms`);
      await context.close();
    });

    if (measure) {
      await step('measure: one 512 px image on 100 × 60 and on 300 × 300', async () => {
        const { page, context } = await app.open();
        let { info } = await built(page);
        await page.setInputFiles('#imageFile', await testPicture(page, 'jpeg'));
        for (const [w, h, size] of [
          [100, 60, 55],
          [300, 300, 290],
        ]) {
          await setNumber(page, 'plate_width', w);
          await setNumber(page, 'plate_height', h);
          // a click on the open card's name would fold it
          if (!(await page.locator('#element_size_n').isVisible())) await page.click('.item-name');
          await setNumber(page, 'element_size', size);
          const result = await built(page, info);
          info = result.info;
          const ms = await exportMs(page);
          console.log(`    ${w} × ${h}, image ${size} mm: preview ${result.ms} ms (${info}); export ${ms} ms`);
        }
        await context.close();
      });

      await step('measure: the reference plate (100 × 60, an image, two texts) and the worst case (8 images on 300 × 300)', async () => {
        const { page, context } = await app.open();
        let { info } = await built(page);
        await page.setInputFiles('#imageFile', await testPicture(page, 'jpeg'));
        ({ info } = await built(page, info));
        if (!(await page.locator('#element_size_n').isVisible())) await page.click('.item-name');
        await setNumber(page, 'element_size', 50);
        for (const y of [22, -22]) {
          await page.click('#addText');
          await setNumber(page, 'element_y', y);
          ({ info } = await built(page, info));
        }
        const reference = await built(page, '').catch(() => ({ info, ms: NaN }));
        console.log(`    reference: preview ${reference.ms} ms (${info}); export ${await exportMs(page)} ms`);
        // eight 100 mm photos tiling a 300 × 300 plate
        await setNumber(page, 'plate_width', 300);
        await setNumber(page, 'plate_height', 300);
        for (let k = 0; k < 7; k++) await page.setInputFiles('#imageFile', await testPicture(page, 'jpeg'));
        const images = page.locator('.item-row[data-id^="i"] .item-name');
        for (let k = 0; k < 8; k++) {
          await images.nth(k).click();
          await setNumber(page, 'element_size', 100);
          await setNumber(page, 'element_x', -100 + 100 * (k % 3));
          await setNumber(page, 'element_y', 100 - 100 * Math.floor(k / 3));
        }
        info = await builtAs(page, '300 × 300');
        const started = Date.now();
        const ms = await exportMs(page);
        console.log(`    8 images on 300 × 300: ${info}; export ${ms} ms in the worker, ${Date.now() - started} ms from the click`);
        await context.close();
      });
    }

    await step('texts: typed at once, two lines in each font, Cyrillic, Hebrew, raised, engraved, on an arc', async () => {
      const { page, context } = await app.open();
      let { info } = await built(page);
      await page.click('#addText');
      // the font loads first: the text is built only then, 1 mm over the 3 mm base
      ({ info } = await built(page, info));
      check(info.includes('× 4 mm'), `raised text: ${info}`);
      // a new text has the focus, its words selected: the keys replace them
      await page.keyboard.type('Room 12');
      const typed = await page.inputValue('#element_text');
      check(typed === 'Room 12', `typed into a new text: ${JSON.stringify(typed)}`);
      const setText = async (value) => {
        await page.fill('#element_text', value);
        await page.locator('#element_text').dispatchEvent('change');
      };
      await setText('Kitchen\nКухня');
      ({ info } = await built(page, info));
      const fonts = ['oswald', 'ptSerif', 'comfortaa', 'marckScript', 'frankRuhl'];
      const later = ['lobster', 'playfair', 'russoOne', 'rubikBubbles', 'pacifico', 'bonaNova', 'pressStart'];
      for (const font of [...fonts, ...later, 'rubik']) {
        await page.selectOption('#element_text-font', font);
        ({ info } = await built(page, info));
        check(info.includes('× 4 mm') && (await page.locator('#meshBlocked').isHidden()), `${font}: ${info}`);
      }
      await setText('שלום 12');
      ({ info } = await built(page, info));
      check(await page.locator('#meshBlocked').isHidden(), 'Hebrew: the mesh is blocked');
      // the later fonts with Hebrew of their own
      for (const font of ['rubikBubbles', 'bonaNova', 'rubik']) {
        await page.selectOption('#element_text-font', font);
        ({ info } = await built(page, info));
        check(await page.locator('#meshBlocked').isHidden(), `${font}, Hebrew: ${info}`);
      }
      await page.selectOption('#element_text-mode', 'engraved');
      ({ info } = await built(page, info));
      check(info.includes('× 3 mm'), `engraved text: ${info}`);
      await page.selectOption('#element_text-mode', 'raised');
      await setText('PLATE BUILDER');
      await page.check('#element_text-arc');
      await setNumber(page, 'element_text-arcRadius', 25);
      ({ info } = await built(page, info));
      check(info.includes('× 4 mm') && (await page.locator('#meshBlocked').isHidden()), `arc text: ${info}`);
      await page.selectOption('#element_text-arcSide', 'inside');
      ({ info } = await built(page, info));
      check(await page.locator('#meshBlocked').isHidden(), 'inside arc: the mesh is blocked');
      if (shots) await page.screenshot({ path: 'shots/texts-desktop.png' });
      console.log(`    arc text: ${info}`);
      await context.close();
    });

    await step('texts: rounded and chamfered letters in every font, in a real STL', async () => {
      const { page, context } = await app.open();
      let { info } = await built(page);
      await page.click('#addText');
      ({ info } = await built(page, info));
      await page.fill('#element_text', 'PLATE BUILDER');
      await page.locator('#element_text').dispatchEvent('change');
      ({ info } = await built(page, info));
      const sharp = Number(info.match(/([\d,]+) triangles/)?.[1].replace(/,/g, ''));
      await setNumber(page, 'element_text-edgeSize', 0.5);
      const result = await built(page, info);
      info = result.info;
      check(info.includes('× 4 mm') && (await page.locator('#meshBlocked').isHidden()), `rounded letters: ${info}`);
      check(Number(info.match(/([\d,]+) triangles/)?.[1].replace(/,/g, '')) > sharp, `no terraces on the letters: ${info}`);
      const ms = await exportMs(page);
      console.log(`    "PLATE BUILDER", 8 mm, a 0.5 mm fillet: preview ${result.ms} ms (${info}); export ${ms} ms`);
      await page.selectOption('#element_text-edgeProfile', 'chamfer');
      ({ info } = await built(page, info));
      for (const font of ['oswald', 'ptSerif', 'comfortaa', 'marckScript', 'frankRuhl', 'playfair', 'pacifico', 'pressStart']) {
        await page.selectOption('#element_text-font', font);
        ({ info } = await built(page, info));
        check(await page.locator('#meshBlocked').isHidden(), `${font}, chamfered letters: ${info}`);
      }
      if (shots) await page.screenshot({ path: 'shots/texts-edges.png' });
      await context.close();
    });

    await step('crop around an image and a text, padding at its extremes', async () => {
      const { page, context } = await app.open();
      let { info } = await built(page);
      await page.selectOption('#plate_kind', 'crop');
      await page.setInputFiles('#imageFile', await testPicture(page, 'png'));
      ({ info } = await built(page, info));
      await page.click('#addText');
      ({ info } = await built(page, info));
      await setNumber(page, 'element_y', -40);
      ({ info } = await built(page, info));
      for (const padding of [0, 30, 3]) {
        await setNumber(page, 'plate_padding', padding);
        ({ info } = await built(page, info));
        check(await page.locator('#meshBlocked').isHidden(), `padding ${padding}: the mesh is blocked`);
        console.log(`    padding ${padding}: ${info}`);
      }
      // the disc and the text far apart: two islands at padding 3, said so
      const warnings = await page.locator('#warningList').textContent();
      check(/pieces/.test(warnings), `no islands warning: ${warnings}`);
      if (shots) await page.screenshot({ path: 'shots/crop-desktop.png' });
      await context.close();
    });

    await step('a rim on every kind', async () => {
      const { page, context } = await app.open();
      let { info } = await built(page);
      await page.check('#plate_rim');
      for (const kind of ['rectangle', 'ellipse', 'triangle', 'polygon', 'star', 'heart', 'shield', 'tag']) {
        await page.selectOption('#plate_kind', kind);
        ({ info } = await built(page, info));
        check(info.includes('× 4 mm') && (await page.locator('#meshBlocked').isHidden()), `${kind} with a rim: ${info}`);
      }
      await context.close();
    });

    await step('edges: a fillet and a chamfer on every kind, top / bottom only, with a rim, on a vignette, in a real STL', async () => {
      const { page, context } = await app.open();
      let { info } = await built(page);
      const plain = Number(info.match(/([\d,]+) triangles/)?.[1].replace(/,/g, ''));
      await setNumber(page, 'plate_edgeSize', 1.5);
      const result = await built(page, info);
      info = result.info;
      check(info.startsWith('100 × 60 × 3 mm'), `a 1.5 mm fillet changes the size: ${info}`);
      check(Number(info.match(/([\d,]+) triangles/)?.[1].replace(/,/g, '')) > plain, `no terraces in the mesh: ${info}`);
      check(await page.locator('#plate_edgeProfile').isVisible(), 'no profile row');
      const ms = await exportMs(page);
      console.log(`    100 × 60 with a 1.5 mm fillet: preview ${result.ms} ms (${info}); export ${ms} ms`);
      if (shots) await page.screenshot({ path: 'shots/edges-fillet.png' });
      for (const profile of ['fillet', 'chamfer']) {
        await page.selectOption('#plate_edgeProfile', profile);
        for (const kind of ['ellipse', 'triangle', 'polygon', 'star', 'heart', 'shield', 'tag', 'rectangle']) {
          await page.selectOption('#plate_kind', kind);
          const made = await built(page, info);
          info = made.info;
          check(await page.locator('#meshBlocked').isHidden(), `${kind} with a 1.5 mm ${profile}: the mesh is blocked`);
          if (kind === 'heart') console.log(`    heart with a 1.5 mm ${profile}: preview ${made.ms} ms (${info})`);
        }
      }
      // top only and bottom only are mirror images, the same mesh info: each after both
      for (const sides of ['top', 'both', 'bottom', 'both']) {
        await page.selectOption('#plate_edgeSides', sides);
        ({ info } = await built(page, info));
        // one edge reaches the outline; two at half the wall meet before it
        const size = sides === 'both' ? '99.7 × 59.7 × 3 mm' : '100 × 60 × 3 mm';
        check(info.startsWith(size) && (await page.locator('#meshBlocked').isHidden()), `a ${sides} chamfer: ${info}`);
      }
      await page.check('#plate_rim');
      await setNumber(page, 'plate_edgeSize', 2);
      ({ info } = await built(page, info));
      check(info.includes('× 4 mm') && (await page.locator('#meshBlocked').isHidden()), `a 2 mm chamfer with a rim: ${info}`);
      await page.uncheck('#plate_rim');
      await page.selectOption('#plate_edgeProfile', 'fillet');
      await page.selectOption('#plate_kind', 'vignette');
      const [id] = await page.locator('.vignette').evaluateAll((nodes) => nodes.map((n) => n.dataset.id));
      await page.click(`.vignette[data-id="${id}"]`);
      const vignette = await built(page, info);
      check(await page.locator('#meshBlocked').isHidden(), `${id} with a fillet: ${vignette.info}`);
      console.log(
        `    ${id} with its frame and a 2 mm fillet: preview ${vignette.ms} ms (${vignette.info}); export ${await exportMs(page)} ms`,
      );
      if (shots) await page.screenshot({ path: 'shots/edges-vignette.png' });
      await context.close();
    });

    await step('magnets: four at the corners, on every primitive, seen from the back, in a real STL', async () => {
      const { page, context } = await app.open();
      let { info } = await built(page);
      const plain = Number(info.match(/([\d,]+) triangles/)?.[1].replace(/,/g, ''));
      await page.selectOption('#magnet_count', '4');
      const result = await built(page, info);
      info = result.info;
      check((await page.locator('#magnet_layout').inputValue()) === 'corners', 'four magnets do not take the corners');
      check(await page.locator('#magnetPocket').isVisible(), 'no line about the pocket');
      check(await page.locator('#warningsCard').isHidden(), 'four 10 mm magnets on 100 × 60 warn');
      check(Number(info.match(/([\d,]+) triangles/)?.[1].replace(/,/g, '')) > plain, `no pockets in the mesh: ${info}`);
      const ms = await exportMs(page);
      console.log(`    100 × 60 with four magnets: preview ${result.ms} ms (${info}); export ${ms} ms`);
      await page.click('[data-camera="back"]');
      if (shots) await page.screenshot({ path: 'shots/magnets-back.png' });
      // the rectangle is built already
      for (const kind of ['ellipse', 'triangle', 'polygon', 'star', 'heart', 'shield', 'tag']) {
        await page.selectOption('#plate_kind', kind);
        ({ info } = await built(page, info));
        check(await page.locator('#meshBlocked').isHidden(), `${kind} with four magnets: the mesh is blocked`);
      }
      await context.close();
    });

    await step('magnets sealed inside: a closed pocket over its cover in a real STL, the pause in the hints', async () => {
      const { page, context } = await app.open();
      let { info } = await built(page);
      await setNumber(page, 'plate_thickness', 3.4);
      ({ info } = await built(page, info));
      await page.selectOption('#magnet_count', '2');
      ({ info } = await built(page, info));
      await page.selectOption('#magnet_mount', 'sealed');
      ({ info } = await built(page, info));
      check(await page.locator('#magnet_cover').isVisible(), 'no depth row for sealed magnets');
      check(await page.locator('#warningsCard').isHidden(), `two sealed magnets in 3.4 mm warn: ${info}`);
      const hints = await page.locator('#printHints').textContent();
      check(hints.includes('Z = 2.6 mm') && !hints.includes('glue'), `print hints: ${hints}`);
      const { bytes } = await download(page, '#downloadStl');
      check(binaryStl(bytes), `broken STL: ${bytes.length} bytes`);
      // flat facets by height: the back face, the pockets' floors over 0.4 mm of cover, their ceilings, the top
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const levels = new Set();
      for (let at = 84; at < bytes.length; at += 50) {
        const zs = [0, 1, 2].map((k) => view.getFloat32(at + 12 + k * 12 + 8, true));
        if (Math.max(...zs) - Math.min(...zs) < 1e-4) levels.add(Math.round(zs[0] * 100) / 100);
      }
      check(
        [0, 0.4, 2.6, 3.4].every((z) => levels.has(z)),
        `flat levels in the STL: ${[...levels].join(', ')}`,
      );
      if (shots) await page.screenshot({ path: 'shots/magnets-sealed.png' });
      await context.close();
    });

    await step('the Magnets card on a phone', async () => {
      const { page, context } = await app.open({ viewport: VIEWPORTS.phone });
      let { info } = await built(page);
      if (await page.locator('#sheetOpen').isVisible()) await page.click('#sheetOpen');
      await page.locator('#magnetsCard').scrollIntoViewIfNeeded();
      await page.selectOption('#magnet_count', '2');
      ({ info } = await built(page, info));
      check(await page.locator('#magnet_layout').isVisible(), 'no layout row');
      await setNumber(page, 'magnet_diameter', 15);
      ({ info } = await built(page, info));
      check(await page.locator('#meshBlocked').isHidden(), `two 15 mm magnets on a phone: ${info}`);
      if (shots) await page.screenshot({ path: 'shots/phone-magnets.png' });
      await context.close();
    });

    await step('every catalog vignette with and without its frame, an own SVG, one with two islands', async () => {
      const { page, context } = await app.open();
      let { info } = await built(page);
      await page.selectOption('#plate_kind', 'vignette');
      const ids = await page.locator('.vignette').evaluateAll((nodes) => nodes.map((n) => n.dataset.id));
      for (const id of ['art-deco', 'laurel-oval', 'ribbon-banner', 'flourished-label', 'fan-cartouche', 'baroque-oval']) {
        check(ids.includes(id), `catalog vignette missing: ${id}`);
      }
      for (const id of ids) {
        await page.click(`.vignette[data-id="${id}"]`);
        ({ info } = await built(page, info));
        check(info.includes('× 4 mm') && (await page.locator('#meshBlocked').isHidden()), `${id} with its frame: ${info}`);
        await page.uncheck('#plate_frame');
        ({ info } = await built(page, info));
        check(info.includes('× 3 mm') && (await page.locator('#meshBlocked').isHidden()), `${id} without its frame: ${info}`);
        await page.check('#plate_frame');
        ({ info } = await built(page, info));
      }
      if (shots) await page.screenshot({ path: 'shots/vignette-desktop.png' });
      await page.setInputFiles('#svgFile', svgFile('<path fill-rule="evenodd" d="M0 0H200V100H0Z M20 20V80H180V20Z"/>'));
      ({ info } = await built(page, info));
      check(
        (await page.locator('#plate_kind').inputValue()) === 'svg' && (await page.locator('#meshBlocked').isHidden()),
        `own SVG: ${info}`,
      );
      await page.setInputFiles('#svgFile', svgFile('<rect width="80" height="100"/><rect x="120" width="80" height="100"/>'));
      ({ info } = await built(page, info));
      const warnings = await page.locator('#warningList').textContent();
      check(/2 pieces/.test(warnings), `two islands not warned: ${warnings}`);
      await context.close();
    });

    await step('warnings: each of them, "show" moves the view, a blocked export', async () => {
      const { page, context } = await app.open();
      let { info } = await built(page);
      await setNumber(page, 'plate_thickness', 1);
      ({ info } = await built(page, info));
      // a hole near the edge and one outside, overlapping; a keyhole too thin; a tall arc text with lines
      const hole = async (kind, x, y) => {
        await page.click('#addHole');
        await page.selectOption('#element_holeKind', kind);
        await setNumber(page, 'element_x', x);
        await setNumber(page, 'element_y', y);
      };
      await hole('round', 47, 0);
      await hole('round', 49, 3);
      await hole('keyhole', -30, 0);
      await page.click('#addText');
      await page.fill('#element_text', 'Kitchen\nDoor');
      await page.locator('#element_text').dispatchEvent('change');
      await setNumber(page, 'element_text-height', 4);
      await page.check('#element_text-arc');
      await setNumber(page, 'element_text-arcRadius', 5);
      ({ info } = await built(page, info));
      const codes = await page.locator('#warningList li').evaluateAll((items) => items.map((li) => li.dataset.code));
      for (const code of [
        'hole.nearEdge',
        'element.outside',
        'element.overlap',
        'keyhole.thin',
        'text.arcLines',
        'text.arcTooLong',
        'relief.tall',
      ]) {
        check(codes.includes(code), `no ${code} among ${codes.join(', ')}`);
      }
      const before = await page.locator('#view2d').getAttribute('data-view');
      await page.locator('#warningList li[data-code="hole.nearEdge"] button').click();
      const after = await page.locator('#view2d').getAttribute('data-view');
      check(before !== after, `"show" did not move the 2D view (${before} → ${after})`);
      if (shots) await page.screenshot({ path: 'shots/warnings-desktop.png' });
      // nothing to crop around: an empty mesh, the export blocked and said why
      await page.selectOption('#plate_kind', 'crop');
      await page.locator('.item-row [aria-label^="Delete"]').first().click();
      while ((await page.locator('.item-row').count()) > 0) await page.locator('.item-row [aria-label^="Delete"]').first().click();
      await page.waitForFunction(() => document.querySelector('#warningList li[data-code="mesh.invalid"]') !== null, null, {
        timeout: 20000,
      });
      check(await page.locator('#downloadStl').isDisabled(), 'a broken mesh can still be exported');
      console.log(`    ${codes.length} warnings: ${codes.join(', ')}`);
      await context.close();
    });

    await step('projects: a first visit, a reload keeps the project and its images, a file round trip, presets', async () => {
      const { page, context } = await app.first();
      let { info } = await built(page);
      check((await page.locator('#projectName').inputValue()) === 'Door sign', 'a first visit did not open the door sign');
      await page.setInputFiles('#imageFile', await testPicture(page, 'png'));
      ({ info } = await built(page, info));
      await setNumber(page, 'plate_width', 170);
      ({ info } = await built(page, info));
      // the save waits a second after the last edit
      await page.waitForTimeout(1500);
      await page.reload();
      info = await builtAs(page, '170 × 60').catch(() => page.locator('#meshInfo').textContent());
      check(info.startsWith('170 × 60'), `the reload lost the project: ${info}`);
      check((await page.locator('.item-row').count()) === 4, 'the reload lost an element');
      check(await page.locator('#selectedThumb').isHidden(), 'nothing should be selected after a reload');
      // the project file, out and back in
      const { name: fileName, path } = await download(page, '#saveProject');
      check(fileName === 'door-sign.plate.json', `file name ${fileName}`);
      // the presets live in a dialog of the top bar; a pick closes it
      await page.click('#presetsOpen');
      if (shots) await page.screenshot({ path: 'shots/presets-dialog.png' });
      await page.click('.preset-row[data-ref="b:medal"] .preset-pick');
      check(await page.locator('#presets').isHidden(), 'the presets dialog stayed open after a pick');
      info = await builtAs(page, '60 × 60');
      await page.setInputFiles('#projectFile', path);
      info = await builtAs(page, '170 × 60');
      // a user preset
      await page.click('#savePreset');
      check((await page.locator('.preset-row[data-ref="u:u1"]').count()) === 1, 'the user preset is not listed');
      for (const id of ['keychain', 'pet-tag', 'house-number', 'name-plate']) {
        await page.click('#presetsOpen');
        await page.click(`.preset-row[data-ref="b:${id}"] .preset-pick`);
        ({ info } = await built(page, info));
        check(await page.locator('#meshBlocked').isHidden(), `${id}: the mesh is blocked`);
        const warned = await page.locator('#warningList li').evaluateAll((items) => items.map((li) => li.dataset.code));
        check(warned.length === 0, `${id} has warnings: ${warned.join(', ')}`);
        if (shots) await page.screenshot({ path: `shots/preset-${id}.png` });
      }
      // New: the blank rectangle, nothing on it
      await page.click('#newPlate');
      info = await builtAs(page, '100 × 60');
      check((await page.locator('.item-row').count()) === 0, 'New left elements on the plate');
      await context.close();
    });

    await step('a browser that refuses to store says so', async () => {
      const { page, context } = await app.open({
        script: () => {
          Storage.prototype.setItem = () => {
            throw new DOMException('quota', 'QuotaExceededError');
          };
        },
      });
      let { info } = await built(page);
      await setNumber(page, 'plate_width', 120);
      ({ info } = await built(page, info));
      await page.waitForFunction(() => !document.querySelector('#storageBanner')?.hidden, null, { timeout: 5000 });
      const note = await page.locator('#storageBanner').textContent();
      check(note?.includes('storage is full'), `the banner does not say the storage is full: ${note}`);
      await context.close();
    });

    await step('downloads a real STL', async () => {
      const { page, context } = await app.open();
      await built(page);
      const started = Date.now();
      const { name, bytes } = await download(page, '#downloadStl');
      const stl = binaryStl(bytes);
      const count = stl?.triangles ?? 0;
      check(name === 'plate.stl', `file name ${name}`);
      check(stl && count > 0, `broken STL: ${bytes.length} bytes`);
      check(stl.header.startsWith('Plate Builder'), `STL header ${stl.header}`);
      await page.waitForFunction(() => /saved/.test(document.querySelector('#exportStatus')?.textContent ?? ''));
      console.log(
        `    ${count} triangles, ${bytes.length} bytes, ${Date.now() - started} ms from the click; ${await page.locator('#exportStatus').textContent()}`,
      );
      await context.close();
    });

    await step('all four languages: detected from the browser, switched, remembered', async () => {
      for (const [browser, lang, brand] of [
        ['ru-RU', 'ru', 'Конструктор табличек'],
        ['uk-UA', 'uk', 'Конструктор табличок'],
        ['he-IL', 'he', 'בונה שלטים'],
        ['de-DE', 'en', 'Plate Builder'],
      ]) {
        const { page, context } = await app.open({ locale: browser });
        check((await page.locator('html').getAttribute('lang')) === lang, `${browser} browser did not get ${lang}`);
        check((await page.locator('.brand').textContent()) === brand, `${lang}: brand ${await page.locator('.brand').textContent()}`);
        await context.close();
      }
      const { page, context } = await app.open({ locale: 'ru-RU' });
      for (const lang of ['uk', 'he', 'en']) {
        await page.selectOption('.lang-field select', lang);
        await page.reload();
        check((await page.locator('html').getAttribute('lang')) === lang, `the switch to ${lang} was lost on reload`);
      }
      await context.close();
    });

    await step(
      'the panel is a sheet on a phone: a tap on empty space hides it, a tap on an element shows its card in its group',
      async () => {
        const { page, context } = await app.open({ viewport: VIEWPORTS.phone });
        await built(page);
        await page.click('#addHole');
        check(await page.locator('#panel').evaluate((p) => p.classList.contains('open')), 'the sheet is not open');
        // the hole's card below the sheet's visible part, wherever the click's own scroll left it:
        // the tap must scroll the sheet down to it, a fraction of a pixel included
        await page.locator('#panel').evaluate((p) => (p.scrollTop = 0));
        const tap = async ([x, y]) => {
          const canvas = page.locator('#view2d');
          for (const type of ['pointerdown', 'pointerup'])
            await canvas.dispatchEvent(type, {
              pointerId: 3,
              pointerType: 'touch',
              isPrimary: true,
              clientX: x,
              clientY: y,
              bubbles: true,
            });
        };
        await tap(await plateToPage(page, [30, 20]));
        await page.waitForFunction(() => !document.querySelector('#panel')?.classList.contains('open'));
        check(await page.locator('#sheetOpen').isVisible(), 'no button to bring the sheet back');
        // as in Case Constructor, the view fills the screen under the top bar; the sheet lies over it
        const viewBottom = await page.locator('#views').evaluate((node) => node.getBoundingClientRect().bottom);
        check(Math.abs(viewBottom - VIEWPORTS.phone.height) <= 1, `the view ends at ${viewBottom}px, not at the bottom of the screen`);
        // the sheet slides away in 0.2 s
        await page.waitForTimeout(300);
        if (shots) await page.screenshot({ path: 'shots/phone-sheet-closed.png' });
        await tap(await plateToPage(page, [0, 0]));
        // only the panel scrolls to the card: the page and its top bar stay put
        check((await page.evaluate(() => document.scrollingElement?.scrollTop)) === 0, 'the tap scrolled the page');
        await page.waitForFunction(() => document.querySelector('#panel')?.classList.contains('open'));
        check((await page.locator('.item-row.open .item-title').textContent()) === 'Hole 1', 'the tapped hole is not selected');
        // its card's head in the sheet's visible part, once the sheet has slid in (however slow the machine)
        await page.waitForFunction(() => document.querySelector('#panel')?.getAnimations().length === 0);
        // the top and the bottom of each; the sheet's cut at the window
        const [head, sheet] = await page.evaluate(() => {
          const box = document.querySelector('.item-row.open .item-head')?.getBoundingClientRect();
          const panel = document.querySelector('#panel')?.getBoundingClientRect();
          return [box && [box.top, box.bottom], panel && [panel.top, Math.min(panel.bottom, innerHeight)]];
        });
        check(
          head && sheet && head[0] >= sheet[0] && head[1] <= sheet[1],
          `the tapped hole's card is out of sight in the sheet: its head at ${String(head)}, the sheet at ${String(sheet)}`,
        );
        check((await page.evaluate(() => document.scrollingElement?.scrollTop)) === 0, 'the page stayed scrolled');
        await page.click('#sheetClose');
        await page.click('#sheetOpen');
        check(await page.locator('#panel').evaluate((p) => p.classList.contains('open')), 'the button did not bring the sheet back');
        await context.close();
      },
    );

    await step('Hebrew turns the page right-to-left', async () => {
      const { page, context } = await app.open({ locale: 'he-IL' });
      check((await page.locator('html').getAttribute('dir')) === 'rtl', 'he-IL browser did not get dir=rtl');
      const select = await page.locator('.lang-field select').boundingBox();
      check(select !== null && select.x < VIEWPORTS.desktop.width / 2, 'the language switcher did not move to the left');
      // an element's card mirrors too: its name on the right, delete on the left
      await page.click('#addText');
      const name = await page.locator('.item-row .item-title').boundingBox();
      const remove = await page.locator('.item-row [aria-label^="מחיקה"]').boundingBox();
      check(name !== null && remove !== null && remove.x < name.x, "the element card's head did not mirror");
      // the count is a run of its own: "1 / 10" left to right, not turned into "10 / 1" by the line
      const ltr = await page.locator('#textsCount').evaluate((node) => {
        const text = node.firstChild;
        const range = document.createRange();
        const x = (i) => {
          range.setStart(text, i);
          range.setEnd(text, i + 1);
          return range.getBoundingClientRect().x;
        };
        return node.textContent === '1 / 10' && x(0) < x(node.textContent.length - 1);
      });
      check(ltr, 'the Hebrew count does not read "1 / 10" left to right');
      if (shots) await page.screenshot({ path: 'shots/hebrew-groups.png' });
      await context.close();
    });

    await step('the top bar keeps to two lines on a 360 px phone in every language', async () => {
      for (const locale of ['en-US', 'ru-RU', 'uk-UA', 'he-IL']) {
        const { page, context } = await app.open({ viewport: { width: 360, height: 740 }, locale });
        const bar = await page.locator('.topbar').boundingBox();
        check(bar !== null && bar.height <= 110, `${locale}: the top bar is ${bar?.height}px high`);
        const overflow = await page.locator('.topbar').evaluate((node) => node.scrollWidth > node.clientWidth);
        check(!overflow, `${locale}: the top bar overflows`);
        if (shots) await page.screenshot({ path: `shots/phone-topbar-${locale}.png` });
        await context.close();
      }
    });

    for (const [name, viewport] of Object.entries(VIEWPORTS)) {
      for (const locale of ['en-US', 'he-IL']) {
        await step(`no horizontal scroll on ${name} (${viewport.width}px, ${locale})`, async () => {
          const { page, context } = await app.open({ viewport, locale });
          const width = await page.evaluate(() => document.documentElement.scrollWidth);
          check(width <= viewport.width, `page is ${width}px wide`);
          // any language: the size line appears once the first build is shown
          if (shots) await page.waitForFunction(() => document.querySelector('#meshInfo')?.textContent !== '', null, { timeout: 20000 });
          if (shots) await page.screenshot({ path: `shots/${name}-${locale}.png`, fullPage: true });
          await context.close();
        });
      }
    }

    if (preview) {
      await step('works offline after the first visit', async () => {
        const { page, context } = await offline(app, {
          ready: async (loaded) =>
            check((await loaded.locator('.brand').textContent()) === 'Plate Builder', 'the app did not load offline'),
        });
        let { info } = await built(page);
        // fonts and a vignette this page never asked for online: precached all the same
        await page.click('#addText');
        await page.selectOption('#element_text-font', 'marckScript');
        ({ info } = await built(page, info));
        await page.selectOption('#element_text-font', 'rubikBubbles');
        ({ info } = await built(page, info));
        check(info.includes('× 4 mm'), `offline text: ${info}`);
        await page.selectOption('#plate_kind', 'vignette');
        ({ info } = await built(page, info));
        check(await page.locator('#meshBlocked').isHidden(), `offline vignette: ${info}`);
        await context.close();
      });
    }
  },
  `smoke passed (${preview ? 'preview' : 'dev'})`,
);

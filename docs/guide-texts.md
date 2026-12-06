# Texts

![A text's card](images/name-plate-text.png)

**+ Add text** in the Texts card puts a block of up to 10 lines and 300 characters on the plate.
Its text field has the focus with "Text" selected: type, and the words replace it.

- **Font** — Rubik, Rubik Bubbles and Bona Nova (Latin, Cyrillic, Hebrew);
  Oswald, PT Serif, Comfortaa, Marck Script, Lobster, Playfair Display,
  Russo One, Pacifico and Press Start 2P (Latin, Cyrillic); Frank Ruhl
  Libre (Latin, Hebrew). They are bundled with the app and load the first
  time a text uses them; a text waits for its font rather than showing in
  another one.
- **Size** is the height of a capital letter, 2–100 mm, in steps of
  0.1 mm. **Line spacing** is the distance between lines as a share of the
  size; **alignment** is per block.
- **Raised** text stands on the plate by its **height**; **engraved** text is
  cut into it by its **depth** (at most the thickness less 0.4 mm), through
  images and the rim too.
- **Letter edges** round (or chamfer at 45°) the top edges of raised
  letters and, by the same size, their feet on the plate (a cove, as
  **Edge fillet** rounds the plate): 0–5 mm and at most half their height,
  which the top and the foot share. A stamp pressed into clay, or clay
  pressed into a mould, then leaves no sharp edge to catch at either. Where
  a stroke is thinner than twice the size, its top comes to a ridge a
  little lower than the rest; letters closer than twice the size join at
  their feet. The preview shows the curves in coarse steps; the exported
  STL in 0.1 mm ones, finer than a printed layer.

![A house number with 1 mm letter edges](images/house-number-edges.png)

- **On an arc**: the block becomes one line (a warning says when lines were
  joined) bent around a circle of the **arc radius**, whose centre is the
  text's position. **Outside, along the top**: letters stand on the circle
  and read clockwise. **Inside, along the bottom**: letters stand towards the
  centre, upright, reading left to right. A text longer than its circle is
  squeezed to fit, with a warning.

Strokes thinner than 0.8 mm (two nozzle widths) get a warning: a size of
4–5 mm is about the smallest a bold font prints well.

# Plate Builder — three more vignettes

Extend the catalog from three to six entries as a follow-up to M6.
The user approved the plan and the designs below before implementation.

## Decisions

| Question                            | Approved design                                                                                                                           |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Which shapes?                       | A rectangular Art Deco frame with stepped corners, an oval laurel frame with leaves joined to the border, and a horizontal ribbon banner. |
| Where should the artwork come from? | Draw original SVGs for Plate Builder under CC0, as for the first three entries.                                                           |

## Work

1. Create a branch for the catalog update. Prepare one SVG per approved
   design and add it to `public/vignettes/index.json` with a stable ID,
   names in English, Russian, Ukrainian and Hebrew, and source, author
   and licence metadata.
2. Run `node scripts/vignettes.mjs --check`. Each new frame must rasterize
   as one connected silhouette with one outer contour and one inner
   window, as specified in §2.5.
3. Generate a contact sheet with `node scripts/vignettes.mjs --sheet shots`
   for the user to review the frame and plate outline of each design
   before committing. Revise the artwork if requested.
4. Run `npm run check` and `npm run smoke -- --preview`. The catalog smoke
   exercises every listed vignette with and without raised relief. The
   preview smoke also checks offline use.
5. Open a pull request with the approved additions and verification results.

## Follow-up — three ornamental frames

The user approved the first three designs after reviewing the contact
sheet and requested three more, using two reference images to show the
ornament they have in mind. This follow-up brings the catalog to nine
entries. The user approved the designs below before implementation.

1. **Flourished label.** A wide label with bowed top and bottom edges,
   a pair of curled leaves rising from the centre, and a small matching
   flourish below.
2. **Fan cartouche.** A rectangular frame with inward-curving sides,
   a shallow point at the bottom, and a five-petal fan at the top.
3. **Baroque oval.** A wide oval with paired scrolls around its shoulders
   and sides. Use broader curves and a large central window for lettering.

Draw original CC0 SVGs inspired by the reference images. Merge each
ornament into the frame's silhouette and give narrow joins enough
thickness to survive rasterization. Each new frame needs one exterior
contour and one enclosed window.

Use the same catalog metadata and verification steps as the first batch.
Share an updated contact sheet for approval before committing the new
artwork. The proposed delivery is one pull request for both batches.

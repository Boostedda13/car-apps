# Widget shape and PP PULL

Updated 2026-12-27 by claude. Branch `claude/pensive-hawking-dtyolg`. Source: `apps/pp_engine_preview/source`.

**Goal.** Fit the cluster widgets to BMW's angled panel, and make PP PULL keep its report.

**Verify.** `node --test tests/*.cjs` in the source directory. Last result: 501 pass, 0 fail (Node 22, not the documented Node 24).

**Done**
- PP PULL: the report survives widget switches, Maps and engine stops. The hint says 10 psi, the real threshold. Tests added.
- Panel measured from the owner's photo, straightened with eight known widget points (all within 2 photo pixels).
- Mock-up of PP DATA made from the real renderer. No product code changed for the shape.

**Panel in widget coordinates** (layer origin 820,220 on 2240x896; one photo, one layout)
- Upper left edge: x = 66 - 0.587y, down to the tip at (-101, 285).
- Lower left edge: x = -101 + 0.5675(y - 285).
- Right divider: x = 781 - 0.587y. All edges are 30° from vertical.
- Today the logo crosses the upper left edge. The violet line and the intake difference cross the divider.

**Proposed PP DATA layout** (x in the same coordinates)
- Logo 84, tag right edge 734 to 706, boost 18, turbo row -14, slats from -52 with pitch 29.6, width 22.6 and lean 0.577, line -42 to 538, bottom row icons at -14, 156 and 338.
- The layer must start left of 820 and grow from 600 to about 830 wide. Check cluster-render's pixel memory and the shift artwork offset (`widget-layer.js`).

**Next**
1. Get the owner's yes on the mock-up and learn which cluster layouts they use.
2. Apply it to all six widgets, with tests that every item stays inside the panel at its widest.
3. Bump versions, build, publish after approval, then check on the car.

**Gotchas**
- The bottom row is tight: the widest intake text (`248° +180`) does not fit yet.

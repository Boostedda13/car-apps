# Heated-seat drawing audit

## Black backing and red tip

On the reporting dash, background setup succeeded in PP DATA 0.2.46 / Overlays 0.1.24. At level two, the two red LEDs were followed by a dark track and a narrow red tip. The saved trim was fully opaque. When its color differed from the live dash, its edges and the unused LED positions became visible. The capture check also accepted a red run shorter than six pixels. [Shipped capture code](https://github.com/Boostedda13/car-apps/blob/4b859b34f64adc59ae8659c61c91e00bd3987b2d/apps/pp_engine_preview/source/tools/pp-data-overlays/seat-trim-source.js) · [Shipped painter](https://github.com/Boostedda13/car-apps/blob/4b859b34f64adc59ae8659c61c91e00bd3987b2d/apps/pp_engine_preview/source/tools/pp-data-overlays/strip.js)

In a reproduction with the released tool, a dark sample ending in two red columns was accepted. On both seats the level-two indicator then contained 384 intended red LED pixels, 420 opaque black pixels and 12 red pixels at the far edge. The photograph does not identify the exact saved colors on the reporting unit.

## Current seat output

PP DATA 0.2.47 / Overlays 0.1.25 needs no background setup. The foreground app handles Settings. A separate companion service renders the seat controls and owns their touch regions. A fresh vehicle report supplies the LED count. A touch request alone cannot advance the display. [Foreground app](../package/data/overlays.js) · [Companion service](../tools/pp-data-overlays/service.js) · [Climate manager](../tools/pp-data-overlays/climate.js) · [Vehicle worker](../tools/pp-data-overlays/climate-worker.js)

Each supported seat has a 120 × 120 px surface on the 2880 × 960 center screen. Its origin is (864, 840) for the driver and (2486, 840) for the passenger. The firmware glyph occupies its own area above the indicator. Lit faces are 24 × 8 px, at local y99–106, with left edges at x0, 32, 64 and 96. All gaps and unlit positions have zero alpha on every PP frame. The fifth tap clears all four LEDs once Off is confirmed. A startup or vehicle wake uses the same drawing path. Old background files are unused. [Seat painter](../tools/pp-data-overlays/strip.js) · [Firmware glyphs](../tools/pp-data-overlays/oe-icons.js)

| Painter | What can reach this region |
| --- | --- |
| Foreground PP DATA | The app surface ends above the seat controls. Shift images, Settings cards and gauge drawings stay in the app area. |
| PP DATA Overlays | Each seat draws its glyph and confirmed LED faces. The wheel and shortcuts have separate surface bounds. |
| IterioDev Overlays | Its heat buttons can occupy the same two positions. The tool draws a six-row backing and segments when heat is active. **Settings → Overlays → Hide IterioDev seat buttons** writes the two per-button preferences to its service. This action is independent of current vehicle heat. |
| BMW climate HMI | BMW documents a factory indication for active climate functions. An independent native mark remains visible through transparent PP pixels. The long temperature indicator beside each seat is also part of BMW’s climate bar. |

The public renderer composes separate surfaces. The climate providers control heat and report seat state. The interfaces inspected expose no supported setting for suppressing just BMW’s native seat underline. The optional Iterio action targets only Iterio’s drawings. [Native geometry and Iterio painter](https://github.com/IterioDev/car-apps/blob/ffc5569c7306a6e218fe1eedf6ae58d9bdc5bdd6/tools/iteriodev-overlays/overlays.js#L457-L474) · [PP’s Iterio preference request](../tools/pp-data-overlays/iterio-seats.js) · [BMW’s OS8 climate display](https://faq.bmwusa.com/s/article/BMW-iDrive-Displays-and-operation-Control-display-Intelligent-automatic-climate-control-OS8-Display-vkJm6?language=en_US)

## Verification

Check the native RGBA plane before compositing, including the first frame for each confirmed level, a repeated frame, and the first confirmed Off frame. Composite it onto different light, dark and patterned backgrounds. Inspect the right boundary and space beyond the final face. A separately drawn red line beneath the control must remain distinguishable from a red PP pixel. Testing against a single background can allow a fixed opaque patch to pass. [Alpha checks](../tests/seat-alpha.cjs) · [Native package replay](../tools/dev/seat-native-replay.cjs) · [Release procedure](WORKFLOW.md#replay-reported-regressions-before-release)

On the parked vehicle, cycle each side through all five taps on bright and dark screens. Confirm that no dark strip follows the lit blocks when the surrounding dashboard changes brightness. Record any separately visible factory mark independently of the PP block count. The native-renderer replay uses simulated vehicle status and cannot establish what BMW draws on this particular car.

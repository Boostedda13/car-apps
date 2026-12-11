# Heated-seat drawing audit

## Black backing and red tip

On the reporting dash, background setup succeeded in PP DATA 0.2.46 / Overlays 0.1.24. At level two, the two red LEDs were followed by a dark track and a narrow red tip. The saved trim was fully opaque. When its color differed from the live dash, its edges and the unused LED positions became visible. The capture check also accepted a red run shorter than six pixels. [Shipped capture code](https://github.com/Boostedda13/car-apps/blob/4b859b34f64adc59ae8659c61c91e00bd3987b2d/apps/pp_engine_preview/source/tools/pp-data-overlays/seat-trim-source.js) · [Shipped painter](https://github.com/Boostedda13/car-apps/blob/4b859b34f64adc59ae8659c61c91e00bd3987b2d/apps/pp_engine_preview/source/tools/pp-data-overlays/strip.js)

In a reproduction with the released tool, a dark sample ending in two red columns was accepted. On both seats the level-two indicator then contained 384 intended red LED pixels, 420 opaque black pixels and 12 red pixels at the far edge. The photograph does not identify the exact saved colors on the reporting unit.

## Current seat output

PP DATA 0.2.48 / Overlays 0.1.26 needs no background setup. The foreground app handles Settings. A separate companion service renders the seat controls and owns their touch regions. A fresh vehicle report supplies the LED count. A touch request alone cannot advance the display. [Foreground app](../package/data/overlays.js) · [Companion service](../tools/pp-data-overlays/service.js) · [Climate manager](../tools/pp-data-overlays/climate.js) · [Vehicle worker](../tools/pp-data-overlays/climate-worker.js)

Each supported seat has a 120 × 120 px surface on the 2880 × 960 center screen. Its origin is (864, 840) for the driver and (2486, 840) for the passenger. The firmware glyph occupies its own area above the indicator. The LED strip is local y99–106 across all 120 columns, and it belongs to the seat button. Old background files are unused. [Seat painter](../tools/pp-data-overlays/strip.js) · [Firmware glyphs](../tools/pp-data-overlays/oe-icons.js)

| Seat state | What the strip shows |
| --- | --- |
| Heat on | Every pixel is opaque. A `#010408` strip lies under one 24 × 8 px face per level the seat has, with left edges at x0, 32, 64 and 96. Confirmed levels are red `#ff303b`. The remaining levels are `#363636`. A three-level seat leaves the fourth position as plain strip. |
| Off, within about three seconds of a seat tap or a change of level | The plain `#010408` strip with no face. It is up from the moment a heat request leaves until Off has settled. The 3.2 second hold ends on the strip’s 800 ms timer. |
| Off, settled | Nothing. All 960 strip pixels have zero alpha. |

Taps one through four add one red face each. The fifth tap removes them all once the car confirms Off. Heat changed from the climate menu follows the same states. A wake discards a pending hold.

| Painter | What can reach this region |
| --- | --- |
| Foreground PP DATA | The app surface ends at row 839, above the seat controls. Shift images, Settings cards and gauge drawings stay in the app area. |
| PP DATA Overlays | Each seat draws its glyph and its strip. The wheel and shortcuts have separate surfaces at least 75 px from a seat. The steering-wheel button is the one place where PP draws a single long red bar: a one-level wheel shows one 117 px bar at screen x20–139. |
| IterioDev Overlays | Optional and separate. Its heat buttons can occupy the same two positions with a six-row backing and segments. **Settings → Overlays → Hide IterioDev seat buttons** switches those two buttons off in its service. |
| Anything else on the screen under the seat | PP does not need to identify or control it. A painted strip is opaque, so nothing under it can show. Overlays 0.1.16 through 0.1.18 hid a red line there wherever they painted. Overlays 0.1.20 through 0.1.25 showed it wherever they left zero alpha, as six rows of line with the bottom two rows of the LEDs below it. |

PP shows no seat surface during the first 15 seconds after the companion starts or the head unit wakes, until a seat’s firmware glyph has been found, and while the car gives no valid heat report for that seat. One example is a tap the car has not answered after seven seconds. In those periods the screen under the button is what shows. [Reference painter with the same line geometry](https://github.com/IterioDev/car-apps/blob/ffc5569c7306a6e218fe1eedf6ae58d9bdc5bdd6/tools/iteriodev-overlays/overlays.js#L457-L474) · [PP’s Iterio preference request](../tools/pp-data-overlays/iterio-seats.js)

## Verification

Compose every frame over a full-length red line under the seat, on light, dark and patterned backgrounds. Cover the first frame for each confirmed level, a repeated frame, the frame after a tap the car has not answered, the first confirmed Off frame and the settled Off. A painted frame must show separate faces and no other red. The settled Off must have zero alpha across the strip. A test over a clean background alone passes a see-through strip. [Tap sequence over a red line](../tests/seat-led-strip.cjs) · [Exact surface bytes](../tests/seat-alpha.cjs) · [Native package replay](../tools/dev/seat-native-replay.cjs) · [Release procedure](WORKFLOW.md#replay-reported-regressions-before-release)

On the parked vehicle, cycle each side through all five taps on bright and dark screens. Check that no red shows between or beside the LEDs at any level, on the fifth tap, or in the seconds after it. Note how the dark strip looks against the dash and whether anything appears once the plain strip clears. The native-renderer replay uses simulated vehicle status and cannot show what the head unit composes on this particular car.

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
| Off, while that seat’s heat request is with the car, and for 3.2 to 4.0 seconds after an accepted seat tap or a confirmed change of level | The plain `#010408` strip with no face. It goes up with the first frame the display accepts after the tap or the report. A request stays open until the car answers or seven seconds pass. The timed hold ends on the strip’s 800 ms timer. |
| Off, settled | Nothing. All 960 strip pixels have zero alpha. |

Taps one through four add one red face each on a four-level seat. The fifth tap removes them all once the car confirms Off. A seat with three levels has three faces and switches Off on the fourth tap. Heat changed from the climate menu follows the same states from the moment its report is drawn. A wake discards a timed hold. A surface replaced after a silent renderer carries its hold on.

## Who can draw at a seat

Two teams read every file that handles touches, heated-seat state or drawing near the seats, and ran the real drawing code for every state. Comments and notes counted as claims.

| Code | What it can put in a seat’s region |
| --- | --- |
| Foreground PP DATA | Nothing. The app surface is screen rows 76–839. Every page, state and setting was drawn and scanned: no pixel at row 840 or below. |
| PP DATA Overlays | The seat glyph and the strip described above. The longest red run anywhere in a seat’s surface is 24 px for every level, maximum and setting, in 0.1.25 and 0.1.26. The wheel and shortcuts have separate surfaces at least 75 px from a seat. The steering-wheel button is the one place where PP draws a single long red bar: a one-level wheel shows one 117 px bar at screen x21–138, rows 939–944. |
| IterioDev Overlays, if installed | With its seat buttons on, which is its default, it draws its own button at the same two positions and takes touches there. Its level line is an opaque six-row backing on local rows 99–104 with one segment per level it holds for the seat: three 36 px segments, four of 25 or 26 px, or one 120 px line when it holds a maximum of one. Drawn under a strip that is see-through between the LEDs, the result depends on that number. Three levels: its lit segments and PP’s LEDs join into one band of 36, 78 and 120 px at one, two and three or more LEDs, with the bottom two rows of PP’s LEDs below. Four levels, as when both tools read the same values from a four-level seat: its segments lie under PP’s LEDs and no red run is longer than 26 px. One level: a 120 px bar at every level. A band at four LEDs needs that tool to hold three levels or one while PP holds four, which the code allows when that tool has not received the AUTO level; this has not been shown for the owner’s car. Nothing in that tool yields to another overlay. |
| Anything else | No other code in this repository draws there. What the head unit shows at these rows with both tools’ seat buttons off and seat heat on has not been checked on the car. A painted strip is opaque, so nothing under it can show. |

While PP has a seat button on the screen, the companion keeps the other tool’s button on that spot switched off. It asks through that tool’s control socket the moment its own seat button appears and every five seconds after that, and it checks again that its button is still on the screen before it changes anything. A check waits at most one second for that tool. It goes by screen position: set to a right-hand drive car, that tool draws its two seats on each other’s spots, and PP switches off the one on the spot it draws. The choice is stored by that tool and sends nothing to the car. That tool’s own app can turn a button back on, and PP switches it off again at the next check. A status without a known choice for both seat buttons is not acted on. A failed check is written to the service journal once and tried again. **Hide IterioDev seat buttons** in Settings switches off both of that tool’s seat buttons whatever PP has on the screen, and answers in Settings only. The renderer and its client library are not in this repository, so the order in which it stacks two tools’ surfaces and which tool receives a touch both claim are unknown; with one tool per seat button neither matters. [PP’s request to the other tool](../tools/pp-data-overlays/iterio-seats.js) · [The other tool’s seat drawing](../../../../tools/iteriodev-overlays/overlays.js)

## When PP has no seat button on the screen

In these periods PP draws nothing at a seat:

- The first 15 seconds after the companion starts, and after every wake of the head unit. A clock that steps back, or forward by more than ten seconds, counts as a wake.
- Until the seat’s firmware glyph has been found. A miss is retried after 5 seconds, doubling up to 300 seconds.
- While there is no valid heat report for the seat: before the worker’s first report, when a report is out of range, and after the manager gives up on the worker. The manager gives up after a tap unanswered for seven seconds or 6.5 seconds without a message from the worker. That removes both seats and the wheel until a new worker reports, five seconds or more later.
- While the renderer is not ready: its client library cannot be loaded, the connection is not established or was closed, it reported another screen size or an error, or it closed the surface. A surface whose frame is not acknowledged for four seconds is replaced.
- While the service is stopped.

Once PP has switched the other tool’s seat button off, it stays off in these periods too. Neither tool then shows that seat’s button until PP’s returns or the button is turned on again in the other tool’s app.

A seat button that is on the screen has a clear strip at settled Off. Heat switched on away from the seat button is drawn when its report arrives, not before.

## Verification

Compose every frame over a full-length red line under the seat, on light, dark and patterned backgrounds. Cover the first frame for each confirmed level, a repeated frame, the frame after a tap the car has not answered, a tap answered late, the first confirmed Off frame and the settled Off. A painted frame must show separate faces and no other red. The settled Off must have zero alpha across the strip. A test over a clean background alone passes a see-through strip. The service tests cover the other tool with a stand-in: its button is switched off for each seat PP has on the screen, again after it returns, and never for a seat that is not on the screen. [Tap sequence over a red line](../tests/seat-led-strip.cjs) · [Exact surface bytes](../tests/seat-alpha.cjs) · [One tool per seat button](../tests/overlays-service-start.cjs) · [Request to the other tool](../tests/seat-iterio-ownership.cjs) · [Native package replay](../tools/dev/seat-native-replay.cjs) · [Release procedure](WORKFLOW.md#replay-reported-regressions-before-release)

`node tools/dev/seat-composition.cjs ITERIO_TOOL_DIR` runs the real IterioDev Overlays service in its demo mode and checks that PP’s request removes its two seat buttons and nothing else.

On the parked vehicle, first read the service journal for `switched off IterioDev seat buttons`, or open **Settings → Overlays → Hide IterioDev seat buttons** and note its answer. Then cycle each side through all five taps on bright and dark screens. Check that no red shows between or beside the LEDs at any level, on the fifth tap, or in the seconds after it. Note how the dark strip looks against the dash and whether anything appears once the plain strip clears. The native-renderer replay uses simulated vehicle status and cannot show what the head unit composes on this particular car.

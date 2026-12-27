# PP DATA handoff for the G87

Start with the [next-session prompt](NEXT-SESSION.md) and [workflow](WORKFLOW.md). Current behavior and open checks live here. Git history has the earlier investigations.

## Open car checks

Standalone cluster data passed on the G87 on 2026-12-26 with 0.2.69. The PP DATA to PP FUEL switch started a new reader, which decoded a DME measurement 1.6 seconds later. 0.2.72 was installed on 2026-12-26.

| Check | What to look for |
| --- | --- |
| Widget speed with PP DATA open | Before 0.2.70, ignition and retard refreshed every 2.9 to 6.4 seconds in simulation because page reads crowded them out. Since then 0.6 to 1.0 seconds in the same simulation. 0.2.71 also skips page reads the car already publishes, which frees about a fifth of the Engine page's requests. |
| DME reply time | Measured on 2026-12-26: 3.5 replies a second in one run and 4.5 in a second run, one request at a time. [Numbers](WIDGET-REQUESTS.md#read-test-on-the-g87-2026-12-26). The wait is the DME's, not ours. |
| New requests, 0.2.72 | All answered in the read test. Still compare the map tag with MHD while switching maps, and the timing block under load. |
| Six widgets, 0.2.72 | After the head unit restart all enabled widgets are listed and can be picked. Hidden ones keep only a 2 by 2 placeholder layer, and one full picture moves to the widget on screen, so the cluster's 16 MB pixel memory holds. On 2026-12-26 the G87 offered all six with placeholders, and its log shows each of them selected and shown. |
| PP DASH button, 0.2.72 | At x 141 to 221, right of the heated wheel button, full bar height. Check that it clears BMW's seat ventilation and temperature controls. |
| One-tap seat heat, 0.2.73 | Off to full on one tap, any level to Off on the next, on both seats. The owner asked for no steps between. Checked offline only. |
| Seat and wheel symbols, 0.2.74 | Red when on, white at Off, no bar under them. If a bar still shows, it is not ours: get a photo. |
| Ethanol on an MHD flex fuel car | The widget should match the E content MHD shows on the cluster. |
| First M1 press after a long sleep, 0.2.73 | SPORT should appear on the first press. Fixed for the leading suspect, which was never confirmed on the car. See below. |
| Boost speed, 0.2.74 | PP DATA should refresh boost about 4 times a second (simulated at the 202 ms reply time of the G87) and draw it without waiting for a timer. The owner asked for best effort, not throttling. Installed on the G87 on 2026-12-26 with every file identical to the build and no errors. The reader's message traffic at idle fits about four readings a second. Still to judge under load. A map change can take 2 seconds to show. |
| Buttons while PP DATA opens | On 2026-12-26 each opening of PP DATA made mgu-render 0.8.7 log about 50 `layer taken off the screen, put back` lines in 0.1 seconds, then `more than 10 times in 10 s; back at its next show` for one to three layers. Probable cause: the layers share one screen list and each put-back displaces another. Three minutes after one opening, `ivi-control scene` listed all five climate-bar layers as visible. The owner confirmed that every button takes a tap with PP DATA open. If one ever ignores taps there, look here first: `strip.js` ignores touches while the renderer reports `onScreen` false. |
| Boost with PP DATA open, 0.2.75 | Simulated at 202 ms per reply: PP DATA boost every 0.6 seconds on the Engine page and 0.5 on Fuel, since page and widget share about four requests a second. Not measured on the car. Owner's decision: the open app has priority over the widget, so keep this sharing. |
| Widget switch, 0.2.75 | The reader stays up when the cluster changes widgets. Passed on the G87 on 2026-12-26: one reader through four timed switches, first new reading after 0.2 to 0.45 seconds, and the owner called it significantly faster. Until 0.2.74 each switch started a new reader, 1.5 to 1.9 seconds. Leaving for Maps still ends the reader. |
| PP PULL, not released yet | The owner reported it as not working. Reproduced offline: until now a widget switch, Maps or an engine stop erased the report, and the empty screen promised a start at 5 psi although a report needs 10. Do a pull above 10 psi on PP DATA, switch to PP PULL and check the report. Whether that is what the owner saw is not confirmed. |
| Maps and back, leaving PP DATA, a ten-minute soak, sleep/wake, M Mode after sleep | Data returns without opening PP DATA. |

**First M1 press.** The owner sees SPORT only on the second activation. The owner says it happens after a long sleep, not after a restart or fresh install. On 0.2.72 the first press after a restart was confirmed in the same second. Leading suspect, not proven on the car: waking clears the known button state, so when BMW sends nothing before the first press, that press is taken as the starting state. The journal then says `M1 was already selected, used as the starting state`. The controller did this offline until 0.2.73. Now a first report that comes at least 2 seconds after the wake or subscription counts as a press when BMW's physical button signal arrives within 250 ms of it. A report soon after the wake, or without that signal, is still a starting state and never requests a mode. In a capture every press worked, with both button signals 1 ms apart. `statusMConfigurationMDrive` never answers its getter on this car. Offline, a press delivered more than 250 ms late or a failed first command gives the same symptom. The service logs which one happened, at most 100 lines per start. Read them after the first press with `journalctl -u pp-data-overlays.service -b --no-pager | grep 'M Mode'`. Failed commands are deliberately not retried.

**Ethanol source.** MHD takes ethanol from a CAN sensor, so BMW's 550D may not follow it. Both readers fetch one byte in percent at `0xB00060D2` with service 23, `Ethanol Content (CAN)`. The address comes from the MHD 5.42 logger definitions in the owner's `MHD_DISASEMBLY` repo (`RamSources.java`) and is identical for all nine listed 5C64 version 14 programs. The read is sent only after F101 reports that software. `0xB00060C2` is `Ethanol Content (Active)`, which MHD can hold or replace. A value of 0 or above 100, a refusal or other software falls back to 550D, then OBD 52. The Details page still shows only the BMW reading. A 63 reply names no address, so the app's map and ethanol reads share one late reply window.

**New in 0.2.71, checked offline only.** Watch for these while doing the checks above.

- Engine asks the DME only for values the car does not publish itself. If a live signal stops, its DME read resumes.
- A silent gearbox no longer pauses engine readings, and fields the DME never answers are asked for less often.
- The Engine shift pictures load before the first pull needs them.
- Fuel flow is timed from each change of the injection counter, so steady driving shows a steady number.
- A failed settings save is retried every minute and no longer turns the gauges off.
- The cluster widget repaints only when something on it looks different.
- One failed seat status read no longer removes the seat button.
- Damaged Overlays settings are renamed to `settings.json.bad` and the service starts with defaults.
- After standby the widget keeps a healthy reader. A helper that keeps crashing restarts after 5 or 10 seconds, then at most every 30.

## Facts from the car

- Node emits `exit` but not `close` after the owner calls `disconnect()` on a forked helper, on Node 24 and on the car's Node 8. Helpers retired with `SIGKILL` do emit `close`. Replacement must wait for `exit`, and test doubles must emit it after `disconnect()`.
- Loading BMW's generator blocks the process for seconds. The reader prepares the schema before its lease loop starts, with a 15-second limit. The supervisor allows 20 seconds for the first message, then six seconds of silence.
- The `sps_8000` account and `mgu_persist` group (903) own `/var/opt/public` and `/var/opt/public/oap`. `settings-recovery.js` accepts that owner and group on those two directories only. App homes, the registry and files keep the strict check.
- With the engine stopped, OBD RPM is checked every five seconds. Unanswered probes back off to 30 seconds. No measurement is requested until RPM exceeds 500.

Useful lines from `journalctl -u pp-data-widgets.service -b --no-pager`:

- `PP DATA widget TASU schema not used at <stage> (<reason>)` names the failed check on the installed schema.
- `PP DATA Diagnostics: using installed TASU schema` or `generating TASU schema` shows the path taken.
- `PP DATA Diagnostics exited before its first message (<code>)` or `stopped answering` points to startup or native calls.
- `PP DATA widget TASU: DME measurement received` confirms a decoded reply.

If readings are missing, the last reader line present shows how far startup got. Continue from there. Do not start a second reader. Keep the foreground dashboard free to close normally.

## Published baseline

| Published component | Responsibility |
| --- | --- |
| PP DATA `pp_engine_preview` 0.2.75 | Head-unit app, settings and foreground diagnostic queue |
| `pp-data-overlays` 0.1.45 | Climate strip, widget registration and foreground relay |
| `pp-data-widgets` 0.1.8 | Standalone rendering, switch state, shift preferences and reader supervision |
| `pp-data-diagnostics` 0.1.8 | On-demand read-only child process for a selected widget |

Give the owner the full source URL **https://github.com/Boostedda13/PP-ID8-APPS/tree/main**. The Store installs all three tools with PP DATA. For the cluster check Robert’s cluster-render 0.11.0 or newer and follow any Store restart notice. Check actual installed versions after restart.

Two reports from the car have no established cause. Both PP displays once disappeared after about four minutes while BMW screens kept working, and the Store entered safe mode after a long sleep. If either returns, save the logs before restarting and leave recovery protections intact.

## Parked reproduction and acceptance

1. Disconnect other diagnostic equipment. Turn PP DASH on. It starts off on first install. After a normal cold start, leave PP DATA unopened. With the engine running safely outdoors, select [each center widget](../README.md#pp-data-cluster-widget-test) for at least 15 seconds on BMW Home. Record versions, layout, timestamps, first reading, longest gap and any exact caption. Distinguish missing registration, a visible empty widget and individual missing fields.
2. Compare opening Engine, switching to Fuel & Air and Settings, entering Fault Codes, then leaving via Home and Climate. Check one owner at a time, continuous fresh numbers through ordinary refreshes, no duplicate queries, no late replies after switches and no indefinite stale values. Switch PP DATA ↔ PP FUEL. Deselect to Maps and confirm the reader stops. Repeat after sleep/wake and soak for at least ten minutes.
3. Verify the **PP DASH** button at (141, 840), 80 × 120 on 2880 × 960, right of the heated wheel button. BMW puts seat ventilation at x 222 on cars that have it, and the G87 cannot say whether it does, so the button never reaches it. Check visibility, clearances, touch, zero shortcuts, restart persistence and the separate violet launcher. The widget service saves the green On state in `/var/opt/pp-data-widgets/settings.json`. Off stops the worker, reader and cluster layers. The service remains idle to listen for the next switch event. Verify the other climate controls still work.
4. **Before flashing, turn PP DASH off and leave PP DATA.** Verify no new PP diagnostic traffic. A transmitted request cannot be recalled. Never use a flash as a test. The switch does not pause foreground diagnostics.
5. Open the dashboard to sync shift preferences. Check all eight pictures in Head unit, Dash and Both modes, switch PP DATA ↔ PP FUEL, then leave and check live RPM takeover. Turning PP DASH off should leave head-unit artwork alone. Never replay a simulation frame after exit.

### If the widget is empty

After four seconds without key measurements in background mode, look for a caption replacing the logo. A foreground lease or shift image can suppress it. If authorized, save `journalctl -u pp-data-widgets.service -u pp-data-overlays.service -b --no-pager` and relevant Store logs before restarting. Redact identifiers. Compare these stages in order.

| Caption | Inspect next |
| --- | --- |
| Reader starting | The child has not sent its first message. Allow 20 seconds, then read the journal lines above. |
| Reader offline | Child installation, spawn, exits, IPC lease and heartbeat |
| Waiting for RPM | Fresh CDS RPM above 500, or an OBD 0C reply. Engine-off checks repeat every five seconds. |
| TASU config / TASU connection / Waiting for TASU | Installed schema, native module loading, proxy resolution and service availability |
| TASU refused / TASU read failed / DME timeout / Waiting for DME | Request acceptance, reply timing, matching and decoded fields |

### Where to trace ownership

Paths below are relative to this source directory or its `tools/pp-data-overlays/` folder.

- Foreground `src/main.js`, `src/telemetry.js` and `package/data/features.js` coordinate the active page and selected widget on one queue. Fault Codes reserves diagnostics. `package/renderer/cluster-widget.js` forwards `engine-widget` over `/run/pp-data-overlays/ctl.sock`. Trace `service.js`, `widget-client.js`, the private `/run/pp-data-widgets/ctl.sock`, `widget-service.js` and `widget.js` for owner changes, including disconnect or five seconds of silence.
- `widget-layer.js` offers the widgets chosen on the Overlays page to cluster-render, at most the six in `package/data/widget-views.js`. Each has a 2 by 2 placeholder layer, and the one full picture belongs to the widget on screen. The 125 ms draw interval caps drawing at 8 fps. Measure ECU reply cadence separately. Display carryover is bounded to 900 ms for boost and 1.6 s for other fields. Check decoder expiry separately.
- With foreground absent, a selected widget and the saved switch On, Widgets launches `diagnostic-reader.js` from the Diagnostics payload on a short renewable lease. `widget-worker.js` supplies passive signals. The optional profile supplies presentation only. Widgets caches validated shift limits, destination, enablement and language in `display.json`. The switch file never accepts settings from PP DATA. App takeover, revocation or dismissal must release the child.
- `installedTasu()` tries the manager-owned PP app schema `someipInterfaces/com_harman_infotainment_systemfunctions_tasu_tasu_InternalTasu.json` before runtime generation. Verify registry path, ownership, schema and `someip.node` loading on the actual firmware. Check `native-invoke.js` and `widget-intake.js` before assuming a decoding bug.
- [Cluster widgets by diagnostic request](WIDGET-REQUESTS.md) lists what each widget asks for.
- Reuse grouped responses in `package/data/cluster-signals.js`. Boost is 4205 minus 4201, and 4205 is read together with retard 554C. Fuel uses 5658, 56C1, 5889, 5816 and 58F3. One MHD memory read supplies ethanol and the active map. Ethanol falls back to 550D, then OBD 52. Confirm response identity before decoding. Avoid one request per field.

## Cluster design goals

Keep all widgets SAE-only, with large text and minimal repeated units. The owner rejected ignition bars, a colored arc gauge and a boost line chart on PP DATA, and chose **Rising slats**: 20 leaning bars of 2 psi each on a fixed 0 to 40 psi scale, with the peak of the last pull in white, the scale printed below and a line above the bottom row. Boost is always the pressure before the throttle, or a dash. Never substitute the car's own boost display. Black, white and violet carry the design. Use full, saturated colors only. The owner rejected pastel and faded ones. Color belongs to the icons, which replace words and never move when a number gets wider. Keep the MHD map tag, the two-second map switch screen, E content, average retard, and actual intake temperature with the small difference from outside. Do not repeat what the factory dash shows. Peak belongs to the last pull, which starts above 5 psi after two seconds under 3 psi. PP FUEL uses the same style: a crosshair instead of the word Target, a white target slat, and separate high-pressure and in-tank pump icons. PP BOOST, PP HEAT, PP KNOCK and PP PULL follow the same rules. Omit torque, horsepower and MHD controls. Keep the eight original shift images selectable for Head unit, Dash or Both, including parked simulation on any PP widget. Leave factory Maps clear.

Brightness control remains a research idea. No independent physical backlight override has been verified for either screen. Preserve factory dimming and safety behavior.

The original PP.Tuned Review Studio PNG lives in Boostedda13/pp_data_log_review_tool under _analysis/unified_app/frontend/public/brand/pp-tuned-logo.png (blob d24ed5b1c00b3bfb0a514f227c143d0f38682851). Run node tools/dev/bake-wordmark.cjs /path/to/pp-tuned-logo.png to bake its two masks. The cluster draws the accent in shortcut violet #7532E5. Run `python3 tools/dev/bake-widget-icons.py` with Pillow to regenerate the widget icons, which are our own drawings. The owner likes the style of a third-party icon font (dashicon2) that appears to be MoTeC's. Do not publish its glyphs without permission.

## Verification

Follow the [release checks](WORKFLOW.md#tests-and-local-screen-preview) on every runtime change. Exercise real local sockets, toggle persistence, disconnects, stale heartbeats, foreground handoff and both widgets. The 0.2.75 build passed 500 source JavaScript cases, 493 extracted-package cases and the Python checks on Linux with Node 24. The four packages also passed syntax, the socket test and a real reader start with a 3.5-second generator stall on Node 8.17. On Windows run the suite in a Linux container from an LF checkout, because it needs Unix sockets, file owners and modes. The [isolated package test](../tools/dev/verify-widget-package.cjs) uses a real local socket but supplies a fake worker, reader channel, intake and renderer. It invokes the reader loop directly. `tests/widget-live.cjs` forks the real reader against `tests/support/bmw-reader-fakes.cjs`. Neither can verify the installed child path, the BMW native proxy, actual RPM or ECU replies. Add regression coverage for the first observed failure and repeat the parked checks before closing the issue.

## Heated-seat release status

See [seat drawing checks](HEATED-SEAT-DRAWING.md). Test on the G87 with factory climate controls visible, including maximum heat, settled Off, camera and return to Home. Keep the button geometry and symbol rules below.

## MHD map readback and command feedback

With the MHD strip enabled, the first eligible Engine frame checks the current map on each visit and after foreground focus returns. A previous highlight clears on exit. An unrelated gauge request or another tab’s gauge retry timer cannot delay starting the check. A missed or inconclusive map response retries with backoff from two to 30 seconds. A genuine response-pending reply gives a waking ECU up to 13 seconds to finish. A late untagged slot response must retire before a new slot read can start.

PP DATA reads the software identity first. Programs `00005C64` and `00005D55` support the documented single-byte slot query. Values 0–3 select Maps 1–4. A verified single unsupported program displays its eight-digit ID. An ambiguous unsupported identity or a definitive slot refusal displays **Map read unavailable**. An incomplete identity, timeout or out-of-range slot leaves the map unknown and eligible for retry. Reopen Engine after changing the map through MHD’s steering-wheel menu. [IterioDev supported programs](https://github.com/IterioDev/car-apps/blob/7a460bda7968c686611cdcaaaa0db287e31d888d/apps/iteriodev_liveadjust/README.md) · [Reference slot reader](https://github.com/cauliflowermossgrape/idrive7-apps/blob/3ae40fb10404aff273bc52d1ecc1cc597ff6256a/apps/live_adjustments/mhd.js)

The rightmost LED and its message share a color in English and Spanish. A verified DME identity reply shows green **DME connected**. A valid slot reply shows green **Map 3 read from DME**, for example. A matching command echo shows **Map 1 accepted by DME** and highlights that choice. Refusals show red. Waiting, inconclusive results and unavailable reads show amber. A driver command retires an in-flight startup read, so late replies cannot change the message or highlight. Exhaust and Max Cooling start unknown. Max Cooling On requires a fresh engine reading above 500 rpm.

Regression tests exercise software identification, delayed and stale replies, lookup on tab return, and foreground loss. Renderer tests check the LED, the entire message and the button positions at three widths in both languages. Upstream has published a parked-vehicle Map 1 read on `00005D55`. Both supported programs have been tested here with simulated ECU replies. The target car still needs a parked check with a known alternate map. [Startup regressions](../tests/mhd-startup.cjs) · [Status and rendering tests](../tests/mhd-feedback.cjs) · [Upstream parked-vehicle result](https://github.com/cauliflowermossgrape/idrive7-apps/pull/358)

## UI and interaction preferences

- Put palette, font roles, and sizes in [theme.js](../package/renderer/theme.js). Use the bundled bold italic atlas for labels and bold for values. Keep a black dashboard background, vivid per-metric labels and bars, and white values. Use compact full-width gauges with shallow slanted bar ends, small corner radii, and separated colors. Oil is red. Use named font/size roles, keeping required glyphs in any subset. Keep PP branding tall enough to read with its wide italic shape and rounded off-white tile.
- Keep Engine, Fuel & Air, Transmission, Details, Fault Codes, and Settings. Keep fuel flow and history line charts on Fuel & Air. Leave out Trips and diesel-only screens. Use distinct Details colors and label Engine speed as written. Keep horsepower and torque scale text in whole numbers and round live SAE boost to whole psi. Live boost and the bar respond to fresh readings. Peak boost remains its own value. Gear renders number-first in gear, for example `8D`, and preserves standalone `P`, `N`, and `R`.
- Keep the gauge table left. On the right pair Shift Encouragement with Simulate, MHD strip with Shift images when available, and keep Español on its own row. Show Start RPM and Optimal shift point RPM when enabled. Keep Display units above Overlays. Preserve separate touch targets, knob access and explicit state text.
- Keep **Overlays** directly below the stack as a separate dark button with a bright white border and a cyan right-facing chevron. Knob focus reaches both first-row controls, then the remaining preferences, Overlays, and the gauge controls.
- In the gauge table, use clear row borders, left-aligned columns, and closely spaced maximum, warning, and alarm controls. Group the optional alarm rows above the rest. Yellow and red borders show only the configured ranges. SAE settings use the selected display unit, including conversion of limits and temperature differences. A tap moves one displayed unit. Holds use bounded steps of at most 10 for ordinary rows and 100 for RPM. Boost may use smaller holds. Preserve the separate maximum for Intake above outside.
- Keep the optional Engine MHD strip above the gauges with Maps left, Exhaust centered, Max Cooling next and status at the far right. Use a bright neutral outline on unselected buttons and a thicker gold outline for the selected map. Spanish mode shows `Jomar's` in Isle of Man Green between Maps and Exhaust. Align the bottom of the lettering with the visible tires. The G80 thumbnail immediately to its right uses the full 224 × 104 transparent `jomarg80.png` scaled proportionally to 64 logical pixels high. The gzipped straight RGBA asset preserves every source pixel and both bumpers. The title renders alone on renderers without image support. Keep the engine/tune prerequisites on both touch and knob actions.
- Fault Codes needs bordered results with code, meaning, control unit, and status flag. Use large bordered Scan and Clear buttons in the lower left. Ready status is green, warnings amber, errors red, and informational text cyan. Keep pink out of Fault Codes. Read a previous scan count from one saved summary. Do not present that count as a current scan. Opening Fault Codes starts a scan. The Scan button repeats it. Swipe either list independently and keep Previous and Next for code navigation by knob. Clear requires confirmation, fresh engine-off and stationary readings.
- Touch and knob use the same actions. Rotation moves through visible enabled targets, including the MHD strip. Press selects. Gold focus expires after five idle seconds. Numeric edit begins with a press, rotation adjusts a draft, the next press saves, and Left/Back cancels. Keep focus scoped to the current page and support the minus/plus fallback when FrontCCU detents are unavailable.
- Store and launcher icons, climate-bar icons, and Settings thumbnails share the approved artwork. Compact Overlays sections use color-coded borders and save screen space. Tap an individual shortcut slot to open its inline picker with app artwork in parentheses. The actual lower shortcuts are icon-only. Use zero through four assigned slots, balanced around Climate Menu. First install seeds one PP DATA shortcut centered to its left. A saved count or assignment wins on subsequent launches and upgrades. Keep the heater positions and default visibility.

## Design and runtime boundaries

- Foreground code in `src/main.js` controls ownership and lifetime. Use [the source map](../README.md#source-map) for telemetry, diagnostic decoders, layouts, and controls. Limit foreground requests to the active page and selected widget. Keep history page-scoped. Gear on Engine uses only the needed gear reads. Transmission handles the rest of its data. Live boost needs a page-appropriate cadence and a fresh source. Peak bookkeeping must not feed the gauge or delay live values.
- Vehicle signals and TASU transport are separate from the drawing model. UDS and OBD request and decoding changes belong in the catalog, EGS, diagnostic, fault, or MHD modules that own the operation. Use the on-firmware schemas and existing allowlists and confirmation checks. Do not add poll loops on unrelated pages or treat stale gear, speed, RPM, or mode as current. When fault meanings are missing, compare the DTC, control-unit address or SGBD, and the description lookup in the actual package. A local fallback string does not prove the lookup table is complete.
- Keep in-flight work bounded. Use one active request where required, explicit cancellation or generation guards, and release timers, listeners, textures, and sockets on tab exit, service close, or provider loss. Resolve acknowledged state before displaying a command as accepted. The app stops telemetry and dashboard work on true exit. Overlays and Widgets continue independently. Widgets supervises the on-demand reader. Avoid multiple overlapping worker instances and never stack seat surfaces when state changes.
- At 2880 × 960, keep dashboard claims within their app area. A renderer close event after an incidental outside touch can occur while RHMI still owns the screen. Recover the retained frame in that case. A real Home/Climate transition or renderer loss follows normal lifecycle handling. Verify focus before redisplaying. Do not route those outside taps to the dashboard.
- Use one small companion surface per shortcut, heater or PP DASH button. The word DASH stays under the PP logo and its color is the only On/Off cue. The owner asked for the whole button to take the touch. Keep BMW's temperature, Climate Menu, and unrelated touch regions outside the claims. Keep the seat glyph fixed. Only one tool may draw a seat button: while PP has a seat button on the screen, it keeps the other overlay tool's button on that spot switched off. The owner asked for no bars: a seat or wheel symbol is red at every heat level and white at Off, and every other pixel of its surface stays transparent. System overlay priority over camera or other surfaces needs an on-car check.
- Keep Overlays settings in the app and the independent renderer client and control service in the companion. If the Settings page says the tool is unavailable after install, check the Store versions, service status, authorized app UID/socket ownership, then renderer readiness and effective service drop-ins. An installed tool may still need the head-unit restart supplied by the Store. A visible shortcut press proves input delivery only. Opening PP DATA requires the live applet metadata, correct firmware navigation schema, and confirmed screen or normal launch fallback.
- Shift lights are opt-in. The companion reads engine speed and draws through the required Cluster renderer. Engine and cluster access belong to the companion while it provides these lights. Keep the foreground Settings page scoped to editing and reporting the companion’s state. Verify native M lights on a G80 and custom guide/HUD output on a vehicle without factory lights.
- M Mode configuration is opt-in. Save mappings without issuing a command. Send ROAD or SPORT only with confirmed eligible BMW state. Keep TRACK inside BMW's factory controls. Validate the M setup transitions, normal shutdown release, manual override, and fresh wake in the car before treating fixture checks as end-to-end evidence.

## What we learned from failures

| Symptom | How to investigate |
| --- | --- |
| Store listed the app, built its archive, and then failed to install | Read the updater and deploy logs in order: source discovery, download/build, verification, SDK linking/repack, and the BMW AppManager call. PP DATA 0.2.3 failed repeatedly during `generateSomeipInterfaces`, including fresh attempts. The log truncated the underlying error. It did not establish a font issue, a hard size limit, or a specific invalid interface. Compare the shipped manifests and installed firmware requirements before rebuilding. |
| App opened with live data in a plain list | Verify actual renderer readiness and view ownership before changing the decoders. The RHMI fallback can show valid live values while the GPU dashboard is absent. Some outside touches triggered this through a transient visibility close event. Preserve the retained view while the app is still foreground. |
| Factory parts of the climate bar disappeared | Check geometry, alpha, and independent surfaces. A background fill can hide the visible OEM controls while the OEM still receives touch. Keep each surface inside its own button and leave the pixels it does not use transparent. |
| A bar shows under a heated seat or the wheel | PP DATA draws none since Overlays 0.1.44, so look for another tool. The service journal says once whether IterioDev Overlays was not running, had its seat buttons off already, or which of its buttons were switched off. A failed check is logged there once. The automatic tests do not run a second tool's drawing code; `tools/dev/seat-composition.cjs` checks the request against the real tool. |
| PP shortcut shows four generic dots or reacts without opening the app | Check the shared bundled PP artwork and the saved slot's icon override, then follow the launch request through the live registry and generated firmware navigation schema. Keep app ID, entry state, and factory address handling separate from how the button looks. |
| Multiple Store sources show the same GitHub account | The sign-in identity is separate from the repository and channel. Verify the configured repositories and manifest contents. PP DATA is published only on the manually added personal source. |

# PP DATA handoff for the G87

Start with the [next-session prompt](NEXT-SESSION.md) and [workflow](WORKFLOW.md). The priority is **live cluster data with PP DATA closed**. The widget can appear without receiving a single measurement.

## Open issue for Claude

**Root cause confirmed on the G87 on 2026-12-26. Release 0.2.69 fixes it. The PP DATA to PP FUEL switch passed on the car the same day.**

On 0.2.69 the reader accepted the installed schema, and the passive worker stayed up across reader changes. After the switch to PP FUEL a new reader started and decoded a DME measurement 1.6 seconds later. Still open: Maps and back, leaving PP DATA, a ten-minute soak, sleep/wake and M Mode after sleep.

**Release 0.2.70 covers three reports from the car on 2026-12-26. None of it has run on the car yet.**

- Widget delay with PP DATA open. The Engine and Fuel page reads crowded out ignition and retard, and the queue only moved on a page repaint. In the scheduler simulation those values refreshed every 2.9 to 6.4 seconds. `diagnostics.js` now gives widget signals two turns in three and keeps the queue moving between repaints at the standalone reader's 125 ms pace. The simulation gives 0.6 to 1.0 seconds on average. The real DME reply time is unmeasured, so the 125 ms gap may be slower than needed. Measure it before raising the pace.
- Ethanol on MHD flex fuel cars. MHD takes ethanol from a CAN sensor, so BMW's 550D may not follow it. Both readers now fetch one byte at `0xB00060D2` with service 23, `Ethanol Content (CAN)` in percent. The address comes from the MHD 5.42 logger definitions in the owner's `MHD_DISASEMBLY` repo (`RamSources.java`), identical for all nine listed 5C64 version 14 programs. `0xB00060C2` is `Ethanol Content (Active)`, which MHD can hold or replace. The read is sent only after F101 reports 5C64 version 14. A value of 0 or above 100, a refusal or other software keeps 550D, then OBD 52. The app's Details page still shows only the BMW reading. A 63 reply names no address, so the app's map and ethanol reads share one late reply window.
- M1 to SPORT needs a second press. Not fixed. `statusMConfigurationMDrive` never answers its getter here. In a capture every press worked, with both signals 1 ms apart. The failure fits the first press after the service restarts. A press delivered over 250 ms late, or a failed first command, reproduces it offline. The service now logs `PP DATA M Mode:` lines (at most 100 per start) that tell the two apart.

Read them with `journalctl -u pp-data-overlays.service -b --no-pager | grep 'M Mode'` after the first press on 0.2.70.

With 0.2.68 installed, a cold start with PP DATA closed produced a decoded DME measurement 17 seconds after boot. Data stopped at 120 seconds, when the cluster changed from PP DATA to PP FUEL. The widget service stayed active with no reader or passive worker, and never started another.

Node emits `exit` but not `close` after the owner calls `disconnect()` on a forked helper. This happens on Node 24 and on the car's Node 8. `widget.js` waited for `close` before starting a replacement. Any widget switch, visit to Maps or app takeover therefore ended standalone data until the service restarted. M Mode had the same fault when it replaced a silent worker after sleep. Both now accept `exit`. Helpers retired with `SIGKILL` do emit `close` and were not affected. Test doubles must emit `exit` after `disconnect()`. The earlier ones emitted `close` and hid this.

The passive worker (CDS RPM, boost, outside temperature) had its own fault. `refresh()` read the clock, forked the worker, then compared the older time with the worker's start stamp. A fork that took one millisecond looked like a clock step and the worker was retired at once. The worker now takes the caller's time.

Release 0.2.68 fixed two further faults found offline:

| Fault through 0.2.67 | 0.2.68 |
| --- | --- |
| Without a usable installed TASU schema, the reader loaded BMW's generator after its 1.5-second lease watchdog had started. Loading blocks the process. A block of about 1.7 seconds or more made the watchdog fire before the queued leases were read. The reader exited silently with code 0 and restarted every five seconds without ever measuring. | The schema is ready before the lease loop starts, with a 15-second limit. The watchdog reads queued leases after a stall. An expired lease still blocks every request. The supervisor allows 20 seconds for the first message, then six seconds of silence. |
| With CDS RPM missing, one OBD reply at or below 500 rpm, or three unanswered probes, stopped RPM checks until PP DATA was opened. A widget selected before engine start stayed empty. | OBD RPM is checked again every five seconds while the engine is stopped. Unanswered probes back off to 30 seconds. No measurement is requested until RPM exceeds 500. |

The G87 rejected the installed schema: `not used at registry (verification failed)`. BMW's `sps_8000` account and `mgu_persist` group (903) own `/var/opt/public` and `/var/opt/public/oap` there. Since 0.2.69 `settings-recovery.js` accepts that owner and group on those two directories only. App homes, the registry and files keep the strict check. The same walk serves settings recovery, which could not work on this car before. The unused `diagnosticUntil` worker field was removed.

Useful lines from `journalctl -u pp-data-widgets.service -b --no-pager`:

- `PP DATA widget TASU schema not used at <stage> (<reason>)` names the failed check on the installed schema.
- `PP DATA Diagnostics: using installed TASU schema` or `generating TASU schema` shows the path taken.
- `PP DATA Diagnostics exited before its first message (<code>)` or `stopped answering` points to startup or native calls.
- `PP DATA widget TASU: DME measurement received` confirms a decoded reply.

If readings are still missing, the last reader line present shows how far startup got. Continue from there. Do not accelerate polling or start a second reader. Keep the foreground dashboard free to close normally.

## Published baseline

| Published component | Responsibility |
| --- | --- |
| PP DATA `pp_engine_preview` 0.2.70 | Head-unit app, settings and foreground diagnostic queue |
| `pp-data-overlays` 0.1.40 | Climate strip, widget registration and foreground relay |
| `pp-data-widgets` 0.1.3 | Standalone rendering, switch state, shift preferences and reader supervision |
| `pp-data-diagnostics` 0.1.3 | On-demand read-only child process for a selected widget |

Give the owner the full source URL **https://github.com/Boostedda13/PP-ID8-APPS/tree/main**. The Store installs all three tools with PP DATA. For the cluster check Robert’s cluster-render 0.11.0 or newer and follow any Store restart notice. Check actual installed versions after restart.

**Vehicle evidence.** On the G87, readings previously appeared only on Engine. The owner saw blanks between updates roughly 5–10 seconds apart, no standalone data through 0.2.65 and no visible PP switch beside the passenger heater. On 0.2.66 the owner then confirmed that switching PP On produced **Check diagnostics** until opening the dashboard. This isolated a permission veto before the standalone reader started. The precise profile check is unknown. The standalone service removed that profile dependency, but the symptom persisted. A prior simultaneous loss of both PP displays after about four minutes left BMW screens working. Store safe mode after long sleep was also reported. Record these separately. No cause was established. Preserve logs and leave recovery protections intact.

## Parked reproduction and acceptance

1. Disconnect other diagnostic equipment. Turn the single PP slider On. Its first-install default is Off even if the old app preference was On. After a normal cold start, leave PP DATA unopened. With the engine running safely outdoors, select [each center widget](../README.md#pp-data-cluster-widget-test) for at least 15 seconds on BMW Home. Record versions, layout, timestamps, first reading, longest gap and any exact caption. Distinguish missing registration, a visible empty widget and individual missing fields.
2. Compare opening Engine, switching to Fuel & Air and Settings, entering Fault Codes, then leaving via Home and Climate. Check one owner at a time, continuous fresh numbers through ordinary refreshes, no duplicate queries, no late replies after switches and no indefinite stale values. Switch PP DATA ↔ PP FUEL. Deselect to Maps and confirm the reader stops. Repeat after sleep/wake and soak for at least ten minutes.
3. Verify the separate **PP** slider at (2620, 853), 120 × 94 on 2880 × 960, immediately right of passenger heat. Check visibility, clearances, touch, zero shortcuts, restart persistence and the separate violet launcher. The widget service saves the green/right On state in `/var/opt/pp-data-widgets/settings.json`. Off stops the worker, reader and cluster layers. The service remains idle to listen for the next switch event. Verify the other climate controls still work.
4. **Before flashing, turn PP Off and leave PP DATA.** Verify no new PP diagnostic traffic. A transmitted request cannot be recalled. Never use a flash as a test. The switch does not pause foreground diagnostics.
5. Open the dashboard to sync shift preferences. Check all eight pictures in Head unit, Dash and Both modes, switch PP DATA ↔ PP FUEL, then leave and check live RPM takeover. Turning PP Off should leave head-unit artwork alone. Never replay a simulation frame after exit.

### If the widget is empty

After four seconds without key measurements in background mode, look for a caption replacing the logo. A foreground lease or shift image can suppress it. If authorized, save `journalctl -u pp-data-widgets.service -u pp-data-overlays.service -b --no-pager` and relevant Store logs before restarting. Redact identifiers. Compare these stages in order.

| Caption | Inspect next |
| --- | --- |
| Check diagnostics | Check installed versions and pending restarts. Only the old implementation emits this message. |
| Reader starting | The child has not sent its first message. Allow 20 seconds, then read the journal lines above. |
| Reader offline | Child installation, spawn, exits, IPC lease and heartbeat |
| Waiting for RPM | Fresh CDS RPM above 500, or an OBD 0C reply. Engine-off checks repeat every five seconds. |
| TASU config / TASU connection / Waiting for TASU | Installed schema, native module loading, proxy resolution and service availability |
| TASU refused / TASU read failed / DME timeout / Waiting for DME | Request acceptance, reply timing, matching and decoded fields |

### Where to trace ownership

Paths below are relative to this source directory or its `tools/pp-data-overlays/` folder.

- Foreground `src/main.js`, `src/telemetry.js` and `package/data/features.js` coordinate the active page and selected widget on one queue. Fault Codes reserves diagnostics. `package/renderer/cluster-widget.js` forwards `engine-widget` over `/run/pp-data-overlays/ctl.sock`. Trace `service.js`, `widget-client.js`, the private `/run/pp-data-widgets/ctl.sock`, `widget-service.js` and `widget.js` for owner changes, including disconnect or five seconds of silence.
- `widget-layer.js` offers `ppdata` and `ppfuel` to cluster-render. One visible widget at a time. The 125 ms draw interval caps drawing at 8 fps. Measure ECU reply cadence separately. Display carryover is bounded to 900 ms for boost and 1.6 s for other fields. Check decoder expiry separately.
- With foreground absent, a selected widget and the saved switch On, Widgets launches `diagnostic-reader.js` from the Diagnostics payload on a short renewable lease. `widget-worker.js` supplies passive signals. The optional profile supplies presentation only. Widgets caches validated shift limits, destination, enablement and language in `display.json`. The switch file never accepts settings from PP DATA. App takeover, revocation or dismissal must release the child.
- `installedTasu()` tries the manager-owned PP app schema `someipInterfaces/com_harman_infotainment_systemfunctions_tasu_tasu_InternalTasu.json` before runtime generation. Verify registry path, ownership, schema and `someip.node` loading on the actual firmware. Check `native-invoke.js` and `widget-intake.js` before assuming a decoding bug.
- Reuse grouped responses in `package/data/cluster-signals.js`. Boost uses 4205 minus 4201. Ignition uses 4A49, 4A4A and 4A4C–4A4F. Retard uses 554C. Fuel uses 5658, 56C1, 5889, 5816 and 58F3. Ethanol uses 550D or OBD 52. Confirm response identity before decoding. Avoid one request per field.

## Cluster design goals

Keep both widgets SAE-only, with large text and minimal repeated units. Use the violet PP.Tuned logo, turbo artwork and small psi beside boost, clear separation from six ignition bars, and Target between fuel targets. Show only intake above ambient for temperature. Keep timing correction distinct from individual knock readings. Omit torque, horsepower and MHD controls. Keep the eight original shift images selectable for Head unit, Dash or Both, including parked simulation on either PP widget. Leave factory Maps clear.

Brightness control remains a research idea. No independent physical backlight override has been verified for either screen. Preserve factory dimming and safety behavior.

The original PP.Tuned Review Studio PNG lives in Boostedda13/pp_data_log_review_tool under _analysis/unified_app/frontend/public/brand/pp-tuned-logo.png (blob d24ed5b1c00b3bfb0a514f227c143d0f38682851). Run node tools/dev/bake-wordmark.cjs /path/to/pp-tuned-logo.png to bake its two masks. The cluster draws the accent in shortcut violet #7532E5. Run `python3 tools/dev/bake-turbo.py` with CairoSVG and Pillow to regenerate the cached turbo graphic. Keep boost above its divider and Target between the two target readings.

## Verification

Follow the [release checks](WORKFLOW.md#tests-and-local-screen-preview) on every runtime change. Exercise real local sockets, toggle persistence, disconnects, stale heartbeats, foreground handoff and both widgets. The 0.2.70 release passed 462 source JavaScript cases, 460 extracted-package cases and the Python checks on Linux with Node 24. The four packages also passed syntax, the socket test and a real reader start with a 3.5-second generator stall on Node 8.17. On Windows run the suite in a Linux container from an LF checkout, because it needs Unix sockets, file owners and modes. The [isolated package test](../tools/dev/verify-widget-package.cjs) uses a real local socket but supplies a fake worker, reader channel, intake and renderer. It invokes the reader loop directly. `tests/widget-live.cjs` forks the real reader against `tests/support/bmw-reader-fakes.cjs`. Neither can verify the installed child path, the BMW native proxy, actual RPM or ECU replies. Add regression coverage for the first observed failure and repeat the parked checks before closing the issue.

## Heated-seat release status

See [seat drawing checks](HEATED-SEAT-DRAWING.md). Test on the G87 with factory climate controls visible, including maximum heat, settled Off, camera and return to Home. Keep the button geometry and LED rules below.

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
- Use one small companion surface per shortcut, heater or PP switch. Keep BMW's temperature, Climate Menu, and unrelated touch regions outside the claims. Keep the seat glyph fixed. Only one tool may draw a seat button: while PP has a seat button on the screen, it keeps the other overlay tool's button on that spot switched off. A seat owns its LED strip, rows 99–106 across all 120 columns. While heat is on, paint the whole strip: `#010408` under faces at columns 0–23, 32–55, 64–87 and 96–119, red for confirmed levels and `#363636` for the seat's remaining levels. Keep the plain strip while the seat's heat request is with the car and for about three seconds after a seat tap or a change of level, Off included. A settled Off leaves the strip fully transparent. Test every painted frame over a full-length red line under the seat. System overlay priority over camera or other surfaces needs an on-car check.
- Keep Overlays settings in the app and the independent renderer client and control service in the companion. If the Settings page says the tool is unavailable after install, check the Store versions, service status, authorized app UID/socket ownership, then renderer readiness and effective service drop-ins. An installed tool may still need the head-unit restart supplied by the Store. A visible shortcut press proves input delivery only. Opening PP DATA requires the live applet metadata, correct firmware navigation schema, and confirmed screen or normal launch fallback.
- Shift lights are opt-in. The companion reads engine speed and draws through the required Cluster renderer. Engine and cluster access belong to the companion while it provides these lights. Keep the foreground Settings page scoped to editing and reporting the companion’s state. Verify native M lights on a G80 and custom guide/HUD output on a vehicle without factory lights.
- M Mode configuration is opt-in. Save mappings without issuing a command. Send ROAD or SPORT only with confirmed eligible BMW state. Keep TRACK inside BMW's factory controls. Validate the M setup transitions, normal shutdown release, manual override, and fresh wake in the car before treating fixture checks as end-to-end evidence.

## What we learned from failures

| Symptom | How to investigate |
| --- | --- |
| Store listed the app, built its archive, and then failed to install | Read the updater and deploy logs in order: source discovery, download/build, verification, SDK linking/repack, and the BMW AppManager call. PP DATA 0.2.3 failed repeatedly during `generateSomeipInterfaces`, including fresh attempts. The log truncated the underlying error. It did not establish a font issue, a hard size limit, or a specific invalid interface. Compare the shipped manifests and installed firmware requirements before rebuilding. |
| App opened with live data in a plain list | Verify actual renderer readiness and view ownership before changing the decoders. The RHMI fallback can show valid live values while the GPU dashboard is absent. Some outside touches triggered this through a transient visibility close event. Preserve the retained view while the app is still foreground. |
| Factory parts of the climate bar disappeared | Check geometry, alpha, and independent surfaces. A background fill can hide the visible OEM controls while the OEM still receives touch. Keep each surface inside its own button and leave the pixels it does not use transparent. A seat's LED strip is not unused: the seat paints all of it while heat is on. |
| A solid line crosses all four heated-seat LEDs or flashes at Off | First check that only one tool draws the seat buttons: the service journal says once whether IterioDev Overlays was not running, had its seat buttons off already, or which of its buttons were switched off, and a failed check is logged there once. A painted strip does not cover a surface stacked above it. Then check the strip. Compose every painted frame over a full-length red line and require separate LEDs. A red bridge on even one row fails. The strip must stay painted from the tap until the car has answered and Off has settled. A test over a clean background alone passes a see-through strip. The automatic tests do not run a second tool's drawing code; `tools/dev/seat-composition.cjs` checks the request against the real tool. |
| PP shortcut shows four generic dots or reacts without opening the app | Check the shared bundled PP artwork and the saved slot's icon override, then follow the launch request through the live registry and generated firmware navigation schema. Keep app ID, entry state, and factory address handling separate from how the button looks. |
| Multiple Store sources show the same GitHub account | The sign-in identity is separate from the repository and channel. Verify the configured repositories and manifest contents. PP DATA is published only on the manually added personal source. |

Keep current behavior and unresolved observations here. Use Git history for previous releases.

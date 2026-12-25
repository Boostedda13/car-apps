# PP DATA development

The personal Store serves PP DATA `0.2.66` with PP DATA Overlays `0.1.36` and Diagnostics `0.1.1`. In MGU Store, add the full source URL `https://github.com/Boostedda13/PP-ID8-APPS/tree/main` and install PP DATA. The Store installs both tools as dependencies. [Personal Store](https://github.com/Boostedda13/PP-ID8-APPS/tree/main)

Development source, tests, and notes live on `main` in `Boostedda13/car-apps`, under `apps/pp_engine_preview/source`. Change the source there and use the separate Store repository for installable packages.

- [Repo instructions](AGENTS.md)
- [Cloud setup, local preview, tests, and publishing](docs/WORKFLOW.md)
- [Reassign or replace the Shift Encouragement pictures](docs/WORKFLOW.md#reassign-or-replace-shift-encouragement-pictures)
- [Project handoff and lessons learned](docs/HANDOFF.md)
- [Prompt for a new Cloud session](docs/NEXT-SESSION.md)

## Pause diagnostics

Before external diagnostics or flashing, park and switch **Settings → Diagnostics** off. Reopen PP DATA and confirm the red Off switch persisted. Allow any request already sent to finish and follow the flashing tool’s readiness checks. PP DATA cannot stop other apps or confirm that the vehicle is ready to flash.

Off stops new PP DATA diagnostic requests, including cluster reads, fault scans and clears, MHD map checks and adjustments. It survives app exit and normal restarts. Passive vehicle signals, shortcut and climate controls remain available. Choose On to resume after the external tool has finished. Existing profiles default to On. Open PP DATA once after installation to finish settings recovery. The companion waits for saved preferences before requesting diagnostic data.

## PP DATA cluster widget test

When installing or updating Overlays, MGU Store shows **Restart pending** on the companion if Cluster Renderer has not confirmed loading the PP DATA widget registration. While parked, use **MGU Store → Settings → Restart head unit** once if prompted. The update never requests an automatic reboot. If the registration is already loaded, proceed directly. While parked, try ROAD and use the steering-wheel content selector to choose **PP DATA**. Switch back by choosing Maps. BMW controls availability by layout.

Select **PP DATA** for turbo gauge pressure in psi before the throttle (generic boost when unavailable), ignition angles in cylinder order 1–6, mean knock retard, fuel alcohol percentage and intake temperature above ambient. Cylinder angles are not individual knock corrections. Select **PP FUEL** for HPFP rail pressure and lambda versus targets, LPFP low-side pressure and fuel alcohol percentage. All pressures are in psi. IAT diff is the rise in °F. Blue ignition bars indicate positive angles and red bars indicate negative angles. Support varies by DME. A dash indicates unavailable data. Readings are sampled at different times and are unsuitable for tuning logs.

**G87 verification pending.** Standalone readings failed through 0.2.65. See the [parked test and status captions](docs/HANDOFF.md#parked-reproduction-and-acceptance).

Tap **PP** immediately to the right of passenger seat heat on the bottom climate bar. Green with the thumb on the right means the saved background preference is On. It does not confirm live readings. Red with the thumb on the left means disabled. This is the same saved switch as **Settings → Overlays → Widget diagnostics**. It defaults to On and works with zero shortcuts. The separate violet shortcut opens PP DATA. Global Diagnostics Off always takes priority. The Store installs PP DATA Diagnostics `0.1.1` with PP DATA and Overlays. When a PP widget is showing and the app is closed, Overlays starts this tool on demand. It stops on app takeover, loss of permission or widget dismissal. The widget switch controls background reads only. Use the global **Settings → Diagnostics** switch before external diagnostics or flashing. An unreadable or unresolved profile prevents background reads.

Overlays owns both entries. The selected widget can request measurements while the engine runs with PP DATA closed. The selected widget shares one diagnostic queue with Engine, Fuel & Air, Transmission, Details and Settings. Fault Codes reserves the queue. An active Engine simulation overrides live widget sampling. Diagnostics Off applies across both processes. No MHD commands run in either widget.

In Settings, enable **Shift Encouragement** for live RPM or **Simulate** for a parked preview. Set **Shift images** to **Head unit** (default), **Dash**, or **Both**. Dash replaces whichever PP widget is selected and restores it when the picture clears. Allow five seconds for saved changes. For Simulate, open Engine with fresh zero vehicle speed. The preview uses only the artwork and stops on loss of focus, movement or missing speed.

The companion requires **Cluster renderer 0.11.0 or later** from Robert Nisipeanu’s iDrive Apps Store source. Maps on Cluster is unnecessary. The renderer reads the companion's registration at startup. Never manually restart the cluster renderer on iDrive 8.

## App behavior

- Turn the iDrive knob to move the gold focus outline through the tabs and the enabled controls on the current page. Press the knob to activate the focused item. The gold outline disappears after five seconds without knob activity. The touch and knob routes share the same actions.
- For a numeric setting, press the value, turn the knob to adjust it, then press again to save. Left/Back cancels the draft. The setting stays outlined in violet while editing. On firmware that does not expose the read-only FrontCCU detent signal, the knob can select and press the existing minus and plus buttons.
- Turn on **Settings → Shift Encouragement** to show **Start RPM** and **Optimal shift point RPM**. Choose whole RPM from 1 through 12,000, with Optimal above Start. On Engine, picture 1 appears at Start RPM. The next seven pictures begin at equal intervals up to the optimal RPM, where picture 8 stays visible as RPM continues to rise. For example, with Start at 5,800 and Optimal at 7,200, picture 2 begins at 6,000 and picture 7 at 7,000. The same bands apply as RPM falls. Artwork clears below Start RPM or when the measured RPM expires. The two settings are independent of the Engine speed warning and alarm.
- To loop the pictures while stopped, tap **Simulate** to the right of **Shift Encouragement**, then open Engine. Simulate takes priority while selected and works with the main switch either On or Off. Once a fresh speed reading confirms zero, the selected display shows each of the eight images for half a second, then plays them backward and repeats. Gear and engine RPM can have any value. The Engine speed header shows “Waiting for vehicle speed” when the reading is missing or stale and “Simulation paused while moving” when it reports motion. Fresh zero speed restarts the loop at the first picture. Turn Simulate off in Settings to return Engine to the saved main-switch setting. It stays selected across tab changes and starts off in a new app session.
- Engine gear puts the number first (`8D`, `4M`) and keeps `P`, `N`, and `R` as single letters. Engine shows live boost and keeps peak boost separately. The Engine tab reads only the gearbox information it needs for gear. Transmission requests the additional gearbox readings on its own tab.
- Fuel & Air keeps fuel flow and line charts. Fault Codes starts a scan on entry when eligible and keeps one previous scan summary. Clear actions require confirmation, a stationary vehicle, and an engine-off state. Details, Fault Codes, Settings, and the other tabs have their own view logic. On app exit the dashboard and telemetry polling stop. The companion continues to draw the configured shortcut and heat buttons.
- Opening Fault Codes starts discovery. Responding modules appear in a scrollable list, including modules with zero codes. Swipe the left panel to reach a module and the right panel to scroll its codes. The iDrive knob can select modules and use Previous or Next for codes. Each row tracks its actual read status. The normal list and fault totals include only pending or confirmed faults. Choose **All entries** to inspect other flags, including incomplete tests. The detail panel keeps the fault number, raw status flag, and short description together. In All entries, engine code `12B304/0x23` shows `Rear O2 sensor heater - open circuit`. An unresolved code stays visible with `Description unavailable`. During a Store update the head unit downloads the pinned reference and builds its own offline catalog. No separate scanner installation is needed. [Catalog packaging and verification](docs/WORKFLOW.md#fault-description-catalogs)
- Shift Encouragement and Simulate share the first Settings row. The two RPM inputs share a row beneath them while Shift Encouragement is on. Shift images appears beside MHD strip when available. Diagnostics sits beside Español. Their bordered switches show On or Off with text, fill, and the position of the thumb. The warning and alarm switches use the same cues. Display units sits directly above Overlays. It shows Metric or SAE. Tap the row or press the knob once to switch systems. The outlined Overlays button directly below has a cyan arrow and opens its own screen. Use the shared palette, font roles, and sizes in [theme.js](package/renderer/theme.js). PP DATA uses a black background, vivid metric labels and bars, white values, clear borders, and compact left-aligned settings. Labels use the bold italic atlas and values use the bold atlas. Keep the required glyphs when updating the atlases.
- Store updates retain gauge limits, warning and alarm values and switches, units, language, MHD preferences, and fuel calibration. A normal update reuses the local settings file. If the Store replaces the app on reboot, the companion can recover that file from the matching installer backup. Edits made while recovery is pending are saved separately and merged when it finishes.
- The Engine overlay can show the MHD controls when enabled. The knob focuses and selects the enabled Map, Exhaust, and Max Cooling buttons using the same vehicle-state checks as touch. Spanish mode shows `Jomar's` in Isle of Man Green with a G80 thumbnail on Engine. With no saved shortcut settings, the companion starts with one PP DATA icon centered left of Climate Menu. Settings → Overlays supports zero to four active shortcuts.
- On supported MHD DME software, opening or returning to Engine reads the current map and highlights the confirmed selection. Missed startup replies retry while Engine stays open. Unselected choices have a visible outline. One small LED and the latest status message appear to the right of Max Cooling. [Supported software and validation](docs/HANDOFF.md#mhd-map-readback-and-command-feedback)
- Each seat button paints its own LED strip. While heat is on the strip is a dark band with one 24 × 8 px LED per level the seat has: red for each confirmed level, dark gray for the rest. The fifth tap turns every LED off on a four-level seat, and about three seconds later the strip is clear. While one of its seat buttons is on the screen, the companion keeps IterioDev Overlays’ button on that spot switched off, so only one tool draws a seat button. [Seat drawing and verification](docs/HEATED-SEAT-DRAWING.md)
- Settings → Overlays places Shortcuts, M Mode, and Shift lights in three equal-width cards. The M Mode card configures the steering-wheel M1 and M2 buttons. After a vehicle wake it shows which service or reading it is waiting for while the companion reconnects. The companion applies saved ROAD and SPORT mappings on confirmed setup changes, including while PP DATA is closed. If an earlier ROAD request finishes after you have reselected a setup mapped to SPORT, the companion follows the latest confirmed selection during the feedback window. Linking and startup SPORT are opt-in. Select TRACK through BMW M Mode. [M Mode behavior](tools/pp-data-overlays/README.md#m-mode)
- Shift lights can appear in the cluster and optionally on the HUD of a supported iDrive 8 vehicle. Enable them in Settings → Overlays and choose the start and flash RPM. The feature uses Robert Nisipeanu’s Cluster renderer. Cars reporting factory M lights use their own display. [Shift-light settings](tools/pp-data-overlays/README.md#shift-lights)

## Source map

| Area | Source |
| --- | --- |
| RHMI lifecycle, visibility, and live vehicle fields | [src/main.js](src/main.js), [src/telemetry.js](src/telemetry.js) |
| Per-page diagnostics and decoders | [catalog.js](package/data/catalog.js), [features.js](package/data/features.js), [diagnostics.js](package/data/diagnostics.js), [EGS catalog](package/data/egs/catalog.js) |
| Diagnostic transport, fault UI, and MHD command routing | [TASU transport](package/data/kit/readonly-diag.js), [faults.js](package/data/faults.js), [mhd.js](package/data/mhd.js) |
| Drawing, controller focus, and appearance | [dashboard.js](package/renderer/dashboard.js), [pages.js](package/renderer/pages.js), [Settings controls](package/renderer/settings-controls.js), [tab-controls.js](package/renderer/tab-controls.js), [dial.js](package/renderer/dial.js), [theme.js](package/renderer/theme.js) |
| App preferences and queued-update recovery | [settings-store.js](package/data/settings-store.js), [recovery client](package/data/settings-recovery-client.js), [companion backup reader](tools/pp-data-overlays/settings-recovery.js) |
| Persistent shortcuts and heat indicators | [companion service](tools/pp-data-overlays/service.js), [strip.js](tools/pp-data-overlays/strip.js) |
| Shift lights and cluster/HUD output | [Settings](package/data/shift-settings.js), [controller](tools/pp-data-overlays/shift-lights.js), [renderer](tools/pp-data-overlays/shift-renderer.js), [vehicle worker](tools/pp-data-overlays/shift-worker.js) |
| M Mode state and vehicle worker | [m-mode.js](tools/pp-data-overlays/m-mode.js), [m-mode-worker.js](tools/pp-data-overlays/m-mode-worker.js) |

Live values combine vehicle subscriptions and diagnostic reads. The diagnostic catalog uses OBD `0x01` and UDS `0x22` for opt-in reads, with response decoding in the catalog and EGS modules. Fault scans and MHD actions share the TASU diagnostic transport and retain their own authorization and cancellation checks. Keep requests scoped to the foreground page and keep operation generation checks around asynchronous work.

## Quick start

From this source directory, run the tests with Node.js 24 and Python 3.

```sh
node --test tests/*.cjs
python3 -B tests/test_store_package.py
python3 -B tests/test_prepare_fault_catalog.py
python3 -B tools/dev/replay-regressions.py
```

The last command runs the current seat, M Mode and Simulate regression checks against the working source and packages built from it. Both must pass. The handoff records the line seen on both seats at full heat and the flash when heat turns off. See the runbook for local previews, Node 8 compatibility checks, archive validation, publishing and on-car checks. [Development runbook](docs/WORKFLOW.md)

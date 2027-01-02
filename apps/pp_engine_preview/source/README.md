# PP DATA development

The personal Store serves PP DATA `0.2.78` with PP DATA Overlays `0.1.48`, Widgets `0.1.11` and Diagnostics `0.1.10`. In MGU Store, add the full source URL `https://github.com/Boostedda13/PP-ID8-APPS/tree/main` and install PP DATA. The Store installs all three tools as dependencies. [Personal Store](https://github.com/Boostedda13/PP-ID8-APPS/tree/main)

Development source, tests, and notes live on `main` in `Boostedda13/car-apps`, under `apps/pp_engine_preview/source`. Change the source there and use the separate Store repository for installable packages.

- [Repo instructions](AGENTS.md)
- [Cloud setup, local preview, tests, and publishing](docs/WORKFLOW.md)
- [Reassign or replace the Shift Encouragement pictures](docs/WORKFLOW.md#reassign-or-replace-shift-encouragement-pictures)
- [Project handoff and lessons learned](docs/HANDOFF.md)
- [Prompt for a new Cloud session](docs/NEXT-SESSION.md)

## Pause diagnostics

Before external diagnostics or flashing, park, turn **PP DASH** off on the climate bar and **leave PP DATA** using Home. Keep the app closed. Allow outstanding requests to finish and verify diagnostic traffic has stopped using your external tool. A red DASH alone cannot confirm readiness to flash. Opening PP DATA starts its own foreground diagnostics even with the widgets Off.

## PP DATA cluster widget test

When installing or updating Overlays, MGU Store shows **Restart pending** on the companion if Cluster Renderer has not confirmed loading the PP DATA widget registration. While parked, use **MGU Store → Settings → Restart head unit** once if prompted. The update never requests an automatic reboot. If the registration is already loaded, proceed directly. While parked, try ROAD and use the steering-wheel content selector to choose **PP DATA**. Switch back by choosing Maps. BMW controls availability by layout.

Select **PP DATA** for boost before the throttle in psi, with leaning slats that climb on a 0 to 40 psi scale. The white slat marks the peak of the last pull. Boost shows a dash when the DME does not supply the pre-throttle pressure. The bottom row shows fuel alcohol as E content, average knock retard, and intake temperature in °F with the difference from outside beside it. The spark plug turns red from 3° of average retard. On supported MHD software the active map sits in the corner, and a map switch fills the widget for two seconds. Select **PP FUEL** for HPFP rail pressure and lambda, each with a gauge and its target beside the crosshair, plus LPFP low-side pressure and E content. The white slat marks the target. The rail gauge runs from 0 to 6,000 psi and the lambda gauge from 0.60 to 1.20. All pressures are in psi. Support varies by DME. A dash indicates unavailable data. Readings are sampled at different times and are unsuitable for tuning logs.

Four more widgets use the same style. **PP BOOST** shows boost with its target and wastegate duty cycle. **PP HEAT** shows engine oil, coolant, gearbox oil, intake temperature and oil pressure. **PP KNOCK** shows the timing correction of each cylinder and holds the worst one until the next pull. **PP PULL** sums up the last pull. A pull counts once it reaches 10 psi. It is recorded on every PP widget that shows boost and stays through widget switches, Maps and engine stops until the next one or a restart of the widget service. Fuel readings are only filled in when PP PULL is the widget on the cluster during the pull. Choose which widgets the cluster lists in **PP DATA → Settings → Overlays**, in the Dash widgets row. At least one stays on. Only the widget on the cluster asks the car for data. [Requests per widget](docs/WIDGET-REQUESTS.md)

**Car checks still open.** Standalone widget data passed on the G87 with 0.2.69. The faster widget queue, the MHD ethanol sensor and the first M1 press still need the car. See the [parked test and status captions](docs/HANDOFF.md#parked-reproduction-and-acceptance).

Tap **PP DASH** beside the heated steering wheel button on the bottom climate bar. The whole button takes the touch, over the full height of the bar. It works with zero shortcuts. The violet PP icon opens the dashboard separately. On first installation of PP DATA Widgets it starts off. The word DASH is green while the widgets are on and red while they are off. Off removes their surfaces and stops their reader. The service remembers the setting across restarts.

PP DATA Widgets runs as a background service without an Apps tile. With PP On and a PP widget visible, it is designed to start PP DATA Diagnostics when the dashboard closes. While PP DATA is active, the selected widget shares the app's diagnostic queue. Fault Codes reserves that queue. Widgets issue no MHD commands. The widget service stores shift preferences separately after PP DATA sends them. Open the dashboard once to sync any existing custom shift settings. Independent live readings remain unverified on other vehicles.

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
- Shift Encouragement and Simulate share the first Settings row. The two RPM inputs share a row beneath them while Shift Encouragement is on. Shift images appears beside MHD strip when available. Their bordered switches show On or Off with text, fill, and the position of the thumb. The warning and alarm switches use the same cues. Display units sits directly above Overlays. It shows Metric or SAE. Tap the row or press the knob once to switch systems. The outlined Overlays button directly below has a cyan arrow and opens its own screen. Use the shared palette, font roles, and sizes in [theme.js](package/renderer/theme.js). PP DATA uses a black background, vivid metric labels and bars, white values, clear borders, and compact left-aligned settings. Labels use the bold italic atlas and values use the bold atlas. Keep the required glyphs when updating the atlases.
- Store updates retain gauge limits, warning and alarm values and switches, units, language, MHD preferences, and fuel calibration. A normal update reuses the local settings file. If the Store replaces the app on reboot, the companion can recover that file from the matching installer backup. Edits made while recovery is pending are saved separately and merged when it finishes.
- The Engine overlay can show the MHD controls when enabled. The knob focuses and selects the enabled Map, Exhaust, and Max Cooling buttons using the same vehicle-state checks as touch. Spanish mode shows `Jomar's` in Isle of Man Green with a G80 thumbnail on Engine. With no saved shortcut settings, the companion starts with one PP DATA icon centered left of Climate Menu. Settings → Overlays supports zero to four active shortcuts.
- On supported MHD DME software, opening or returning to Engine reads the current map and highlights the confirmed selection. Missed startup replies retry while Engine stays open. Unselected choices have a visible outline. One small LED and the latest status message appear to the right of Max Cooling. [Supported software and validation](docs/HANDOFF.md#mhd-map-readback-and-command-feedback)
- A heated seat or steering wheel symbol is red while its heat is on and white while it is off, with no bar under it. One tap turns a seat fully on, and the next turns it off, also when a lower level was set in BMW’s climate menu. While one of its seat buttons is on the screen, the companion keeps IterioDev Overlays’ button on that spot switched off, so only one tool draws a seat button. [Seat drawing and verification](docs/HEATED-SEAT-DRAWING.md)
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

The last command runs every suite against the working source and again against packages built from it. Both must pass. See the runbook for local previews, Node 8 compatibility checks, archive validation, publishing and on-car checks. [Development runbook](docs/WORKFLOW.md)

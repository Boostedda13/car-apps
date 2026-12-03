# PP DATA development

The iDrive 8 Store release is PP DATA `0.2.19` with PP DATA Overlays `0.1.3`. In MGU Store, add `Boostedda13/PP-ID8-APPS` manually and follow `main`. The Store installs the companion as a dependency. [Personal Store](https://github.com/Boostedda13/PP-ID8-APPS)

Development source, tests, and notes live on `main` in `Boostedda13/car-apps`, under `apps/pp_engine_preview/source`. Change the source there and use the separate Store repository for installable packages.

## App behavior

- Turn the iDrive knob to move the gold focus outline through the six tabs. Press the knob to open the focused tab. The touch and knob routes share the page action. Native RHMI buttons provide focus and use the same keys as the graphical tabs.
- Engine gear puts the number first (`8D`, `4M`) and keeps `P`, `N`, and `R` as single letters. Engine shows live boost and keeps peak boost separately. The Engine tab reads only the gearbox information it needs for gear. Transmission requests the additional gearbox readings on its own tab.
- Fuel & Air keeps fuel flow and line charts. Fault Codes starts a scan on request and keeps one previous scan summary. Clear actions require confirmation, a stationary vehicle, and an engine-off state. Details, Fault Codes, Settings, and the other tabs have their own view logic. On app exit the dashboard and telemetry polling stop. The companion continues to draw the configured shortcut and heat buttons.
- Settings keeps the unit and language selections, gauge limits, optional warning and alarm thresholds, MHD strip, and Overlays. Use the shared palette, font roles, and sizes in [theme.js](package/renderer/theme.js). PP DATA uses a black background, vivid metric labels and bars, white values, clear borders, and compact left-aligned settings. Labels use the bold italic atlas and values use the bold atlas. Keep the required glyphs when updating the atlases.
- The Engine overlay can show the MHD controls when enabled. Spanish mode shows `Jomar's G80` on Engine. The overlay companion presents shortcuts as icons and supports zero to four active slots. The seat indicators have visible gaps even at full heat. [Overlay behavior and display placement](tools/pp-data-overlays/README.md)

## Source map

| Area | Source |
| --- | --- |
| RHMI lifecycle, visibility, and live vehicle fields | [src/main.js](src/main.js), [src/telemetry.js](src/telemetry.js) |
| Per-page diagnostics and decoders | [catalog.js](package/data/catalog.js), [features.js](package/data/features.js), [diagnostics.js](package/data/diagnostics.js), [EGS catalog](package/data/egs/catalog.js) |
| Diagnostic transport, fault UI, and MHD command routing | [TASU transport](package/data/kit/readonly-diag.js), [faults.js](package/data/faults.js), [mhd.js](package/data/mhd.js) |
| Drawing, tab focus, and appearance | [dashboard.js](package/renderer/dashboard.js), [pages.js](package/renderer/pages.js), [tab-controls.js](package/renderer/tab-controls.js), [theme.js](package/renderer/theme.js) |
| Persistent shortcuts and heat indicators | [companion service](tools/pp-data-overlays/service.js), [strip.js](tools/pp-data-overlays/strip.js) |

Live values combine vehicle subscriptions and diagnostic reads. The diagnostic catalog uses OBD `0x01` and UDS `0x22` for opt-in reads, with response decoding in the catalog and EGS modules. Fault scans and MHD actions share the TASU diagnostic transport and retain their own authorization and cancellation checks. Keep requests scoped to the foreground page and keep operation generation checks around asynchronous work.

## Test and build

From this directory, run the test suites with Node.js 24 and Python 3. The head unit runs the deployed JavaScript on Node.js 8, so keep app and companion code compatible with that runtime.

```sh
node --test tests/*.cjs
python3 tests/test_store_package.py
python3 tools/pp-data-overlays/build.py --out /tmp/pp-data-artifacts --repo-out /tmp/pp-data-store
```

The tests cover native tab binding and focus, number-first gear display, settings in English and Spanish, shortcut artwork and loading, climate surface bounds and heat segments, and Store package contents. Before publishing, validate both packages with mgu-deploy. Install and check tab rotation and press, temperature and Climate Menu controls, both seat indicators, launcher navigation, and renderer recovery on the target head unit. Local tests cover the code and layout contracts. On-car behavior for the `0.2.19` updates is pending.

## Publishing

1. Keep the app version in `mgu-app.json`, `package/package.json`, `package/npm-shrinkwrap.json`, and `package/rhmiData/application.json` in sync. Keep the required companion version in `package/package.json` aligned with `tools/pp-data-overlays/component.json` when an app update needs the new companion.
2. Build the source archive and companion. Package the app source and runtime resources. The head unit supplies its own BMW OAP SDK. Keep test fixtures and build tools in the development tree.
3. Update the matching files on `main` in `Boostedda13/PP-ID8-APPS` in one commit. Keep the existing Store catalog, app ID, and release history. Verify that Store `main` points to the intended app archive and dependency version.

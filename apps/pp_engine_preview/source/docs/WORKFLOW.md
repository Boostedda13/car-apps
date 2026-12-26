# Develop and publish PP DATA

## Dedicated Codex Cloud environment

In **Settings → Codex Cloud → Environments**, create a reusable environment named **PP DATA iDrive 8**, or open an environment setup chat. Include the two GitHub repositories below at `main`. Suggested workspace-relative mount paths are `car-apps` and `PP-ID8-APPS`. Use your GitHub connection with write access to these two repositories. Add secrets through the environment settings if your setup uses them.

| Checkout | Role |
| --- | --- |
| [Boostedda13/car-apps](https://github.com/Boostedda13/car-apps/tree/main/apps/pp_engine_preview/source) | Source of truth under `apps/pp_engine_preview/source`. |
| [Boostedda13/PP-ID8-APPS](https://github.com/Boostedda13/PP-ID8-APPS) | Installable packages and Store manifests. |
| [robertnisipeanu/mgu-store](https://github.com/robertnisipeanu/mgu-store) | Read-only publishing rules and package validators. Fetch when needed. |
| [IterioDev/car-apps](https://github.com/IterioDev/car-apps) | Read-only upstream reference. Use released tags to compare what users actually get. |

The tools are Git, Node.js 24, Python 3 with its standard library, and `tar`. GitHub CLI is optional. A separate Node 8 binary is useful for compatibility checks. No `npm install`, BMW SDK download, browser, car connection, or SSH access is required for day-to-day work. The source archive contains the app modules. During installation, the head unit uses the BMW SDK donor to generate the runnable entry point.

Save and publish the Cloud configuration when the setup is ready. Start a new task from that configuration and verify both remotes, branches, and the tools. If the environment is empty, clone only the repos it is missing.

```sh
git clone --branch main https://github.com/Boostedda13/car-apps.git car-apps
git clone --branch main https://github.com/Boostedda13/PP-ID8-APPS.git PP-ID8-APPS
git -C car-apps remote get-url --push origin
git -C PP-ID8-APPS remote get-url --push origin
git -C car-apps status --short --branch
git -C PP-ID8-APPS status --short --branch
node --version
python3 --version
```

The commands below start in `car-apps/apps/pp_engine_preview/source` unless specified otherwise. Keep generated output in a fresh temporary directory or another location outside both checkouts. Use the existing checkouts and preserve any uncommitted user edits.

## Tests and local screen preview

```sh
python3 -B tools/dev/replay-regressions.py
git diff --check
```

Node 24 runs the tests, including the mock-timer API. Use the same page actions and providers in regressions that the app normally uses. For a quick pass on a specific area:

| Area | Command |
| --- | --- |
| Main screen and iDrive knob | `node --test tests/hmi-visibility.cjs tests/tab-controls.cjs` |
| Overlays screens, IPC, and startup | `node --test tests/overlays-settings.cjs tests/overlays-connection.cjs tests/overlays-service-start.cjs tests/overlays.cjs` |
| Touch routing, seat compositing, and artwork | `node --test tests/seat-led-strip.cjs tests/seat-climate.cjs tests/seat-climate-worker.cjs tests/overlay-strip-recovery.cjs tests/seat-fourth-tap.cjs tests/seat-draw-commands.cjs tests/shortcut-icons.cjs` |
| Shift lights and cluster/HUD rendering | `node --test tests/shift-lights*.cjs` |
| Regular Settings switch appearance | `node --test tests/settings-toggle-appearance.cjs` |
| Measured-RPM Shift Encouragement and stationary Simulate | `node --test tests/shift-encouragement.cjs tests/shift-simulation.cjs tests/shift-point-preview.cjs` |
| App preferences, update records, and recovery client | `node --test tests/settings-recovery*.cjs tests/queued-settings-recovery.cjs` |
| M Mode and worker lifecycle | `node --test tests/m-mode*.cjs tests/overlay-worker-lifecycle.cjs` |
| Engine startup with a delayed DME, MHD button states and status layout | `node --test tests/mhd-startup.cjs tests/mhd-feedback.cjs tests/hmi-visibility.cjs tests/tab-controls.cjs` |
| Store layout, app archive, and companion | `python3 -B tests/test_store_package.py` |

### Replay reported regressions before release

Run `python3 -B tools/dev/replay-regressions.py` from the development source. It discovers the Python packaging checks and runs every top-level JavaScript suite from source. It then runs the runtime cases against freshly extracted app and companion archives. Each runtime case must match its source filename, test name and occurrence count. Missing assignments, duplicates, empty JS suites, failures, skipped cases and TODOs block release.

Before pairing any test fixtures, replay runs `tools/dev/verify-widget-package.cjs` against the four separately extracted packages. It exercises the real Unix socket, PP On with a missing app profile, foreground takeover, shift preference sync, app exit and PP Off. Only the Overlays-to-Widgets socket is real. The app connection, passive worker, reader launch, intake and renderer are simulated. The test supplies a fixed PP FUEL rail value and cannot establish live ECU communication or validate the PP DATA target on the car. Run it under Node 8 too with the extraction parent as its only argument.

Assign each new `tests/*.cjs` file once in `tools/dev/replay-regressions.py`. Use the standalone app or companion group where possible. Use `PAIRED` for tests requiring the app and tools together. Use `WIDGET_PAIR` for the Widgets, Diagnostics and overlay client integration and `DEVELOPER` for developer tools. Run the linked-launch and full catalog checks separately for a release. [Heated-seat release status](HANDOFF.md#heated-seat-release-status)

| Scenario | Observable result |
| --- | --- |
| Each four-level seat advances through all four levels and then switches Off while an earlier frame may await acknowledgement, with a full-length red line on the screen under the seat | Taps one through four must show that many separate red 24 × 8 px blocks, with the seat’s remaining blocks dark gray on a dark strip. Tap five must clear them all. No red may show between or beside the blocks, before the car answers a tap, or in the three seconds after Off. The strip is opaque while heat is on, while a seat’s heat request is with the car, and for 3.2 to 4.0 seconds after a tap or a change of level. The settled Off has alpha zero across the strip, so nothing else may draw there. Compare the composite on different scenes, including after a theme change. |
| Saved M1 → SPORT works before standby, then the M Drive provider withdraws and returns | Restored state and a delayed callback issue zero button writes. The first fresh M1 sends one SPORT press and one NEUTRAL release, and the acknowledged display mode becomes SPORT. |
| M1 and M2 are mapped to different modes, and the driver selects the other setup before the previous display change arrives | Delayed ROAD or SPORT feedback cannot override the latest selection in either direction. |
| Head unit returns 110 diagnostic entries and roof returns 146, including monitors with `0x50` | Count and list only supported pending/confirmed indications by default. Preserve all entries and raw flags in All entries. Verify the totals and clear eligibility when a module reports monitors alone. |
| TASU temporarily refuses the fault read after identification | Show one busy status, retry the refused read only, and preserve the identified modules. Confirm a permanent refusal leaves one error and an enabled Scan button. Leaving cancels pending retries. Verify a busy clear is sent once. |
| Fault Codes opens, ECUs answer at different times, and the user scrolls or leaves during the read | Start once when the tab is visible. Show each incoming module, keep clean and refused rows, preserve selection across rescans, and ignore retired requests. Reach every module by touch and iDrive. Swipe the code pane across row boundaries, change direction and then use Previous or Next without moving the module list. |
| Engine returns `12B304/0x23` and `000100/0x50` in the same response | Exclude both from the default results. In All entries, draw both exact numbers and flags, the rear O2 heater open circuit and the identity-scoped meaning or explicit unavailability of `000100`. |
| Driver opens Engine after a Fuel diagnostic backoff or returns after a map change on another tab | Start a fresh foreground read without waiting for the boost PID. Check the confirmed map on both supported DME software programs. A 3.1-second identity reply preceded by response-pending must complete in the same attempt. |
| Driver taps Map while the startup read is pending and the previous slot reply arrives late | Display one LED and the latest command outcome. Keep the confirmed selection and message when the retired reply arrives. Verify the complete English and Spanish messages at all tested widths. |
| Simulate receives a GPU refusal after its first picture at 850 RPM | A subsequent 2,750 RPM reading produces a new dashboard frame with the picture suppressed. A separate upload test checks a full 384 × 384 picture, including allocation count and premultiplied pixels. |

Exercise both seat controls through touch, vehicle confirmation, standby and renderer acknowledgement. Inspect first and settled frames for levels one through four, the frame after a tap the car has not answered, the first confirmed Off frame and the settled Off. Use different light, dark and patterned dashboards between frames. Check the whole control and the margins beside its LEDs. Put a full-length red line under the seat in every painted frame. A seat test over a clean background alone passes a see-through strip.

On a Linux release host with Mesa EGL/GLES, run the native replay against the candidate companion archive with a trusted IterioDev Overlays checkout for the hashed seat glyphs. Supply the extracted renderer executables, each alongside its matching JavaScript client.

```sh
node tools/dev/seat-native-replay.cjs "$pp_companion_archive" "$pp_iterio_tool" "$pp_min_renderer" "$pp_current_renderer"
```

Set `PP_REPLAY_ELF_LOADER` and `LD_LIBRARY_PATH` if the ELF interpreter or graphics libraries use different paths on the host.

For existing lossless captures of the final screen, run the following from the source directory for each side. Supply an independently known clean reference from the same layout and theme. Label each captured frame with its confirmed seat level (0–4). Use `0c` for an Off frame captured within about three seconds of a tap or of the Off report, while the plain strip is still painted. For a seat with fewer than four levels add the count, as in `2/3` or `0c/3`. Test each active level, the covered Off and the settled Off. The [seat drawing audit](HEATED-SEAT-DRAWING.md) lists the paint sources and the strip states. Use a full 2880 × 960 panel or a 136 × 10 band from global row 938 with eight extra pixels on each side to detect edge spill. A 120 × 120 seat crop or an unpadded 120 × 10 band checks only the seat itself. The driver crop starts at column 864 and the passenger crop at 2486. Use top-down, tightly packed RGB or opaque RGBA. Camera photos can document a visible failure. The pixel checker requires native screen coordinates and colors.

```sh
node tests/support/check-seat-frame.cjs driver clean.rgb 1 first-one.rgb 2 first-two.rgb 3 first-three.rgb 4 first-four.rgb 0c first-off.rgb
node tests/support/check-seat-frame.cjs driver clean.rgb 2 settled-two.rgb 3 settled-three.rgb 4 settled-four.rgb 0 settled-off.rgb
```

For a new field report, record the installed versions, starting settings and exact action sequence. Exercise the normal touch, worker or renderer path and assert the first observable result that went wrong. When the symptom can be reproduced offline, test the desired behavior on the current source and packages. Use the parked-car checks below for behavior that depends on the actual head unit.

### Local screen preview

The local iDrive preview is a fixture harness. It draws through the production `ContentGrid`, command recorder, and software Canvas. It supplies mock socket and RHMI events and validates touch target bounds, overlap, and knob reachability. It does not boot iDrive firmware, use the live GPU compositor, or connect to a vehicle.

```sh
pp_preview_dir=$(mktemp -d)
PP_OVERLAY_PREVIEW_DIR="$pp_preview_dir" node tests/overlays-settings.cjs
ls "$pp_preview_dir"
```

Open `settings-en.png` and `settings-es.png` for the three-card overview. The `settings-factory-*` images show a saved M1/M2 link on a car with factory shift lights. The `settings-edit-*` and `settings-missing-*` images show RPM editing and an unavailable Cluster renderer. The `picker-*` images show shortcut selection. Each preview is 2880 × 960. For a specific feature state, reuse the same `ContentGrid` and `play(grid.recording.words(), new Canvas(2880, 960))` in a local fixture. The seat and shortcut tests separately composite the actual strip renderer onto fixture backgrounds. Keep screenshots, fixture values, mock services, and firmware samples out of the Store repo and installable archives.

Render the regular Settings switches, measured-RPM artwork, and stationary Simulate loop in the same temporary output directory.

```sh
PP_SHIFT_PREVIEW_DIR="$pp_preview_dir" node --test tests/settings-toggle-appearance.cjs tests/shift-point-preview.cjs
```

Open `settings-switches-{en,es}-{off,on}.png` to compare the regular Settings layout in each language. Check the first-row Shift Encouragement and Simulate controls, the RPM inputs in the On view, Display units directly above Overlays, and the warning and alarm controls. Compare `settings-simulate-on.png` (Shift Encouragement Off, Simulate On) with `engine-simulate-idle.png` (850 RPM, zero speed).

Compare the `engine-live-*.png` fixtures below the band, at Start RPM, inside the band, and at Optimal shift point RPM. Check each against its configured endpoints. The `-mhd`, `-es`, and `-mhd-es` variants cover the MHD strip and Spanish layout. The artwork starts at the upper-left corner of the Engine speed box and ends at the bottom of Boost. Check `shift-point-settings-en.png` and `shift-point-settings-es.png` for the two RPM inputs.

To review all eight Shift Encouragement images interactively on a computer, generate the standalone Engine preview. This optional exporter uses Node 24 and Python 3 with Pillow and animated WebP support.

```sh
python3 tools/dev/shift-preview.py --out "$pp_preview_dir"
```

Open `shift-encouragement.html` and select **Simulate** to play the images forward and backward at 500 ms per image. Turning it off restores the Engine dashboard. The exporter also writes `shift-encouragement-loop.webp` for viewing the same loop directly.

The deployed runtime is Node 8. Use a separate Node 8 binary when available, keeping Node 24 as the development default. Syntax-check the tracked app and companion JavaScript from the source directory.

```sh
: "${PP_NODE8:?Set PP_NODE8 to the path to your Node 8 executable}"
git ls-files -z -- src package tools/pp-data-overlays |
  xargs -0 -r -n 1 sh -c 'case "$2" in *.js) "$1" --check "$2";; esac' sh "$PP_NODE8"
```

A syntax pass does not check runtime API support. Avoid features absent in Node 8 in deployed code, including optional chaining, nullish coalescing, `Object.fromEntries`, `Array.at`, and `fs.rmSync`. The tests and developer utilities can use Node 24.

## Reassign or replace Shift Encouragement pictures

To swap pictures between RPM bands, reorder the eight filenames in `FRAME_FILES`. The first entry is the picture at Start RPM and the eighth is the picture at and above Optimal shift point RPM. For example, swapping `1.rgba.gz` and `2.rgba.gz` swaps the first two pictures. Simulate uses the same order. [Frame mapping](../package/data/shift-encouragement.js)

To replace the art itself, start with a 384 × 384 PNG outside the source and Store checkouts. From the development source directory, run this example with Python 3 and Pillow. It replaces `1.rgba.gz` with gzipped, 8-bit RGBA pixels and keeps the PNG out of the installed app.

```sh
python3 - /path/to/picture.png package/renderer/shift-artwork/1.rgba.gz <<'PYTHON'
import gzip
import sys
from PIL import Image

with Image.open(sys.argv[1]) as picture:
    if picture.size != (384, 384):
        raise SystemExit("Expected a 384 × 384 image")
    pixels = picture.convert("RGBA").tobytes()
with open(sys.argv[2], "wb") as target:
    with gzip.GzipFile(filename="", mode="wb", fileobj=target, mtime=0) as compressed:
        compressed.write(pixels)
PYTHON
```

Run the measured-RPM and Simulate renderer previews above to check the new order or artwork before packaging.

## Fault description catalogs

Fault Codes displays the numeric DTC and ECU even when the catalog has no
matching description. Use the affected car's address and SGBD index to
verify any proposed description. A BMW fault number can have different
meanings on different control units.

On tab entry, the foreground renderer starts a functional identity read (`22 F1 50`)
and a fault-memory read (`19 02 FF`). Each matching ECU reply updates that module’s
row. Modules that report zero codes, decline a read or stop responding remain in
the list. Swipe the module list or use iDrive focus to scroll it. Swipe within the
code list to scroll its rows. Previous and Next move through codes with the knob. During the current app session
a rescan keeps the roster and selected module while replacing each scan’s results.
The Scan button repeats the read. Clearing still requires confirmation and fresh
stationary, engine-off readings.

The normal list and fault totals include a DTC when the ECU supports and sets
the pending bit (`0x04`) or confirmed bit (`0x08`). Missing status bytes
and `0x50` incomplete monitors contribute zero faults. **All entries** lets
the driver inspect every returned DTC and its raw status, including active-only,
history-only and incomplete-test records. Each DTC appears once per ECU, even
across repeated replies. Clear actions require a pending or confirmed fault on
the target ECU.

The GitHub Store branch uses a Python build with internet access. During the
update, the head unit downloads the pinned IterioDev Fault Codes 1.2.2 archive
and checks its exact byte count and SHA-256. The build selects the ECU identity
index, unit names, address corrections and variant JSON tables. It packs these
into PP DATA on the head unit and exits with an error if the reference cannot be
obtained or verified. The installed app resolves descriptions offline. The
public GitHub source archive contains the built-in definitions and the recipe.
[Upstream build interface](https://github.com/robertnisipeanu/mgu-store/blob/8ce0caf70da1b34b8d794b99980497245caf7d90/docs/PUBLISHING.md#build-scripts)

The owner's local definitions take
priority over the packaged catalog. Within a catalog built by PP DATA,
address-and-code corrections take priority over variant entries. A matching
software identity selects the variant table. When no identity is available,
the app uses only address-scoped definitions. The app can also read catalog
files from supported scanners already installed on the car.

To include a catalog in a PP DATA build, set `pp_catalog_dir` to your
authorized directory containing `sgbd_index.json`, `unit_names.json`,
`texts/<variant>.json` and optionally `dtc_texts.json`. The builder
checks the tables and wraps them as `package/data/fault-catalog.pack` inside
the PP DATA app archive. The overlay companion and install dependencies stay
the same. Use the generated `artifacts/` with the normal MGU Store USB flow.

```sh
pp_release_dir=$(mktemp -d)
python3 -B tools/pp-data-overlays/build.py --fault-catalog "$pp_catalog_dir" \
  --out "$pp_release_dir/artifacts" --repo-out "$pp_release_dir/store-stage"
```

A direct USB artifact built without `--fault-catalog` carries the built-in list.
The published GitHub Store build acquires the reference separately at install time.
Public redistribution of supplemental tables requires distribution rights to the data.
IterioDev's published license excludes BMW fault-code texts. [License](https://github.com/IterioDev/car-apps/blob/7a460bda7968c686611cdcaaaa0db287e31d888d/LICENSE.md#not-covered)

To add coverage for a car, place a catalog you are authorized to use in the app's
existing private `data` directory, alongside `pp-settings.json`. The next
scan reads it. Use one of these layouts:

| File | Format |
| --- | --- |
| `fault-texts.txt` | Coding-tool text export. Each ECU section starts with a header such as `/// Engine [12]` and has lines in the form `ABCDEF -> Description`. |
| `fault-texts.json` | `codes` maps `AA:DDDDDD` to text. For an exact ECU variant, `modules` maps `AA:IIIIII` to an object with optional `name` and a `codes` map keyed by DTC. |
| `fault-texts/` | Unpacked diagnostic catalog with `sgbd_index.json`, variant and address tables, and optional unit names and address overrides. |
| `fault-texts.pack` | A compatible `MGUPACK1` diagnostic catalog supplied by the owner. Generate it with `python3 -B tools/dev/prepare-fault-catalog.py "$pp_catalog_dir" fault-texts.pack`. |

Here `AA` is the ECU address, `IIIIII` the SGBD index, and `DDDDDD` the
six-digit DTC. Keep car exports, VINs, and private fault databases out of both
public repositories and their downloadable source archives. A local catalog can include information
the public app cannot distribute.

### Test what the Fault Codes screen displays

To verify the built-in labels in the bare source, run this check on the extracted
app archive with the independently obtained 1.2.2 reference directory.

```sh
node tools/dev/verify-fault-catalog.cjs --short-labels "$pp_scanner_source" "$pp_candidate"
```

This mode creates an empty app directory with neither scanner registered. It
uses mixed UDS statuses to check the normal pending/confirmed filter and then checks every number, status badge, raw flag and description in All entries. A verified
meaning appears beside the code. An unresolved meaning displays `Description unavailable`.
The audit distinguishes the 685 rows whose reference contains only placeholders.
The bulletin tests exercise left and right, different electrical conditions,
and the same DTC on different control units. Specific meanings require
documented ECU and code matches.

Run the packaged screen regressions and the catalog audit before publishing
a fault-description change. The audit reads an independently obtained
IterioDev Fault Codes 1.2.2 source package. It checks every mapped ECU
identity and its DTCs through the production scan, module selection,
code navigation and rendering code. It also checks address-level overrides
without an identity reply. The same numeric DTC can therefore appear in
multiple audit rows. [Reference package](https://github.com/IterioDev/car-apps/tree/7a460bda7968c686611cdcaaaa0db287e31d888d/apps/iteriodev_dtcscan)

Set `pp_scanner_source` to the extracted reference directory containing
`package.json`, `sgbd_index.json` and `texts/`. Set `pp_candidate` to the
extracted PP DATA archive containing its `package/` and `src/`. For a Store release, run the build script from the generated
branch staging directory with the same arguments and output folder as the updater.
Set `pp_store_tree` to the generated Store branch, `pp_source_tgz` to the
relative path of the app archive in that tree, and use fresh output directories.

```sh
mkdir -p "$pp_release_dir/installed" "$pp_release_dir/runtime"
(cd "$pp_store_tree" && MGU_OUT="$pp_release_dir/installed" \
  python3 -B tools/store-fault-catalog.py "$pp_source_tgz")
tar -xzf "$pp_release_dir/installed/$(basename "$pp_source_tgz")" -C "$pp_release_dir/runtime"
pp_candidate="$pp_release_dir/runtime"
```

Run the complete matrix against this extracted Store build.

```sh
node tools/dev/verify-fault-catalog.cjs --bundled "$pp_scanner_source" "$pp_candidate"
```

The gate pins the independent reference files by digest. It creates a fresh PP
DATA home with empty user data and no scanner registry. It requires 357,215
matching underlying definitions across 357,900 ECU/identity/code rows, verifies
the concise label drawn beside each number, and checks that the 685 placeholder
rows retain their number and flag with `Description unavailable`. It fails on a missing bundle, a wrong
module or qualifier, or a missing DTC. It reports how many long labels were
shortened or clipped to the available two lines.

For a separately supplied private pack, run `--catalog-pack "$pp_private_pack"`
in place of `--bundled` against an extracted app **without** a bundled pack.
`--standalone` measures the built-in list alone. Running without a switch
measures the optional installed scanner. The latter two diagnostics report
unresolved reference rows and return failure for incomplete coverage.
Vehicle checks still require an actual head unit and responding ECUs.

## Restart warnings

For a change that requires a full head-unit start, ship the Store's restart notice with the affected tool. Its Node 8 `activate` command returns a final JSON line with a `reboot` reason when needed. Preserve the hook in both the branch manifest and packed tool, bump the companion and app dependency together, and verify both the pending and already-loaded paths. Avoid restarting the cluster service directly. App-only releases with unchanged requirements need no new hook.

Cluster Renderer reports the loaded filename, so give any changed widget registration a fresh filename and update the activation check, package test and expected hash together. Remove the superseded file from Store staging. After a firmware reset, follow Store's **Set up** action if tool activation is pending.

## Build and validate a candidate

Bump one patch version for each changed runtime component, unless the user specifies a different version. Keep the app version aligned in `mgu-app.json`, `package/package.json`, `package/npm-shrinkwrap.json`, and `package/rhmiData/application.json`. Keep the on-demand reader version in `tools/pp-data-overlays/diagnostics-component.json` aligned with the app, Overlays and Widgets requirements. Keep the widget version in `tools/pp-data-overlays/widgets-component.json` aligned with both parent requirements. Keep the companion version in `tools/pp-data-overlays/component.json`. When the app needs a companion update, bump the app too and set the matching `mguRequires.pp-data-overlays` in `package/package.json`. Artwork shared by both packages is one example. Update live version references when releasing. Keep the released versions and archives for changes limited to tests, developer tools, or documentation.

```sh
pp_release_dir=$(mktemp -d)
python3 -B tools/pp-data-overlays/build.py \
  --out "$pp_release_dir/artifacts" --repo-out "$pp_release_dir/store-stage"
```

Always stage into a fresh directory. Reject nested release archives and verify only one app archive in the final branch download. Widgets needs its own eight artwork files and three font atlases to render with the app closed. The builder emits deterministic archives and a catalog. The app archive is a BMW SDK donor-linked source package. Its only top-level entries are `mgu-app.json`, `package/`, and `src/`. Production dependencies and resources belong where the head unit expects them. The eight Shift Encouragement pictures are runtime artwork in `package/renderer/shift-artwork/`. Keep test fixtures, local SDK material, `node_modules`, developer tools, and exported screen previews outside the application package. Validate the dependency, component file list, root and packaged versions, file hashes, and declared iDrive generation.

Use Robert's validator for the companion's minimum supported deploy release and a current relevant revision. The example uses `0.7.11`, the current companion minimum, and upstream `main`. Record the actual commit or tag used. The local helper calls the archive validator in a temporary directory and never invokes its install command.

```sh
git clone --depth 1 --branch 'mgu-deploy@0.7.11' \
  https://github.com/robertnisipeanu/mgu-store.git "$pp_release_dir/deploy-min"
git clone --depth 1 --branch main \
  https://github.com/robertnisipeanu/mgu-store.git "$pp_release_dir/deploy-current"
for pp_validator in deploy-min deploy-current; do
  git -C "$pp_release_dir/$pp_validator" rev-parse HEAD
  node tools/dev/validate-deploy.cjs \
    "$pp_release_dir/$pp_validator/deploy/unit/mgu-deploy.js" "$pp_release_dir/artifacts"
done
```

You can repeat the build to another temporary directory and compare all four archive hashes. The local archive validator and Python test do not link the car's donor or perform a MainApp installation. If a shell is already authorized on the target unit, the installed `mgu-deploy.sh check --artifact <app.tgz> --artifact <widgets.tgz> --artifact <diagnostics.tgz> --artifact <overlays.tgz>` is the upstream read-only preflight for that environment. [MGU Store publishing guide](https://github.com/robertnisipeanu/mgu-store/blob/main/docs/PUBLISHING.md)

## Verify iDrive launch

Run the linked launcher on each deploy checkout before publishing. Supply the Store-built archive with the offline catalog and the path to a Node 8 executable. The test uses an isolated installation, a simulated SDK donor, the upstream linker and the ID8 repack. It executes the installed runner and checks Engine drawing, cold and warm tile requests, deferred setup, expired entries, and cancellations. The fault-retry case also enters Fault Codes, simulates a temporary read refusal and checks the rendered status, retry count, filtered code, description, and clear eligibility on Node 8. Allow time for the normal diagnostic timers.

```sh
node tools/dev/verify-id8-launch.cjs "$pp_release_dir/deploy-min" "$pp_store_archive" "$pp_node8"
node tools/dev/verify-id8-launch.cjs "$pp_release_dir/deploy-current" "$pp_store_archive" "$pp_node8"
```

On the head unit, check a cold start from Apps and a second launch from the PP shortcut after leaving the app.

## Publish to the personal Store

1. Compare local `main` with both remote branches and confirm both push URLs are under `Boostedda13`. Incorporate remote changes without overwriting them. Review the scope, tests, and candidate. Commit the source and notes and push development `main`. The user installs from the Store's `main`, so complete the Store publish in the same task for approved runtime changes.
2. Copy the candidate's `store-stage/` contents over the Store checkout without deleting its history or root README. Then remove the previous versioned app archive from `apps/pp_engine_preview/`, so that only the current one is on the branch. MGU Store refuses a source whose branch download is larger than 64 MiB and reports `More than expected 67108864 bytes`; the 0.2.48 release ran into this with 33 archives on the branch. Removed archives stay in the Store repository's history. Check the size with `git archive --format=tar.gz HEAD | wc -c` before pushing. Review any payload paths deleted from the companion manifest and remove only those obsolete files from its staged source directory. The builder prepares these paths:

   - `apps/pp_engine_preview/app.json`, `icon.png`, and `pp_engine_preview@<app-version>.tgz`
   - `native/pp-data-widgets/component.json`, its service unit and declared payload
   - `native/pp-data-diagnostics/component.json` and its declared files, including the reader and intake
   - `native/pp-data-overlays/component.json`, its declared payload, and companion README
   - `mgu-repo.json`, `tools/store-fault-catalog.py`, and `tools/prepare-fault-catalog.py` for the branch build. The Store needs these scripts alongside the bare source archive.

3. On the Store's `main`, compare the staged archive with the built one. Check that `app.json` lists the app version and all three required tool versions. Check all three native manifests, their dependency versions and every declared `from` path. Check that only PP DATA, Overlays, Widgets and Diagnostics are discoverable, then commit and push the Store changes together. Do not upload the USB/HTTPS catalog bundle to this branch. The car builds the system package from the versioned source archive and the Store builds all three tools from their native manifests.
4. After each push compare `git rev-parse HEAD` with `git ls-remote origin refs/heads/main`. Include the Store commit link, all three versions for runtime changes, what passed, and outstanding real-car checks when handing off. Follow the current docs and normal Git credential helper. Keep tokens out of logs, commands, URL strings, and docs. A GitHub connector permission denial is an access problem to report and resolve on the user's repos.

To stage the generated Store files, set `PP_STORE_CHECKOUT` to the absolute path of your verified Store checkout and use the build's `pp_release_dir`:

```sh
: "${PP_STORE_CHECKOUT:?Set the personal Store checkout path}"
: "${pp_release_dir:?Build the release candidate first}"
git -C "$PP_STORE_CHECKOUT" remote get-url --push origin
git -C "$PP_STORE_CHECKOUT" status --short --branch
# Confirm Boostedda13/PP-ID8-APPS, main, and a clean checkout above.
cp -a "$pp_release_dir/store-stage/." "$PP_STORE_CHECKOUT/"
git -C "$PP_STORE_CHECKOUT" status --short
git -C "$PP_STORE_CHECKOUT" diff --check
```

Review and stage only the release files for the intended components. Use a normal fast-forward push to `origin main` in each verified checkout. Do not rewrite either branch's history.

In the car, add `https://github.com/Boostedda13/PP-ID8-APPS/tree/main` as the GitHub source. The PP DATA app pulls in Overlays, Widgets and Diagnostics through declared Store dependencies. The source remains separate from the Store's built-in sources even if GitHub shows the same signed-in account next to several sources. The Store handles dependency removal. Follow any pending iDrive restart shown by the Store.

## On-car checks when a change affects them

**Standalone widget acceptance remains open.** See the [G87 report](HANDOFF.md#open-issue-for-claude). Record the first fresh measurement before opening the app and after closing it. A visible widget, working foreground data or a passing simulated socket test alone cannot establish that the independent reader works.

- Run the [standalone widget and climate switch checklist](HANDOFF.md#parked-reproduction-and-acceptance) before opening PP DATA after a cold start. Record the exact background caption.

- Check the single climate-bar PP switch with zero shortcuts. For complete diagnostic silence turn PP Off, close PP DATA and verify no further diagnostic requests. Never use a flash as a test.
- Park the G87 and follow [widget selection](../README.md#pp-data-cluster-widget-test) after a normal full head-unit start. Check PP DATA and PP FUEL separately in ROAD and supported M layouts, returning to Maps, changing tabs and leaving PP DATA. Keep the widget selected with the app closed for ten minutes, then select Maps. Confirm the widget reader stops. Check Shift images on Head unit, Dash and Both for live and simulated artwork. While parked, switch PP DATA to PP FUEL during Simulate and confirm artwork follows the selected widget. Check that Maps stays clear. Check background updates with Simulate off and the app closed. Preserve Store logs before restarting if either display disappears. Do not restart the cluster renderer service manually.

- Confirm installed versions and source. Test the upgrade path with existing app and overlay settings. Before updating, record a non-default RPM alarm and its Off state, another gauge setting, and the selected units. Check them after the first launch and after reopening PP DATA. If the Store queues replacement on reboot, repeat these checks after the requested restart.
- Open regular Settings in both languages. Toggle Shift Encouragement by touch and knob, then move focus away. Check that its label, thumb, and fill still show the selected state. Tap Display units to change Metric to SAE, then press the knob on that row to switch back. Check the displayed measurements after each change. Verify the MHD and Español rows, warning and alarm switches, and the separate Overlays button are reachable.
- With the vehicle stationary and the engine idling, leave Shift Encouragement off and select Simulate beside it with the knob or by touch. Open Engine and check that the eight images repeat forward and backward, holding each for 500 ms. Check the Engine speed header for “Waiting for vehicle speed” when speed is unavailable and “Simulation paused while moving” during motion. A fresh zero should restart at the first picture. Turn Simulate off and confirm the loop stops. Enable it again, restart the app process, and check that Simulate starts off while the saved main switch retains its position.
- With Simulate off, enable Shift Encouragement and set **Start RPM** and **Optimal shift point RPM** to distinct values, such as 5,800 and 7,200. Reopen the app and check both saved values. With a measured-RPM trace, verify plain gauges below 5,800, picture 1 at 5,800, one new picture every 200 RPM, and picture 8 from 7,200 upward. Repeat with a different gauge alarm and check that the same RPM still selects the same picture. Verify that falling RPM retraces the bands, a stale reading clears the image, and the MHD strip clears the top of the artwork.
- Open Engine and confirm live values, live boost versus peak, gear, and tab-specific updates. Try the knob, numeric edit, Back, five-second focus expiry, MHD controls when enabled, and language switching.
- Enable Español and open Engine with MHD strip on and off. Confirm the full G80 appears in proportion to the right of **Jomar's**. Switch to English and confirm the title and thumbnail clear.
- On a parked MHD car with DME program `00005C64` or `00005D55`, choose a known map with MHD before opening Engine. Confirm that the rightmost LED turns green and the highlighted map matches **Map 1 read from DME** (or the actual map number). Open another tab, choose a different map with MHD and reopen Engine. Check that the highlight follows the new read. Tap a map and verify **Map 1 accepted by DME** only after the matching reply. During cold startup, leave Engine open and check that a delayed DME reply completes without a tap. Check one LED and one message, all unselected outlines, and the Spanish layout. On a DME with a single unsupported program, verify the amber message includes the actual software ID. [MHD readback and command feedback](HANDOFF.md#mhd-map-readback-and-command-feedback)
- Before the seat check, read the `pp-data-overlays` service journal for its line about IterioDev. Only one tool may draw a seat button. The journal says what the check found: `IterioDev Overlays is not running`, `IterioDev seat buttons are already off`, or `switched off IterioDev seat buttons:` with the buttons as that tool names them. The line is written once a PP seat button is on the screen, 15 seconds or more after the service starts. The first two are repeated only when the finding changes, so a wake usually adds nothing; a switch-off is written every time that tool confirms one. A warning that ends with `asked to switch off` and button names means the request failed after the change was sent, and the next line tells whether that tool applied it. **Settings → Overlays → Hide IterioDev seat buttons** reports what it finds when it is pressed. Once the check has switched the buttons off it answers `No active IterioDev seat buttons`, so it does not tell whether they had been on.
- Park and cycle each seat from Off through all four levels and back to Off. Each tap must light one more red LED, and the fifth tap must clear them all. Check for red between the LEDs, across the unused width and at the far right tip on both bright and dark dash backgrounds, at every level and in the seconds after the fifth tap. Note how the dark strip looks against the dash and whether anything shows once it clears, about three seconds after Off. Check immediately after changing screens and after a full vehicle sleep. Confirm the neighboring temperature, Climate Menu and shortcut stay operable.
- Try changing the shortcut count and selecting a new app through its icon picker. Confirm the app opens from the lower strip and the saved shortcut works after leaving PP DATA. Verify companion startup and Settings reconnect after a restart.
- In Settings → Overlays, check the width and alignment of the three cards in both languages. Reach each card by knob and use touch and the knob on the shift-light master switch, HUD switch, and both RPM thresholds. Verify saved choices after reopening the app and restarting iDrive. On an equipped vehicle with Cluster renderer 0.11.0 or newer, check the guide and HUD in the normal instrument layout, with route guidance active, and after disabling shift lights. On a G80 with factory M lights, confirm the BMW display retains ownership.
- Check fault descriptions and ECU names with a real fault snapshot. Confirm clear remains unavailable until the required fresh engine-off and stationary state.
- With M1/M2 linking already saved and startup SPORT off, let the vehicle sleep overnight. On wake, open Settings → Overlays and record the M Mode status until the active setup and factory mode appear. Compare them with the cluster before pressing either button. With the owner’s permission and the car parked, check a supported M1 transition, an M2 transition, and deactivation against the factory display. With different ROAD and SPORT mappings, select the other M button before the first mode appears. Repeat in the opposite direction. With a setup mapped to SPORT and Off mapped to ROAD, switch it off and reselect it before ROAD appears. Record the last active setup, the settled factory mode, and whether a second press was needed. On an SP18 car, try a short first press from a neutral panel. Repeat after reconnect, verify that the M1 and M2 controls still accept their mappings on a split vehicle, and check that recovery itself leaves the factory mode alone.

Capture exact versions, firmware, timestamps, repro steps, and logs. A successful local preview is evidence for layout and drawing. Only the head unit can confirm installation, actual renderer composition and vehicle-side behavior.

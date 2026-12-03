# PP DATA Overlays for iDrive 8

PP DATA `0.2.20` requires the PP DATA Overlays tool `0.1.4` or later. The Store installs or updates the tool as part of installing PP DATA. PP DATA supplies the settings screen and the tool draws the shortcut and heat icons through Robert's mgu-render. The tool uses the installed iDrive firmware for screen navigation and climate requests.

Settings → Overlays shows shortcut configuration, live climate status, and M Mode / Shift lights availability on one screen. Tap a shortcut slot to open its destination and icon controls inline. The picker and assigned slots show the artwork used on the lower bar. App previews load only for visible choices and slots.

## Store artifacts

| File | Purpose |
| --- | --- |
| `pp_engine_preview@0.2.20.tgz` | PP DATA app source package. The Store builds it on the MGU with a stock BMW SDK donor. |
| `pp-data-overlays@0.1.4.tgz` | Overlay companion. Requires mgu-deploy `0.7.11` or later and mgu-render `0.6.10` or later. |
| `catalog.json` and `pp-data-icon.png` | Store listing, package sizes and SHA-256 hashes. |

Keep the files together in the same Store catalog directory. They can be staged as a USB Store source under `mgu-repo/` or hosted together as an HTTPS catalog. Both provide the same app and tool versions. [Store catalog formats](https://github.com/robertnisipeanu/mgu-store/blob/main/docs/PUBLISHING.md#2-catalog)

The build runs from the PP DATA [development source](https://github.com/Boostedda13/car-apps/tree/main/apps/pp_engine_preview/source). Use `python3 tools/pp-data-overlays/build.py --out <directory>` from that directory.

The personal Store follows `main` in `Boostedda13/PP-ID8-APPS`. Add `--repo-out <staging-directory>` to prepare the matching branch files. The output preserves the prebuilt-app layout and declares Overlays in PP DATA's Store requirements. Update the existing Store tree in one commit, keeping its root README and prior versioned packages.

The tool is listed separately. The Store prevents removing it alone while PP DATA requires it and offers to remove it alongside PP DATA when no other installed component needs it.

## Head-unit integration

- PP DATA's native RHMI focus buttons map knob rotation and press to its tabs and enabled controls, including the Overlays settings and pickers. The gold outline disappears after five seconds of controller inactivity. Numeric editing uses a dedicated native state with a read-only FrontCCU subscription. Press saves the draft and native Left/Back cancels it.
- mgu-deploy installs `pp-data-overlays.service` and a drop-in that adds `-s overlay_apps=pp-data-overlays` to the stock mgu-render service command. The renderer reads the drop-in the next time it starts. The package does not restart the renderer or the HMI. The first install may be pending until a head-unit restart.
- A custom renderer command or an `overlay_apps` setting in `/var/opt/mgu-render/mgu-render.local.conf` may take precedence. On mgu-render `0.6.11` and later, the local file is read last. The supplied drop-in targets the standard renderer command and expected overlay ID. [mgu-render overlay support](https://github.com/robertnisipeanu/mgu-store/blob/main/native/mgu-render/CHANGELOG.md#0610)
- Settings persist in `/var/opt/pp-data-overlays/settings.json`. systemd creates `/run/pp-data-overlays` with mode `0711`. The companion sets its control socket to mode `0600` and assigns it to the currently registered PP DATA app UID. Robert's renderer uses the companion's root peer UID and exact app ID to grant overlay behavior.
- The shortcut count defaults to zero. On the `2880×960` iDrive 8 center display, each active shortcut or heat button uses a transparent surface confined to its own rectangle. The factory temperatures and Climate Menu remain outside every surface and touch claim. mgu-render's overlay mode can draw above camera and other system surfaces. Check camera, Home, climate controls, and renderer recovery on the target vehicle.
- A touch outside the app's claims can make mgu-render send `CLOSED` while passing the touch through to the HMI. PP DATA immediately shows its retained frame if RHMI still has the app in front. Actual focus loss and renderer disconnections follow the normal teardown or reconnect paths.
- Installed-app shortcuts use the PNG or supported firmware glyph listed in the app's RHMI entry point. The source package's `icon.png` is a secondary source, with a generic app glyph for missing or unsupported assets. Reassigning a shortcut uses the new destination's icon by default. Custom icons are still available in the picker. The strip holds textures for at most four active destinations and releases them when those slots change.
- The companion handles driver-seat, passenger-seat, and steering-wheel heat through the installed BMW interfaces. It loads exact BMW glyphs at runtime from the vehicle's firmware, matches their alpha-texture fingerprints, and colors them from confirmed live state. The active seat indicator uses separate red segments with dark gaps that mask underlying HMI artwork within the button. At level zero it shows the seat icon alone. When a glyph or its control is unavailable, the stock HMI retains that control. Hardware behavior, navigation destinations, and touch placement are pending verification on a car.

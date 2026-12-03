# PP DATA Overlays for iDrive 8

PP DATA `0.2.22` requires the PP DATA Overlays tool `0.1.6` or later. The Store installs or updates the tool as part of installing PP DATA. PP DATA supplies the settings screen and the tool draws the shortcut and heat icons through Robert's mgu-render. The tool uses the installed iDrive firmware for screen navigation and climate requests.

Settings → Overlays shows shortcut configuration and the live status of the two seat heaters and the heated steering wheel. Tap a shortcut slot to open its destination and icon controls inline. The picker and assigned slots show the artwork used on the lower bar. App previews load only for visible choices and slots.

PP DATA owns the Settings screen and its foreground socket connection. The companion runs the strip and persists its settings. Navigation and climate requests have separate firmware workers. Each renderer surface is limited to one shortcut or heater. Closing Settings releases its socket and previews. The companion's configured shortcuts and heaters continue to work when you leave PP DATA. The PP DATA app carries the font atlases for Settings. The companion draws icons and bars and needs only the common drawing code.

Navigation and climate each allow one request in flight. A disconnected worker is retired before it can be replaced. Pending heater presses use the confirmed provider and level, and a shortcut reassignment cancels a delayed launch of the old destination. The strip recovers stalled surfaces one at a time and releases each retired surface's touch claim.

## Store artifacts

| File | Purpose |
| --- | --- |
| `pp_engine_preview@0.2.22.tgz` | PP DATA app source package. The Store builds it on the MGU with a stock BMW SDK donor. |
| `pp-data-overlays@0.1.6.tgz` | Overlay companion. Requires mgu-deploy `0.7.11` or later and mgu-render `0.6.10` or later. |
| `catalog.json` and `PP.png` | Store listing, package sizes, SHA-256 hashes, and PP DATA artwork. |

Keep the files together in the same Store catalog directory. They can be staged as a USB Store source under `mgu-repo/` or hosted together as an HTTPS catalog. Both provide the same app and tool versions. [Store catalog formats](https://github.com/robertnisipeanu/mgu-store/blob/main/docs/PUBLISHING.md#2-catalog)

The build runs from the PP DATA [development source](https://github.com/Boostedda13/car-apps/tree/main/apps/pp_engine_preview/source). Use `python3 tools/pp-data-overlays/build.py --out <directory>` from that directory.

The personal Store follows `main` in `Boostedda13/PP-ID8-APPS`. Add `--repo-out <staging-directory>` to prepare the matching branch files. The output preserves the prebuilt-app layout and declares Overlays in PP DATA's Store requirements. Update the existing Store tree in one commit, keeping its root README and prior versioned packages. Remove retired files from the Store's companion source directory when its file list changes.

The tool is listed separately. The Store prevents removing it alone while PP DATA requires it and offers to remove it alongside PP DATA when no other installed component needs it.

## Head-unit integration

- PP DATA's native RHMI focus buttons map knob rotation and press to its tabs and enabled controls, including the Overlays settings and pickers. The gold outline disappears after five seconds of controller inactivity. Numeric editing uses a dedicated native state with a read-only FrontCCU subscription. Press saves the draft and native Left/Back cancels it.
- mgu-deploy installs `pp-data-overlays.service` and a drop-in that adds `-s overlay_apps=pp-data-overlays` to the stock mgu-render service command. The renderer reads the drop-in the next time it starts. The package does not restart the renderer or the HMI. The first install may be pending until a head-unit restart.
- A custom renderer command or an `overlay_apps` setting in `/var/opt/mgu-render/mgu-render.local.conf` may take precedence. On mgu-render `0.6.11` and later, the local file is read last. The supplied drop-in targets the standard renderer command and expected overlay ID. [mgu-render overlay support](https://github.com/robertnisipeanu/mgu-store/blob/main/native/mgu-render/CHANGELOG.md#0610)
- Settings persist in `/var/opt/pp-data-overlays/settings.json`. systemd creates `/run/pp-data-overlays` with mode `0711`. The companion starts its control socket independently of the renderer and assigns mode `0600` to the current PP DATA UID from the manager registry. Errors reading the registry or assigning the socket owner go to the service journal. An open Settings panel retries temporary socket errors and displays access and service failures separately. If the connection drops inside a picker, the panel returns to the shortcut list and loads fresh choices the next time you open the slot. Robert's renderer uses the companion's root peer UID and exact app ID to grant overlay behavior.
- With no saved shortcut settings, the strip starts with one PP DATA icon centered to the left of Climate Menu. It opens the app's Engine screen. In Settings → Overlays you can replace that shortcut or set the count to zero. Saved counts and destinations survive restarts and updates. On the `2880×960` iDrive 8 center display, each active shortcut or heat button uses a transparent surface confined to its own rectangle. The factory temperatures and Climate Menu remain outside every surface and touch claim. mgu-render's overlay mode can draw above camera and other system surfaces. Check camera, Home, climate controls, and renderer recovery on the target vehicle.
- A touch outside the app's claims can make mgu-render send `CLOSED` while passing the touch through to the HMI. PP DATA immediately shows its retained frame if RHMI still has the app in front. Actual focus loss and renderer disconnections follow the normal teardown or reconnect paths.
- PP DATA uses the same bundled `PP.png` for its default shortcut and picker thumbnail. Its artwork is available while the installed app catalog is loading. Other installed-app shortcuts use the PNG or supported firmware glyph listed in the app's RHMI entry point. The companion checks the installed `rhmiData/resources/` directory and then the package's asset paths. Reassigning a shortcut uses the new destination's icon by default. Custom icons are still available in the picker. The strip holds textures for at most four active destinations and releases them when those slots change.
- The companion handles driver-seat, passenger-seat, and steering-wheel heat through the installed BMW interfaces. It loads glyphs at runtime from the vehicle's firmware and colors them from confirmed live state. Each supported seat keeps one surface and a fixed glyph position. Its local backing masks both the factory glyph and the bar while keeping the original touch area. At full heat, four 24 px red segments span the button with 8 px gaps. At level zero the seat icon appears by itself. A missing glyph or unavailable control leaves the factory HMI in charge of that button.

If Settings reports the companion is unreachable, `systemctl status pp-data-overlays.service` shows whether the installed unit is running and `journalctl -b -u pp-data-overlays.service` shows its initialization and authorization messages. MGU Store can record the package as installed before the first full head-unit restart starts the new unit. For overlapping climate artwork, `systemctl cat mgu-render.service` shows which `overlay_apps` setting each installed drop-in supplies. The renderer reads changes at startup.

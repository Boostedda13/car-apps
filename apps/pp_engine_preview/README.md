# PP Engine Preview

This iDrive 8 test app shows a single Engine page with simulated RPM, boost,
power, torque, speed, temperatures and voltage. It uses native RHMI text and
its own `pp_engine_preview` app ID. It has no vehicle-data subscriptions,
diagnostics, background service or installation hooks.

In MGU Store, choose the `pp-engine-preview` branch of the manually added
`Boostedda13/car-apps` source. Install **PP Engine Preview** and restart the
head unit when the Store indicates the installation is pending a restart.
Open the app from All apps to check the Engine page.

The source archive follows the [MGU Store source package format](https://github.com/robertnisipeanu/mgu-store/blob/main/docs/PUBLISHING.md#source-packages-mgu-appjson).
The head unit's deploy tool supplies the OAP SDK during installation.

To rebuild, use Python 3 with Pillow and check out the
[MIT-licensed iDrive App Kit](https://github.com/cauliflowermossgrape/idrive7-apps/tree/bf4b190f64fe50740657d926b5592070665d2408)
at `bf4b190`. From the directory containing `build-package.py`:

```sh
python3 build-package.py /path/to/catalog/app/folder --kit /path/to/idrive7-apps
```

The app kit is used for its RHMI layout generator and platform manifest. Its
license is included inside the archive.

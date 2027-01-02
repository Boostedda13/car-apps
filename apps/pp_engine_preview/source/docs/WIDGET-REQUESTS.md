# Cluster widgets by diagnostic request

A widget is one small set of requests, listed in `READS` in [cluster-signals.js](../package/data/cluster-signals.js). Only the widget on screen polls. Maps, any factory view or PP DASH off stops the reader. PP DATA open adds the requests of its current page to the same queue.

The background reader works at best effort: one request at a time, and the next leaves as soon as the reply is in. The first group of each widget takes every turn the other reads leave free, so its interval below only applies to reads made by the PP DATA app. A 25 ms minimum between two requests and a one-second pause when the DME reports busy are the only brakes. On the G87 that means about 3 to 5 requests a second. The intervals below are targets. Do not repeat what the factory dash shows: RPM, gear, road speed, outside temperature or fuel level. RPM is still read in the background to confirm that the engine is running.

## Requests

| Widget | Request | Values | Every |
| --- | --- | --- | --- |
| PP DATA | `22 58DD 4536 4651 554C 4201` | Boost, target minus boost, wastegate duty cycle, average timing pulled, air pressure | 0.25 s |
| | `23 B00060D2`, 44 bytes | MHD CAN ethanol (first byte), active map (last byte) | 2 s |
| | `01 0F` | Intake temperature | 4 s |
| PP FUEL | `22 5658 56C1 5889 5816 58F3` | HPFP and target, lambda and target, LPFP | 0.5 s |
| | `23 B00060D2`, 44 bytes | MHD CAN ethanol | 5 s |
| PP BOOST | `22 58DD 4536 4651 554C 4201` | The same | 0.25 s |
| | `01 0F` | Intake temperature | 4 s |
| PP HEAT | `22 4436 4201 4650 4402 4300` | Oil pressure, air pressure, gearbox oil, engine oil, coolant | 1 s |
| | `01 0F` | Intake temperature | 2 s |
| PP KNOCK | `23` timing block, 12 bytes | Timing correction, 6 cylinders | 0.25 s |
| | `22 58DD 4536 4651 554C 4201` | The same | 0.5 s |
| PP PULL | `22 58DD 4536 4651 554C 4201` | The same | 0.25 s |
| | `22 5658 56C1 5889 5816 58F3` | HPFP and target, lambda | 0.5 s |
| | `01 0F` | Intake temperature | 4 s |

From 0.2.78 every widget with boost sends the same group, and so do the Engine and Fuel pages of the app (`PAGE_READS`), so an open page and the widget on screen share one reply. The DME answers five values about as fast as one. Engine asks every 0.25 s and Fuel also sends the five-word fuel group every second for rail pressure. Engine takes RPM, torque, oil and coolant from the signals the car publishes by itself. They arrive about ten times a second, faster than any DME read.

These are sent only when needed:

| Request | Values | When |
| --- | --- | --- |
| `22 F101` | DME software, to choose the memory reads | Once, for PP DATA, PP FUEL and PP KNOCK |
| `22 4205` | BMW's own boost pressure | Only after `58DD` alone gives no value |
| `01 33`, `0B`, `70`, `87` | OBD pressures, for Engine and Fuel | Only when neither boost reading answers |
| `22 550D` | BMW ethanol, used when the MHD reading is missing or zero | 30 s, PP DATA and PP FUEL |
| `01 52` | OBD ethanol | 30 s, only after `550D` fails |
| `01 46` | Outside temperature, for PP DATA, PP BOOST and PP HEAT | 10 s, only when the car does not publish it |
| `01 0C` | RPM | 1.5 s, only when the car does not publish it |

## When the DME refuses

- A refused group is asked for one reading at a time from then on. The other group of the widget stays grouped.
- A refused MHD block falls back to the ethanol byte alone, without the map. On `5C64` software other than version 14 and on `5D55`, only the map byte at `B00060FD` is read. On other software neither is read.
- A refused timing block leaves the six cylinders of PP KNOCK empty. Boost and average timing go on.
- A refused `4650` leaves a dash for the gearbox. `D9D0` on ECU `18` returns input speed, output speed and oil temperature in 7 bytes and could replace it.

## Read test on the G87, 2026-12-26

[The read test](../tools/dev/widget-read-test.js) ran on `00005C64148205`, parked and idling. Every new group, the 44-byte MHD block and the timing block answered in the expected layout. Ethanol read 46 % and the map read 1. Only `01 70` was refused (code 12), and no widget uses it.

A reply took 176 to 181 ms in most reads and up to 279 ms. A request sent as soon as the previous reply landed took 302 ms (middle of 20 seconds, slowest 409 ms), so one request at a time gives about 3.5 replies a second, whatever its size. The 125 ms gap is not the limit. Every slow read therefore delays boost by about 0.3 s, and larger groups are the way to go faster. Sending a second request before the first reply is untested.

Until 0.2.72 the reader sent only on its owner's 125 ms tick, so a 302 ms reply cost 375 ms. 0.2.73 sends right after the reply, reads air pressure with boost, and asks for ethanol, map and intake temperature half as often. A second run of the read test the same day accepted both groups that now include `4201` (180 and 176 ms). Boost alone then answered 4.5 times a second (middle 202 ms, slowest 305 ms), so the reply time varies between runs.

Simulated boost readings a second:

| Widget | Reply time | 0.2.72 | 0.2.73 | 0.2.74 |
| --- | --- | --- | --- | --- |
| PP DATA | 202 ms | 2.4 | 3.2 | 4.0 |
| PP BOOST | 202 ms | 3.4 | 3.8 | 4.5 |
| PP PULL | 202 ms | | 2.1 | 3.1 |

PP KNOCK boost drops from 2.0 to 1.6 because its cylinder timing leads. 0.2.74 also passes a reading on and draws it when it lands. Before, it waited for the next 125 ms message to the reader and then the next 125 ms drawing tick. The picture layer may now show 30 frames a second instead of 8. Decoding one reply takes about 0.001 ms on a PC, so the DME's reply time is what limits the gauge.

0.2.73 ran on the G87 on 2026-12-26: first measurement two seconds after the widget opened, no restarts. 0.2.74 ran on the G87 the same day without errors. From 0.2.75 the reader stays up across a widget switch and asks for the new widget as soon as the old reply is in, or half a second after the old request. A third run of the read test gave 4.8 replies a second. If the DME refuses a group, each value is read on its own as before.

Still open: every cylinder read 0.0 at idle, so confirm under load that the timing block moves with `554C`. MHD calls it `Cyl1 Timing Cor` to `Cyl6 Timing Cor`, which is not proof of knock.

## Decoding notes

- Boost is `58DD` minus `4201`. `58DD` is the value MHD logs as Boost: two bytes, 0.078125 hPa a step, up to 5120 hPa. On the owner's logs it stays within about 0.3 psi of MHD+ Boost (service 23, `B000602A`) up to 35 psi, so the extra memory read is not needed. Up to 0.2.77 the widgets read `4205`, which has the same scale and had topped out near 33 psi on the car. The two have not been compared on the car yet. The read test prints both.
- The target is boost plus `4536`, which is target minus actual, signed, 0.125 hPa a step. FFFF is -0.125 hPa here, not a missing value. The sum matches MHD's Boost target RAM within about 0.01 bar on 794 steady log samples. `4AB0` also holds the target but stops at 2560 hPa, about 23 psi, and was a dash above that until 0.2.77. Details still shows `4AB0`.
- The car's own boost signal is one byte, so the app's Engine gauge stopped at 25.4 psi until 0.2.77. It is now used only until the DME answers.
- Memory words (service 23) arrive low byte first. Service 22 values arrive high byte first.
- The timing block address and cylinder order depend on the exact DME program in F101 (`TIMING_READS`). Eight of the nine listed `5C64` version 14 programs store cylinders 1, 5, 3, 6, 2, 4. `00005C6414C808` stores 1 to 6. The read is skipped on any other software. The reply is sorted by cylinder before anything else uses it.
- `554C` and `4650` are one byte. Add new one-byte identifiers to `BYTE_IDS` before grouping them.
- `4651` is the wastegate duty cycle, MHD's `WGDC 1`: two bytes, FFFF is 100 %. The owner's MHD logs on `00005C64148205` show it from 0 to 100 %, equal to the tune's own base plus P and D in most boost samples. VehiCAL's `BMWtchout_pct_Wg_uw` moves the same way. BMW's `4AAB` (output stage of the boost actuator) is the alternative if a DME refuses `4651`, not tried. Up to 0.2.76 PP BOOST read `5927`, the measured gate position (0 is closed), which stays near 0 in boost. `4651` has not been sent by our reader on the car yet.
- A map byte of 0 means Map 1, but an unused address may also hold 0. An MHD block of all zeros shows no map. The single map read has no such check.
- Addresses come from `RamSources.java` in the owner's MHD_DISASEMBLY repo (MHD 5.42).

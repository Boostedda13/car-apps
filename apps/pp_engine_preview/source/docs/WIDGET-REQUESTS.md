# Cluster widgets by diagnostic request

A widget is one small set of requests, listed in `READS` in [cluster-signals.js](../package/data/cluster-signals.js). Only the widget on screen polls. Maps, any factory view or PP DASH off stops the reader. PP DATA open adds the requests of its current page to the same queue.

The background reader sends at most 8 requests a second, one every 125 ms. Do not repeat what the factory dash shows: RPM, gear, road speed, outside temperature or fuel level. RPM is still read in the background to confirm that the engine is running.

## Requests

| Widget | Request | Values | Every |
| --- | --- | --- | --- |
| PP DATA | `22 4205 554C` | Boost, average timing pulled | 0.25 s |
| | `23 B00060D2`, 44 bytes | MHD CAN ethanol (first byte), active map (last byte) | 1 s |
| | `01 0F` | Intake temperature | 2 s |
| | `22 4201` | Air pressure, subtracted from boost | 15 s |
| PP FUEL | `22 5658 56C1 5889 5816 58F3` | HPFP and target, lambda and target, LPFP | 0.5 s |
| | `23 B00060D2`, 44 bytes | MHD CAN ethanol | 5 s |
| PP BOOST | `22 4205 4AB0 5927 554C` | Boost, target, wastegate, average timing pulled | 0.25 s |
| | `01 0F` | Intake temperature | 2 s |
| | `22 4201` | Air pressure | 15 s |
| PP HEAT | `22 4436 4201 4650 4402 4300` | Oil pressure, air pressure, gearbox oil, engine oil, coolant | 1 s |
| | `01 0F` | Intake temperature | 2 s |
| PP KNOCK | `23` timing block, 12 bytes | Timing correction, 6 cylinders | 0.25 s |
| | `22 4205 554C` | Boost, average timing pulled | 0.5 s |
| | `22 4201` | Air pressure | 15 s |
| PP PULL | `22 4205 554C` | Boost, average timing pulled | 0.25 s |
| | `22 5658 56C1 5889` | HPFP and target, lambda | 0.5 s |
| | `01 0F` | Intake temperature | 2 s |
| | `22 4201` | Air pressure | 15 s |

These are sent only when needed:

| Request | Values | When |
| --- | --- | --- |
| `22 F101` | DME software, to choose the memory reads | Once, for PP DATA, PP FUEL and PP KNOCK |
| `22 550D` | BMW ethanol, used when the MHD reading is missing or zero | 30 s, PP DATA and PP FUEL |
| `01 52` | OBD ethanol | 30 s, only after `550D` fails |
| `01 46` | Outside temperature, for PP DATA, PP BOOST and PP HEAT | 10 s, only when the car does not publish it |
| `01 0C` | RPM | 1.5 s, only when the car does not publish it |

## When the DME refuses

- A refused group is asked for one reading at a time from then on. The other group of the widget stays grouped.
- A refused MHD block falls back to the ethanol byte alone, without the map. On `5C64` software other than version 14 and on `5D55`, only the map byte at `B00060FD` is read. On other software neither is read.
- A refused timing block leaves the six cylinders of PP KNOCK empty. Boost and average timing go on.
- A refused `4650` leaves a dash for the gearbox. `D9D0` on ECU `18` returns input speed, output speed and oil temperature in 7 bytes and could replace it.

## Still to confirm on the car

None of the grouped requests except PP FUEL's, and neither memory block, has been read on the car. Run [the read test](../tools/dev/widget-read-test.js) for all of them. Also confirm that the timing block moves with `554C`: MHD calls it `Cyl1 Timing Cor` to `Cyl6 Timing Cor`, which is not proof of knock.

## Decoding notes

- Memory words (service 23) arrive low byte first. Service 22 values arrive high byte first.
- The timing block address and cylinder order depend on the exact DME program in F101 (`TIMING_READS`). Eight of the nine listed `5C64` version 14 programs store cylinders 1, 5, 3, 6, 2, 4. `00005C6414C808` stores 1 to 6. The read is skipped on any other software. The reply is sorted by cylinder before anything else uses it.
- `554C`, `5927` and `4650` are one byte. Add new one-byte identifiers to `BYTE_IDS` before grouping them.
- A map byte of 0 means Map 1, but an unused address may also hold 0. An MHD block of all zeros shows no map. The single map read has no such check.
- Addresses come from `RamSources.java` in the owner's MHD_DISASEMBLY repo (MHD 5.42).

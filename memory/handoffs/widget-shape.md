# Widget shape, PP PULL and the first M1 press

Updated 2027-01-02 by claude. Released as 0.2.78 with Overlays 0.1.48, Widgets 0.1.11 and Diagnostics 0.1.10. Source: `apps/pp_engine_preview/source`.

**Goal.** Fit the cluster widgets to BMW's angled panel, make PP PULL keep its report, and switch the dash to SPORT on the first M1 press of a drive.

**Verify.** `python3 -B tools/dev/replay-regressions.py` and `node --test tests/*.cjs` in the source directory. Last result: replay on Node 24 passes, 512 source tests plus all package checks (set `PATH=/opt/node24/bin:$PATH` in the cloud container, and run nothing beside it, because `widget-read-test.cjs` looks for running readers).

**Done**
- PP PULL: the report survives widget switches, Maps and engine stops. The hint says 10 psi, the real threshold.
- First M1 press: the first selection of a drive now counts without a second button signal. Details, log lines and the remaining two-second guard are in the source handoff.
- Owner approved the shape on 2026-12-27. All six widgets, the map switch screen and the empty PP PULL follow the panel.
- The picture layer is 820 by 440 at x 740 (was 600 at x 820). The shift pictures keep their place on the cluster.
- The map switch number and its caption are drawn from the glyph outline (`crispText`) because the baked digits stop at 128 px. The owner asked for no fuzzy edges.
- A test checks every pixel of every widget against the panel, at the widest readings, in both languages.

- PP BOOST wastegate: duty cycle `4651` in place of gate position `5927`. Released in 0.2.77, not checked on the car. If the car shows a dash, try `4AAB`.

- Boost range and target (0.2.78, claude, 2027-01-02): one group `58DD 4536 4651 554C 4201` for every boost widget and the Engine and Fuel pages. `4205` is the spare, OBD the last resort. Target = boost + `4536` (signed), no longer capped at 22.8 psi. App shows tenths of a psi. Cause of the owner's 33 psi top is still not proven, `58DD` and `4205` have not been compared on the car.
- Upstream check (2027-01-02, two agents): nothing forces a change. Findings are under "Upstream check" in the source handoff.

**Panel in canvas coordinates** (one photo of one layout, all edges 30° from vertical)
- Left: x = -21 + 0.587 * |y - 285|. Right divider: x = 861 - 0.587y.

**Next**
1. After the owner installs 0.2.78: the car checks in the source handoff, starting with boost and target in a pull above 23 psi, the first M1 press after a night's sleep, the slanted widgets and a PP PULL above 10 psi.
2. Ask which cluster layouts the owner uses, and what PP PULL showed when it failed.

**Decisions**
- Digits keep their smaller lean. The bottom row shrinks its text for extreme readings only.

**Gotchas**
- cluster-render counted a full 600 wide widget as 2.1 MB of its 16 MB. The wider one is about 2.9 MB by the same rule, not measured on the car.

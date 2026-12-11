# seat-led-bar

- **Agent / updated:** claude · 2026-12-11, fifth pass (session branch `claude/confident-darwin-4zo0kd`; not on `main`, not in the Store)
- **Goal:** Heated-seat button in the climate bar shows exactly its LEDs. Taps 1–4 light one more LED each; tap 5 turns every LED off. No full-length red bar in any state. Owner's rules: the seat button is our own overlay and we decide every pixel in it; never answer "someone else draws there"; do not rely on other projects' comments, read and run the code (the IterioDev overlay may have the same bug).
- **Verify (from `apps/pp_engine_preview/source`):** `node --test tests/*.cjs` · `python3 -B tests/test_store_package.py` · `python3 -B tools/dev/replay-regressions.py` · `git diff --check`.
- **Last result (2026-12-11, fourth fix commit):** 274/274 Node tests on Node 22.23.5 and Node 24.24.0 · Store package test OK · replay 32 suite runs passed on source and on built `pp_engine_preview@0.2.48` / `pp-data-overlays@0.1.26` · diff check clean · 33 injected faults in the changed lines all caught · Node 8.17.0: the 67 JavaScript files in both archives parse; strip, service and request runs · `tools/dev/seat-composition.cjs` and the third review's real-tool reproductions re-run against IterioDev Overlays 0.5.0 on the fixed code.

## Done
- `0e3f2c3`: the seat paints its whole LED strip (opaque `#010408` + lit `#ff303b` / unlit `#363636` LEDs while on; plain strip for a hold at Off; clear at settled Off).
- Full end-to-end read ordered by the owner (10 readers, `## read:*`) and review of `0e3f2c3` (`## review:*`).
- `54ef8a6`: automatic one-tool-per-seat-button guard; strip painted while the seat's request is open (`climate.pending`).
- Review of `54ef8a6` (4 lenses, 2 skeptics, `## review2:*`): 14 confirmed, 5 refuted, 2 duplicates.
- `a24bd24`, all 14 handled: the guard goes by the seats on the screen (`strip.shown`, callback when a seat appears, every 5 s, re-check before writing) and by screen spot (other tool's side `right`); a check gets 1 s so a Settings press behind it answers inside the app's 4 s; unwanted queued requests are not sent; status needs a known choice for both seats; a seat re-added during an open request returns painted (`asked` flag removed); honest guard tests, CLI test; documents corrected.
- Review of `a24bd24` (3 lenses, 3 skeptics, `## review3:*`): 15 findings, all confirmed, none a new way for a bar to appear.
- Fourth commit, all 15 handled (`## review3:verdicts`): seats that appear in one strip tick go in one request (was two writes to the other tool's settings file); the request module answers with the other tool's button names, so the journal is right for side `right`; the journal says once what a check found (`is not running` / `are already off` / `switched off ...`), a Settings switch-off is journaled, a failure is not journaled once the service is stopping; a Settings request gets min(2.5 s, what is left of 3.5 s from its arrival); a seat's timed hold is kept while the seat has no surface; 15 new tests, four with the real request module on a socket; documents corrected.

## What the evidence says (do not overstate)
- PP alone never draws a red run over 24 px in a seat surface. The photo recorded in the 0.1.22 handoff is a continuous band above four LED tips, with a flash on the fifth tap: something else drawing in the upper rows of the strip, under or over PP's surface.
- The only code in the repo that draws there is IterioDev Overlays' seat button (rows 99–104, default on). Under a see-through PP strip it gives the photographed band only if it holds three levels (or one) while PP holds four; read alike on a four-level seat the runs are 26 px. Three needs its AUTO level missing and the car's manual stage at three; no path was found for one. Not shown for the owner's car.
- The 0.1.24 setup already asked that tool to switch its seat buttons off; its answer on the car was not recorded. If they were off, the 0.1.25 bar had another source under the seat that is not in this repo.
- Whether that tool is installed, the stacking order and touch arbitration are unknown from the repo. The painted strip covers whatever is beneath PP's surface. It does not cover a surface stacked above PP's: that tool's button on top shows its line over the paint, and only the switch-off removes it.

## Next
- Owner decides: (a) merge to `main` and publish 0.2.48 / 0.1.26 to `Boostedda13/PP-ID8-APPS`; (b) painted strip vs clear strip (lit LEDs only) vs a Settings switch; (c) whether the one-level wheel's single 117 px bar should become one LED.
- Owner checks on the car: answer of Settings → Overlays → Hide IterioDev seat buttons; after 0.1.26 the journal's line about IterioDev (`is not running`, `are already off` or `switched off IterioDev seat buttons: ...`), five taps per seat, the seconds after tap 5 (anything red once the plain strip clears?), heat switched on from the climate menu, first 15 s after wake with heat on.
- A last narrow check of the fourth commit: sections `## review4:*` in the log when it has run.
- Native gate `tools/dev/seat-native-replay.cjs` still needs a real mgu-render binary.
- Not done, by decision: display doubles in `seat-alpha`, `seat-composition`, `seat-fourth-tap` ignore show/close; the timed hold uses the wall clock; no cover for heat switched on away from the button until its report is drawn; PP re-reads the level every 30 s and cannot re-read a legacy AUTO level; no journal line for seat state; the other tool's wheel button and shortcuts still overlap PP's; an exchange in flight at stop still reads the other tool's status and holds the exit up to 1 s (check) or 2.5 s (Settings) with a frozen tool; the renderer's off-screen report for a surface is not counted by the check (its meaning on the car is unknown).

## Decisions
- One tool per seat button, automatic: only for a seat PP has on the screen, re-checked before the write. The other tool stores `show[...] = 'off'`; PP never turns it back on (it would bring the line back), so with PP's button absent neither tool shows that seat's button. Documented.
- The Settings button keeps switching off both seat buttons whatever is on the screen (explicit owner action).
- Painted strip stays the default because it covers anything under the button. It is NOT an owner-accepted look: earlier handoffs record a black backing, dim blocks at Off and a black line across unused positions as failing the owner's visual check.

## Gotchas
- A seat test over a clean background passes a see-through strip. Hold a red line under the seat.
- The other tool rewrites its settings file on every `set`: never write to it on a status that is not understood.
- The renderer and its client library are not in the repo. Do not write stacking order or touch arbitration as fact.
- Mock timers run callbacks at the end time of a tick; Node 24 needs `--test-reporter=tap` for countable output.
- `memory/handoffs/seat-led-bar.log` holds all evidence: `audit:*`, `verify:*`, `read:*`, `review:*`, `review2:*`, `review3:*`, `fix:*`.

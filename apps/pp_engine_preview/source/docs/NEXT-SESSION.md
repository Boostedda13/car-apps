# Paste into a new PP DATA session

```text
This is my dedicated PP DATA iDrive 8 project. Use Boostedda13/car-apps on main for development, under apps/pp_engine_preview/source. Use Boostedda13/PP-ID8-APPS on main only as my personal MGU Store. If a checkout is missing, clone my repo. Verify both remotes and keep my existing edits. IterioDev and Robert Nisipeanu repositories are read-only references. Do not propagate changes upstream or publish other apps.

Read AGENTS.md, docs/HANDOFF.md, docs/WORKFLOW.md and docs/HEATED-SEAT-DRAWING.md. Verify both remote main revisions. Execute the linked iDrive runner with tools/dev/verify-id8-launch.cjs under Node 8 on both deploy checkouts. Run the Node 24 suite, Python packaging check and tools/dev/replay-regressions.py against both source and archives. The seat button is my own drawing and owns its whole LED strip: opaque while heat is on (dark strip, red confirmed LEDs, gray remaining ones), a plain dark strip while a heat request is open and for about three seconds after a tap or a change of level, and fully clear at a settled Off. Only one tool may draw a seat button: while the companion has a seat button on the screen, it keeps IterioDev Overlays' button on that spot off. Do not treat another project's comments as evidence of what is on the screen; read and run the code. Test every painted frame over a full-length red line under the seat and require separate LEDs. Change the underlying theme between frames. Verify the published archive. Record physical vehicle results separately from native offline replay.

Use the regular Settings layout I approved in 0.2.34 as the visual reference. Preserve the Simulate button and the two RPM inputs added since then. The inputs appear when Shift Encouragement is on. The handoff records the control order, borders, and knob behavior.

For Fault Codes, open the tab to scan automatically, keep responding modules visible, and scroll the module and code lists independently. Default results and totals include pending or confirmed faults. Keep all raw records accessible in All entries. For a release, run the Store's install-time catalog build and the complete packaged display audit in docs/WORKFLOW.md before publishing.

For MHD, keep one LED and one latest DME status to the right of Max Cooling. Re-read the active map on each visible Engine visit for the documented 5C64 and 5D55 programs. Test tab returns, wake-up and late responses with the production frame and transport paths.

Keep PP DATA modular and page-scoped. Preserve the shared theme, touch and knob behavior, manufacturer safety prerequisites, separate overlay surfaces, and confirmed vehicle state. Use teammates for parallel review where available and cross-check their findings. When the requested work is ready, update the relevant docs, commit and push to my development main, then publish approved app/tool changes to my Store main and verify both. Use the existing checkouts and avoid extra worktrees. For test-only and documentation-only changes, keep the existing package versions. Tell me the published versions, what passed, and what still needs a car check.

My next PP DATA task is: [describe it here]
```

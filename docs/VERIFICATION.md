# Local verification — 2026-11-27

Runtime: macOS ARM64, Bun 1.4.5, OMP Agent Core 19.2.1, OpenCV 4.14.0, FFmpeg 8.1.2, existing rea-video checkout and Remotion–FilmCraft bridge.

## Automated tests

- `./node_modules/.bin/tsc --noEmit`: passed.
- `./node_modules/.bin/bun test`: 17 passed, 0 failed, 58 assertions; log in `out/test-suite.log`.
- The tests run actual rea-video decomposition of synthetic footage, source identity validation, real CV evidence extraction and caching, actual OMP Agent with scripted model streams, evidence and call-budget gates, real bridge manifest validation, pixel and edit timing QA, a two-round renderer fixture, and hypothesis memory.
- The scripted models test orchestration, not live LLM accuracy. The renderer fixture tests control flow, not autonomous reconstruction.

## Existing reference: 뇌전구.mp4

Imported analysis: `out/brain-bulb-smoke`, 40.874 s, 28 shots, no normalization warnings.

For shot_001 (0–3.003 s), compare `out/brain-bulb-full-motion.json` and `out/brain-bulb-region-motion.json`:

| Measurement | Full frame | Selected ROI [0, 0.388, 1, 0.362] |
| --- | --- | --- |
| Temporal samples | 26 | 26 |
| Net scale | 1.000006 | 1.18734 |
| Scale curve candidate | small-net-change | linear |
| Normalized scale fit RMSE | not applicable | 0.003464 |

The selected ROI reveals local motion obscured by stationary overlays in the global estimate. These are image-space estimates, not recovered original editing parameters or a model benchmark.

The real bridge validator accepted `out/brain-bulb-draft-smoke/manifest.json`: 125 layers (97 measured OCR text layers and 28 placeholder backgrounds). The real-reference draft was not rendered and does not recreate the source video or complex effects.

## Native editor integration

Actual new 3-second synthetic analysis: `out/synthetic/job`. Actual Remotion render, OTIO conversion, native FilmCraft MCP import, save, reopen and MP4 export: `out/synthetic/filmcraft-smoke/render`.

- `autonomy.fcproj`: two native editable rectangle layers; 72 sequence frames.
- `filmcraft-original.mp4`: 320 × 180 H.264, 3.008 s reported container duration.
- `conversion-report.json`: timing, track order, keyframe count, saved, reopened and export checks passed.

No live paid/remote model request, OAuth login, full real-video recreation, or comparative Codex benchmark was performed.

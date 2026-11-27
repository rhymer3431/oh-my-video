# Advanced effect engine — v0.3.0

## What changed

The v0.2 primitive compiler and refinement commands remain available. This version adds three deliberately separate inverse-graphics routes rather than treating all motion as primitive objects or particles.

| Route | Analysis | Reconstruction |
| --- | --- | --- |
| Static plate / sprites | Temporal median, pixel stability, local residual masks, predicted-center association, shape and texture holdout checks | Source-derived static PNG plate and independent RGBA sprites, native FilmCraft Motion position/scale keyframes |
| Glow field | Low-percentile dark plate, Gaussian peak fitting, subpixel centers, lagged mutual-neighbor displacement, bright-residual explanation gate | Seeded statistical field, editable JSON recipe, transparent ProRes 4444 media; native Normal/Screen/Linear Dodge (Add) selection |
| Dark ink matte | Bright endpoint, stable eligible pixels, relative darkening, temporal coverage, coarse arrival map, boundary/softness estimates | Multi-octave procedural noise plus arrival grid; bounded search over 16 field candidates, threshold by measured coverage curve; black alpha video |

No live model or paid API is needed. The OMP advanced tool returns compact numeric evidence for one shot. Its calls are budgeted (two distinct advanced modes at most) and cached against source and IR identity. Analysis-only commands do not extract source images. Explicit `--extract-assets` on the layer route is required to retain the source-derived texture assets. Provenance includes source, IR, report and extracted-asset hashes. Recipes are intentionally independently editable inputs.

## Example commands

All output folders must be new. Run from the Oh My Video repository.

```sh
./omv layers --job out/layer-benchmark-v3/layer-job \
  --shot shot_001 --out out/layers-example --extract-assets
./omv layer-project --job out/layer-benchmark-v3/layer-job \
  --analysis out/layers-example --out out/layers-project-example --render
./omv layers-qa --job out/layer-benchmark-v3/layer-job \
  --analysis out/layers-example \
  --candidate out/layers-project-example/filmcraft.mp4 \
  --out out/layers-qa-example
```

```sh
./omv particles --job out/layer-benchmark-v3/particle-job \
  --shot shot_001 --out out/glow-analysis-example
./omv particles-render --recipe out/glow-analysis-example/recipe.json \
  --out out/glow-example --width 320 --height 180 --fps 24 \
  --duration 3 --project --render --blend screen
./omv particles-qa --job out/layer-benchmark-v3/particle-job \
  --shot shot_001 --candidate out/glow-example/filmcraft/filmcraft.mp4 \
  --out out/glow-qa-example
```

```sh
./omv matte --job out/mystery-v3-job --shot shot_163 \
  --out out/ink-analysis-example --rate 15 --max-samples 100
./omv matte-render --recipe out/ink-analysis-example/recipe.json \
  --out out/ink-example --width 640 --height 360 --fps 30 \
  --duration 4.271 --project --render
```

Use `--background IMAGE` for an authorized replacement still in matte previews and projects; otherwise a neutral solid background is generated. The matte alpha movie is separate and reusable. Move the foreground subject above it in an editor if that is the intended compositing order. The reconstructed glow and matte are media clips, not native FilmCraft particle/ink simulators. Regenerate them by editing the recipe and rerunning the appropriate render command.

## Verification — 2026-11-27

### Static-plate benchmark

Independent authored 320 x 180, 24 fps, 3-second fixture with two moving textured sprites over a patterned static background. The fixture's truth files are not read during analysis.

- Both independent tracks detected across 72 frames.
- Estimated plate MAE versus independently authored background: 0.002282 (normalized).
- Actual FilmCraft project contains three media tracks, 38 native Motion keyframes (30 and 8). Reopened keyframe counts match the commands written.
- Full clip FilmCraft foreground IoU against the estimated plate: 0.966874, normalized frame MAE: 0.009692, SSIM: 0.990011, 72/72 frames, duration error 0. IoU against the independent authored plate: 0.966855.
- Initial integration failed visually because imported OTIO media defaulted to the original 1920 x 1080 center even after changing the sequence size. Explicitly recenter every media clip after setting sequence dimensions; the above figures are the corrected render, not the failed one.

Project: `out/layer-benchmark-v3/cli-layer-project/layers.fcproj` and `filmcraft.mp4`. QA: `out/layer-benchmark-v3/cli-layer-qa/qa.json`.

### Glow field benchmark

Independent fixture: 52 moving soft luminous points; reference detector median 44.5 visible peaks, 90.32% median bright residual coverage by fitted peak support. Visible peaks are not the true total particle count.

Actual FilmCraft Screen-blended procedural render compared using the same detector:

| Metric | Value |
| --- | ---: |
| Median detected peak count relative error | 1.12% |
| Median fitted width (sigma) relative error | 24.91% |
| Median fitted amplitude relative error | 15.13% |
| Spatial density histogram L1 error (range 0–2) | 0.4327 |
| Drift vector L2 error (normalized canvas units/s) | 0.0020 |

The field uses a seeded stochastic process with new positions, not source trajectories. These are detector-space style statistics for one synthetic fixture, not a pixel reconstruction score or evidence of arbitrary particle simulation accuracy.

Project: `out/layer-benchmark-v3/cli-particle-render/filmcraft/layers.fcproj`; editable recipe and transparent media are in the parent folder. QA: `out/layer-benchmark-v3/cli-particle-qa/qa.json`.

### Real Mystery reference

Imported the existing verified 229-shot proxy analysis (1303.235 s). Selected 12 scenes previously identified by rea-video as possible particle/point-cloud/wireframe graphics. Three passed the preliminary peak-count gate (shot_072, shot_099, shot_163), but contact sheet inspection showed irregular ink-like darkening and character compositing rather than evidence of a simple glow field. The bright-residual explanation gate was added; all three now reject (1.16–2.89% explained, versus synthetic 90.32%). The other nine had already failed the earlier criteria. This is a targeted false-positive check, not a recall benchmark.

Dark matte candidates found in shot_099 and shot_163; shot_072 did not pass the persistence/coverage criteria. Shot_163:

- Estimated dark coverage change: 0.241558 of the canvas.
- Measured normalized boundary perimeter: 13.15848; best procedural fit (reduced resolution): 4.389885. Boundary complexity remains underfit, and the reference measurement itself is affected by texture and compositing.
- A 128-frame transparent procedural matte was exported and reopened in FilmCraft. Mean dark-coverage error in actual FilmCraft output on a neutral preview background: 0.002551 (0.255 percentage points). Internal quantile construction trivially controls coverage; this is not source-pixel IoU.
- No full scene recreation, character asset extraction, or true smoke simulation was performed.

Project: `out/mystery-v3-matte-render/filmcraft/layers.fcproj`; recipe and `matte.mov` in parent. Visual check: `out/mystery-v3-matte-render/filmcraft-contact.jpg`. Actual render coverage check: `out/mystery-v3-matte-render/filmcraft-coverage-qa.json`. The contact sheet of reference candidates is `out/mystery-v3-particles/candidate-sheet.jpg`.

The existing brain-bulb shot_001 was also tested: static-pixel support 0.908381 but no stable isolated opaque sprite passed the gate. No source assets were extracted.

### Automated tests

`tsc --noEmit` passed; `bun test` passed 34 tests, 0 failures, 198 assertions. Log: `out/test-suite-v3.log`. Eight new tests cover independent geometry, explicit extraction, tamper rejection, actual FilmCraft save/reopen/render and native keyframe readback, glow statistics/Screen blend, false-positive rejection, irregular matte versus uniform fade, and actual OMP SDK orchestration with a scripted model.

## Scope and remaining work

- The static plate method assumes a stationary viewpoint and mostly opaque, spatially separable moving objects with persistent appearance. It cannot uniquely recover permanent occlusions, arbitrary moving cameras, rotatable/deformable subjects, transparency or the source project. Sprite pixels are raster and the mask is estimated binary alpha; native geometric keyframes are editable. Source-derived imagery is only an explicitly requested local extraction.
- Glow recipe is an isotropic point-field approximation. True emitter, lifetime, overlapping dense smoke and volumetric scattering are not inferred; the width, amplitude and density errors remain. User-selected FilmCraft blend mode is not a recovered original blend mode.
- Ink matte is relative darkening, not recovered alpha. The procedure matches coverage and roughly estimates boundary style; fine smoke texture, turbulence, compositing order and original masks remain unresolved. Mask/particle media internals are baked, while the external recipes are editable. Exact motion-blur inference and native vector-mask reconstruction are not implemented.
- Resolution is bounded during analysis; timings use nominal CFR frames. Real VFR, audio, text outline restoration, exact fonts and arbitrary transitions are separate future work.
- Direct FilmCraft plugin methods were not exposed in the connected plugin; the local installed CLI's actual MCP `effects.setParam` and editor import/save/render were used. No upstream repository, input video, or existing project was overwritten. No live LLM/VLM inference was performed.

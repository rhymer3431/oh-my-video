# Effect engine v0.2.0

## Workflow

```sh
./omv effects --job out/brain-bulb-smoke --out out/new-effects --rate 24
./omv draft --job out/brain-bulb-smoke --effects out/new-effects/effects.json --out out/new-draft --render
```

For the supported flat-background primitive benchmark:

```sh
../rea-video/.venv/bin/python tests/generate_effects.py out/fx-demo
./omv analyze --video out/fx-demo/reference.mp4 --out out/fx-demo/job --profile fast
./omv effects --job out/fx-demo/job --out out/fx-demo/analysis
./omv draft --job out/fx-demo/job --effects out/fx-demo/analysis/effects.json --out out/fx-demo/native --render
./omv refine --job out/fx-demo/job --effects out/fx-demo/analysis/effects.json --draft out/fx-demo/native --out out/fx-demo/refined --rounds 2 --threshold .85
```

To evaluate another rendered candidate:

```sh
./omv effects-qa --job out/fx-demo/job --effects out/fx-demo/analysis/effects.json --candidate out/fx-demo/native/render/filmcraft-original.mp4 --out out/fx-demo/qa
```

Retarget a measured region or group to a chosen native layer in an existing manifest. The layer must be unanimated and span the shot exactly; the command writes a new validated manifest. It transfers relative motion, not original source anchor or assets.

```sh
./omv retarget --job out/brain-bulb-smoke --effects out/brain-bulb-effects-v2-all/effects.json --manifest out/brain-bulb-draft-smoke/manifest.json --shot shot_001 --region group_01 --layer bg_shot_001 --out out/retarget-demo
```

The OMP `analyze_effects` tool exposes compact measured evidence to the existing review loop, with one bounded deep analysis per shot and source/IR-scoped caching. No paid model required for deterministic analysis, compilation or refinement.

## Algorithm

1. Decode bounded nominal-CFR samples, compute temporal color differences and persistent activity support. Connected components propose spatial regions rather than requiring manual ROI coordinates.
2. Forward/backward LK consistency checks and RANSAC estimate per-region similarity transforms. Contiguous reliable transforms yield position/scale/rotation trajectories and candidate easing curves. Compatible endpoint transforms are clustered and jointly refit; groups are geometric hypotheses, not recovered source layers.
3. Stable dominant border/background color and pixel support gate foreground segmentation. Track isolated uniformly colored rectangles and ellipses using predicted positions, size and chromaticity; ambiguous associations are rejected. Small moving ellipses are sparse point candidates, with observed density, velocity and lifetime summaries. Opacity is relative to the brightest observed appearance.
4. Compile observed primitives to native editable graphic layers. Simplify keyframes with explicit position, scale and relative opacity error tolerances. Avoid duplicating overlapping OCR text. Refuse incomplete or unsupported primitive reconstructions. Existing background/unknown content may remain a placeholder.
5. Compare foreground masks and colors on nominal-frame-aligned source/candidate samples. The foreground metric avoids inflated scores from a large static background. Missing frames or unsupported shots do not pass.
6. Refine measured primitives: compare component area and core color on even samples, apply bounded size/color compensation, render through the actual FilmCraft bridge, retain candidates only when odd-sample IoU improves without meaningful MAE regression. All rounds are saved separately.

## Verified local results

### Synthetic benchmark: 3 s, 320 x 180, 24 fps

Independent authored ground truth: 1 moving/resizing/fading rectangle and 6 moving circles, 72 frames, 504 object-frame pairs. Analysis recovered all seven tracks. The generated manifest contains eight native layers including background, 117 retained animation keys (2520 scalar observation entries before removing constant channels and simplification). The analysis never reads the truth file.

| Actual FilmCraft output | Foreground IoU | Foreground MAE | Whole-frame SSIM |
| --- | ---: | ---: | ---: |
| v0.1-style background-only draft | 0.0000 | 0.55781 | 0.95939 |
| v0.2 initial native reconstruction | 0.80342 | 0.10079 | 0.98678 |
| v0.2 calibrated, round 1 | 0.91610 | 0.07715 | 0.99205 |

Odd-sample IoU improved from 0.80284 to 0.91696, clearing the unchanged 0.85 threshold. All 72 frames were evaluated in the final full-clip report. Calibration and holdout are from the same clip, not independent dataset generalization.

Output: `out/effects-benchmark-v2/refined/round-1/render/autonomy.fcproj`, `filmcraft-original.mp4`, and `out/effects-benchmark-v2/refined/refinement.json`. Real native projects were saved, reopened, and exported. The fixture is deliberately easy; its near-exact tracked centers are not evidence of real-world object tracking accuracy.

### Existing brain-bulb reference (40.874 s)

All 28 shots analyzed, 72 proposed regions, 29 coherent region trajectories, four jointly refit motion groups. In shot_001, the three compatible regions jointly show estimated endpoint scale 1.187278 and candidate linear-scale curve RMSE 0.001144 (composed trajectory). Global endpoint scale is approximately 1.0 due to stationary overlays. The automatic grouping result is in `out/brain-bulb-effects-v2-all/effects.json`. A five-channel/ten-key transfer to a placeholder layer passed the real manifest validator. No primitive tracks passed the conservative flat-background gate in the real clip, so no full real-video recreation is claimed.

### Tests

`tsc --noEmit` passed; `bun test` passed 26 tests, 0 failures, 159 assertions. See `out/test-suite-v2.log`. Includes authored geometry/opacity comparisons, native bridge schema validation, foreground QA controls, provenance rejection, keyframe error bounds, retargeting, and OMP mock-provider tool integration.

## Limitations and next work

- Complex footage, arbitrary masks/occlusion, rotated or textured object extraction, dense/glowing particles, true particle emitters, depth, exact source compositing, text strokes, audio/SFX and arbitrary transition reproduction remain outside the deterministic primitive engine. Whole-frame luma events are observations only.
- Nominal decoder frame indexing is not exact variable-frame-rate PTS. Motion tracking is bounded to a reduced-resolution image; tiny effects may be missed.
- Original authoring parameters and absolute opacity are not identifiable from flattened video. Retargeting requires replacement content. Render calibration only modifies supported observed primitive sizes/colors, not arbitrary keyframes or footage.
- The plugin's direct FilmCraft tool is not exposed in this session; native exports use the installed existing Remotion–FilmCraft bridge's actual FilmCraft CLI/MCP integration. Existing upstream repositories and original video files were not modified. No live VLM or paid API was used.

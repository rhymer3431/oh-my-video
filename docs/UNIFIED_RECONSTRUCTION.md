# Unified reconstruction — v0.5.0

## Run

```sh
./omv reconstruct --url "https://www.youtube.com/watch?v=VIDEO_ID" \
  --out out/project --quality high --editor filmcraft --auto-refine

./omv reconstruct --job out/existing-analysis \
  --out out/project-from-job --quality high --extract-assets

./omv status --job out/project
./omv reconstruct --out out/project --resume
```

Use a real authorized single-video URL. `--video PATH` is also supported. There is no implicit remote VLM/model review; the deterministic router uses the existing local computer-vision engines. The separate OMP review workflow remains available. `--profile full` enables existing full rea-video stages for new input jobs, not new reconstruction support for all detected effects.

| Option | Behavior |
| --- | --- |
| `--quality high` (default) | Native primitive gate, then candidate static plate, glow and dark-matte analysis for unsupported scenes. |
| `--quality fast` | Only native primitive route and editable OCR; placeholders for unsupported content. |
| `--extract-assets` | Explicit opt-in to extracting authorized source-derived static plates/sprites. Off by default. |
| `--max-shots N` | Bound advanced analysis to first N eligible scenes in chronological order; base effect analysis still covers all shots. |
| `--plan-only` | Generate the graph and relevant media/recipes without invoking FilmCraft. |
| `--no-render` | Save and reopen the actual project but do not export/compare a video. |
| `--auto-refine` | One bounded primitive size/color calibration round, if primitive holdout IoU is below .90. |
| `--fps N` | Integer output FPS 1–60; default rounded source FPS capped at 60. |
| `--editor filmcraft` | Only the FilmCraft exporter is implemented. |

Output dimensions fit within 1920x1080 with even dimensions and minimum 64 pixels per axis. Procedural media is limited to 30 seconds per scene, sprites to 1800 frames. The existing video input options and download limits apply to YouTube. Source pixels are not extracted by default.

## Effect Graph v2

`omv.effect-graph.v2` contains source and IR identity, composition dimensions/FPS/frame count, contiguous scene intervals, selected route and evidence summaries, and nodes with timeline start/duration/track.

- Native graphics nodes use the existing bridge geometry and linear animation schema; actual FilmCraft graphic objects and editable keyframes are created.
- Media nodes carry a relative asset path and SHA-256, source-derived flag, native motion keyframes (absolute timeline frame indexes) and blend selection.
- Each scene has exactly one background node. Validated native primitive geometry, authorized sprites, glow or matte candidates are mutually exclusive base routes; this prevents double-compositing incompatible inferred foregrounds.
- Existing usable OCR text is placed on separate higher tracks. Cues overlapping a sprite scene are suppressed to avoid duplicate rasterized text, including crossing cues. Text stroke/shadow/font matching remain approximate or omitted.
- Graph validation rejects overlapping clips on a track, missing scene backgrounds, invalid timing, unauthorized source-derived media and changed media/recipe hashes.
- The exporter imports a media-only OTIO timeline, inserts native graphics via the existing FilmCraft command interface, applies media motion and blend, verifies all clip timing/track placement and keyframe counts, saves, optionally renders, and reopens in an independent CLI process.

The selected route is a hypothesis, not ground truth. The router does not yet decompose arbitrary simultaneous full-frame effects into separate causal layers, infer original compositing order, or generate replacement imagery.

## Workflow and checkpoints

```text
out/project/
  workflow.json                  configuration, per-stage status and hashes
  result.json                    selected project, graph, video and QA
  stages/
    input-1/job/                 new local or acquired source analysis
    effects-1/analysis/          existing detailed effect measurements
    advanced-shot_...-1/         per-shot candidate analyses
    graph-1/graph/
      effect-graph.json
      assets/
      recipes/
      summary.json
    export-1/project/
      reconstruction.fcproj
      filmcraft.mp4
      effect-graph.json
      assets/
      recipes/
      project-report.json
      reopened-sequence.json
    refine-1/                    optional calibration and candidate graph/project
    qa-1/qa.json                 separate route metrics and sparse pixel comparison
```

Read `result.json` to find the selected output rather than assuming the initial export is best. Completed stage files are hashed, including extracted media, recipes, graph, editor project and exported video. A changed checkpoint is refused rather than silently trusted or overwritten. Failed stages are retried in a new attempt directory; completed ones are reused. Resume uses the saved configuration and does not accept new options. Source/IR identity is verified on resume. If an input acquisition or base analysis failed before completion, retry may repeat that stage, including download. Base effects analysis is one stage; advanced analysis checkpoints per shot. No cross-job cache or automatic resume daemon. If the process was killed without cleanup and a stale .lock remains, remove it only after confirming there is no active process.

Automatic refinement adjusts native primitive size/color from even analysis samples only; acceptance requires complete odd-sample holdout coverage, IoU improvement > .001 and normalized foreground MAE non-regression within .002. It retains the original candidate and the alternate graph/project. This is a within-video calibration, not generalization across unseen videos. No automatic parameter fitting loop for sprite, glow or matte routes yet.

## Verified local mixed-effect benchmark

On 2026-11-27 an independent 320x180, 24 FPS, 12-second fixture concatenated a 3-second primitive clip, textured static-background sprites, luminous points and irregular ink matte. The pipeline performed real rea-video analysis (the matte was divided into two detected shots), effect-specific routing, FilmCraft native creation/import, save/reopen, export, calibration and QA. Fixture ground truth is not used for route selection or refinement.

| Result | Value |
| --- | ---: |
| Detected scenes | 5 |
| Routes | 1 primitive, 1 sprite, 1 glow, 2 matte |
| Native graphics / media clips | 11 / 6 |
| Video tracks | 8 |
| Native keyframes verified on reopen | 133 |
| Rendered frames / duration | 288 / 12 s |
| Duration error | 0 s |
| Primitive holdout foreground IoU before / after calibration | 0.784860 / 0.904823 |
| Primitive full-sample foreground IoU | 0.902568 |
| Sprite foreground IoU relative to estimated plate | 0.967044 |
| Glow visible-peak count relative error | 0.022222 |
| Glow fitted-width relative error | 0.246412 |
| Matte coverage MAE | 0.001815 / 0.001437 |
| Overall sparse sampled SSIM | 0.739023 |
| Sparse sample coverage | 100% |

The result is deliberately labeled **partial-reconstruction**: glow uses newly generated trajectories, matte uses a solid replacement background and coarse procedural edges, and the full pixel threshold was not met. The route metrics have different meanings and must not be averaged into a fidelity score. The source and generated output are kept local under ignored out directories. Benchmark output: `out/unified-benchmark-v5/reconstruction/result.json`.

The actual output was also checked visually against the reference at the five detected scene midpoints. Primitive/sprite placement is close; glow positions differ and matte backgrounds/boundaries are visibly approximate.

An additional smoke run reused the actual 5-second public downloader test clip from v0.4. It exported and reopened a 125-frame FilmCraft project, but no effect route passed. Its one placeholder scene and omitted source audio correctly kept the result partial despite sampled SSIM of 0.9892. This is an unsupported-content control, not a successful exact reconstruction of that clip.

TypeScript typecheck and the complete automated suite passed: **45 tests, 0 failures, 343 assertions**. The five new tests include mock URL acquisition through actual local analysis, mixed-route FilmCraft export and calibration, completed checkpoint reuse and tamper refusal, source-extraction opt-in/graph overlap checks, and failed-export retry with actual native text keyframe readback. Network acquisition was mocked in the new URL regression test; v0.4 already performed the actual authorized downloader smoke test.

## Remaining limitations

- Base routes are exclusive hypotheses per scene; simultaneous complex effects, dynamic/deformable foregrounds, depth, moving cameras and exact original blending are unresolved. Unsupported scenes are explicitly marked placeholders.
- Source audio, music, SFX, arbitrary transitions, precise typography, tracking of occlusion, native vector masks and true emitter/ink simulation are not recovered.
- Glow and matte media are separate editable clips with editable external recipes, not editable native particles or fluid parameters.
- Integer FPS and nominal decoder frame access are approximate for VFR. High-quality mode is bounded per scene and not yet validated on a long video end to end.
- FilmCraft plugin commands were not directly exposed by the connected plugin; the local installed bridge/CLI uses actual MCP commands. No upstream code was modified. Real editor tests require this local bridge and its supported FilmCraft CLI. No live LLM/VLM review was involved in the mixed benchmark.
- The current repository stores source code, tests, and documentation only. Video input/output and local private configuration are ignored. The canonical repository is https://github.com/rhymer3431/oh-my-video.

# Oh My Video

## v0.5 — unified reconstruction workflow

One command from an authorized YouTube URL, local video or existing analysis job to a mixed native-graphics/media FilmCraft project:

```sh
./omv reconstruct --video reference.mp4 --out out/project --quality high --auto-refine
./omv status --job out/project
./omv reconstruct --out out/project --resume
```

Use `--url` instead of `--video` for YouTube, `--job` to reuse existing analysis, `--plan-only` to stop at Effect Graph v2, and `--no-render` to save the project without exporting MP4. Source-derived sprite/plate extraction requires explicit `--extract-assets`. The graph chooses one supported base reconstruction route per shot, adds eligible native text, reuses non-overlapping tracks, and retains editable procedural recipes separately from the alpha media. It is a conservative approximation, not recovery of the original project or a full style-transfer system.

See [unified reconstruction](docs/UNIFIED_RECONSTRUCTION.md) for the graph schema, workflow state, verified mixed-scene benchmark and remaining limitations. See [AGENTS.md](AGENTS.md) for the canonical Git remote and development/publishing rules.

## v0.4 — YouTube URL ingestion

`omv analyze --url YOUTUBE_URL --out DIR` downloads an authorized single YouTube video locally, validates the media, and runs the existing rea-video analysis pipeline. The optional `--effects` flag also runs detailed motion/primitive analysis for the resulting shots. A URL passed to `--video` is accepted as an alias. See [YouTube input](docs/YOUTUBE_INPUT.md) for format limits, failure behavior and verified test results.

```sh
./omv analyze --url "https://www.youtube.com/watch?v=VIDEO_ID" \
  --out out/youtube-example --profile full --effects
```

This is local acquisition and analysis, not automatic remote model review or a complete recreation of the video. Use only videos you are authorized to download and analyze.

## v0.3 — static-plate separation, procedural glow and ink mattes

See [the advanced effects guide](docs/ADVANCED_EFFECTS.md) for verified local results and limitations.

- `omv layers`: isolate independent opaque sprite candidates against an estimated static plate; source-derived asset extraction is opt-in.
- `omv layer-project` / `omv layers-qa`: actual FilmCraft media clips with native Motion keyframes and foreground-aware render verification.
- `omv particles` / `omv particles-render` / `omv particles-qa`: glow-field measurement, editable statistical recipe, deterministic transparent ProRes 4444 output and optional native FilmCraft blend mode.
- `omv matte` / `omv matte-render`: irregular darkening/reveal candidates, coverage curves, procedural multi-scale boundary fields and alpha media tracks.
- OMP `analyze_advanced`: bounded, numeric evidence-only analysis; never extracts source assets on the agent's behalf.

## v0.2 — automated effect analysis, editable primitives and refinement

See [the effect-engine guide](docs/EFFECT_ENGINE.md) for commands, supported scope, benchmark results and limitations. The v0.1 workflow below remains compatible.

- `omv effects`: automatic moving-region proposals, forward/backward checked optical flow, similarity motion groups, flat-background primitive tracks, sparse moving-point statistics.
- `omv draft --effects PATH`: compile measured trajectories to editable FilmCraft shapes and keyframes with a foreground-coverage gate.
- `omv retarget`: transfer a measured motion region/group to an explicitly selected unanimated native layer.
- `omv effects-qa`: foreground IoU and error, in addition to whole-image SSIM.
- `omv refine`: actual native render, bounded size/color calibration, held-out sample comparison, keep best result.

**Video Reverse Engineering Harness** — existing rea-video forensics + actual Oh My Pi Agent Core + a bounded video-specific workflow. This is not a SKILL.md wrapper. The runtime uses OMP's Agent and pre-model-call gate directly; the host owns state, selected tools, evidence validation, scheduling and evaluation. The existing rea-video and Remotion–FilmCraft repositories are not forked or modified.

## Quick start (macOS ARM64)

Prerequisites: Node/npm (to install local Bun), Python with OpenCV/NumPy, FFmpeg/ffprobe, a working rea-video checkout with the edit-style command. The default paths resolve to sibling checkouts.

For YouTube URL inputs, install `yt-dlp[default]` in the Python environment selected by `OMV_PYTHON` (the existing rea-video virtual environment by default). `./omv doctor` checks the installed downloader version. The feature is optional for local video workflows.

```sh
npm exec --yes --package=bun@1.4.5 -- bun install --frozen-lockfile
./omv doctor
./omv help
```

Existing local analysis (no paid API, no repeat decompose):

```sh
./omv import --analysis ../rea-video/out/brain-bulb-20261127 \
  --video ../rea-video/뇌전구.mp4 --out out/brain-bulb
./omv status --job out/brain-bulb
./omv schedule --job out/brain-bulb --max-shots 8
./omv inspect --job out/brain-bulb --level evidence --shot shot_001
./omv measure --job out/brain-bulb --shot shot_001 --frames 5
# Focus on a moving panel instead of fixed text/background:
./omv measure --job out/brain-bulb --shot shot_001 --roi 0,0.388,1,0.362 --frames 5
./omv draft --job out/brain-bulb --out out/brain-bulb-draft
```

New video:

```sh
./omv analyze --video /path/reference.mp4 --out out/reference --profile fast
# For OCR/packaging/audio analysis, use --profile full.
# Upstream local models may download on first full run.
```

The fast profile disables OCR, ASR, stems, packaging and VLM intentionally. The full profile enables the local analysis stages (Korean OCR default) but still disables remote VLM unless both --vlm and --allow-remote are supplied. A new output directory is required. Imported metadata and image assets are snapshotted; the original full video stays in place and is identified by SHA-256. Keep source video available.

## OMP review (optional explicit provider access)

```sh
./omv models --provider openai
# Select a listed model and set OPENAI_API_KEY or OMV_API_KEY.
./omv review --job out/brain-bulb --provider openai --model MODEL_ID \
  --allow-remote --max-shots 4 --workers 1 --calls 5 --frames 5
```

If a remote model is selected, the user must explicitly pass --allow-remote because frames and analysis data may leave the device. This project does not automatically read ChatGPT/Codex subscription tokens, perform OAuth login, or charge an API account. Model calls only occur on explicit review. Use the provider's supported credential method through environment variables; credentials are not written to project files. For a local OpenAI-compatible server:

```sh
./omv review --job out/brain-bulb --provider local --model YOUR_MODEL_ID \
  --base-url http://127.0.0.1:8000/v1 --image \
  --workers 1 --max-shots 4 --frames 4 --calls 5
```

Use --vision-provider, --vision-model, --vision-base-url and --vision-image for a second model; OMP catalog model capability or explicit local --image controls actual tool exposure. High-priority/uncertain/motion-rich shots are routed to vision when available. Use --retry to revisit failures; accepted shots are skipped. Local endpoints must support tool calls and the specified image input if enabled. OAuth/subscription integration is a later task, not implicitly provided by npm SDK installation.

Each review is a separate OMP Agent. It receives just one shot, nearby events and a small global context. Tools: get_shot_context, measure_motion, inspect_frames (image-capable models only), submit_review. Model calls, frames, image bytes, text context and duration are bounded. Motion measurement supports up to three normalized regions per shot and candidate linear/cubic easing fits with uncertainty. The pre-model-call gate stops immediately after a valid structured submission. A model cannot mark a shot accepted unless it cites actually delivered evidence IDs, including numeric motion and, when appropriate, visual evidence. Accepted means evidence-contract-valid, not ground-truth correctness. Model usage and completion status are recorded in reviews.json. Data is not automatically uploaded or used to fine-tune models.

## Editable output and evaluation

```sh
./omv draft --job out/brain-bulb --out out/brain-bulb-draft
# Explicitly render an editable overlay draft using the existing native bridge:
./omv draft --job out/brain-bulb --out out/brain-bulb-editable --render

# Same-content time-aligned comparison:
./omv compare --job out/brain-bulb --candidate /path/candidate.mp4 \
  --out out/qa-01 --mode pixel --threshold .92 --samples 8
# Different footage: event timing only (full profile recommended if reference has captions/SFX)
./omv compare --job out/brain-bulb --candidate /path/new.mp4 \
  --out out/style-qa-01 --mode style --profile full --threshold .85
```

Draft writes a native bridge manifest with editable measured OCR text/position/timing, supported fade animation where measured, and placeholder background rectangles. It omits picture-baked text, source footage, complex effects, audio, particle simulation, exact outline/font reconstruction. The bridge integer frame rate is rounded from source time; report discloses unsupported items. When installed, the existing bridge's real validator is invoked; --render calls its existing Remotion -> OTIO -> FilmCraft MCP pipeline. A rendered draft is **not** an exact remake.

Pixel mode reports shot-level SSIM, normalized MAE, temporal-change error and coverage. The gate requires duration tolerance, complete sampling and every shot's SSIM threshold. Style mode invokes rea-video edit-style timing comparisons, requires coverage for reference event families, and does not claim full perceptual similarity. Exit code 2 = QA did not pass; 1 = execution/config error.

Bounded closed loop:

```sh
./omv iterate --job out/brain-bulb --out out/refine-01 \
  --renderer /absolute/path/to/your-renderer --manifest /path/manifest.json \
  --mode pixel --rounds 3
```

The renderer is an executable explicitly selected by the user. Each round receives --job, --feedback, --output, and optional --manifest; it must create the requested MP4. Feedback is persisted as JSON with failing shots/events and measurements. The harness evaluates, ranks, and stops on gate success or round budget. The renderer—not the harness—must apply actual repair changes. No model-generated shell is executed. See docs/ARCHITECTURE.md.

## Persistent effect memory

```sh
./omv memory-index --job out/brain-bulb --store out/effect-memory.json
./omv memory-search --store out/effect-memory.json --query "zoom pop"
```

Indexed claims are explicitly labeled model hypotheses, not verified reconstructions. No embeddings/API required; lexical retrieval is a v0.1 baseline.

## Output contract

```text
out/JOB/
  job.json              immutable input identity + mutable phase
  input/source.*        downloaded video, for YouTube jobs
  download.json         sanitized source provenance, media probe, SHA-256
  analysis/             snapshot or new rea-video package
  edit-style.json       rea-video edit profile
  ir.json               normalized shot/timeline/effect evidence
  schedule.json         initial ranked shots
  evidence/SHOT/KEY/    cached adaptive images + motion.json
  reviews.json          per-shot structured submissions + usage
  logs/                 external tool logs
  effects/              detailed analysis, when --effects is requested
```

Each draft/QA/iteration directory is separate. Source and snapshot hashes are checked before live review/evaluation. Output paths are not overwritten. Lock directory prevents concurrent job mutation. Interrupted/partial evidence directories are not treated as successful cache hits.

## Tests

```sh
./node_modules/.bin/bun test
```

Synthetic test media, recorded inputs, mock model responses and actual upstream integrations are kept separate. Real model performance/quality vs Codex requires a controlled benchmark; no accuracy/speed improvement is claimed by this prototype.


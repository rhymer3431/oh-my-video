# Architecture and scope

- **Perception**: reuse the locally installed rea-video executable. Existing modified worktree is intentionally not touched. The adapter expects breakdown.json and edit-style command. New analyses and imported snapshot assets are stored under independent job directories.
- **Video IR**: normalized seconds, start-inclusive/end-exclusive shot intervals, original production classification/confidence, motion measurements, overlays, text and SFX. Evidence is distinct from inferred reconstruction. Context views expose global, timeline, shot and evidence levels. Scene-local reviews include only nearby metadata.
- **Measurement**: OpenCV local temporal scan (max 36 samples per measurement), adaptive novelty/coverage frame selection, bounded JPEGs, sparse LK tracking + RANSAC affine estimate. Normalized ROI isolates moving content from fixed overlays. Contiguous reliable pair transforms are composed into a trajectory and compared with candidate easing curves; low-change, poor-fit and ambiguous cases are reported rather than guessed. Global motion may be due to camera, planar layer, or subject; no recovered original project, particle emitter, or exact easing is implied. Decoder time is approximate.
- **Agent core**: OMP 19.2.1, pinned SDK packages; one fresh Agent per shot, registered video tools only, no bash/file-edit tools. Host routes models, validates exact delivered evidence references, caps calls/context/images/deadline, records usage, and stops on verified schema submission. Each tool's scope is fixed to current shot. This is an independent application using OMP core, not a fork of the OMP coding CLI.
- **Scheduler**: confidence, visual-review priority, motion, complexity, transition, duration. Bounded workers, each with separate agent context. Output saved after each shot.
- **Reconstruction**: v0.5 Effect Graph v2 unifies measured native graphics, authorized source-derived static plate/sprites, and generated glow/matte media in one FilmCraft timeline. One conservative base route per shot, track reuse, native graphics/Motion keyframes, separately stored recipes, explicit placeholders. Earlier overlay draft and external renderer APIs remain available. No original hidden layers are recovered.
- **Workflow**: single local-video/YouTube/existing-job command, durable input/effects/per-shot advanced/graph/export/refinement/QA checkpoints; completed artifacts are hashed and failed stages retry into fresh directories. No paid model call is implicit.
- **Evaluation**: pixel and event-timing modes; explicit gates and incomplete coverage. Unified workflow also records route-specific foreground, glow-statistics and matte-coverage measurements. Optional single-round native primitive calibration accepts only measured holdout improvement; other routes are unchanged. External renderer iteration remains available with explicit executable selection.
- **Memory**: opt-in persistent lexical database, provenance-tagged hypotheses. No false promotion to verified implementation.
- **Security**: no remote calls by default, no credential scraping, allowlisted relative analysis asset paths, explicit renderer, no shell concatenation, read-only upstream. Local project JSON is trusted workspace data; do not import untrusted executables or render untrusted HTML reports.

## Renderer adapter protocol

The CLI is invoked with separate arguments:

```
renderer --job <absolute job dir> --feedback <absolute JSON path> --output <absolute new MP4 path> [--manifest <absolute JSON path>]
```

First round feedback has round=0, reference metadata, empty failures. Later feedback has previousCandidate, qa report path, durationOK, score, failures, and style changedShotEvents when applicable. Renderer must produce output at the requested path and exit zero; do not edit source or prior candidates. The next iteration gets the latest feedback. Adapters can use native FilmCraft CLI/MCP or Remotion and apply their own deterministic parameters, or an explicit model-driven plan. This prototype does not automatically convert arbitrary effect hypotheses into a production-quality renderer.

## Follow-up work

1. Dedicated subtitle stroke/animation and transition estimators, individual layer/particle tracking, temporal PTS exactness, quantitative easing fits.
2. Native mapping of supported edit-effect IR into FilmCraft including source asset replacement and separate audio tracks.
3. Implement automatic repair policy for supported parameters and compare with human-labeled edit/animation ground truth.
4. Add cross-job evidence retrieval, renderer verification and benchmark against Codex + identical rea-video with same model, dataset, budgets and output criteria.
5. Optional supported OMP credential integration/extension surface, not a core fork unless measured limitation justifies it.


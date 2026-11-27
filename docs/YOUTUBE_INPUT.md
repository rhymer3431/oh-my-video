# YouTube URL input — v0.4.0

## Quick start

Run from the Oh My Video repository:

```sh
./omv doctor
./omv analyze --url "https://www.youtube.com/watch?v=VIDEO_ID" \
  --out out/reference --profile fast --effects
```

Use a real 11-character video ID in the URL. A normal watch URL, youtu.be link, Shorts, video-specific live link (only completed VODs), or embed link is normalized to a canonical watch URL. A URL in `--video` also works. Query tracking, playlist context and start-time fragments are discarded; the whole single video is acquired. Channel and playlist-only URLs, non-YouTube hosts and ambiguous video IDs are rejected.

Only download and analyze media you have permission to acquire. The harness does not read browser cookies, log into YouTube, bypass access restrictions, or fetch remote yt-dlp JavaScript components. Private, restricted, live, upcoming and inaccessible content is not a supported workflow.

## Options and defaults

| Option | Default | Meaning |
| --- | --- | --- |
| `--profile fast\|full` | fast | Existing rea-video profile; full includes OCR, speech/audio and packaging stages where available |
| `--effects` | off | Run the existing detailed CV effects analyzer for all resulting shots |
| `--max-height` | 1080 | Maximum encoded video height (not short-side resolution; applies to portrait videos too) |
| `--max-duration` | 3600 | Maximum metadata duration, in seconds |
| `--max-size-mb` | 2048 | Media budget in MiB, checked at metadata/transfer/final-file stages where available |
| `--workers` | 2 | Existing rea-video worker count |
| `--vlm --allow-remote` | off | Explicit opt-in for existing remote VLM analysis |

The downloader selects the best available video format under the height limit and audio when available. yt-dlp and FFmpeg merge streams if required. The output can be MP4, MKV or another supported video container; no forced quality-losing transcoding. The actual video stream, duration, size and height are verified with ffprobe, and OpenCV must successfully decode a frame. Media byte limits are best-effort transfer/metadata checks plus a strict final-file check, not an OS disk quota. Temporary audio/video fragments and analysis assets can require additional disk space.

The installed Python environment must include yt-dlp and OpenCV. For example, when using the sibling rea-video venv:

```sh
../rea-video/.venv/bin/python -m pip install "yt-dlp[default]"
```

FFmpeg, ffprobe and an installed supported JavaScript runtime (Node or Deno) may also be needed by yt-dlp. The existing environment used for verification already included yt-dlp and its EJS component. YouTube's format availability and access policies can change; the installed downloader may require maintenance. No dependency installation was necessary for this change.

## Data flow and outputs

```text
URL normalization -> yt-dlp download -> FFmpeg merge if needed
  -> ffprobe / OpenCV validation -> source SHA-256
  -> existing rea-video decompose + edit-style -> IR / schedule
  -> optional effects analysis
```

```text
out/reference/
  input/source.*            verified downloaded media
  download.json             canonical URL, title, channel, codec, dimensions,
                            duration, source SHA-256, limits and downloader version
  logs/download.log         download diagnostics
  logs/decompose.log        rea-video diagnostics
  analysis/breakdown.json   existing detailed report
  analysis/report.html      visual report, when produced
  job.json                  source path, hash and YouTube provenance
  ir.json                   normalized video IR
  edit-style.json           editing-style profile
  schedule.json             ranked shot schedule
  effects/effects.json      optional detailed motion/primitive analysis
```

Only sanitized source metadata is written to the source manifest; raw extractor metadata, cookies and direct signed media URLs are not stored there. Downloader diagnostics may contain server messages. Acquired media stays local by default; remote model use still requires explicit flags. Existing OMP review, effects, draft, compare and advanced effects commands consume the normal job directory without a separate YouTube-specific workflow.

## Errors and reuse

All output directories must be new. The same destination is rejected before downloading, including existing failed runs, and no existing project is overwritten. Separate new destinations can download the same video again; there is no global cross-job download cache.

On download failure, `failure.json` records the failing phase, logs remain available, and rea-video is not invoked. Partial media files are not considered valid analysis input. On a subsequent base-analysis failure after successful acquisition, the downloaded source and its manifest are retained. Reanalyze the verified local file in a **new** output directory instead of downloading again:

```sh
./omv status --job out/reference
./omv analyze --video out/reference/input/source.mp4 \
  --out out/reference-retry --profile fast --effects
```

Replace the extension with the actual filename from download.json. This explicit local retry creates a local-file job; it does not copy YouTube provenance into the new job. If only the optional effects step failed, the completed base job remains usable; rerun `omv effects --job out/reference --out out/reference-effects-retry`. Downloading does not by itself invoke the optional paid/model-based OMP review or generate an exact editable reconstruction.

## Verification

Live test on the existing macOS ARM64 environment, 2026-11-27:

- Input: yt-dlp's own short public test video (ID `el3E4MbxRqQ`), selected from the installed extractor test fixtures.
- yt-dlp 2026.11.23, FFmpeg/ffprobe 8.1.2, OpenCV 4.14.0, Bun 1.4.5.
- Actual download: 1280x720 H.264 MP4, 25 fps, audio present, 94,916 bytes, ffprobe duration 5.06195 seconds.
- Actual rea-video fast analysis: one shot, reported duration 5 seconds. Actual optional CV effect analysis: one shot analyzed, zero failed.
- Saved source and source SHA-256, normalized IR, edit style, analysis HTML and effects JSON. This short simple test checks the transport and analysis integration, not long-video quality or advanced effect recall.
- Output: `out/youtube-live-smoke-v4/`.

Automated tests in `tests/youtube.test.ts` use an isolated mock extractor but actual ffprobe, OpenCV, rea-video and effects analysis. The six tests cover URL forms, rejection cases, full local integration and source metadata/hash, URL alias/status, invalid options, duplicate output protection, and nine simulated download failure modes. This suite is independent of network availability.

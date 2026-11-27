"""Download one public YouTube VOD, using the installed yt-dlp Python API.
No user/browser cookies, config files, playlist ingestion, or remote JS components.
Only sanitized source metadata is persisted; source bytes remain local.
"""
import argparse
import json
import math
import re
import shutil
import subprocess
import sys
from pathlib import Path

MEDIA = {".mp4", ".mkv", ".webm", ".mov", ".m4v", ".avi"}

def finite_number(v):
    return isinstance(v, (float, int)) and not isinstance(v, bool) and math.isfinite(v)

def download(url, video_id, out, max_height, max_duration, max_bytes):
    try:
        from yt_dlp import YoutubeDL
        from yt_dlp.version import __version__
        from yt_dlp.utils import DownloadError
    except ImportError as e:
        raise RuntimeError("yt-dlp not installed in OMV_PYTHON; install yt-dlp[default] in that environment") from e

    if not re.fullmatch(r"[A-Za-z0-9_-]{11}", video_id) or url != "https://www.youtube.com/watch?v=" + video_id:
        raise ValueError("Only canonical single-video YouTube URLs are accepted")
    if not 144 <= max_height <= 2160 or not 1 <= max_duration <= 14400 or not 1 <= max_bytes <= 16 * 1024**3:
        raise ValueError("Invalid download limits")
    out = out.resolve()
    if not out.is_dir() or any(out.iterdir()):
        raise ValueError("Download directory must be new and empty")
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        raise RuntimeError("FFmpeg and ffprobe are required")

    # Duration is checked before media transfer; metadata filesize, transfer
    # progress and final bytes are checked separately. This is a best-effort
    # media size budget, not an operating-system filesystem quota.
    transferred = {}
    def match(info, *, incomplete=False):
        if incomplete:
            return None
        if info.get("id") != video_id:
            raise DownloadError("Unexpected video identity")
        if info.get("is_live") or info.get("live_status") in ("is_live", "is_upcoming", "post_live"):
            raise DownloadError("Live, upcoming or still-processing streams are not supported")
        d = info.get("duration")
        if not finite_number(d) or not 0 < d <= max_duration:
            raise DownloadError(f"Missing or excessive duration (limit {max_duration}s)")
        formats = info.get("requested_formats") or [info]
        known = [f.get("filesize") or f.get("filesize_approx") for f in formats]
        if all(finite_number(v) and v > 0 for v in known) and sum(known) > max_bytes:
            raise DownloadError("Selected formats exceed download size budget")
        return None

    def progress(d):
        if d.get("status") not in ("downloading", "finished"):
            return
        key = d.get("filename") or d.get("tmpfilename")
        if not key:
            return
        n = d.get("downloaded_bytes")
        total = d.get("total_bytes") or d.get("total_bytes_estimate")
        if not finite_number(n):
            n = 0
        if finite_number(total) and total > max_bytes:
            raise DownloadError("Media stream exceeds download size budget")
        transferred[key] = max(transferred.get(key, 0), n)
        if sum(transferred.values()) > max_bytes:
            raise DownloadError("Combined media transfer exceeds download size budget")

    opts = {
        "noplaylist": True,
        "format": f"bv*[height<={max_height}]+ba/b[height<={max_height}]/bv[height<={max_height}]",
        "format_sort": ["res", "fps", "vcodec:h264", "acodec:aac"],
        "merge_output_format": "mp4/mkv",
        "outtmpl": str(out / "source.%(ext)s"),
        "overwrites": False,
        "continuedl": False,
        "quiet": True,
        "noprogress": True,
        "cachedir": False,
        "writeinfojson": False,
        "writethumbnail": False,
        "writesubtitles": False,
        "writeautomaticsub": False,
        "socket_timeout": 15,
        "retries": 2,
        "fragment_retries": 2,
        "extractor_retries": 1,
        "concurrent_fragment_downloads": 1,
        "max_filesize": max_bytes,
        "match_filter": match,
        "progress_hooks": [progress],
        "js_runtimes": {"node": {}, "deno": {}},
        "remote_components": [],
        "ignoreerrors": False,
    }
    # Fixed YouTube extractor, no generic URL fallback. No credentials,
    # session extraction, proxy configuration or login passed by the harness.
    with YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=True, ie_key="Youtube")
        if not info or info.get("_type") in ("playlist", "multi_video") or info.get("id") != video_id:
            raise RuntimeError("No single video was downloaded")
        match(info)

    candidates = [p for p in out.iterdir() if p.is_file() and not p.is_symlink() and p.stem == "source" and p.suffix.lower() in MEDIA]
    if len(candidates) != 1:
        raise RuntimeError("Expected one finalized media file; see download log (partial files are not analyzed)")
    media = candidates[0]
    size = media.stat().st_size
    if not 0 < size <= max_bytes:
        raise RuntimeError("Finalized media violates size budget")
    probe = json.loads(subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name,width,height,avg_frame_rate", "-of", "json", str(media)],
        check=True, capture_output=True, text=True, timeout=30).stdout)
    streams = probe.get("streams", [])
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    if not video or not video.get("width") or not video.get("height"):
        raise RuntimeError("Downloaded media has no valid video stream")
    duration = float(probe["format"]["duration"])
    if not math.isfinite(duration) or duration <= 0 or duration > max_duration + 1 or abs(duration - info["duration"]) > max(2., info["duration"]*.02):
        raise RuntimeError("Final media duration is invalid or differs from the source metadata")
    if video["height"] > max_height:
        raise RuntimeError("Final media exceeds requested height")
    # Check the actual decoder used by downstream CV; no full-file transcoding.
    import cv2
    cap = cv2.VideoCapture(str(media))
    try:
        ok, frame = cap.read()
        if not ok or frame is None or not frame.size:
            raise RuntimeError("OpenCV could not decode the downloaded source")
    finally:
        cap.release()

    return {"schema": "omv.youtube-source.v1", "url": url, "videoId": video_id,
            "title": str(info.get("title") or "")[:512],
            "channel": str(info.get("channel") or info.get("uploader") or "")[:256],
            "duration": duration, "metadataDuration": info["duration"],
            "file": media.name, "bytes": size,
            "width": video["width"], "height": video["height"],
            "videoCodec": video.get("codec_name"), "frameRate": video.get("avg_frame_rate"),
            "hasAudio": any(s.get("codec_type") == "audio" for s in streams),
            "ytDlpVersion": __version__,
            "limits": {"maxHeight": max_height, "maxDuration": max_duration, "maxBytes": max_bytes}}

def main():
    p = argparse.ArgumentParser()
    p.add_argument("url"); p.add_argument("video_id"); p.add_argument("out", type=Path)
    p.add_argument("--max-height", type=int, required=True); p.add_argument("--max-duration", type=int, required=True); p.add_argument("--max-bytes", type=int, required=True)
    a = p.parse_args()
    try:
        result = download(a.url, a.video_id, a.out, a.max_height, a.max_duration, a.max_bytes)
        print(json.dumps(result, ensure_ascii=False))
    except Exception as exc:
        print("YouTube acquisition failed: " + str(exc), file=sys.stderr)
        sys.exit(1)

if __name__ == "__main__":
    main()


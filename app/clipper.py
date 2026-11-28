from __future__ import annotations

import json
import math
import os
import re
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse

from google import genai
from google.genai import errors as genai_errors
from google.genai import types
from pydantic import BaseModel, Field


class Highlight(BaseModel):
    start: float = Field(description="Start time in seconds from the beginning of the video")
    end: float = Field(description="End time in seconds from the beginning of the video")
    score: int = Field(ge=0, le=100)
    hook: str
    reason: str
    title: str
    hashtags: list[str] = Field(default_factory=list)


class HighlightAnalysis(BaseModel):
    highlights: list[Highlight]


def get_analysis_config() -> tuple[str, str]:
    api_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("Set GEMINI_API_KEY before running highlight analysis.")
    model = os.getenv("GEMINI_MODEL", "gemini-3.8-flash").strip()
    if not model:
        raise RuntimeError("Set GEMINI_MODEL to a non-empty model name.")
    return api_key, model


YOUTUBE_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "youtu.be",
}
YTDLP_PAGE_HOSTS = YOUTUBE_HOSTS | {
    "dailymotion.com",
    "www.dailymotion.com",
    "dai.ly",
}


def _run(command: list[str], *, timeout: float | None = None) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            command,
            check=True,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except FileNotFoundError as error:
        raise RuntimeError(f"Required command not found: {command[0]}") from error
    except subprocess.CalledProcessError as error:
        detail = error.stderr.strip() if error.stderr else str(error)
        raise RuntimeError(f"{command[0]} failed: {detail}") from error
    except subprocess.TimeoutExpired as error:
        raise RuntimeError(f"{command[0]} timed out.") from error


def get_video_duration(path: Path) -> float:
    result = _run(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "format=duration:stream=duration",
            "-of",
            "json",
            str(path),
        ]
    )
    metadata = json.loads(result.stdout)
    durations = [
        float(value)
        for value in [
            metadata.get("format", {}).get("duration"),
            *(stream.get("duration") for stream in metadata.get("streams", [])),
        ]
        if value not in (None, "N/A")
    ]
    valid_durations = [value for value in durations if math.isfinite(value) and value > 0]
    if valid_durations:
        return max(valid_durations)

    progress = _run(
        [
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostats",
            "-progress",
            "pipe:1",
            "-i",
            str(path),
            "-map",
            "0:v:0",
            "-f",
            "null",
            "-",
        ]
    )
    timestamps = re.findall(r"^out_time_us=(\d+)$", progress.stdout, re.MULTILINE)
    if timestamps:
        duration = int(timestamps[-1]) / 1_000_000
        if math.isfinite(duration) and duration > 0:
            return duration
    raise ValueError(f"Could not determine a valid duration for {path}")


def select_highlights(
    highlights: list[Highlight],
    *,
    video_duration: float,
    clip_count: int,
    min_clip_duration: float,
    max_clip_duration: float,
) -> list[Highlight]:
    valid: list[Highlight] = []
    for highlight in highlights:
        clip_duration = highlight.end - highlight.start
        if (
            not math.isfinite(highlight.start)
            or not math.isfinite(highlight.end)
            or highlight.start < 0
            or highlight.end > video_duration
            or clip_duration < min_clip_duration
            or clip_duration > max_clip_duration
        ):
            continue
        valid.append(highlight)

    selected: list[Highlight] = []
    for candidate in sorted(valid, key=lambda item: item.score, reverse=True):
        overlaps_existing = any(
            min(candidate.end, existing.end) - max(candidate.start, existing.start)
            >= 0.5 * min(candidate.end - candidate.start, existing.end - existing.start)
            for existing in selected
        )
        if not overlaps_existing:
            selected.append(candidate)
        if len(selected) == clip_count:
            break
    return sorted(selected, key=lambda item: item.start)


def capture_stream(source: str, destination: Path, duration: float) -> None:
    parsed = urlparse(source)
    if parsed.scheme not in {"http", "https", "rtmp", "rtmps", "rtsp"}:
        raise ValueError(
            "A live source must be an HTTP(S), RTMP(S), or RTSP URL."
        )
    if not math.isfinite(duration) or duration <= 0:
        raise ValueError("Stream capture duration must be greater than zero.")

    stream_url = source
    hostname = parsed.hostname.lower() if parsed.hostname else None
    if hostname in YTDLP_PAGE_HOSTS:
        yt_dlp_command = [
            "yt-dlp",
            "--get-url",
            "--no-warnings",
            "--no-playlist",
            "--format",
            "best",
        ]
        if hostname in YOUTUBE_HOSTS:
            cookies_file = os.getenv("YOUTUBE_COOKIES_FILE")
            cookies_from_browser = os.getenv("YOUTUBE_COOKIES_FROM_BROWSER")
            if cookies_file and cookies_from_browser:
                raise RuntimeError(
                    "Set only one of YOUTUBE_COOKIES_FILE or YOUTUBE_COOKIES_FROM_BROWSER."
                )
            if cookies_file:
                cookie_path = Path(cookies_file).expanduser()
                if not cookie_path.is_file():
                    raise RuntimeError(
                        f"YOUTUBE_COOKIES_FILE does not point to a file: {cookie_path}"
                    )
                yt_dlp_command.extend(["--cookies", str(cookie_path)])
            elif cookies_from_browser:
                yt_dlp_command.extend(["--cookies-from-browser", cookies_from_browser])
        yt_dlp_command.append(source)

        result = _run(
            yt_dlp_command,
            timeout=120,
        )
        stream_urls = [line.strip() for line in result.stdout.splitlines() if line.strip()]
        if not stream_urls:
            raise RuntimeError("yt-dlp did not find a playable stream for this page URL.")
        stream_url = stream_urls[0]

    _run(
        [
            "ffmpeg",
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            stream_url,
            "-t",
            str(duration),
            "-map",
            "0:v:0",
            "-map",
            "0:a?",
            "-c",
            "copy",
            str(destination),
        ],
        timeout=duration + 120,
    )


def _analyze_video(
    client: genai.Client,
    path: Path,
    *,
    topic: str,
    model: str,
    min_clip_duration: float,
    max_clip_duration: float,
) -> list[Highlight]:
    uploaded: Any = client.files.upload(file=str(path))
    try:
        deadline = time.monotonic() + 180
        while True:
            state = getattr(getattr(uploaded, "state", None), "name", None)
            if state in (None, "ACTIVE"):
                break
            if state == "FAILED":
                raise RuntimeError(f"Gemini could not process the uploaded video {path.name}.")
            if time.monotonic() >= deadline:
                raise TimeoutError("Timed out waiting for Gemini to process the video.")
            time.sleep(2)
            uploaded = client.files.get(name=uploaded.name)

        prompt = (
            "Find distinct, self-contained, engaging moments suitable for vertical short-form "
            "videos. Use timestamps in seconds from the start of the supplied video. Return "
            "several candidates when available, with each moment between "
            f"{min_clip_duration} and {max_clip_duration} seconds. Do not invent events or extend "
            "timestamps beyond the video. Prioritize a clear beginning and payoff. "
            f"Viewer topic or preference: {topic or 'general highlights'}."
        )
        model_candidates = [model]
        for fallback in os.getenv(
            "GEMINI_FALLBACK_MODELS",
            "gemini-3.8-flash",
        ).split(","):
            fallback = fallback.strip()
            if fallback and fallback not in model_candidates:
                model_candidates.append(fallback)

        last_error: genai_errors.APIError | None = None
        for candidate in model_candidates:
            for attempt in range(3):
                try:
                    response = client.models.generate_content(
                        model=candidate,
                        contents=[uploaded, prompt],
                        config=types.GenerateContentConfig(
                            response_mime_type="application/json",
                            response_schema=HighlightAnalysis,
                            temperature=0.2,
                        ),
                    )
                    break
                except genai_errors.APIError as error:
                    last_error = error
                    detail = str(error).upper()
                    is_retryable = any(
                        marker in detail
                        for marker in (
                            "404",
                            "NOT_FOUND",
                            "503",
                            "UNAVAILABLE",
                            "429",
                            "RESOURCE_EXHAUSTED",
                        )
                    )
                    if not is_retryable:
                        raise
                    if attempt < 2:
                        time.sleep(2 ** (attempt + 1))
            else:
                continue
            break
        else:
            if last_error is not None:
                raise last_error
            raise RuntimeError("Gemini returned no highlight analysis response.")
        parsed = response.parsed
        if isinstance(parsed, HighlightAnalysis):
            return parsed.highlights
        if parsed is not None:
            return HighlightAnalysis.model_validate(parsed).highlights
        if response.text:
            return HighlightAnalysis.model_validate_json(response.text).highlights
        raise RuntimeError("Gemini returned no structured highlight analysis.")
    finally:
        if getattr(uploaded, "name", None):
            client.files.delete(name=uploaded.name)


def _render_clip(source: Path, destination: Path, highlight: Highlight) -> None:
    _run(
        [
            "ffmpeg",
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-ss",
            str(highlight.start),
            "-i",
            str(source),
            "-t",
            str(highlight.end - highlight.start),
            "-map",
            "0:v:0",
            "-map",
            "0:a?",
            "-vf",
            "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "20",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-movflags",
            "+faststart",
            str(destination),
        ]
    )


def make_reels(
    *,
    source: str,
    output_dir: Path,
    clip_count: int = 5,
    topic: str = "",
    capture_duration: float | None = None,
    min_clip_duration: float = 15,
    max_clip_duration: float = 60,
    status_callback: Callable[[str, str], None] | None = None,
) -> list[Path]:
    if clip_count < 1:
        raise ValueError("Clip count must be at least one.")
    if (
        not math.isfinite(min_clip_duration)
        or not math.isfinite(max_clip_duration)
        or min_clip_duration <= 0
        or max_clip_duration < min_clip_duration
    ):
        raise ValueError("Clip duration limits are invalid.")

    api_key, model = get_analysis_config()
    output_dir.mkdir(parents=True, exist_ok=True)

    source_path = Path(source).expanduser()
    with tempfile.TemporaryDirectory(prefix="live-clipper-") as temp_dir:
        if source_path.is_file():
            video_path = source_path.resolve()
            if status_callback:
                status_callback(
                    "analyzing",
                    "Analyzing the supplied video with Gemini.",
                )
        else:
            if capture_duration is None:
                raise ValueError("Pass --duration when capturing a live stream.")
            video_path = Path(temp_dir) / "stream-capture.mkv"
            if status_callback:
                status_callback("capturing", f"Capturing the stream for {capture_duration:g} seconds.")
            capture_stream(source, video_path, capture_duration)
            if status_callback:
                status_callback(
                    "analyzing",
                    "Capture complete. Analyzing highlights with Gemini.",
                )

        video_duration = get_video_duration(video_path)
        candidates = _analyze_video(
            genai.Client(api_key=api_key),
            video_path,
            topic=topic,
            model=model,
            min_clip_duration=min_clip_duration,
            max_clip_duration=max_clip_duration,
        )
        highlights = select_highlights(
            candidates,
            video_duration=video_duration,
            clip_count=clip_count,
            min_clip_duration=min_clip_duration,
            max_clip_duration=max_clip_duration,
        )
        if not highlights:
            raise RuntimeError(
                "Gemini did not return any valid highlights within the requested "
                "duration limits."
            )

        outputs: list[Path] = []
        metadata: list[dict[str, Any]] = []
        for index, highlight in enumerate(highlights, start=1):
            clip_path = output_dir / f"reel-{index:03d}.mp4"
            if status_callback:
                status_callback("rendering", f"Rendering clip {index} of {len(highlights)}.")
            _render_clip(video_path, clip_path, highlight)
            outputs.append(clip_path)
            metadata.append(
                {
                    "file": clip_path.name,
                    "start": highlight.start,
                    "end": highlight.end,
                    "score": highlight.score,
                    "hook": highlight.hook,
                    "reason": highlight.reason,
                    "title": highlight.title,
                    "hashtags": highlight.hashtags,
                }
            )

        metadata_path = output_dir / "clips.json"
        metadata_path.write_text(json.dumps(metadata, indent=2), encoding="utf-8")
        return outputs

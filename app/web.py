from __future__ import annotations

import json
import logging
import re
import shutil
import threading
import uuid
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlparse

from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from google.genai import errors as genai_errors
from pydantic import BaseModel, Field, ValidationError, field_validator

from app.clipper import YOUTUBE_HOSTS, get_analysis_config, make_reels


ROOT_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIR = Path(__file__).resolve().parent / "static"
OUTPUT_DIR = ROOT_DIR / "output"
ACTIVE_STATES = {"queued", "capturing", "analyzing", "rendering"}
CLIP_FILENAME = re.compile(r"reel-\d{3}\.mp4\Z")
MAX_UPLOAD_BYTES = 1024 * 1024 * 1024
MAX_UPLOAD_CHUNK_BYTES = 5 * 1024 * 1024
VIDEO_SUFFIXES = {".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v", ".mpeg", ".mpg"}

load_dotenv(ROOT_DIR / ".env")
logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")
logger = logging.getLogger(__name__)


class JobOptions(BaseModel):
    duration_seconds: int = Field(default=600, ge=30, le=21600)
    clip_count: int = Field(default=5, ge=1, le=10)
    topic: str = Field(default="", max_length=200)
    min_clip_seconds: int = Field(default=15, ge=5, le=120)
    max_clip_seconds: int = Field(default=60, ge=10, le=180)
    confirm_rights: bool
    publish_platforms: list[str] = Field(default_factory=list, max_length=4)

    @field_validator("max_clip_seconds")
    @classmethod
    def validate_clip_duration(cls, value: int, info) -> int:
        minimum = info.data.get("min_clip_seconds", 15)
        if value < minimum:
            raise ValueError("Maximum clip duration must be at least the minimum duration.")
        return value

    @field_validator("confirm_rights")
    @classmethod
    def require_rights_confirmation(cls, value: bool) -> bool:
        if not value:
            raise ValueError("Confirm that you have permission to record and publish this stream.")
        return value

    @field_validator("publish_platforms")
    @classmethod
    def validate_publish_platforms(cls, value: list[str]) -> list[str]:
        allowed = {"YouTube Shorts", "Instagram Reels", "Facebook Reels", "TikTok"}
        invalid = sorted(set(value) - allowed)
        if invalid:
            raise ValueError(f"Unsupported publishing platform: {invalid[0]}.")
        return list(dict.fromkeys(value))


class CreateJobRequest(JobOptions):
    source: str = Field(min_length=8, max_length=2048)

    @field_validator("source")
    @classmethod
    def validate_source(cls, value: str) -> str:
        parsed = urlparse(value.strip())
        if (
            parsed.scheme not in {"http", "https", "rtmp", "rtmps", "rtsp"}
            or not parsed.hostname
            or parsed.username
            or parsed.password
        ):
            raise ValueError("Enter a public stream URL without embedded credentials.")
        return value.strip()


class StartUploadRequest(JobOptions):
    filename: str = Field(min_length=1, max_length=255)
    size: int = Field(gt=0, le=MAX_UPLOAD_BYTES)


@dataclass
class Job:
    job_id: str
    output_dir: Path
    state: str = "queued"
    message: str = "Waiting to start."
    clips: list[dict] = field(default_factory=list)
    error: str | None = None


@dataclass
class UploadSession:
    upload_id: str
    options: JobOptions
    path: Path
    size: int
    received_bytes: int = 0


jobs: dict[str, Job] = {}
jobs_lock = threading.Lock()
uploads: dict[str, UploadSession] = {}
uploads_lock = threading.Lock()
executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="clip-job")
app = FastAPI(title="AI Live Clipper", docs_url=None, redoc_url=None)


def _update_job(job_id: str, *, state: str, message: str) -> None:
    with jobs_lock:
        job = jobs.get(job_id)
        if job is not None:
            job.state = state
            job.message = message


def _run_job(
    job_id: str,
    request: JobOptions,
    source: str,
    capture_duration: float | None,
) -> None:
    job = jobs[job_id]
    try:
        make_reels(
            source=source,
            output_dir=job.output_dir,
            clip_count=request.clip_count,
            topic=request.topic,
            capture_duration=capture_duration,
            min_clip_duration=request.min_clip_seconds,
            max_clip_duration=request.max_clip_seconds,
            status_callback=lambda state, message: _update_job(
                job_id,
                state=state,
                message=message,
            ),
        )
        clips = json.loads((job.output_dir / "clips.json").read_text(encoding="utf-8"))
        if request.publish_platforms:
            queue = {
                "status": "queued_for_manual_review",
                "platforms": request.publish_platforms,
                "clips": clips,
            }
            (job.output_dir / "publishing-queue.json").write_text(
                json.dumps(queue, indent=2),
                encoding="utf-8",
            )
    except (genai_errors.APIError, OSError, RuntimeError, ValueError) as error:
        logger.error("Clip job %s failed: %s", job_id, error)
        with jobs_lock:
            job.state = "failed"
            job.message = "The clip job failed."
            job.error = str(error)
        return
    finally:
        source_path = Path(source)
        if source_path.parent == job.output_dir and source_path.name.startswith("source."):
            source_path.unlink(missing_ok=True)

    with jobs_lock:
        job.state = "completed"
        job.message = f"Created {len(clips)} clips."
        job.clips = clips


def _report_unhandled_job_error(job_id: str, future: Future[None]) -> None:
    error = future.exception()
    if error is None:
        return
    logger.error(
        "Unexpected clip job failure %s: %s",
        job_id,
        error,
        exc_info=(type(error), error, error.__traceback__),
    )
    with jobs_lock:
        job = jobs.get(job_id)
        if job is not None:
            job.state = "failed"
            job.message = "The clip job failed unexpectedly."
            job.error = str(error)


def _job_response(job: Job) -> dict:
    return {
        "id": job.job_id,
        "state": job.state,
        "message": job.message,
        "error": job.error,
        "clips": [
            {
                **clip,
                "url": f"/api/jobs/{job.job_id}/clips/{clip['file']}",
            }
            for clip in job.clips
        ],
    }


@app.get("/")
def home() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "index.html", media_type="text/html")


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


def _enqueue_job(
    request: JobOptions,
    *,
    source: str,
    capture_duration: float | None,
    staged_upload: Path | None = None,
) -> dict:
    try:
        get_analysis_config()
    except RuntimeError as error:
        raise HTTPException(status_code=503, detail=str(error)) from error

    with jobs_lock:
        if any(job.state in ACTIVE_STATES for job in jobs.values()):
            raise HTTPException(
                status_code=409,
                detail="A clip job is already running. Wait for it to finish before starting another.",
            )
        job_id = str(uuid.uuid4())
        job = Job(job_id=job_id, output_dir=OUTPUT_DIR / job_id)
        jobs[job_id] = job

    if staged_upload is not None:
        job.output_dir.mkdir(parents=True, exist_ok=True)
        source_path = job.output_dir / f"source{staged_upload.suffix}"
        shutil.move(str(staged_upload), source_path)
        source = str(source_path)

    future = executor.submit(_run_job, job_id, request, source, capture_duration)
    future.add_done_callback(lambda completed: _report_unhandled_job_error(job_id, completed))
    return _job_response(job)


@app.post("/api/jobs", status_code=202)
def create_job(request: CreateJobRequest) -> dict:
    if any(character in request.source for character in ("\n", "\r")):
        raise HTTPException(status_code=422, detail="The stream URL is invalid.")
    hostname = urlparse(request.source).hostname
    if hostname and hostname.lower() in YOUTUBE_HOSTS:
        raise HTTPException(
            status_code=422,
            detail=(
                "YouTube page links must use browser recording. Refresh the app, open the "
                "stream popup, then select its tab in the browser recording prompt."
            ),
        )
    return _enqueue_job(
        request,
        source=request.source,
        capture_duration=request.duration_seconds,
    )


@app.post("/api/jobs/upload", status_code=202)
async def create_upload_job(
    file: UploadFile = File(...),
    clip_count: int = Form(default=5, ge=1, le=10),
    topic: str = Form(default="", max_length=200),
    min_clip_seconds: int = Form(default=15, ge=5, le=120),
    max_clip_seconds: int = Form(default=60, ge=10, le=180),
    confirm_rights: bool = Form(...),
    publish_platforms: list[str] = Form(default_factory=list),
) -> dict:
    suffix = Path(file.filename or "").suffix.lower()
    if suffix not in VIDEO_SUFFIXES:
        raise HTTPException(
            status_code=415,
            detail=f"Unsupported video format. Use one of: {', '.join(sorted(VIDEO_SUFFIXES))}.",
        )

    try:
        options = JobOptions(
            clip_count=clip_count,
            topic=topic,
            min_clip_seconds=min_clip_seconds,
            max_clip_seconds=max_clip_seconds,
            confirm_rights=confirm_rights,
            publish_platforms=publish_platforms,
        )
    except ValidationError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error

    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    staged_upload = OUTPUT_DIR / f".upload-{uuid.uuid4()}{suffix}"
    total_bytes = 0
    try:
        with staged_upload.open("wb") as destination:
            while chunk := await file.read(1024 * 1024):
                total_bytes += len(chunk)
                if total_bytes > MAX_UPLOAD_BYTES:
                    raise HTTPException(
                        status_code=413,
                        detail="Video upload exceeds the 1 GB limit.",
                    )
                destination.write(chunk)
        if total_bytes == 0:
            raise HTTPException(status_code=400, detail="The uploaded video is empty.")
        return _enqueue_job(
            options,
            source=str(staged_upload),
            capture_duration=None,
            staged_upload=staged_upload,
        )
    finally:
        staged_upload.unlink(missing_ok=True)
        await file.close()


@app.post("/api/uploads", status_code=201)
def start_upload(request: StartUploadRequest) -> dict[str, int | str]:
    suffix = Path(request.filename).suffix.lower()
    if suffix not in VIDEO_SUFFIXES:
        raise HTTPException(
            status_code=415,
            detail=f"Unsupported video format. Use one of: {', '.join(sorted(VIDEO_SUFFIXES))}.",
        )
    try:
        get_analysis_config()
    except RuntimeError as error:
        raise HTTPException(status_code=503, detail=str(error)) from error

    with jobs_lock:
        if any(job.state in ACTIVE_STATES for job in jobs.values()):
            raise HTTPException(
                status_code=409,
                detail="A clip job is already running. Wait for it to finish before uploading.",
            )

    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    upload_id = str(uuid.uuid4())
    staged_upload = OUTPUT_DIR / f".upload-{upload_id}{suffix}"
    staged_upload.touch(exist_ok=False)
    session = UploadSession(
        upload_id=upload_id,
        options=request,
        path=staged_upload,
        size=request.size,
    )
    with uploads_lock:
        uploads[upload_id] = session
    return {"upload_id": upload_id, "chunk_size": MAX_UPLOAD_CHUNK_BYTES}


@app.put("/api/uploads/{upload_id}")
async def upload_chunk(upload_id: str, request: Request) -> dict[str, int]:
    with uploads_lock:
        session = uploads.get(upload_id)
    if session is None:
        raise HTTPException(status_code=404, detail="Upload session not found.")

    content_range = re.fullmatch(
        r"bytes (\d+)-(\d+)/(\d+)",
        request.headers.get("content-range", ""),
    )
    if content_range is None:
        raise HTTPException(
            status_code=400,
            detail="Include a valid Content-Range header for this upload chunk.",
        )
    start, end, total = map(int, content_range.groups())
    expected_length = end - start + 1
    if (
        total != session.size
        or start != session.received_bytes
        or expected_length <= 0
        or expected_length > MAX_UPLOAD_CHUNK_BYTES
        or end >= total
    ):
        raise HTTPException(
            status_code=416,
            detail=f"Invalid upload range. The next byte must be {session.received_bytes}.",
        )

    chunk = await request.body()
    if len(chunk) != expected_length:
        raise HTTPException(status_code=400, detail="Upload chunk size did not match its range.")

    with session.path.open("r+b") as destination:
        destination.seek(start)
        destination.write(chunk)
    session.received_bytes += len(chunk)
    return {"received_bytes": session.received_bytes}


@app.post("/api/uploads/{upload_id}/complete", status_code=202)
def complete_upload(upload_id: str) -> dict:
    with uploads_lock:
        session = uploads.get(upload_id)
        if session is None:
            raise HTTPException(status_code=404, detail="Upload session not found.")
        if session.received_bytes != session.size:
            raise HTTPException(
                status_code=409,
                detail=f"Upload is incomplete: received {session.received_bytes} of {session.size} bytes.",
            )
        del uploads[upload_id]

    try:
        return _enqueue_job(
            session.options,
            source=str(session.path),
            capture_duration=None,
            staged_upload=session.path,
        )
    except Exception:
        session.path.unlink(missing_ok=True)
        raise


@app.delete("/api/uploads/{upload_id}", status_code=204)
def cancel_upload(upload_id: str) -> None:
    with uploads_lock:
        session = uploads.pop(upload_id, None)
    if session is not None:
        session.path.unlink(missing_ok=True)


@app.get("/api/jobs/active")
def get_active_job() -> dict[str, dict | None]:
    with jobs_lock:
        job = next((job for job in jobs.values() if job.state in ACTIVE_STATES), None)
        return {"job": _job_response(job) if job is not None else None}


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str) -> dict:
    with jobs_lock:
        job = jobs.get(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="Clip job not found.")
        return _job_response(job)


@app.get("/api/jobs/{job_id}/clips/{filename}")
def get_clip(job_id: str, filename: str) -> FileResponse:
    if not CLIP_FILENAME.fullmatch(filename):
        raise HTTPException(status_code=404, detail="Clip not found.")
    with jobs_lock:
        job = jobs.get(job_id)
        if job is None or filename not in {clip.get("file") for clip in job.clips}:
            raise HTTPException(status_code=404, detail="Clip not found.")
        clip_path = job.output_dir / filename
    if not clip_path.is_file():
        raise HTTPException(status_code=404, detail="Clip not found.")
    return FileResponse(clip_path, media_type="video/mp4")

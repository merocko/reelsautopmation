import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from pydantic import ValidationError
from fastapi.testclient import TestClient

from app.web import CreateJobRequest, Job, app, get_active_job, jobs, uploads


class CreateJobRequestTests(unittest.TestCase):
    def test_accepts_public_live_url_with_rights_confirmation(self) -> None:
        request = CreateJobRequest(
            source="https://www.youtube.com/live/example",
            duration_seconds=600,
            confirm_rights=True,
        )

        self.assertEqual(request.duration_seconds, 600)
        self.assertTrue(request.confirm_rights)

    def test_accepts_supported_publish_platforms(self) -> None:
        request = CreateJobRequest(
            source="https://example.com/live.m3u8",
            confirm_rights=True,
            publish_platforms=["YouTube Shorts", "TikTok", "YouTube Shorts"],
        )
        self.assertEqual(request.publish_platforms, ["YouTube Shorts", "TikTok"])

    def test_rejects_embedded_credentials_and_non_stream_schemes(self) -> None:
        for source in (
            "https://user:password@example.com/live.m3u8",
            "file:///etc/passwd",
        ):
            with self.subTest(source=source):
                with self.assertRaises(ValidationError):
                    CreateJobRequest(source=source, confirm_rights=True)

    def test_web_job_rejects_youtube_page_links_for_browser_capture(self) -> None:
        response = TestClient(app).post(
            "/api/jobs",
            json={
                    "source": "https://www.youtube.com/watch?v=live-stream",
                    "confirm_rights": True,
            },
        )

        self.assertEqual(response.status_code, 422)
        self.assertIn("browser recording", response.json()["detail"])

    def test_requires_rights_confirmation_and_valid_clip_duration_bounds(self) -> None:
        with self.assertRaises(ValidationError):
            CreateJobRequest(source="https://example.com/live.m3u8")
        with self.assertRaises(ValidationError):
            CreateJobRequest(
                source="https://example.com/live.m3u8",
                min_clip_seconds=45,
                max_clip_seconds=30,
                confirm_rights=True,
            )


class ActiveJobTests(unittest.TestCase):
    def test_returns_none_when_no_job_is_active(self) -> None:
        with patch.dict(jobs, {}, clear=True):
            self.assertEqual(get_active_job(), {"job": None})

    def test_returns_active_job_for_status_recovery(self) -> None:
        job = Job(
            job_id="active-job",
            output_dir=Path("output/active-job"),
            state="capturing",
            message="Capturing the stream.",
        )
        with patch.dict(jobs, {job.job_id: job}, clear=True):
            self.assertEqual(
            get_active_job(),
            {
                "job": {
                    "id": "active-job",
                    "state": "capturing",
                    "message": "Capturing the stream.",
                    "error": None,
                    "clips": [],
                }
            },
            )


class VideoUploadTests(unittest.TestCase):
    def test_browser_webm_recording_can_be_uploaded(self) -> None:
        with TemporaryDirectory() as temp_dir:
            output_dir = Path(temp_dir)
            with (
                patch("app.web.OUTPUT_DIR", output_dir),
                patch("app.web.get_analysis_config"),
                patch("app.web.executor.submit") as submit,
                patch.dict(jobs, {}, clear=True),
            ):
                response = TestClient(app).post(
                    "/api/jobs/upload",
                    files={"file": ("browser-capture.webm", b"video-data", "video/webm")},
                    data={"confirm_rights": "true", "clip_count": "3"},
                )

                self.assertEqual(response.status_code, 202, response.text)
                self.assertTrue(submit.call_args.args[3].endswith("source.webm"))

    def test_upload_enqueues_local_video_for_processing(self) -> None:
        with TemporaryDirectory() as temp_dir:
            output_dir = Path(temp_dir)
            with (
                patch("app.web.OUTPUT_DIR", output_dir),
                patch("app.web.get_analysis_config"),
                patch("app.web.executor.submit") as submit,
                patch.dict(jobs, {}, clear=True),
            ):
                response = TestClient(app).post(
                    "/api/jobs/upload",
                    files={"file": ("sample.mp4", b"video-data", "video/mp4")},
                    data={"confirm_rights": "true", "clip_count": "2", "topic": "highlights"},
                )

                self.assertEqual(response.status_code, 202, response.text)
                job_id = response.json()["id"]
                source_path = output_dir / job_id / "source.mp4"
                self.assertEqual(source_path.read_bytes(), b"video-data")
                _, submitted_job_id, options, source, capture_duration = submit.call_args.args
                self.assertEqual(submitted_job_id, job_id)
                self.assertEqual(options.clip_count, 2)
                self.assertEqual(options.topic, "highlights")
                self.assertEqual(source, str(source_path))
                self.assertIsNone(capture_duration)

    def test_upload_rejects_unsupported_file_types(self) -> None:
        response = TestClient(app).post(
            "/api/jobs/upload",
            files={"file": ("notes.txt", b"not a video", "text/plain")},
            data={"confirm_rights": "true"},
        )

        self.assertEqual(response.status_code, 415)


class ChunkedVideoUploadTests(unittest.TestCase):
    def test_chunks_are_assembled_and_enqueued(self) -> None:
        with TemporaryDirectory() as temp_dir:
            output_dir = Path(temp_dir)
            with (
                patch("app.web.OUTPUT_DIR", output_dir),
                patch("app.web.get_analysis_config"),
                patch("app.web.executor.submit") as submit,
                patch.dict(jobs, {}, clear=True),
                patch.dict(uploads, {}, clear=True),
            ):
                client = TestClient(app)
                start = client.post(
                    "/api/uploads",
                    json={
                        "filename": "sample.mp4",
                        "size": 10,
                        "clip_count": 2,
                        "topic": "highlights",
                        "confirm_rights": True,
                    },
                )
                self.assertEqual(start.status_code, 201, start.text)
                upload_id = start.json()["upload_id"]

                first_chunk = client.put(
                    f"/api/uploads/{upload_id}",
                    content=b"video",
                    headers={"Content-Range": "bytes 0-4/10"},
                )
                second_chunk = client.put(
                    f"/api/uploads/{upload_id}",
                    content=b"-data",
                    headers={"Content-Range": "bytes 5-9/10"},
                )
                self.assertEqual(first_chunk.status_code, 200, first_chunk.text)
                self.assertEqual(second_chunk.status_code, 200, second_chunk.text)

                completed = client.post(f"/api/uploads/{upload_id}/complete")
                self.assertEqual(completed.status_code, 202, completed.text)
                job_id = completed.json()["id"]
                source_path = output_dir / job_id / "source.mp4"
                self.assertEqual(source_path.read_bytes(), b"video-data")
                self.assertEqual(submit.call_args.args[1], job_id)

    def test_incomplete_upload_is_rejected_and_can_be_cancelled(self) -> None:
        with TemporaryDirectory() as temp_dir:
            with (
                patch("app.web.OUTPUT_DIR", Path(temp_dir)),
                patch("app.web.get_analysis_config"),
                patch.dict(uploads, {}, clear=True),
            ):
                client = TestClient(app)
                start = client.post(
                    "/api/uploads",
                    json={
                        "filename": "sample.mp4",
                        "size": 10,
                        "confirm_rights": True,
                    },
                )
                upload_id = start.json()["upload_id"]
                session = uploads[upload_id]
                client.put(
                    f"/api/uploads/{upload_id}",
                    content=b"video",
                    headers={"Content-Range": "bytes 0-4/10"},
                )

                completed = client.post(f"/api/uploads/{upload_id}/complete")
                self.assertEqual(completed.status_code, 409)
                cancelled = client.delete(f"/api/uploads/{upload_id}")
                self.assertEqual(cancelled.status_code, 204)
                self.assertFalse(session.path.exists())


if __name__ == "__main__":
    unittest.main()

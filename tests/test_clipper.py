import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from app.clipper import (
    Highlight,
    capture_stream,
    get_analysis_config,
    get_video_duration,
    select_highlights,
)


def highlight(start: float, end: float, score: int) -> Highlight:
    return Highlight(
        start=start,
        end=end,
        score=score,
        hook="Hook",
        reason="Reason",
        title="Title",
    )


class GeminiConfigTests(unittest.TestCase):
    @patch.dict(
        "os.environ",
        {
            "GEMINI_API_KEY": "test-key",
            "GEMINI_MODEL": "gemini-test",
        },
    )
    def test_reads_gemini_settings(self) -> None:
        self.assertEqual(get_analysis_config(), ("test-key", "gemini-test"))

    @patch.dict("os.environ", {"GEMINI_API_KEY": ""})
    def test_requires_gemini_api_key(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "GEMINI_API_KEY"):
            get_analysis_config()


class VideoDurationTests(unittest.TestCase):
    @patch("app.clipper._run")
    def test_reads_duration_from_ffmpeg_when_webm_metadata_has_none(self, run) -> None:
        run.side_effect = [
            subprocess.CompletedProcess(
                args=["ffprobe"],
                returncode=0,
                stdout='{"format": {}, "streams": [{"duration": "N/A"}]}',
                stderr="",
            ),
            subprocess.CompletedProcess(
                args=["ffmpeg"],
                returncode=0,
                stdout="out_time_us=123000000\nprogress=end\n",
                stderr="",
            ),
        ]

        self.assertEqual(get_video_duration(Path("recording.webm")), 123)
        self.assertEqual(run.call_args_list[1].args[0][0], "ffmpeg")


class SelectHighlightsTests(unittest.TestCase):
    def test_discards_out_of_bounds_and_wrong_duration_and_deduplicates(self) -> None:
        candidates = [
            highlight(0, 20, 90),
            highlight(10, 30, 80),
            highlight(40, 55, 70),
            highlight(90, 110, 100),
        ]

        selected = select_highlights(
            candidates,
            video_duration=100,
            clip_count=5,
            min_clip_duration=15,
            max_clip_duration=60,
        )

        self.assertEqual([(item.start, item.end) for item in selected], [(0, 20), (40, 55)])

    def test_chooses_highest_scores_before_sorting_into_timeline_order(self) -> None:
        candidates = [highlight(60, 80, 60), highlight(10, 30, 95), highlight(35, 55, 80)]

        selected = select_highlights(
            candidates,
            video_duration=100,
            clip_count=2,
            min_clip_duration=15,
            max_clip_duration=60,
        )

        self.assertEqual([item.start for item in selected], [10, 35])

    @patch.dict("os.environ", {"YOUTUBE_COOKIES_FILE": "", "YOUTUBE_COOKIES_FROM_BROWSER": ""})
    @patch("app.clipper._run")
    def test_capture_resolves_youtube_live_page_before_ffmpeg(self, run) -> None:
        run.side_effect = [
            subprocess.CompletedProcess(
                args=["yt-dlp"],
                returncode=0,
                stdout="https://video.example/live.m3u8?token=test-signature\n",
                stderr="",
            ),
            subprocess.CompletedProcess(args=["ffmpeg"], returncode=0, stdout="", stderr=""),
        ]

        capture_stream(
            "https://www.youtube.com/live/stream-id",
            Path("capture.mkv"),
            600,
        )

        self.assertEqual(run.call_args_list[0].args[0][0], "yt-dlp")
        ffmpeg_command = run.call_args_list[1].args[0]
        input_index = ffmpeg_command.index("-i") + 1
        self.assertEqual(
            ffmpeg_command[input_index],
            "https://video.example/live.m3u8?token=test-signature",
        )

    @patch.dict("os.environ", {"YOUTUBE_COOKIES_FILE": "", "YOUTUBE_COOKIES_FROM_BROWSER": ""})
    @patch("app.clipper._run")
    def test_capture_resolves_dailymotion_short_link_before_ffmpeg(self, run) -> None:
        run.side_effect = [
            subprocess.CompletedProcess(
                args=["yt-dlp"],
                returncode=0,
                stdout="https://video.example/dailymotion.m3u8\n",
                stderr="",
            ),
            subprocess.CompletedProcess(args=["ffmpeg"], returncode=0, stdout="", stderr=""),
        ]

        capture_stream("https://dai.ly/x9vba4u", Path("capture.mkv"), 600)

        yt_dlp_command = run.call_args_list[0].args[0]
        self.assertEqual(yt_dlp_command[0], "yt-dlp")
        self.assertIn("https://dai.ly/x9vba4u", yt_dlp_command)
        self.assertNotIn("--cookies", yt_dlp_command)
        ffmpeg_command = run.call_args_list[1].args[0]
        self.assertEqual(
            ffmpeg_command[ffmpeg_command.index("-i") + 1],
            "https://video.example/dailymotion.m3u8",
        )

    @patch.dict(
        "os.environ",
        {"YOUTUBE_COOKIES_FILE": "", "YOUTUBE_COOKIES_FROM_BROWSER": "chrome"},
    )
    @patch("app.clipper._run")
    def test_capture_passes_browser_cookies_to_yt_dlp(self, run) -> None:
        run.side_effect = [
            subprocess.CompletedProcess(
                args=["yt-dlp"],
                returncode=0,
                stdout="https://video.example/live.m3u8\n",
                stderr="",
            ),
            subprocess.CompletedProcess(args=["ffmpeg"], returncode=0, stdout="", stderr=""),
        ]

        capture_stream(
            "https://www.youtube.com/live/stream-id",
            Path("capture.mkv"),
            600,
        )

        yt_dlp_command = run.call_args_list[0].args[0]
        self.assertIn("--cookies-from-browser", yt_dlp_command)
        self.assertIn("chrome", yt_dlp_command)

    @patch("app.clipper._run")
    def test_capture_passes_cookie_file_to_yt_dlp(self, run) -> None:
        run.side_effect = [
            subprocess.CompletedProcess(
                args=["yt-dlp"],
                returncode=0,
                stdout="https://video.example/live.m3u8\n",
                stderr="",
            ),
            subprocess.CompletedProcess(args=["ffmpeg"], returncode=0, stdout="", stderr=""),
        ]
        with tempfile.TemporaryDirectory() as temp_dir:
            cookie_file = Path(temp_dir) / "cookies.txt"
            cookie_file.touch()
            with patch.dict(
                "os.environ",
                {
                    "YOUTUBE_COOKIES_FILE": str(cookie_file),
                    "YOUTUBE_COOKIES_FROM_BROWSER": "",
                },
            ):
                capture_stream(
                    "https://www.youtube.com/live/stream-id",
                    Path("capture.mkv"),
                    600,
                )

        yt_dlp_command = run.call_args_list[0].args[0]
        self.assertIn("--cookies", yt_dlp_command)
        self.assertIn(str(cookie_file), yt_dlp_command)

    @patch.dict(
        "os.environ",
        {
            "YOUTUBE_COOKIES_FILE": "cookies.txt",
            "YOUTUBE_COOKIES_FROM_BROWSER": "chrome",
        },
    )
    @patch("app.clipper._run")
    def test_capture_rejects_conflicting_cookie_sources(self, run) -> None:
        with self.assertRaisesRegex(RuntimeError, "Set only one"):
            capture_stream(
                "https://www.youtube.com/live/stream-id",
                Path("capture.mkv"),
                600,
            )

        run.assert_not_called()


if __name__ == "__main__":
    unittest.main()

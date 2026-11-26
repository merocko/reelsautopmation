from __future__ import annotations

import argparse
import logging
from pathlib import Path

from dotenv import load_dotenv
from google.genai import errors as genai_errors

from app.clipper import make_reels


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Create vertical highlight clips from a video or supported live stream."
    )
    parser.add_argument(
        "--source",
        required=True,
        help="Local video path, direct stream URL, or supported YouTube/Dailymotion page URL.",
    )
    parser.add_argument(
        "--duration",
        type=float,
        help="How many seconds to capture from a live stream (required for live sources).",
    )
    parser.add_argument("--clips", type=int, default=5, help="Maximum number of reels to create.")
    parser.add_argument("--topic", default="", help="What kinds of moments to prioritize.")
    parser.add_argument("--output", type=Path, default=Path("output"), help="Output directory.")
    parser.add_argument("--min-clip-seconds", type=float, default=15)
    parser.add_argument("--max-clip-seconds", type=float, default=60)
    return parser


def main() -> int:
    load_dotenv()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")
    args = build_parser().parse_args()
    try:
        outputs = make_reels(
            source=args.source,
            output_dir=args.output,
            clip_count=args.clips,
            topic=args.topic,
            capture_duration=args.duration,
            min_clip_duration=args.min_clip_seconds,
            max_clip_duration=args.max_clip_seconds,
        )
    except (genai_errors.APIError, OSError, RuntimeError, ValueError) as error:
        logging.error("%s", error)
        return 1

    for path in outputs:
        print(path)
    print(args.output / "clips.json")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

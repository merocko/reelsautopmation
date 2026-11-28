import { spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ffmpegStatic from "ffmpeg-static";
import {
  createPartFromUri,
  createUserContent,
  FileState,
  GoogleGenAI,
  ThinkingLevel,
  Type,
} from "@google/genai";
import { z } from "zod";

const isServerless = Boolean(
  process.env.NETLIFY ||
    process.env.AWS_LAMBDA_FUNCTION_NAME ||
    process.env.LAMBDA_TASK_ROOT,
);

const INLINE_VIDEO_MAX_BYTES = 10 * 1024 * 1024;

function getFfmpegPath(): string {
  if (typeof ffmpegStatic === "string" && ffmpegStatic && fsSync.existsSync(ffmpegStatic)) {
    return ffmpegStatic;
  }
  return "ffmpeg";
}

export const HighlightSchema = z.object({
  start: z.number().describe("Start time in seconds from the beginning of the video"),
  end: z.number().describe("End time in seconds from the beginning of the video"),
  score: z.number().int().min(0).max(100),
  hook: z.string(),
  reason: z.string(),
  title: z.string(),
  hashtags: z.array(z.string()).default([]),
});

export type Highlight = z.infer<typeof HighlightSchema>;

export const HighlightAnalysisSchema = z.object({
  highlights: z.array(HighlightSchema),
});

export type HighlightAnalysis = z.infer<typeof HighlightAnalysisSchema>;

export const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "youtu.be",
]);

export const YTDLP_PAGE_HOSTS = new Set([
  ...YOUTUBE_HOSTS,
  "dailymotion.com",
  "www.dailymotion.com",
  "dai.ly",
]);

const VIDEO_MIME_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".avi": "video/x-msvideo",
  ".m4v": "video/x-m4v",
  ".mpeg": "video/mpeg",
  ".mpg": "video/mpeg",
};

const DEFAULT_MODEL = "gemini-4-hydrogen";

export function getAnalysisConfig(): { apiKey: string; model: string } {
  const apiKey = (process.env.GEMINI_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new Error("Set GEMINI_API_KEY before running highlight analysis.");
  }
  const envModel = (process.env.GEMINI_MODEL ?? "").trim();
  const model = envModel || DEFAULT_MODEL;
  return { apiKey, model };
}

function createGeminiClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

function runCommand(
  command: string,
  args: string[],
  timeoutMs?: number,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;

    if (timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);
    }

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (timer) clearTimeout(timer);
      if (err.code === "ENOENT") {
        reject(new Error(`Required command not found: ${command}`));
      } else {
        reject(new Error(`${command} failed to start: ${err.message}`));
      }
    });

    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`${command} timed out.`));
        return;
      }
      if (code !== 0) {
        const detail = stderr.trim() || `exit code ${code}`;
        reject(new Error(`${command} failed: ${detail}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function probeWithFfmpegStderr(ffmpegBin: string, filePath: string): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(ffmpegBin, ["-hide_banner", "-i", filePath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 30_000);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on("close", () => {
      clearTimeout(timer);
      const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
      if (!match) {
        resolve(null);
        return;
      }
      const hours = Number(match[1]);
      const minutes = Number(match[2]);
      const seconds = Number(match[3]);
      const total = hours * 3600 + minutes * 60 + seconds;
      resolve(Number.isFinite(total) && total > 0 ? total : null);
    });
  });
}

export async function getVideoDuration(filePath: string): Promise<number> {
  if (!isServerless) {
    try {
      const result = await runCommand(
        "ffprobe",
        [
          "-v",
          "error",
          "-show_entries",
          "format=duration:stream=duration",
          "-of",
          "json",
          filePath,
        ],
        30_000,
      );

      const metadata = JSON.parse(result.stdout) as {
        format?: { duration?: string | number };
        streams?: Array<{ duration?: string | number }>;
      };

      const rawDurations: Array<string | number | undefined> = [
        metadata.format?.duration,
        ...(metadata.streams?.map((stream) => stream.duration) ?? []),
      ];

      const validDurations = rawDurations
        .filter((value) => value !== undefined && value !== null && value !== "N/A")
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value) && value > 0);

      if (validDurations.length > 0) {
        return Math.max(...validDurations);
      }
    } catch {
      // ffprobe may not be installed in serverless environments; fall back to ffmpeg.
    }
  }

  const ffmpegBin = getFfmpegPath();
  const headerDuration = await probeWithFfmpegStderr(ffmpegBin, filePath);
  if (headerDuration !== null) {
    return headerDuration;
  }

  const progress = await runCommand(
    ffmpegBin,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostats",
      "-progress",
      "pipe:1",
      "-i",
      filePath,
      "-map",
      "0:v:0",
      "-f",
      "null",
      "-",
    ],
    120_000,
  );

  const matches = [...progress.stdout.matchAll(/^out_time_us=(\d+)$/gm)];
  if (matches.length > 0) {
    const duration = Number(matches[matches.length - 1][1]) / 1_000_000;
    if (Number.isFinite(duration) && duration > 0) {
      return duration;
    }
  }

  throw new Error(`Could not determine a valid duration for ${filePath}`);
}

export function selectHighlights(
  highlights: Highlight[],
  options: {
    videoDuration: number;
    clipCount: number;
    minClipDuration: number;
    maxClipDuration: number;
  },
): Highlight[] {
  const { videoDuration, clipCount, minClipDuration, maxClipDuration } = options;

  const valid = highlights
    .map((highlight) =>
      highlight.end > videoDuration && highlight.end <= videoDuration + 1.0
        ? { ...highlight, end: videoDuration }
        : highlight,
    )
    .filter((highlight) => {
      const clipDuration = highlight.end - highlight.start;
      return (
        Number.isFinite(highlight.start) &&
        Number.isFinite(highlight.end) &&
        highlight.start >= 0 &&
        highlight.end <= videoDuration &&
        clipDuration >= minClipDuration &&
        clipDuration <= maxClipDuration
      );
    });

  const selected: Highlight[] = [];
  const sortedByScore = [...valid].sort((a, b) => b.score - a.score);

  for (const candidate of sortedByScore) {
    const overlapsExisting = selected.some((existing) => {
      const overlap =
        Math.min(candidate.end, existing.end) - Math.max(candidate.start, existing.start);
      const shorterDuration = Math.min(
        candidate.end - candidate.start,
        existing.end - existing.start,
      );
      return overlap >= 0.5 * shorterDuration;
    });

    if (!overlapsExisting) {
      selected.push(candidate);
    }
    if (selected.length === clipCount) {
      break;
    }
  }

  return selected.sort((a, b) => a.start - b.start);
}

export async function captureStream(
  source: string,
  destination: string,
  durationSeconds: number,
): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(source);
  } catch {
    throw new Error("A live source must be an HTTP(S), RTMP(S), or RTSP URL.");
  }

  if (!["http:", "https:", "rtmp:", "rtmps:", "rtsp:"].includes(parsed.protocol)) {
    throw new Error("A live source must be an HTTP(S), RTMP(S), or RTSP URL.");
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error("Stream capture duration must be greater than zero.");
  }

  let streamUrl = source;
  const hostname = parsed.hostname.toLowerCase();

  if (YTDLP_PAGE_HOSTS.has(hostname)) {
    const ytDlpArgs = [
      "--get-url",
      "--no-warnings",
      "--no-playlist",
      "--format",
      "best",
    ];

    if (YOUTUBE_HOSTS.has(hostname)) {
      const cookiesFile = process.env.YOUTUBE_COOKIES_FILE;
      const cookiesFromBrowser = process.env.YOUTUBE_COOKIES_FROM_BROWSER;
      if (cookiesFile && cookiesFromBrowser) {
        throw new Error(
          "Set only one of YOUTUBE_COOKIES_FILE or YOUTUBE_COOKIES_FROM_BROWSER.",
        );
      }
      if (cookiesFile) {
        const resolvedCookiePath = cookiesFile.startsWith("~/")
          ? path.join(os.homedir(), cookiesFile.slice(2))
          : path.resolve(cookiesFile);
        try {
          const stat = await fs.stat(resolvedCookiePath);
          if (!stat.isFile()) {
            throw new Error("Not a file");
          }
        } catch {
          throw new Error(
            `YOUTUBE_COOKIES_FILE does not point to a file: ${resolvedCookiePath}`,
          );
        }
        ytDlpArgs.push("--cookies", resolvedCookiePath);
      } else if (cookiesFromBrowser) {
        ytDlpArgs.push("--cookies-from-browser", cookiesFromBrowser);
      }
    }

    ytDlpArgs.push(source);
    const result = await runCommand("yt-dlp", ytDlpArgs, 120_000);
    const streamUrls = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (streamUrls.length === 0) {
      throw new Error("yt-dlp did not find a playable stream for this page URL.");
    }
    streamUrl = streamUrls[0];
  }

  await runCommand(
    getFfmpegPath(),
    [
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      streamUrl,
      "-t",
      String(durationSeconds),
      "-map",
      "0:v:0",
      "-map",
      "0:a?",
      "-c",
      "copy",
      destination,
    ],
    (durationSeconds + 120) * 1000,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableGeminiError(error: unknown): boolean {
  const detail = String(error instanceof Error ? error.message : error).toUpperCase();
  return [
    "404",
    "NOT_FOUND",
    "503",
    "UNAVAILABLE",
    "429",
    "RESOURCE_EXHAUSTED",
  ].some((marker) => detail.includes(marker));
}

async function analyzeVideo(
  ai: GoogleGenAI,
  filePath: string,
  options: {
    topic: string;
    model: string;
    minClipDuration: number;
    maxClipDuration: number;
    statusCallback?: (state: string, message: string) => void;
  },
): Promise<Highlight[]> {
  const ext = path.extname(filePath).toLowerCase();
  const mimeType = VIDEO_MIME_TYPES[ext] ?? "video/mp4";
  const fileStat = await fs.stat(filePath);

  let uploaded: { name?: string; uri?: string; mimeType?: string; state?: FileState } | null = null;
  let videoPart: ReturnType<typeof createPartFromUri> | { inlineData: { mimeType: string; data: string } };

  if (fileStat.size > 0 && fileStat.size <= INLINE_VIDEO_MAX_BYTES) {
    options.statusCallback?.("analyzing", "Identifying highlight moments with Gemini.");
    const videoBuffer = await fs.readFile(filePath);
    videoPart = {
      inlineData: {
        mimeType,
        data: videoBuffer.toString("base64"),
      },
    };
  } else {
    options.statusCallback?.("analyzing", "Uploading video to Gemini for highlight analysis.");
    uploaded = await ai.files.upload({
      file: filePath,
      config: { mimeType },
    });

    const deadline = Date.now() + 180_000;
    let notifiedProcessing = false;
    while (true) {
      const state = uploaded.state;
      if (!state || state === FileState.ACTIVE) {
        break;
      }
      if (state === FileState.FAILED) {
        throw new Error(
          `Gemini could not process the uploaded video ${path.basename(filePath)}.`,
        );
      }
      if (!notifiedProcessing) {
        notifiedProcessing = true;
        options.statusCallback?.("analyzing", "Waiting for Gemini to finish processing the video.");
      }
      if (Date.now() >= deadline) {
        throw new Error("Timed out waiting for Gemini to process the video.");
      }
      await sleep(2000);
      if (!uploaded.name) {
        throw new Error("Uploaded Gemini file is missing its resource name.");
      }
      uploaded = await ai.files.get({ name: uploaded.name });
    }

    if (!uploaded.uri) {
      throw new Error("Uploaded Gemini file is missing a URI.");
    }

    options.statusCallback?.("analyzing", "Identifying highlight moments with Gemini.");
    videoPart = createPartFromUri(uploaded.uri, uploaded.mimeType ?? mimeType);
  }

  try {
    const prompt =
      "Find distinct, self-contained, engaging moments suitable for vertical short-form " +
      "videos. Use timestamps in seconds from the start of the supplied video. Return " +
      "several candidates when available, with each moment between " +
      `${options.minClipDuration} and ${options.maxClipDuration} seconds. Do not invent events or extend ` +
      "timestamps beyond the video. Prioritize a clear beginning and payoff. " +
      `Viewer topic or preference: ${options.topic || "general highlights"}.`;

    const modelCandidates = [options.model];
    const fallbackEnv = process.env.GEMINI_FALLBACK_MODELS ?? DEFAULT_MODEL;
    for (const fallback of fallbackEnv.split(",")) {
      const trimmed = fallback.trim();
      if (trimmed && !modelCandidates.includes(trimmed)) {
        modelCandidates.push(trimmed);
      }
    }

    let responseText: string | undefined;
    let lastError: unknown = null;

    for (const candidate of modelCandidates) {
      let succeeded = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const config: Record<string, unknown> = {
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                highlights: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      start: {
                        type: Type.NUMBER,
                        description:
                          "Start time in seconds from the beginning of the video",
                      },
                      end: {
                        type: Type.NUMBER,
                        description:
                          "End time in seconds from the beginning of the video",
                      },
                      score: { type: Type.INTEGER },
                      hook: { type: Type.STRING },
                      reason: { type: Type.STRING },
                      title: { type: Type.STRING },
                      hashtags: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                      },
                    },
                    required: ["start", "end", "score", "hook", "reason", "title"],
                  },
                },
              },
              required: ["highlights"],
            },
          };
          if (candidate.startsWith("gemini-4-") || candidate.startsWith("gemini-3")) {
            config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
          }
          const response = await ai.models.generateContent({
            model: candidate,
            contents: createUserContent([videoPart, prompt]),
            config,
          });
          responseText = response.text;
          succeeded = true;
          break;
        } catch (error) {
          lastError = error;
          if (!isRetryableGeminiError(error)) {
            throw error;
          }
          if (attempt < 2) {
            await sleep(2 ** (attempt + 1) * 1000);
          }
        }
      }
      if (succeeded) break;
    }

    if (!responseText) {
      if (lastError instanceof Error) throw lastError;
      throw new Error("Gemini returned no structured highlight analysis.");
    }

    const parsed = HighlightAnalysisSchema.parse(JSON.parse(responseText));
    return parsed.highlights;
  } finally {
    if (uploaded?.name) {
      await ai.files.delete({ name: uploaded.name }).catch(() => {});
    }
  }
}

async function renderClip(
  source: string,
  destination: string,
  highlight: Highlight,
): Promise<void> {
  const vf = isServerless
    ? "scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280"
    : "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920";
  const preset = isServerless ? "ultrafast" : "veryfast";
  const crf = isServerless ? "24" : "20";
  const threadArgs = isServerless ? ["-threads", "2"] : [];

  await runCommand(getFfmpegPath(), [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-ss",
    String(highlight.start),
    "-i",
    source,
    "-t",
    String(highlight.end - highlight.start),
    "-map",
    "0:v:0",
    "-map",
    "0:a?",
    "-vf",
    vf,
    ...threadArgs,
    "-c:v",
    "libx264",
    "-preset",
    preset,
    "-crf",
    crf,
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-movflags",
    "+faststart",
    destination,
  ], 300_000);
}

export interface ClipMetadata {
  file: string;
  start: number;
  end: number;
  score: number;
  hook: string;
  reason: string;
  title: string;
  hashtags: string[];
}

export interface MakeReelsOptions {
  source: string;
  outputDir: string;
  clipCount?: number;
  topic?: string;
  captureDuration?: number | null;
  minClipDuration?: number;
  maxClipDuration?: number;
  statusCallback?: (state: string, message: string) => void;
}

export async function makeReels(options: MakeReelsOptions): Promise<ClipMetadata[]> {
  const clipCount = options.clipCount ?? 5;
  const topic = options.topic ?? "";
  const captureDuration = options.captureDuration ?? null;
  const minClipDuration = options.minClipDuration ?? 15;
  const maxClipDuration = options.maxClipDuration ?? 60;
  const statusCallback = options.statusCallback;

  if (clipCount < 1) {
    throw new Error("Clip count must be at least one.");
  }
  if (
    !Number.isFinite(minClipDuration) ||
    !Number.isFinite(maxClipDuration) ||
    minClipDuration <= 0 ||
    maxClipDuration < minClipDuration
  ) {
    throw new Error("Clip duration limits are invalid.");
  }

  const { apiKey, model } = getAnalysisConfig();
  await fs.mkdir(options.outputDir, { recursive: true });

  const expandedSource = options.source.startsWith("~/")
    ? path.join(os.homedir(), options.source.slice(2))
    : options.source;

  let isLocalFile = false;
  try {
    const stat = await fs.stat(expandedSource);
    isLocalFile = stat.isFile();
  } catch {
    isLocalFile = false;
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "live-clipper-"));
  try {
    let videoPath: string;
    if (isLocalFile) {
      videoPath = path.resolve(expandedSource);
      statusCallback?.("analyzing", "Analyzing the supplied video with Gemini.");
    } else {
      if (captureDuration === null) {
        throw new Error("Pass --duration when capturing a live stream.");
      }
      videoPath = path.join(tempDir, "stream-capture.mkv");
      statusCallback?.(
        "capturing",
        `Capturing the stream for ${captureDuration} seconds.`,
      );
      await captureStream(options.source, videoPath, captureDuration);
      statusCallback?.(
        "analyzing",
        "Capture complete. Analyzing highlights with Gemini.",
      );
    }

    const videoDuration = await getVideoDuration(videoPath);
    const effectiveMinClipDuration =
      videoDuration <= 30
        ? Math.min(minClipDuration, Math.max(3, Math.floor(videoDuration * 0.35)))
        : Math.min(minClipDuration, Math.max(3, Math.floor(videoDuration)));
    const effectiveMaxClipDuration = Math.max(
      effectiveMinClipDuration,
      Math.min(maxClipDuration, Math.ceil(videoDuration)),
    );
    const ai = createGeminiClient(apiKey);
    const candidates = await analyzeVideo(ai, videoPath, {
      topic,
      model,
      minClipDuration: effectiveMinClipDuration,
      maxClipDuration: effectiveMaxClipDuration,
      statusCallback,
    });

    const highlights = selectHighlights(candidates, {
      videoDuration,
      clipCount,
      minClipDuration: effectiveMinClipDuration,
      maxClipDuration: effectiveMaxClipDuration,
    });

    if (highlights.length === 0) {
      throw new Error(
        "Gemini did not return any valid highlights within the requested duration limits.",
      );
    }

    const metadata: ClipMetadata[] = [];
    for (let index = 0; index < highlights.length; index++) {
      const highlight = highlights[index];
      const clipNumber = index + 1;
      const filename = `reel-${String(clipNumber).padStart(3, "0")}.mp4`;
      const clipPath = path.join(options.outputDir, filename);
      statusCallback?.(
        "rendering",
        `Rendering clip ${clipNumber} of ${highlights.length}.`,
      );
      await renderClip(videoPath, clipPath, highlight);
      metadata.push({
        file: filename,
        start: highlight.start,
        end: highlight.end,
        score: highlight.score,
        hook: highlight.hook,
        reason: highlight.reason,
        title: highlight.title,
        hashtags: highlight.hashtags,
      });
    }

    const metadataPath = path.join(options.outputDir, "clips.json");
    await fs.writeFile(metadataPath, JSON.stringify(metadata, null, 2), "utf8");
    return metadata;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

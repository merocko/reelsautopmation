import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import express, {
  type NextFunction,
  type Request,
  type Response,
  Router,
} from "express";
import multer from "multer";
import { z } from "zod";
import {
  type ClipMetadata,
  getAnalysisConfig,
  makeReels,
  YOUTUBE_HOSTS,
} from "./clipper.js";

const ROOT_DIR = process.cwd();

dotenv.config({ path: path.join(ROOT_DIR, ".env") });

const isServerless = Boolean(
  process.env.NETLIFY ||
    process.env.AWS_LAMBDA_FUNCTION_NAME ||
    process.env.LAMBDA_TASK_ROOT,
);

const FRONTEND_DIR = fs.existsSync(path.resolve("public"))
  ? path.resolve("public")
  : path.join(ROOT_DIR, "public");
const OUTPUT_DIR = isServerless
  ? path.join(os.tmpdir(), "live-clipper-output")
  : path.join(ROOT_DIR, "output");

const ACTIVE_STATES = new Set(["queued", "capturing", "analyzing", "rendering"]);
const CLIP_FILENAME = /^reel-\d{3}\.mp4$/;
const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024;
const MAX_UPLOAD_CHUNK_BYTES = isServerless
  ? 2 * 1024 * 1024
  : 5 * 1024 * 1024;
const VIDEO_SUFFIXES = new Set([
  ".mp4",
  ".mov",
  ".mkv",
  ".webm",
  ".avi",
  ".m4v",
  ".mpeg",
  ".mpg",
]);
const ALLOWED_PLATFORMS = new Set([
  "YouTube Shorts",
  "Instagram Reels",
  "Facebook Reels",
  "TikTok",
]);

const JobOptionsSchema = z
  .object({
    duration_seconds: z.number().int().min(30).max(21600).default(600),
    clip_count: z.number().int().min(1).max(10).default(5),
    topic: z.string().max(200).default(""),
    min_clip_seconds: z.number().int().min(5).max(120).default(15),
    max_clip_seconds: z.number().int().min(10).max(180).default(60),
    confirm_rights: z.boolean(),
    publish_platforms: z.array(z.string()).max(4).default([]),
  })
  .superRefine((data, ctx) => {
    if (data.max_clip_seconds < data.min_clip_seconds) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Maximum clip duration must be at least the minimum duration.",
        path: ["max_clip_seconds"],
      });
    }
    if (!data.confirm_rights) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Confirm that you have permission to record and publish this stream.",
        path: ["confirm_rights"],
      });
    }
    const invalid = data.publish_platforms
      .filter((platform) => !ALLOWED_PLATFORMS.has(platform))
      .sort();
    if (invalid.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Unsupported publishing platform: ${invalid[0]}.`,
        path: ["publish_platforms"],
      });
    }
  })
  .transform((data) => ({
    ...data,
    publish_platforms: [...new Set(data.publish_platforms)],
  }));

type JobOptions = z.infer<typeof JobOptionsSchema>;

const CreateJobSchema = JobOptionsSchema.and(
  z.object({
    source: z
      .string()
      .min(8)
      .max(2048)
      .transform((value) => value.trim())
      .refine((value) => {
        try {
          const parsed = new URL(value);
          return (
            ["http:", "https:", "rtmp:", "rtmps:", "rtsp:"].includes(parsed.protocol) &&
            Boolean(parsed.hostname) &&
            !parsed.username &&
            !parsed.password
          );
        } catch {
          return false;
        }
      }, "Enter a public stream URL without embedded credentials."),
  }),
);

const StartUploadSchema = JobOptionsSchema.and(
  z.object({
    filename: z.string().min(1).max(255),
    size: z.number().int().gt(0).lte(MAX_UPLOAD_BYTES),
  }),
);

interface Job {
  jobId: string;
  outputDir: string;
  state: string;
  message: string;
  clips: ClipMetadata[];
  clipDataUrls?: Record<string, string>;
  error: string | null;
}

interface UploadSession {
  uploadId: string;
  options: JobOptions;
  filePath: string;
  size: number;
  receivedBytes: number;
}

const jobs = new Map<string, Job>();
const uploads = new Map<string, UploadSession>();

function jobResponse(job: Job) {
  return {
    id: job.jobId,
    state: job.state,
    message: job.message,
    error: job.error,
    clips: job.clips.map((clip) => ({
      ...clip,
      url: `/api/jobs/${job.jobId}/clips/${clip.file}`,
      ...(job.clipDataUrls?.[clip.file] ? { dataUrl: job.clipDataUrls[clip.file] } : {}),
    })),
  };
}

function updateJob(jobId: string, state: string, message: string): void {
  console.log(`[job ${jobId}] ${state}: ${message}`);
  const job = jobs.get(jobId);
  if (job) {
    job.state = state;
    job.message = message;
  }
}

function hasActiveJob(): boolean {
  for (const job of jobs.values()) {
    if (ACTIVE_STATES.has(job.state)) return true;
  }
  return false;
}

async function runJob(
  jobId: string,
  options: JobOptions,
  source: string,
  captureDuration: number | null,
): Promise<void> {
  const job = jobs.get(jobId);
  if (!job) return;

  let clips: ClipMetadata[] = [];
  try {
    clips = await makeReels({
      source,
      outputDir: job.outputDir,
      clipCount: options.clip_count,
      topic: options.topic,
      captureDuration,
      minClipDuration: options.min_clip_seconds,
      maxClipDuration: options.max_clip_seconds,
      statusCallback: (state, message) => updateJob(jobId, state, message),
    });

    if (options.publish_platforms.length > 0) {
      const queue = {
        status: "queued_for_manual_review",
        platforms: options.publish_platforms,
        clips,
      };
      await fsp.writeFile(
        path.join(job.outputDir, "publishing-queue.json"),
        JSON.stringify(queue, null, 2),
        "utf8",
      );
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`Clip job ${jobId} failed:`, detail);
    job.state = "failed";
    job.message = "The clip job failed.";
    job.error = detail;
    return;
  } finally {
    if (
      path.dirname(source) === job.outputDir &&
      path.basename(source).startsWith("source.")
    ) {
      await fsp.unlink(source).catch(() => {});
    }
  }

  if (isServerless && clips.length > 0) {
    try {
      const MAX_INLINE_RESPONSE_BYTES = 2_500_000;
      const buffers: Array<{ file: string; buf: Buffer }> = [];
      let totalBytes = 0;
      for (const clip of clips) {
        const buf = await fsp.readFile(path.join(job.outputDir, clip.file));
        totalBytes += buf.length;
        if (totalBytes > MAX_INLINE_RESPONSE_BYTES) {
          buffers.length = 0;
          break;
        }
        buffers.push({ file: clip.file, buf });
      }
      if (buffers.length > 0) {
        job.clipDataUrls = Object.fromEntries(
          buffers.map(({ file, buf }) => [file, `data:video/mp4;base64,${buf.toString("base64")}`]),
        );
      }
    } catch {
      // Ignore inline encoding failure and fall back to /api/jobs/:id/clips/:file
    }
  }

  job.state = "completed";
  job.message = `Created ${clips.length} clips.`;
  job.clips = clips;
}

async function enqueueJob(
  options: JobOptions,
  params: {
    source: string;
    captureDuration: number | null;
    stagedUpload?: string;
  },
) {
  getAnalysisConfig();

  if (hasActiveJob()) {
    const err = new Error(
      "A clip job is already running. Wait for it to finish before starting another.",
    ) as Error & { statusCode?: number };
    err.statusCode = 409;
    throw err;
  }

  const jobId = crypto.randomUUID();
  const outputDir = path.join(OUTPUT_DIR, jobId);
  const job: Job = {
    jobId,
    outputDir,
    state: "queued",
    message: "Waiting to start.",
    clips: [],
    error: null,
  };
  jobs.set(jobId, job);

  let effectiveSource = params.source;
  if (params.stagedUpload) {
    await fsp.mkdir(outputDir, { recursive: true });
    const suffix = path.extname(params.stagedUpload).toLowerCase();
    const sourcePath = path.join(outputDir, `source${suffix}`);
    await fsp.rename(params.stagedUpload, sourcePath);
    effectiveSource = sourcePath;
  }

  if (isServerless) {
    // Serverless runtimes (e.g. Netlify Functions) freeze background tasks as soon as the HTTP response is sent.
    await runJob(jobId, options, effectiveSource, params.captureDuration);
  } else {
    void runJob(jobId, options, effectiveSource, params.captureDuration).catch((error) => {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`Unexpected clip job failure ${jobId}:`, error);
      job.state = "failed";
      job.message = "The clip job failed unexpectedly.";
      job.error = detail;
    });
  }

  return jobResponse(job);
}

function formatZodError(error: z.ZodError): string {
  return error.issues.map((issue) => issue.message).join("; ") || "Invalid request.";
}

const apiRouter = Router();

apiRouter.get("/health", (_req: Request, res: Response) => {
  res.json({ status: "ok", runtime: isServerless ? "netlify" : "node" });
});

apiRouter.post("/jobs", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = CreateJobSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ detail: formatZodError(parsed.error) });
      return;
    }

    const { source, ...options } = parsed.data;
    if (source.includes("\n") || source.includes("\r")) {
      res.status(422).json({ detail: "The stream URL is invalid." });
      return;
    }

    const hostname = new URL(source).hostname.toLowerCase();
    if (YOUTUBE_HOSTS.has(hostname)) {
      res.status(422).json({
        detail:
          "YouTube page links must use browser recording. Refresh the app, open the stream popup, then select its tab in the browser recording prompt.",
      });
      return;
    }

    if (isServerless) {
      res.status(422).json({
        detail:
          "Server-side livestream capture requires at least 30 seconds and exceeds Netlify's 10–26s function limit. Use Upload a video (short clips) or YouTube browser recording on Netlify, or run the Node.js server directly.",
      });
      return;
    }

    const response = await enqueueJob(options, {
      source,
      captureDuration: options.duration_seconds,
    });
    res.status(202).json(response);
  } catch (error) {
    next(error);
  }
});

const uploadMiddleware = multer({
  storage: multer.diskStorage({
    destination: async (_req, _file, cb) => {
      try {
        await fsp.mkdir(OUTPUT_DIR, { recursive: true });
        cb(null, OUTPUT_DIR);
      } catch (err) {
        cb(err as Error, OUTPUT_DIR);
      }
    },
    filename: (_req, file, cb) => {
      const suffix = path.extname(file.originalname || "").toLowerCase();
      cb(null, `.upload-${crypto.randomUUID()}${suffix}`);
    },
  }),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
  },
});

apiRouter.post(
  "/jobs/upload",
  uploadMiddleware.single("file"),
  async (req: Request, res: Response, next: NextFunction) => {
    const uploadedFile = req.file;
    if (!uploadedFile) {
      res.status(400).json({ detail: "The uploaded video is missing." });
      return;
    }

    try {
      const suffix = path.extname(uploadedFile.originalname || "").toLowerCase();
      if (!VIDEO_SUFFIXES.has(suffix)) {
        res.status(415).json({
          detail: `Unsupported video format. Use one of: ${[...VIDEO_SUFFIXES].sort().join(", ")}.`,
        });
        return;
      }

      if (uploadedFile.size === 0) {
        res.status(400).json({ detail: "The uploaded video is empty." });
        return;
      }

      const body = req.body as Record<string, unknown>;
      const rawPlatforms = body.publish_platforms;
      const publishPlatforms = Array.isArray(rawPlatforms)
        ? rawPlatforms.map(String)
        : typeof rawPlatforms === "string" && rawPlatforms
          ? [rawPlatforms]
          : [];

      const parsed = JobOptionsSchema.safeParse({
        clip_count: body.clip_count !== undefined ? Number(body.clip_count) : 5,
        topic: typeof body.topic === "string" ? body.topic : "",
        min_clip_seconds:
          body.min_clip_seconds !== undefined ? Number(body.min_clip_seconds) : 15,
        max_clip_seconds:
          body.max_clip_seconds !== undefined ? Number(body.max_clip_seconds) : 60,
        confirm_rights:
          body.confirm_rights === true ||
          body.confirm_rights === "true" ||
          body.confirm_rights === "on",
        publish_platforms: publishPlatforms,
      });

      if (!parsed.success) {
        res.status(422).json({ detail: formatZodError(parsed.error) });
        return;
      }

      const response = await enqueueJob(parsed.data, {
        source: uploadedFile.path,
        captureDuration: null,
        stagedUpload: uploadedFile.path,
      });
      res.status(202).json(response);
    } catch (error) {
      next(error);
    } finally {
      await fsp.unlink(uploadedFile.path).catch(() => {});
    }
  },
);

apiRouter.post("/uploads", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = StartUploadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ detail: formatZodError(parsed.error) });
      return;
    }

    const { filename, size, ...options } = parsed.data;
    const suffix = path.extname(filename).toLowerCase();
    if (!VIDEO_SUFFIXES.has(suffix)) {
      res.status(415).json({
        detail: `Unsupported video format. Use one of: ${[...VIDEO_SUFFIXES].sort().join(", ")}.`,
      });
      return;
    }

    getAnalysisConfig();

    if (hasActiveJob()) {
      res.status(409).json({
        detail: "A clip job is already running. Wait for it to finish before uploading.",
      });
      return;
    }

    await fsp.mkdir(OUTPUT_DIR, { recursive: true });
    const uploadId = crypto.randomUUID();
    const stagedUpload = path.join(OUTPUT_DIR, `.upload-${uploadId}${suffix}`);
    await fsp.writeFile(stagedUpload, Buffer.alloc(0));

    uploads.set(uploadId, {
      uploadId,
      options,
      filePath: stagedUpload,
      size,
      receivedBytes: 0,
    });

    res.status(201).json({
      upload_id: uploadId,
      chunk_size: MAX_UPLOAD_CHUNK_BYTES,
    });
  } catch (error) {
    next(error);
  }
});

apiRouter.put(
  "/uploads/:uploadId",
  express.raw({ type: "*/*", limit: "10mb" }),
  async (req: Request<{ uploadId: string }>, res: Response, next: NextFunction) => {
    try {
      const session = uploads.get(req.params.uploadId);
      if (!session) {
        res.status(404).json({ detail: "Upload session not found." });
        return;
      }

      const contentRangeHeader = req.get("content-range") ?? "";
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRangeHeader);
      if (!match) {
        res.status(400).json({
          detail: "Include a valid Content-Range header for this upload chunk.",
        });
        return;
      }

      const start = Number(match[1]);
      const end = Number(match[2]);
      const total = Number(match[3]);
      const expectedLength = end - start + 1;

      if (
        total !== session.size ||
        start !== session.receivedBytes ||
        expectedLength <= 0 ||
        expectedLength > MAX_UPLOAD_CHUNK_BYTES ||
        end >= total
      ) {
        res.status(416).json({
          detail: `Invalid upload range. The next byte must be ${session.receivedBytes}.`,
        });
        return;
      }

      const chunk = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (chunk.length !== expectedLength) {
        res.status(400).json({ detail: "Upload chunk size did not match its range." });
        return;
      }

      const handle = await fsp.open(session.filePath, "r+");
      try {
        await handle.write(chunk, 0, chunk.length, start);
      } finally {
        await handle.close();
      }
      session.receivedBytes += chunk.length;
      res.json({ received_bytes: session.receivedBytes });
    } catch (error) {
      next(error);
    }
  },
);

apiRouter.post(
  "/uploads/:uploadId/complete",
  async (req: Request<{ uploadId: string }>, res: Response, next: NextFunction) => {
    const session = uploads.get(req.params.uploadId);
    if (!session) {
      res.status(404).json({ detail: "Upload session not found." });
      return;
    }
    if (session.receivedBytes !== session.size) {
      res.status(409).json({
        detail: `Upload is incomplete: received ${session.receivedBytes} of ${session.size} bytes.`,
      });
      return;
    }

    uploads.delete(req.params.uploadId);
    try {
      const response = await enqueueJob(session.options, {
        source: session.filePath,
        captureDuration: null,
        stagedUpload: session.filePath,
      });
      res.status(202).json(response);
    } catch (error) {
      await fsp.unlink(session.filePath).catch(() => {});
      next(error);
    }
  },
);

apiRouter.delete("/uploads/:uploadId", async (req: Request<{ uploadId: string }>, res: Response) => {
  const session = uploads.get(req.params.uploadId);
  if (session) {
    uploads.delete(req.params.uploadId);
    await fsp.unlink(session.filePath).catch(() => {});
  }
  res.status(204).end();
});

apiRouter.get("/jobs/active", (_req: Request, res: Response) => {
  let activeJob: Job | null = null;
  for (const job of jobs.values()) {
    if (ACTIVE_STATES.has(job.state)) {
      activeJob = job;
      break;
    }
  }
  res.json({ job: activeJob ? jobResponse(activeJob) : null });
});

apiRouter.get("/jobs/:jobId", (req: Request<{ jobId: string }>, res: Response) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    res.status(404).json({ detail: "Clip job not found." });
    return;
  }
  res.json(jobResponse(job));
});

apiRouter.get(
  "/jobs/:jobId/clips/:filename",
  (req: Request<{ jobId: string; filename: string }>, res: Response) => {
    const { jobId, filename } = req.params;
    if (!CLIP_FILENAME.test(filename)) {
      res.status(404).json({ detail: "Clip not found." });
      return;
    }

    const job = jobs.get(jobId);
    if (!job || !job.clips.some((clip) => clip.file === filename)) {
      res.status(404).json({ detail: "Clip not found." });
      return;
    }

    const clipPath = path.join(job.outputDir, filename);
    if (!fs.existsSync(clipPath)) {
      res.status(404).json({ detail: "Clip not found." });
      return;
    }

    res.type("video/mp4").sendFile(clipPath);
  },
);

export const app = express();

app.use(express.json({ limit: "1mb" }));
app.use("/api", apiRouter);
app.use("/.netlify/functions/api", apiRouter);

if (!isServerless) {
  app.get("/", (_req: Request, res: Response) => {
    res.sendFile(path.join(FRONTEND_DIR, "index.html"));
  });
  app.use(express.static(FRONTEND_DIR));
}

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
    res.status(413).json({ detail: "Video upload exceeds the 1 GB limit." });
    return;
  }
  const errObj = error as Error & { statusCode?: number };
  const message = errObj?.message || "Internal server error.";
  const statusCode =
    errObj?.statusCode ??
    (message.includes("GEMINI_API_KEY") || message.includes("GEMINI_MODEL") ? 503 : 500);
  res.status(statusCode).json({ detail: message });
});

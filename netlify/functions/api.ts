import serverless from "serverless-http";
import { app } from "../../src/app.js";

export const handler = serverless(app, {
  binary: ["video/mp4", "video/webm", "video/*", "application/octet-stream"],
});

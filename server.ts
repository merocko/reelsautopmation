import { app } from "./src/app.js";

const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";

app.listen(PORT, HOST, () => {
  console.log(`AI Live Clipper listening on http://${HOST}:${PORT}`);
});

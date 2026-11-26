const input = document.querySelector("#live-url");
const clipperInput = document.querySelector("#clipper-url");
const button = document.querySelector("#open");
const message = document.querySelector("#message");
const allowedHosts = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "youtu.be",
]);

button.addEventListener("click", () => {
  let liveUrl;
  try {
    liveUrl = new URL(input.value.trim());
  } catch {
    message.textContent = "Enter a valid YouTube Live URL.";
    message.classList.add("error");
    return;
  }

  if (
    liveUrl.protocol !== "https:"
    || !allowedHosts.has(liveUrl.hostname.toLowerCase())
    || liveUrl.username
    || liveUrl.password
  ) {
    message.textContent = "Use an HTTPS YouTube URL without embedded credentials.";
    message.classList.add("error");
    return;
  }

  let clipperUrl;
  try {
    clipperUrl = new URL(clipperInput.value.trim());
  } catch {
    message.textContent = "Enter a valid clipper app URL.";
    message.classList.add("error");
    return;
  }
  if (
    !["http:", "https:"].includes(clipperUrl.protocol)
    || clipperUrl.username
    || clipperUrl.password
  ) {
    message.textContent = "Use an HTTP(S) clipper URL without embedded credentials.";
    message.classList.add("error");
    return;
  }

  clipperUrl.searchParams.set("source", liveUrl.toString());
  chrome.tabs.create({ url: liveUrl.toString() });
  chrome.tabs.create({ url: clipperUrl.toString() });
  message.classList.remove("error");
  message.textContent = "Opened YouTube and prefilled the clipper. Review the URL and submit it there.";
});

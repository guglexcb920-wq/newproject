import { createHmac } from "node:crypto";
import { request } from "undici";
import { getInitialContinuation, pollLiveChat } from "./youtube.js";

const DASHBOARD_URL = required("DASHBOARD_URL").replace(/\/$/, "");
const INGEST_SECRET = required("INGEST_SECRET");
const POLL_MIN = Number(process.env.POLL_INTERVAL_MS ?? 2500);
const CONTROL_POLL = Number(process.env.CONTROL_POLL_MS ?? 10_000);
const SUPABASE_URL = required("SUPABASE_URL").replace(/\/$/, "");
const SUPABASE_ANON_KEY = required("SUPABASE_ANON_KEY");

function required(name) {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing required env var: ${name}`);
    process.exit(1);
  }
  return v;
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

async function ingest(payload) {
  const body = JSON.stringify(payload);
  const sig = createHmac("sha256", INGEST_SECRET).update(body).digest("hex");
  const res = await request(`${DASHBOARD_URL}/api/public/ingest`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-ingest-signature": sig },
    body,
  });
  const text = await res.body.text();
  if (res.statusCode >= 400) {
    throw new Error(`ingest ${res.statusCode}: ${text}`);
  }
  return JSON.parse(text);
}

async function fetchStreams() {
  const res = await request(
    `${SUPABASE_URL}/rest/v1/streams?select=id,video_id,status,last_continuation`,
    {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      },
    },
  );
  if (res.statusCode >= 400) {
    throw new Error(`streams fetch ${res.statusCode}`);
  }
  return res.body.json();
}

/** Per-stream capture loop. Runs until status != 'capturing' or the chat ends. */
function startCapture(videoId, initialContinuation) {
  const state = { stopped: false };
  workers.set(videoId, state);

  (async () => {
    log(`[${videoId}] starting capture`);
    let continuation = initialContinuation;
    let backoff = 1000;

    try {
      if (!continuation) {
        const meta = await getInitialContinuation(videoId);
        continuation = meta.continuation;
        await ingest({
          video_id: videoId,
          title: meta.title,
          channel_name: meta.channelName,
          continuation,
          messages: [],
          status: "capturing",
        });
      }
    } catch (e) {
      log(`[${videoId}] init error:`, e.message);
      await ingest({
        video_id: videoId,
        messages: [],
        status: "error",
        error: String(e.message ?? e),
      }).catch(() => {});
      workers.delete(videoId);
      return;
    }

    while (!state.stopped) {
      try {
        const { messages, continuation: next, ended, timeoutMs } =
          await pollLiveChat(continuation);

        if (messages.length > 0 || next !== continuation) {
          await ingest({
            video_id: videoId,
            messages,
            continuation: next ?? continuation,
            status: ended ? "ended" : "capturing",
          });
          if (messages.length) log(`[${videoId}] +${messages.length} msgs`);
        }
        if (ended) {
          log(`[${videoId}] chat ended`);
          break;
        }
        continuation = next;
        backoff = 1000;
        await sleep(Math.max(POLL_MIN, timeoutMs ?? 0));
      } catch (e) {
        log(`[${videoId}] poll error:`, e.message, `retry in ${backoff}ms`);
        await ingest({
          video_id: videoId,
          messages: [],
          status: "capturing",
          error: String(e.message ?? e),
        }).catch(() => {});
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 60_000);
      }
    }

    workers.delete(videoId);
    log(`[${videoId}] capture stopped`);
  })();
}

const workers = new Map();

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Control loop: ask dashboard what to capture. */
async function controlLoop() {
  for (;;) {
    try {
      const streams = await fetchStreams();
      const desired = new Set(
        streams.filter((s) => s.status === "capturing").map((s) => s.video_id),
      );

      // start missing
      for (const s of streams) {
        if (s.status === "capturing" && !workers.has(s.video_id)) {
          startCapture(s.video_id, s.last_continuation);
        }
      }
      // stop unwanted
      for (const [vid, state] of workers.entries()) {
        if (!desired.has(vid)) state.stopped = true;
      }
    } catch (e) {
      log("control loop error:", e.message);
    }
    await sleep(CONTROL_POLL);
  }
}

process.on("SIGINT", () => {
  log("SIGINT — stopping all workers");
  for (const s of workers.values()) s.stopped = true;
  setTimeout(() => process.exit(0), 1000);
});

log(`Worker online. Dashboard: ${DASHBOARD_URL}`);
controlLoop();
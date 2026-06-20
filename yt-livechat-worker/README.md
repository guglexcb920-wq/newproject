# YT Live Chat Capture Worker

Standalone Node worker that captures YouTube live chat messages and POSTs them to
the Lovable dashboard's `/api/public/ingest` endpoint.

## Why a separate worker?

The dashboard runs on Cloudflare Workers (no long-running processes, no
headless browser). Continuous 24/7 chat capture needs a real always-on
host: a VPS, a Raspberry Pi, Railway, Fly.io, or your laptop.

## How it works

1. Polls the dashboard every 10 s (`/streams` via the public Supabase REST endpoint)
   to learn which `video_id`s are flagged `status='capturing'`.
2. For each one, spawns an async loop that hits YouTube's public
   `youtubei/v1/live_chat/get_live_chat` endpoint with a continuation token.
3. Normalizes messages and POSTs them in batches to `/api/public/ingest`,
   HMAC-signed with `INGEST_SECRET`.
4. Reconnects on errors with exponential backoff (1s → 60s).
5. Resumes from the last continuation token stored in the DB if you restart it.

No API key. No Puppeteer. ~30 MB RAM.

## Quick start (local)

```bash
cd worker
cp .env.example .env
# edit .env — set DASHBOARD_URL, INGEST_SECRET, SUPABASE_URL, SUPABASE_ANON_KEY
npm install
npm start
```

Then in the dashboard, add a stream and click **Start**. Messages appear
live within a few seconds.

## Required env vars

| Variable | Where to get it |
|---|---|
| `DASHBOARD_URL` | Your published Lovable URL, e.g. `https://project--xxxx.lovable.app` |
| `INGEST_SECRET` | The same value you saved in the Lovable dashboard's secrets |
| `SUPABASE_URL` | Backend → API settings → Project URL |
| `SUPABASE_ANON_KEY` | Backend → API settings → anon / publishable key |
| `POLL_INTERVAL_MS` | Optional, default 2500. Lower = faster, more bandwidth. |
| `CONTROL_POLL_MS` | Optional, default 10000. How often to re-sync the stream list. |

## Deploy with Docker

```bash
docker build -t yt-livechat-worker .
docker run -d --restart=always --env-file .env --name yt-worker yt-livechat-worker
```

## Deploy with systemd (Linux VPS)

```bash
sudo mkdir -p /opt/yt-livechat-worker
sudo cp -r src package.json /opt/yt-livechat-worker/
sudo cp .env /opt/yt-livechat-worker/.env
cd /opt/yt-livechat-worker && sudo npm install --omit=dev
sudo cp systemd/yt-livechat-worker.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now yt-livechat-worker
sudo journalctl -u yt-livechat-worker -f
```

## Reliability notes

- The worker is **stateless** — all durable state (continuation tokens,
  message counts, last error) lives in the dashboard's DB. Killing and
  restarting the worker resumes capture seamlessly.
- YouTube occasionally rotates the public innertube key; if you see persistent
  `get_live_chat HTTP 400` errors, update `INNERTUBE_KEY` in
  `src/youtube.js` from a fresh `view-source:youtube.com` (search for `INNERTUBE_API_KEY`).
- Cloudflare/data-center IPs are sometimes throttled. If polling reliably
  fails from one host, move the worker to a residential or VPS provider with
  a different IP range.
- Pause/resume from the dashboard: the worker honors the `status` column
  within one control-loop tick (~10 s).

## Scaling

- One worker process can comfortably capture **~50 concurrent chats**.
- For more, run several worker containers behind the same `DASHBOARD_URL`
  with mutually exclusive `STREAM_FILTER` lists (not implemented in v1 — open
  an issue).

## Security

- Every ingest POST is HMAC-SHA256 signed with `INGEST_SECRET`. The dashboard
  rejects unsigned or mis-signed payloads with 401.
- The worker never receives the service-role key.
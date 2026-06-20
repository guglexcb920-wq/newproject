# Deploy the Capture Worker to Railway

This worker runs 24/7, polling YouTube's public live-chat endpoint and POSTing
messages to your dashboard's `/api/public/ingest` endpoint. Railway is a great
fit: long-running Node process, no HTTP port required, automatic restarts.

## 1. Push this repo to GitHub

Railway deploys from a Git repo. Make sure the `worker/` folder is committed.

## 2. Create a new Railway project

1. Go to https://railway.app/new → **Deploy from GitHub repo**.
2. Pick this repository.
3. After the service is created, open **Settings** for the service.

## 3. Point Railway at the `worker/` folder

In **Settings → Source**:

- **Root Directory**: `worker`

That's the only path tweak you need — `railway.json` and `Dockerfile` in this
folder handle the rest (Dockerfile builder, `node src/index.js` start command,
always-restart policy).

## 4. Add environment variables

In **Variables**, add:

| Name | Value |
|---|---|
| `DASHBOARD_URL` | Your published Lovable app URL, no trailing slash. e.g. `https://project--17ae56d3-2644-45c7-8405-5be05e665379.lovable.app` |
| `INGEST_SECRET` | The exact same hex string you stored as `INGEST_SECRET` in the dashboard secrets |
| `SUPABASE_URL` | `https://wcggmmunqruepagdwsxh.supabase.co` |
| `SUPABASE_ANON_KEY` | The publishable anon key from your dashboard `.env` (`VITE_SUPABASE_PUBLISHABLE_KEY`) |
| `POLL_INTERVAL_MS` | `2500` (optional) |
| `CONTROL_POLL_MS` | `10000` (optional) |

## 5. Deploy

Railway builds the Dockerfile and starts the worker. Watch **Deployments → Logs**
for lines like:

```
[worker] starting, dashboard=https://...
[worker] tracking 1 stream(s)
[stream abc123] +47 messages
```

## 6. Verify

1. In the dashboard, add a YouTube live video ID and click **Start capturing**.
2. Within ~10 seconds the worker picks it up.
3. Messages start streaming into the stream detail view in real time.

## Notes

- No public port is exposed — this is a worker, not a web service. Do **not**
  add a Railway domain to it.
- The worker is stateless; restarts and redeploys resume from the latest
  continuation token stored in the dashboard DB.
- Scale = 1 replica. Running multiple replicas against the same stream will
  duplicate ingest work (messages are deduped by `(stream_id, message_id)`,
  so it's safe but wasteful).
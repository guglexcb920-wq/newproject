// YouTube live chat scraper — uses the public innertube get_live_chat endpoint.
// No API key. The same endpoint the youtube.com web client uses.

import { request } from "undici";

const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const INNERTUBE_KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8"; // public web client key (rotates rarely; embedded in youtube.com)
const CLIENT_VERSION = "2.20240726.00.00";

async function fetchHtml(url) {
  const res = await request(url, {
    headers: {
      "user-agent": UA,
      "accept-language": "en-US,en;q=0.9",
    },
    maxRedirections: 3,
  });
  return await res.body.text();
}

function extractBetween(html, start, end) {
  const i = html.indexOf(start);
  if (i < 0) return null;
  const j = html.indexOf(end, i + start.length);
  if (j < 0) return null;
  return html.slice(i + start.length, j);
}

/** Returns { continuation, title, channelName } for a given videoId, or throws. */
export async function getInitialContinuation(videoId) {
  // Fetch the live_chat page; YouTube embeds the initial continuation as JSON.
  const html = await fetchHtml(
    `https://www.youtube.com/live_chat?v=${encodeURIComponent(videoId)}&is_popout=1`,
  );
  const raw = extractBetween(html, 'window["ytInitialData"] = ', ";</script>")
         ?? extractBetween(html, "var ytInitialData = ", ";</script>");
  if (!raw) throw new Error("ytInitialData not found — stream may be offline or chat disabled");
  const data = JSON.parse(raw);
  const sub = data?.contents?.liveChatRenderer?.continuations?.[0];
  const continuation =
    sub?.invalidationContinuationData?.continuation ??
    sub?.timedContinuationData?.continuation ??
    sub?.reloadContinuationData?.continuation;
  if (!continuation) throw new Error("No continuation token in live_chat page");

  // Fetch video page for title / channel
  let title = null;
  let channelName = null;
  try {
    const vidHtml = await fetchHtml(`https://www.youtube.com/watch?v=${videoId}`);
    const t = vidHtml.match(/<meta name="title" content="([^"]+)"/);
    if (t) title = t[1];
    const c = vidHtml.match(/"author":"([^"]+)"/);
    if (c) channelName = c[1];
  } catch {
    /* ignore */
  }

  return { continuation, title, channelName };
}

/** Poll one batch. Returns { messages, continuation, ended }. */
export async function pollLiveChat(continuation) {
  const body = {
    context: {
      client: {
        clientName: "WEB",
        clientVersion: CLIENT_VERSION,
        hl: "en",
        gl: "US",
      },
    },
    continuation,
  };
  const res = await request(
    `https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?key=${INNERTUBE_KEY}&prettyPrint=false`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": UA,
        "x-youtube-client-name": "1",
        "x-youtube-client-version": CLIENT_VERSION,
      },
      body: JSON.stringify(body),
    },
  );

  if (res.statusCode === 404 || res.statusCode === 410) {
    return { messages: [], continuation: null, ended: true };
  }
  if (res.statusCode >= 400) {
    throw new Error(`get_live_chat HTTP ${res.statusCode}`);
  }
  const json = await res.body.json();

  const cont =
    json?.continuationContents?.liveChatContinuation?.continuations?.[0];
  const nextContinuation =
    cont?.invalidationContinuationData?.continuation ??
    cont?.timedContinuationData?.continuation ??
    cont?.reloadContinuationData?.continuation ??
    null;

  const actions =
    json?.continuationContents?.liveChatContinuation?.actions ?? [];
  const messages = [];

  for (const action of actions) {
    const addAction =
      action?.addChatItemAction ??
      action?.replayChatItemAction?.actions?.[0]?.addChatItemAction;
    if (!addAction) continue;
    const item = addAction.item;

    const text = (rs) =>
      (rs?.runs ?? [])
        .map((r) => r.text ?? r.emoji?.shortcuts?.[0] ?? r.emoji?.emojiId ?? "")
        .join("");

    const parse = (renderer, superchatAmount = null) => {
      const id = renderer.id;
      const author = renderer.authorName?.simpleText ?? "Unknown";
      const channelId = renderer.authorExternalChannelId ?? null;
      const tsUsec = Number(renderer.timestampUsec ?? Date.now() * 1000);
      const badges = (renderer.authorBadges ?? []).map(
        (b) => b?.liveChatAuthorBadgeRenderer?.tooltip ?? "",
      );
      const isMember = badges.some((b) => /member/i.test(b));
      const isMod = badges.some((b) => /moderator/i.test(b));
      const isOwner = badges.some((b) => /owner/i.test(b));
      const isVerified = badges.some((b) => /verified/i.test(b));
      const message = text(renderer.message);
      return {
        message_id: id,
        author_name: author,
        author_channel_id: channelId,
        author_badges: badges,
        is_member: isMember,
        is_moderator: isMod,
        is_owner: isOwner,
        is_verified: isVerified,
        message,
        superchat_amount: superchatAmount,
        message_ts: new Date(tsUsec / 1000).toISOString(),
      };
    };

    if (item.liveChatTextMessageRenderer) {
      messages.push(parse(item.liveChatTextMessageRenderer));
    } else if (item.liveChatPaidMessageRenderer) {
      const r = item.liveChatPaidMessageRenderer;
      const amount = r.purchaseAmountText?.simpleText ?? null;
      messages.push(parse(r, amount));
    } else if (item.liveChatMembershipItemRenderer) {
      const r = item.liveChatMembershipItemRenderer;
      const m = parse(r);
      m.message = m.message || text(r.headerSubtext);
      messages.push(m);
    }
  }

  // YouTube tells us how long to wait
  const timeoutMs =
    cont?.invalidationContinuationData?.timeoutMs ??
    cont?.timedContinuationData?.timeoutMs ??
    null;

  return { messages, continuation: nextContinuation, ended: !nextContinuation, timeoutMs };
}
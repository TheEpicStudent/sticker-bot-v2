import { error } from "@sveltejs/kit";
import { SLACK_BOT_TOKEN } from "$app/env/private";
import { assertUserExists } from "#lib/server/assertion.ts";
import { readSmallJSON } from "#lib/server/request.ts";

import type { RequestHandler } from "./$types";

type EmojiURLs = Map<string, string>;

const CACHE_DURATION = 60_000;
let cachedEmojiURLs: EmojiURLs | undefined;
let cacheExpiresAt = 0;
let pendingEmojiRequest: Promise<EmojiURLs> | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isHTTPSURL(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

async function getEmojiURLs(): Promise<EmojiURLs> {
  if (cachedEmojiURLs && Date.now() < cacheExpiresAt) return cachedEmojiURLs;
  if (!pendingEmojiRequest) {
    pendingEmojiRequest = (async () => {
      const response = await fetch("https://slack.com/api/emoji.list", {
        headers: { Authorization: `Bearer ${SLACK_BOT_TOKEN}` },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`Slack returned HTTP ${response.status}`);

      const data: unknown = await response.json();
      if (!isRecord(data) || data.ok !== true || !isRecord(data.emoji))
        throw new Error("Slack returned an invalid emoji list");

      const emojiURLs: EmojiURLs = new Map();
      for (const [name, value] of Object.entries(data.emoji)) {
        if (typeof value === "string" && isHTTPSURL(value))
          emojiURLs.set(name, value);
      }
      cachedEmojiURLs = emojiURLs;
      cacheExpiresAt = Date.now() + CACHE_DURATION;
      return emojiURLs;
    })();
  }

  const request = pendingEmojiRequest;
  try {
    return await request;
  } finally {
    if (pendingEmojiRequest === request) pendingEmojiRequest = undefined;
  }
}

export const POST: RequestHandler = async ({ locals, request, url }) => {
  assertUserExists(locals.auth);
  if (request.headers.get("origin") !== url.origin)
    error(403, "Invalid origin");

  const body = await readSmallJSON(request);
  const names = isRecord(body) ? body.names : undefined;
  if (
    !Array.isArray(names) ||
    names.length > 100 ||
    !names.every(
      (name): name is string =>
        typeof name === "string" && name.length >= 1 && name.length <= 100,
    )
  )
    error(400, "Invalid emoji names");

  if (names.length === 0) return Response.json({});

  let emojiURLs: EmojiURLs;
  try {
    emojiURLs = await getEmojiURLs();
  } catch (cause) {
    console.error("Failed to load emoji list from Slack", cause);
    error(503, "Emoji images are temporarily unavailable");
  }

  return Response.json(
    Object.fromEntries(
      names.flatMap((name) => {
        const imageURL = emojiURLs.get(name);
        return imageURL ? [[name, imageURL]] : [];
      }),
    ),
  );
};

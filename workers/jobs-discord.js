const ALLOWED_ORIGINS = new Set([
  "https://lakesidelaundromat.com",
  "https://www.lakesidelaundromat.com",
  "https://andrewchwalik.github.io",
  "http://127.0.0.1:5500",
  "http://localhost:5500",
]);
const INSTAGRAM_FEED_URL = "https://rss.app/feeds/v1.1/MgEgN3USbt9ulJBb.json";
const INSTAGRAM_IMAGE_HOST_PATTERN = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/i;
const JOBS_TURNSTILE_ACTION = "jobs-application";

async function verifyJobApplicant(token, request, env) {
  const secret = env.JOBS_TURNSTILE_SECRET?.trim();
  const hosts = new Set((env.JOBS_TURNSTILE_HOSTNAMES ?? "")
    .split(",").map((host) => host.trim().toLowerCase()).filter(Boolean));
  if (!secret || hosts.size === 0) return "unavailable";
  if (typeof token !== "string" || !token.trim() || token.length > 2048) return "invalid";

  const body = new URLSearchParams({ secret, response: token });
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) body.set("remoteip", ip);

  try {
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body,
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return "unavailable";
    const result = await response.json();
    const errors = result?.["error-codes"];
    if (Array.isArray(errors) && errors.some((code) =>
      ["internal-error", "missing-input-secret", "invalid-input-secret"].includes(code)
    )) return "unavailable";
    if (result?.success !== true || result.action !== JOBS_TURNSTILE_ACTION ||
      typeof result.hostname !== "string" || !hosts.has(result.hostname.toLowerCase())) {
      return "invalid";
    }
    return "valid";
  } catch {
    return "unavailable";
  }
}

const BIN_ACTIONS = {
  ready: {
    label: "Dirty laundry is ready for pickup",
    emoji: "🧺",
    color: 0xf59e0b,
  },
  picked_up: {
    label: "Dirty laundry has been picked up",
    emoji: "🚐",
    color: 0x0bb5ef,
  },
  clean_delivered: {
    label: "Clean laundry dropped off",
    emoji: "✨",
    color: 0x22c55e,
  },
};

function buildCorsHeaders(origin) {
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };

  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }

  return headers;
}

function jsonResponse(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...buildCorsHeaders(origin),
    },
  });
}

function isAllowedInstagramImage(url) {
  return INSTAGRAM_IMAGE_HOST_PATTERN.test(url.hostname);
}

async function handleInstagramFeed(request, origin) {
  const feedResponse = await fetch(INSTAGRAM_FEED_URL, {
    headers: {
      Accept: "application/json",
    },
  });

  if (!feedResponse.ok) {
    return jsonResponse({ error: "Unable to load Instagram feed." }, 502, origin);
  }

  const feed = await feedResponse.json();
  const workerUrl = new URL(request.url);
  const items = Array.isArray(feed.items)
    ? feed.items
        .map((item) => {
          const rawImage =
            (typeof item.image === "string" && item.image.trim()) ||
            (typeof item.attachments?.[0]?.url === "string" &&
              item.attachments[0].url.trim()) ||
            "";

          if (!rawImage) {
            return null;
          }

          const proxiedImageUrl = new URL("/api/instagram-image", workerUrl);
          proxiedImageUrl.searchParams.set("src", rawImage);

          return {
            title:
              (typeof item.title === "string" && item.title.trim()) ||
              (typeof item.content_text === "string" && item.content_text.trim()) ||
              "",
            image: proxiedImageUrl.toString(),
            url:
              (typeof item.url === "string" && item.url.trim()) ||
              (typeof item.external_url === "string" && item.external_url.trim()) ||
              "",
          };
        })
        .filter(Boolean)
    : [];

  return jsonResponse({ items }, 200, origin);
}

async function handleInstagramImage(request, origin) {
  const url = new URL(request.url);
  const src = url.searchParams.get("src");

  if (!src) {
    return jsonResponse({ error: "Missing src parameter." }, 400, origin);
  }

  let sourceUrl;
  try {
    sourceUrl = new URL(src);
  } catch {
    return jsonResponse({ error: "Invalid src parameter." }, 400, origin);
  }

  if (!isAllowedInstagramImage(sourceUrl)) {
    return jsonResponse({ error: "Image source not allowed." }, 403, origin);
  }

  const imageResponse = await fetch(sourceUrl.toString(), {
    headers: {
      Referer: "https://www.instagram.com/",
    },
  });

  if (!imageResponse.ok) {
    return jsonResponse({ error: "Unable to load image." }, 502, origin);
  }

  const headers = new Headers(imageResponse.headers);
  headers.set("Cache-Control", "public, max-age=3600");
  headers.set("Cross-Origin-Resource-Policy", "cross-origin");

  const corsHeaders = buildCorsHeaders(origin);
  Object.entries(corsHeaders).forEach(([key, value]) => {
    headers.set(key, value);
  });

  return new Response(imageResponse.body, {
    status: 200,
    headers,
  });
}

function normalizeField(value) {
  return typeof value === "string" ? value.trim() : "";
}

export async function saveJobApplication(env, submissionId, application, action = "save") {
  const endpoint = new URL(env.JOBS_APPS_SCRIPT_URL);
  if (endpoint.protocol !== "https:" || endpoint.hostname !== "script.google.com" ||
      !/^\/macros\/s\/[\w-]+\/exec$/.test(endpoint.pathname)) throw new Error("Invalid storage endpoint");
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret: env.JOBS_WRITER_SECRET, submissionId, application, action }),
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) throw new Error("Storage unavailable");
  const result = await response.json();
  if (!result.ok || typeof result.fileId !== "string" || !/^[\w-]+$/.test(result.fileId)) {
    throw new Error("Storage rejected application");
  }
  return { fileId: result.fileId, notified: result.notified === true,
    url: `https://drive.google.com/file/d/${result.fileId}/view` };
}

function getLocations(env) {
  try {
    const locations = JSON.parse(env.BIN_LOCATIONS_JSON || "[]");
    return Array.isArray(locations) ? locations : [];
  } catch {
    return [];
  }
}

function findLocation(env, id, token) {
  return getLocations(env).find(
    (location) =>
      location.id === id &&
      typeof location.token === "string" &&
      location.token.length >= 16 &&
      location.token === token,
  );
}

function getWeightClients(env) {
  try {
    const clients = JSON.parse(env.WEIGHT_CLIENTS_JSON || "[]");
    return Array.isArray(clients) ? clients : [];
  } catch {
    return [];
  }
}

function findWeightClient(env, id, token) {
  return getWeightClients(env).find(
    (client) =>
      client.id === id &&
      typeof client.token === "string" &&
      client.token.length >= 16 &&
      client.token === token,
  );
}

function publicWeightClient(client) {
  return {
    id: client.id,
    name: client.name,
    usesBins: Boolean(client.usesBins),
    rate: Number(client.rate),
    binWeights: client.usesBins ? { Green: 37, Blue: 66 } : {},
  };
}

async function handleWeightClient(request, env, origin) {
  const url = new URL(request.url);
  const client = findWeightClient(
    env,
    normalizeField(url.searchParams.get("client")),
    normalizeField(url.searchParams.get("token")),
  );

  if (!client) {
    return jsonResponse({ error: "This weight-entry link is not valid." }, 404, origin);
  }

  return jsonResponse(publicWeightClient(client), 200, origin);
}

async function handleWeightEntry(request, env, origin) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid request." }, 400, origin);
  }

  const client = findWeightClient(
    env,
    normalizeField(payload.client),
    normalizeField(payload.token),
  );
  if (!client) {
    return jsonResponse({ error: "This weight-entry link is not valid." }, 404, origin);
  }

  const weight = Number(payload.weight);
  const binColor = normalizeField(payload.binColor);
  if (!Number.isFinite(weight) || weight <= 0 || weight > 2000) {
    return jsonResponse({ error: "Enter a valid weight." }, 400, origin);
  }
  if (client.usesBins && !["Green", "Blue"].includes(binColor)) {
    return jsonResponse({ error: "Choose a valid bin color." }, 400, origin);
  }

  const binWeight = binColor === "Green" ? 37 : binColor === "Blue" ? 66 : 0;
  if (client.usesBins && weight <= binWeight) {
    return jsonResponse(
      { error: "The total weight must be greater than the empty bin weight." },
      400,
      origin,
    );
  }
  if (!env.WEIGHT_APPS_SCRIPT_URL || !env.WEIGHT_WRITER_SECRET) {
    console.error("Weight entry is not configured.");
    return jsonResponse({ error: "Weight entry is not configured yet." }, 503, origin);
  }

  let writerResponse;
  try {
    writerResponse = await fetch(env.WEIGHT_APPS_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        secret: env.WEIGHT_WRITER_SECRET,
        sheetName: client.sheetName,
        usesBins: Boolean(client.usesBins),
        weight,
        binColor,
      }),
    });
  } catch (error) {
    console.error("Weight writer request failed", error);
    return jsonResponse({ error: "The weight could not be saved. Please try again." }, 502, origin);
  }

  if (!writerResponse.ok) {
    console.error("Weight writer HTTP failure", writerResponse.status);
    return jsonResponse({ error: "The weight could not be saved. Please try again." }, 502, origin);
  }

  let writerResult;
  try {
    writerResult = await writerResponse.json();
  } catch {
    writerResult = { ok: false };
  }
  if (!writerResult.ok) {
    console.error("Weight writer rejected entry", writerResult.error);
    return jsonResponse({ error: "The weight could not be saved. Please try again." }, 502, origin);
  }

  return jsonResponse(
    { ok: true, message: `${client.name} weight saved.` },
    200,
    origin,
  );
}

function formatEasternTime(date) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

async function sendBinDiscord(
  env,
  location,
  action,
  binCount,
  submittedBy,
  note,
  occurredAt,
) {
  const webhookUrl =
    location.discordWebhookUrl || env.BIN_DISCORD_WEBHOOK_URL || env.DISCORD_WEBHOOK_URL;
  if (!webhookUrl) return { ok: false, status: 0 };

  const actionDetails = BIN_ACTIONS[action];
  const fields = [
    { name: "Location", value: location.name, inline: true },
    { name: "Bins", value: String(binCount), inline: true },
    { name: "Time", value: formatEasternTime(occurredAt), inline: true },
  ];

  if (submittedBy) fields.push({ name: "Submitted by", value: submittedBy });
  if (note) fields.push({ name: "Note", value: note });

  return fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "Lakeside Bin Updates",
      embeds: [
        {
          title: `${actionDetails.emoji} ${actionDetails.label}`,
          color: actionDetails.color,
          fields,
        },
      ],
    }),
  });
}

async function sendBinEmail(
  env,
  location,
  action,
  binCount,
  submittedBy,
  note,
  occurredAt,
) {
  const recipients = Array.isArray(location.emails)
    ? location.emails.filter((email) => typeof email === "string" && email.includes("@"))
    : [];

  if (!recipients.length) return { ok: true };
  // Discord can go live while a new Resend sender domain is still being verified.
  // As soon as BIN_EMAIL_FROM is configured, owner emails begin automatically.
  if (!env.RESEND_API_KEY || !env.BIN_EMAIL_FROM) {
    console.warn("Bin owner email skipped because email sending is not configured.");
    return { ok: true };
  }

  const actionDetails = BIN_ACTIONS[action];
  const details = [
    `<p><strong>Location:</strong> ${escapeHtml(location.name)}</p>`,
    `<p><strong>Number of bins:</strong> ${binCount}</p>`,
    `<p><strong>Time:</strong> ${escapeHtml(formatEasternTime(occurredAt))}</p>`,
    submittedBy ? `<p><strong>Submitted by:</strong> ${escapeHtml(submittedBy)}</p>` : "",
    note ? `<p><strong>Note:</strong> ${escapeHtml(note)}</p>` : "",
  ].join("");

  return fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: env.BIN_EMAIL_FROM,
      to: recipients,
      subject: `${actionDetails.label} — ${location.name}`,
      html: `<div style="font-family:Arial,sans-serif;max-width:600px"><h2>${actionDetails.emoji} ${escapeHtml(actionDetails.label)}</h2>${details}<p style="color:#64748b">Sent by Lakeside Laundromat Bin Service</p></div>`,
    }),
  });
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

async function handleBinLocation(request, env, origin) {
  const url = new URL(request.url);
  const location = findLocation(
    env,
    normalizeField(url.searchParams.get("location")),
    normalizeField(url.searchParams.get("token")),
  );

  if (!location) {
    return jsonResponse({ error: "This bin-service link is not valid." }, 404, origin);
  }

  return jsonResponse({ id: location.id, name: location.name }, 200, origin);
}

async function handleBinEvent(request, env, origin) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid request." }, 400, origin);
  }

  const location = findLocation(
    env,
    normalizeField(payload.location),
    normalizeField(payload.token),
  );
  const action = normalizeField(payload.action);
  const binCount = Number(payload.binCount);
  const submittedBy = normalizeField(payload.submittedBy).slice(0, 80);
  const note = normalizeField(payload.note).slice(0, 500);

  if (!location) {
    return jsonResponse({ error: "This bin-service link is not valid." }, 404, origin);
  }
  if (!BIN_ACTIONS[action]) {
    return jsonResponse({ error: "Choose a valid bin update." }, 400, origin);
  }
  if (!Number.isInteger(binCount) || binCount < 1 || binCount > 5) {
    return jsonResponse({ error: "Choose a valid number of bins (1–5)." }, 400, origin);
  }

  const occurredAt = new Date();
  let discordResult;
  let emailResult;
  try {
    [discordResult, emailResult] = await Promise.all([
      sendBinDiscord(env, location, action, binCount, submittedBy, note, occurredAt),
      sendBinEmail(env, location, action, binCount, submittedBy, note, occurredAt),
    ]);
  } catch (error) {
    console.error("Bin notification request failed", error);
    return jsonResponse(
      { error: "The update could not be sent. Please try again." },
      502,
      origin,
    );
  }

  if (!discordResult.ok || !emailResult.ok) {
    console.error("Bin notification failure", {
      discordStatus: discordResult.status,
      emailStatus: emailResult.status,
      location: location.id,
      action,
    });
    return jsonResponse(
      { error: "The update could not be sent. Please try again." },
      502,
      origin,
    );
  }

  return jsonResponse(
    {
      ok: true,
      message: `${BIN_ACTIONS[action].label} recorded for ${location.name}.`,
    },
    200,
    origin,
  );
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: buildCorsHeaders(origin),
      });
    }

    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return jsonResponse({ error: "Origin not allowed." }, 403, origin);
    }

    if (request.method === "GET" && url.pathname === "/api/instagram-feed") {
      return handleInstagramFeed(request, origin);
    }

    if (request.method === "GET" && url.pathname === "/api/instagram-image") {
      return handleInstagramImage(request, origin);
    }

    if (request.method === "GET" && url.pathname === "/api/bins/location") {
      return handleBinLocation(request, env, origin);
    }

    if (request.method === "POST" && url.pathname === "/api/bins/events") {
      return handleBinEvent(request, env, origin);
    }

    if (request.method === "GET" && url.pathname === "/api/weights/client") {
      return handleWeightClient(request, env, origin);
    }

    if (request.method === "POST" && url.pathname === "/api/weights/entries") {
      return handleWeightEntry(request, env, origin);
    }

    if (request.method !== "POST" || url.pathname !== "/api/jobs") {
      return jsonResponse({ error: "Not found." }, 404, origin);
    }

    let payload;
    try {
      const reader = request.body?.getReader();
      if (!reader) throw new Error("Missing body");
      const chunks = [];
      let bytes = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 65536) {
          await reader.cancel();
          return jsonResponse({ error: "Application is too large." }, 413, origin);
        }
        chunks.push(value);
      }
      payload = JSON.parse(await new Blob(chunks).text());
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid body");
    } catch {
      return jsonResponse({ error: "Invalid JSON body." }, 400, origin);
    }

    const submission = {
      name: normalizeField(payload.name),
      email: normalizeField(payload.email),
      phone: normalizeField(payload.phone),
      address: normalizeField(payload.address),
      experience: normalizeField(payload.experience),
    };

    const missing = Object.entries(submission)
      .filter(([, value]) => !value)
      .map(([key]) => key);

    if (missing.length > 0) {
      return jsonResponse(
        { error: `Missing required fields: ${missing.join(", ")}.` },
        400,
        origin,
      );
    }

    const limits = { name: 120, email: 254, phone: 80, address: 500, experience: 10000 };
    if (Object.entries(limits).some(([field, limit]) => submission[field].length > limit) ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(submission.email)) {
      return jsonResponse({ error: "Please check the application details and field lengths." }, 400, origin);
    }
    const submissionId = payload.submissionId || crypto.randomUUID();
    if (typeof submissionId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(submissionId)) {
      return jsonResponse({ error: "Invalid application ID." }, 400, origin);
    }
    const verification = await verifyJobApplicant(payload.turnstileToken, request, env);
    if (verification === "unavailable") {
      return jsonResponse({ error: "Verification is temporarily unavailable. Your application has not been sent. Please try again." }, 503, origin);
    }
    if (verification !== "valid") {
      return jsonResponse({ error: "The security check did not pass. Please try again." }, 403, origin);
    }
    if (!env.JOBS_APPS_SCRIPT_URL || !env.JOBS_WRITER_SECRET || !env.DISCORD_WEBHOOK_URL) {
      return jsonResponse({ error: "Applications are temporarily unavailable. Please try again later." }, 503, origin);
    }
    let saved;
    try {
      saved = await saveJobApplication(env, submissionId, submission);
    } catch (_) {
      console.error("Job application Drive save failed.");
      return jsonResponse({ error: "Your application could not be saved. Please try again." }, 502, origin);
    }
    if (saved.notified) return jsonResponse({ ok: true }, 200, origin);

    const discordPayload = {
      username: "Lakeside Jobs Form",
      allowed_mentions: { parse: [] },
      embeds: [
        {
          title: "New Jobs Form Submission",
          color: 0x0bb5ef,
          fields: [
            { name: "Name", value: submission.name },
            { name: "Email", value: submission.email },
            { name: "Phone Number", value: submission.phone },
            { name: "Address", value: submission.address },
            {
              name: "Relevant Experience",
              value: submission.experience.length > 1024 ? submission.experience.slice(0, 970) + "\n\nFull experience is saved in Google Drive." : submission.experience,
            },
            { name: "Saved Application", value: `[Open in Google Drive](${saved.url})` },
          ],
          timestamp: new Date().toISOString(),
        },
      ],
    };

    let discordResponse;
    try {
      discordResponse = await fetch(env.DISCORD_WEBHOOK_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(discordPayload),
        signal: AbortSignal.timeout(10000),
      });
    } catch (_) {
      discordResponse = { ok: false };
    }

    if (!discordResponse.ok) {
      console.error("Job application saved; Discord notification failed.");
      return jsonResponse({ error: "Your application is saved, but our team notification was delayed. Please press Send Application again to finish; this will not create another file." }, 502, origin);
    }

    try {
      await saveJobApplication(env, submissionId, submission, "notified");
    } catch (_) {
      console.error("Job notification sent; receipt update failed.");
    }

    return jsonResponse({ ok: true }, 200, origin);
  },
};


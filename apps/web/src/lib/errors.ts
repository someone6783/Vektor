/**
 * Turns thrown values, API failures and runner output into text a person can act on.
 *
 * `message` is a short plain-language sentence. `detail` keeps the original technical text
 * (status codes, JSON bodies, stack traces, stderr) so it can be revealed on demand instead of
 * being dumped into the interface.
 */
export interface ReadableError {
  message: string;
  detail?: string;
}

const NETWORK_PATTERNS = [
  /^failed to fetch$/i,
  /^fetch failed$/i,
  /^load failed$/i,
  /networkerror when attempting to fetch/i,
  /^network ?error$/i,
  /error sending request/i,
  /connection refused/i,
  /econnrefused/i,
  /tcp connect error/i,
];

const SERVICE_UNREACHABLE =
  "Can't reach the Vektor service. Check that it is running, then try again.";

const STATUS_MESSAGES: Record<number, string> = {
  400: "The request wasn't accepted. Check the values and try again.",
  401: "Your sign-in has expired. Sign in again to continue.",
  403: "You don't have permission to do that.",
  404: "That item couldn't be found. It may have been removed.",
  408: "The request took too long. Try again.",
  409: "That change conflicts with something that changed meanwhile. Refresh and try again.",
  413: "That upload is too large.",
  429: "Too many requests right now. Wait a moment, then try again.",
  500: "The Vektor service hit an unexpected problem. Try again, or check the service logs.",
  502: "The Vektor service couldn't reach an upstream provider. Try again shortly.",
  503: "The Vektor service is temporarily unavailable. Try again shortly.",
  504: "An upstream provider took too long to respond. Try again shortly.",
};

const MAX_MESSAGE_LENGTH = 280;

function rawText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message || error.name;
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    if (typeof record.message === "string") return record.message;
    try {
      return JSON.stringify(error);
    } catch {
      return "";
    }
  }
  return error === undefined || error === null ? "" : String(error);
}

function stripErrorPrefix(text: string): string {
  return text.replace(/^(?:uncaught\s+)?(?:[A-Z][A-Za-z]*)?Error:\s*/, "").trim();
}

/** Finds a human message inside a JSON body such as `{"error":{"message":"…"}}`. */
function messageFromJson(value: unknown, depth = 0): string | undefined {
  if (depth > 4 || !value) return undefined;
  if (typeof value === "string") return value.trim() || undefined;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = messageFromJson(entry, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  if (typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ["message", "error", "detail", "error_description", "reason", "title"]) {
    const found = messageFromJson(record[key], depth + 1);
    if (found) return found;
  }
  return undefined;
}

function extractJson(text: string): { before: string; json: unknown } | null {
  const start = text.search(/[[{]/);
  if (start < 0) return null;
  const candidate = text.slice(start).trim();
  if (!/[\]}]$/.test(candidate)) return null;
  try {
    return { before: text.slice(0, start).trim(), json: JSON.parse(candidate) };
  } catch {
    return null;
  }
}

function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function sentence(text: string): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  if (!trimmed) return trimmed;
  const capitalised = trimmed[0]!.toUpperCase() + trimmed.slice(1);
  return /[.!?…)]$/.test(capitalised) ? capitalised : `${capitalised}.`;
}

function shorten(text: string): string {
  if (text.length <= MAX_MESSAGE_LENGTH) return text;
  const cut = text.slice(0, MAX_MESSAGE_LENGTH);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("; "));
  return end > 80 ? cut.slice(0, end + 1) : `${cut.trimEnd()}…`;
}

function errorStatus(error: unknown): number | undefined {
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status: unknown }).status;
    if (typeof status === "number" && status >= 400) return status;
  }
  return undefined;
}

export function describeError(error: unknown, fallback = "Something went wrong."): ReadableError {
  const status = errorStatus(error);
  const name = error instanceof Error ? error.name : "";
  const text0 = rawText(error).trim();
  // A bare class name such as "Error" or "TypeError" says nothing useful.
  const original = /^(?:[A-Z][A-Za-z]*)?Error:?$/.test(text0) ? "" : text0;

  if (!original) {
    return { message: status ? (STATUS_MESSAGES[status] ?? fallback) : fallback };
  }

  const text = stripErrorPrefix(original);

  if (NETWORK_PATTERNS.some((pattern) => pattern.test(text))) {
    return { message: SERVICE_UNREACHABLE, detail: original };
  }

  // Generic client fallback such as "Request failed (500)." carries no useful words.
  const generic = text.match(/^request failed \((\d{3})\)\.?$/i);
  if (generic) {
    const code = Number(generic[1]);
    return {
      message: STATUS_MESSAGES[code] ?? `The request failed (HTTP ${code}).`,
      detail: original,
    };
  }

  if (name === "ZodError" || /^\[\s*\{\s*"(?:code|expected|path)"/.test(text)) {
    return {
      message:
        "The Vektor service sent a response this app didn't expect. The app and service may be on different versions.",
      detail: original,
    };
  }

  if (name === "AbortError" || /^the (?:operation|user) (?:was )?aborted/i.test(text)) {
    return { message: "The request was cancelled." };
  }

  const embedded = extractJson(text);
  if (embedded) {
    const inner = messageFromJson(embedded.json);
    if (inner) {
      const prefix = embedded.before.replace(/[:\-–—]\s*$/, "").trim();
      const combined = prefix && !/^\d{3}$/.test(prefix) ? `${prefix}: ${inner}` : inner;
      return { message: shorten(sentence(combined)), detail: prettyJson(embedded.json) };
    }
  }

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim());
  const first = lines[0] ?? text;
  const rest = lines.slice(1).join("\n").trim();
  const looksLikeTrace = /^\s*at\s|^\s*File "|^Traceback/m.test(rest);
  const message = shorten(first.length > 0 ? first : text);

  if (rest || message !== first || looksLikeTrace) {
    return { message, detail: original };
  }
  return { message };
}

/** Plain-text message for places that keep errors as strings. */
export function errorMessage(error: unknown, fallback?: string): string {
  return describeError(error, fallback).message;
}

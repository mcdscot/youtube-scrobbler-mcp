/**
 * Parse a timestamp given as Unix epoch seconds, Unix epoch milliseconds,
 * or an ISO-8601 date string into integer Unix epoch seconds.
 */
export function parseFlexibleTimestamp(input: string | number): number {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) {
      throw new Error(`Invalid numeric timestamp: ${input}`);
    }
    // Treat values > 1e11 (~year 5138 in seconds, or 1973 in ms) as milliseconds
    return input > 1e11 ? Math.floor(input / 1000) : Math.floor(input);
  }

  const trimmed = input.trim();
  if (trimmed.length === 0) {
    throw new Error("Timestamp cannot be empty");
  }

  // Numeric string
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return parseFlexibleTimestamp(Number(trimmed));
  }

  const parsedMs = Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) {
    throw new Error(
      `Invalid timestamp "${input}". Provide an ISO-8601 string (e.g. "2026-12-06T07:15:00Z") or Unix epoch seconds.`,
    );
  }

  return Math.floor(parsedMs / 1000);
}

export function formatIsoUtc(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString();
}

/**
 * Format a signed offset in seconds as "+MM:SS", "+H:MM:SS", or "-MM:SS".
 */
export function formatOffset(deltaSeconds: number): string {
  const sign = deltaSeconds < 0 ? "-" : "+";
  const abs = Math.abs(Math.trunc(deltaSeconds));
  const hours = Math.floor(abs / 3600);
  const minutes = Math.floor((abs % 3600) / 60);
  const seconds = abs % 60;

  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");

  return hours > 0 ? `${sign}${hours}:${mm}:${ss}` : `${sign}${mm}:${ss}`;
}

const encoder = new TextEncoder();

/**
 * Constant-time string comparison using SHA-256 digests so length differences
 * never short-circuit or leak timing information.
 */
export async function timingSafeEqualStrings(
  provided: string,
  expected: string,
): Promise<boolean> {
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

/**
 * Extract an Authorization header token matching a specific scheme
 * (e.g. "Token" for ListenBrainz or "Bearer" for MCP).
 */
export function extractAuthToken(
  request: Request,
  scheme: "Token" | "Bearer",
  queryParamFallback?: string,
): string | null {
  const header = request.headers.get("Authorization");
  if (header) {
    const spaceIdx = header.indexOf(" ");
    if (spaceIdx > 0) {
      const providedScheme = header.slice(0, spaceIdx);
      const token = header.slice(spaceIdx + 1).trim();
      if (providedScheme.toLowerCase() === scheme.toLowerCase() && token.length > 0) {
        return token;
      }
    }
  }

  if (queryParamFallback) {
    const url = new URL(request.url);
    const paramToken = url.searchParams.get(queryParamFallback)?.trim();
    if (paramToken && paramToken.length > 0) {
      return paramToken;
    }
  }

  return null;
}

/**
 * Fail-closed verification of a provided token against an expected Worker secret.
 */
export async function verifySecret(
  provided: string | null,
  expected: string | undefined,
): Promise<boolean> {
  if (!provided || !expected || expected.length === 0) {
    return false;
  }
  return timingSafeEqualStrings(provided, expected);
}

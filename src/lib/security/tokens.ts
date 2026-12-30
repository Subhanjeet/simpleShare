import crypto from "crypto";

export function generateUploadToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

export function hashUploadToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

export function verifyTokenHash(
  providedToken: string,
  expectedHash: string | null | undefined
): boolean {
  if (!providedToken || !expectedHash) {
    return false;
  }

  const providedHash = hashUploadToken(providedToken);
  const providedBuf = Buffer.from(providedHash, "utf8");
  const expectedBuf = Buffer.from(expectedHash, "utf8");

  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

export function verifyCronSecret(
  authorizationHeader: string | null,
  expectedSecret: string | undefined,
  isProduction: boolean = process.env.NODE_ENV === "production"
): { isAuthorized: boolean; status: 200 | 401 | 500; error?: string } {
  const secret = (expectedSecret || "").trim();

  if (!secret) {
    if (isProduction) {
      return {
        isAuthorized: false,
        status: 500,
        error: "Server cleanup authentication is not configured.",
      };
    }
    return {
      isAuthorized: false,
      status: 401,
      error: "Unauthorized: CRON_SECRET is not configured.",
    };
  }

  if (!authorizationHeader || !authorizationHeader.startsWith("Bearer ")) {
    return {
      isAuthorized: false,
      status: 401,
      error: "Unauthorized",
    };
  }

  const providedToken = authorizationHeader.slice("Bearer ".length).trim();
  const providedBuf = Buffer.from(providedToken, "utf8");
  const expectedBuf = Buffer.from(secret, "utf8");

  if (providedBuf.length !== expectedBuf.length) {
    return {
      isAuthorized: false,
      status: 401,
      error: "Unauthorized",
    };
  }

  const isMatch = crypto.timingSafeEqual(providedBuf, expectedBuf);
  if (!isMatch) {
    return {
      isAuthorized: false,
      status: 401,
      error: "Unauthorized",
    };
  }

  return { isAuthorized: true, status: 200 };
}

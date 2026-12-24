import "server-only";

/** Without a secret set, only the header Vercel puts on its own scheduled requests is asked for. */
export function cronAuthorized(request: Request) {
  const secret = process.env.CRON_SECRET?.trim() || process.env.ADMIN_SECRET_KEY?.trim();
  const authorization = request.headers.get("authorization");

  if (secret) {
    return authorization === `Bearer ${secret}`;
  }

  return (
    request.headers.get("x-vercel-cron") === "1" ||
    request.headers.has("x-vercel-cron-schedule") ||
    process.env.NODE_ENV !== "production"
  );
}

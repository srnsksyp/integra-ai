/**
 * PostgreSQL error code of a failed statement. Drizzle wraps the driver error,
 * so the code can sit on the error itself or on its cause.
 */
export function isUniqueViolation(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (code === "23505") return true;
    current = cause;
  }
  return false;
}

/** Drizzle's messages carry the SQL and its parameters; never send them out. */
export function clientSafeMessage(error: {
  message: string;
  cause?: unknown;
}): string {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
    if ((current as Error).message?.startsWith("Failed query:")) {
      return "Internal server error";
    }
    current = (current as Error).cause;
  }
  return error.message;
}

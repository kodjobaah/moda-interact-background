/** Return check names only, keeping compared values out of production logs. */
export function failedChecks(checks: Record<string, boolean>): string[] {
  return Object.keys(checks).filter((check) => checks[check]);
}

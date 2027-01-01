// Only ever redirect back into the invite flow - a whitelist that closes the
// open-redirect door while still letting an invited user land where they came
// from after authenticating.
export function safeRedirect(value: string | null | undefined): string | undefined {
  return value && value.startsWith("/invite/") ? value : undefined;
}

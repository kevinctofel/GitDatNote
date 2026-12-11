/**
 * Short-lived onboarding intent (Task 5.1, design.md §5.3).
 *
 * Starting the onboarding Connect step performs a full top-level OAuth
 * navigation (`/api/auth/github/start`), which tears down the SPA state. A
 * short-lived intent stored in `sessionStorage` lets the app resume the
 * wizard at "Choose a repository" on return — using the server-confirmed
 * session — without the user (or a test) having to reopen the wizard.
 *
 * The intent stores NO credentials and NO proposed configuration: only a
 * boolean marker. It is cleared when consumed (on auto-resume) or canceled
 * (when the wizard is closed).
 */

const KEY = "gitdatnote.onboarding.intent";

/** Mark that onboarding should resume at the repository step on return. */
export function setOnboardingIntent(): void {
  try {
    sessionStorage.setItem(KEY, "1");
  } catch {
    /* Storage unavailable — the manual reopen path still works. */
  }
}

/** Clear the intent (consumed or canceled). */
export function clearOnboardingIntent(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* Ignore storage errors. */
  }
}

/** `true` while an unconsumed onboarding intent is pending. */
export function readOnboardingIntent(): boolean {
  try {
    return sessionStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

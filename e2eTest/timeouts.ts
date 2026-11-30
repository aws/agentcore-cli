export const TIMEOUT_MS = {
  // The Windows runner takes over 3 minutes to create a project while the other
  // E2E files run alongside it, which timed out the harness suite's beforeAll.
  PROJECT_CREATE: (process.platform === "win32" ? 10 : 3) * 60 * 1000,
  PROJECT_DEV: 3 * 60 * 1000,
  PROJECT_DEPLOY: 10 * 60 * 1000,
  PROJECT_ADD: 3 * 60 * 1000,
  PROJECT_REMOVE: 60 * 1000,
  PROJECT_INVOKE: 3 * 60 * 1000,
};

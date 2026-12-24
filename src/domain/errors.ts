export class ProfileNotYetAvailableError extends Error {
  readonly missingProfileIds: string[];

  constructor(missingProfileIds: string[]) {
    super(`Profiles not yet available: ${missingProfileIds.join(", ")}`);
    this.name = "ProfileNotYetAvailableError";
    this.missingProfileIds = missingProfileIds;
  }
}

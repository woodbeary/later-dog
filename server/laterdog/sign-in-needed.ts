export class SignInNeededError extends Error {
  readonly instanceId: string;

  constructor(instanceId: string, message: string) {
    super(message);
    this.name = "SignInNeededError";
    this.instanceId = instanceId;
  }
}

export function signInNeeded(error: unknown): SignInNeededError | undefined {
  return error instanceof SignInNeededError ? error : undefined;
}

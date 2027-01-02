export const RESUME_WAKE_ENV = { LATERDOG_RESUME_WAKE: "1" };

export function resumeDue(resumeAt: string | undefined, now: number): boolean {
  return Boolean(resumeAt) && Date.parse(resumeAt!) <= now;
}

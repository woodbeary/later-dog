export function resumeDue(resumeAt: string | undefined, now: number): boolean {
  return Boolean(resumeAt) && Date.parse(resumeAt!) <= now;
}

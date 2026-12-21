const OPUS = /opus/i;
const OPUS_FOUR_LINE = /opus[-_. ]?4(?!\d)|(?:^|[^\d.])4(?:[-_.]\d+)?[-_. ]opus/i;
const OPUS_FIVE_SIX = /opus[-_. ]?5[-_.]6(?!\d)/i;

export function modelHasFastMode(model: string): boolean {
  return OPUS.test(model) && !OPUS_FOUR_LINE.test(model) && !OPUS_FIVE_SIX.test(model);
}

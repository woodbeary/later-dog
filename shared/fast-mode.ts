const OPUS = /opus/i;
const OPUS_FIVE_SIX = /opus[-_. ]?5[-_.]6(?!\d)/i;
const NEWEST_OPUS_ALIAS = /^opus(?:plan)?(?:\[1m\])?$/i;
const OPUS_FOUR_LINE = /opus[-_. ]?4(?!\d)|(?:^|[^\d.])4(?:[-_.]\d+)?[-_. ]opus/i;

export function modelHasFastMode(model: string): boolean {
  return OPUS.test(model) && !OPUS_FOUR_LINE.test(model) && !OPUS_FIVE_SIX.test(model) && !NEWEST_OPUS_ALIAS.test(model);
}

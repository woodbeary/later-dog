import { memo, useContext, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { useDogsApartFromMessages } from "@/state/store-selectors";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { currentDogName } from "@/lib/dog-refs";
import { settledParts, TALK_NAMES_LISTED, talkCount, talkDogs, talkNames, type TalkItem, type TalkPart } from "@/lib/talk-runs";
import { BotAvatar } from "./Avatar";
import { ExchangeThreadContext, QUIET_FACE_SIZE, QuietLine } from "./QuietLines";
import type { WireWaitingOn } from "../../shared/wire";

export const TalkLine = memo(function TalkLine({ item, waitingOn, forceOpen = false, renderPart }: {
  item: TalkItem;
  waitingOn?: readonly WireWaitingOn[];
  forceOpen?: boolean;
  renderPart: (part: TalkPart) => ReactNode;
}) {
  const bots = useDogsApartFromMessages();
  const exchangeThread = useContext(ExchangeThreadContext);
  const [open, setOpen] = useState(forceOpen);
  const details = useId();
  useEffect(() => { if (forceOpen) setOpen(true); }, [forceOpen]);
  const settled = useMemo(() => {
    const present = new Set(bots.map((bot) => bot.id));
    return settledParts(item, exchangeThread?.thread ?? null, exchangeThread?.working ?? false, waitingOn, (botId) => present.has(botId));
  }, [item, exchangeThread?.thread, exchangeThread?.working, waitingOn, bots]);
  if (!settled.length) return <>{item.parts.map(renderPart)}</>;
  const expanded = forceOpen || open;
  const dogs = talkDogs(settled);
  const names = talkNames(dogs.map((dog) => currentDogName(bots, dog.botId, dog.name)));
  return (
    <>
      <QuietLine kind="talk" onClick={() => setOpen((value) => !value)} expanded={expanded} controls={details}>
        <span data-talk-count>{t("chat.exchange.messagesWith", { count: talkCount(settled) })}</span>
        <span className="flex shrink-0 items-center -space-x-1">
          {dogs.slice(0, TALK_NAMES_LISTED).map((dog) => (
            <BotAvatar key={dog.botId} bot={bots.find((bot) => bot.id === dog.botId) ?? { name: dog.name, color: dog.color }} state="happy" size={QUIET_FACE_SIZE} motion="none" motionKey={0} animated={false} />
          ))}
        </span>
        <span data-talk-names className="min-w-0 truncate">{names}</span>
        <ChevronRight size={12} aria-hidden="true" className={cn("shrink-0 transition-transform motion-reduce:transition-none", expanded && "rotate-90")} />
      </QuietLine>
      <div id={details} data-talk-parts="" className="contents">{expanded && settled.map(renderPart)}</div>
      {item.parts.slice(settled.length).map(renderPart)}
    </>
  );
});

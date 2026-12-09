import { PLACE_HEADER, placeFrom } from "../../shared/placement.ts";

export function homePlaceHeaders(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const place = placeFrom(env.LATERDOG_HOME_PLACE);
  return place ? { [PLACE_HEADER]: place } : {};
}

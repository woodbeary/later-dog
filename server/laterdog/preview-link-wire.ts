import { z } from "zod";

export const PREVIEW_LINK_ID = /^pv_[a-z2-7]{12}$/;
export const PREVIEW_PORT_MIN = 1024;
export const PREVIEW_PORT_MAX = 32767;

const serving = z.object({
  state: z.enum(["asleep", "waking", "starting", "answering", "stopped", "ended", "failed", "unavailable"]),
  reason: z.string().max(2000).optional(),
  log: z.string().max(8000).optional(),
});

export const previewLinkSchema = z.object({
  id: z.string().regex(PREVIEW_LINK_ID),
  url: z.string().url().max(300).refine((url) => url.startsWith("https://")),
  port: z.number().int().min(PREVIEW_PORT_MIN).max(PREVIEW_PORT_MAX),
  command: z.string().max(2000),
  cwd: z.string().max(1024),
  name: z.string().max(60).optional(),
  createdAt: z.string().max(64),
  openedAt: z.string().max(64).optional(),
  lastStart: z.object({ outcome: z.enum(["starting", "answering", "failed"]), at: z.string().max(64), reason: z.string().max(2000).optional(), ms: z.number().optional() }).optional(),
  serving: serving.optional(),
});

export type PreviewLinkView = z.infer<typeof previewLinkSchema>;
export type PreviewServing = z.infer<typeof serving>;

export const previewListBody = z.object({ previews: z.array(previewLinkSchema).max(100) });
export const previewOpenedBody = z.object({ preview: previewLinkSchema, created: z.boolean() });
export const previewClosedBody = z.object({ closed: z.literal(true) });

export interface PreviewOpenInput {
  port: number;
  command: string;
  cwd?: string;
  name?: string;
  start?: boolean;
}

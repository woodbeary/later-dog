import { FILE_LINK_PATH, openLinkedFile, sendMessageFile, type FileLinks } from "../laterdog/file-links.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface FileLinkRouteDeps {
  links: Pick<FileLinks, "target">;
}

export function createFileLinkRoutes(deps: FileLinkRouteDeps): RouteHandler {
  return async ({ res, path, method, json }) => {
    if (method !== "GET" || !path.startsWith(FILE_LINK_PATH)) return PASS;
    const target = deps.links.target(path);
    if (!target) return json(res, 404, { error: "that download link has ended" });
    return sendMessageFile(res, await openLinkedFile(target), { preview: false, downloadName: target.downloadName });
  };
}

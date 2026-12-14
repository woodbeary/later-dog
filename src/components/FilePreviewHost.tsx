import { lazy, Suspense, useEffect, useState } from "react";

import { subscribeFilePreview, type FilePreviewRequest } from "@/lib/file-preview-request";

const FilePreviewDialog = lazy(() => import("./FilePreviewDialog").then((module) => ({ default: module.FilePreviewDialog })));

export function FilePreviewHost() {
  const [request, setRequest] = useState<FilePreviewRequest | null>(null);
  useEffect(() => subscribeFilePreview(setRequest), []);
  if (!request) return null;
  return (
    <Suspense fallback={null}>
      <FilePreviewDialog
        key={`${request.message.threadId}:${request.message.messageId}:${request.path}`}
        path={request.path}
        name={request.name}
        message={request.message}
        returnFocus={request.returnFocus}
        onClose={() => setRequest(null)}
      />
    </Suspense>
  );
}

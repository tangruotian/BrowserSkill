import type { FrameDocumentHandle, FrameDocumentInfo } from "@/browser-driver/frame-handles";
import { type CdpRunner, sendToFrameHandle } from "./shared";

export interface FrameScope {
  origin: string;
  pathPrefix: string;
}
export interface PipelineDocument {
  frame?: FrameDocumentInfo;
  target: FrameDocumentHandle;
  nodeId: number;
  backendNodeId: number;
  /** 当前 isolated world 中的文档句柄，仅在本次 objectGroup 生命周期内使用。 */
  objectId?: string;
}
export async function resolvePipelineDocument(
  cdp: CdpRunner,
  tabId: number,
  path: FrameScope[],
  group: string,
): Promise<PipelineDocument> {
  if (!path.length) {
    const doc = await cdp.send<{ root: { nodeId: number; backendNodeId: number } }>(
      tabId,
      "DOM.getDocument",
      { depth: 0 },
    );
    return { target: await cdp.getMainFrameHandle(tabId), ...doc.root };
  }
  if (!cdp.getFrameDocuments) throw new Error("Frame routing unavailable; update BrowserSkill");
  const graph = await cdp.getFrameDocuments(tabId);
  let parent = graph.rootFrameId;
  let selected: FrameDocumentInfo | undefined;
  for (const scope of path) {
    const matches = graph.frames.filter((frame) => {
      if (frame.parentFrameId !== parent || !frame.url) return false;
      try {
        const url = new URL(frame.url);
        return url.origin === scope.origin && url.pathname.startsWith(scope.pathPrefix);
      } catch {
        return false;
      }
    });
    if (matches.length !== 1)
      throw new Error("Frame must match exactly once; matched " + matches.length);
    selected = matches[0];
    parent = selected!.frameId;
  }
  if (!selected) throw new Error("Missing frame");
  const world = await sendToFrameHandle<{ executionContextId: number }>(
    cdp,
    selected.handle,
    "Page.createIsolatedWorld",
    { frameId: selected.frameId, worldName: "bsk-pipeline" },
  );
  const evaluated = await sendToFrameHandle<{ result: { objectId?: string } }>(
    cdp,
    selected.handle,
    "Runtime.evaluate",
    { expression: "document", contextId: world.executionContextId, objectGroup: group },
  );
  if (!evaluated.result.objectId) throw new Error("Cannot resolve frame document");
  // 子文档所在 CDP session 必须先启用 DOM 树映射，否则 requestNode 可能返回
  // 无效的前端 nodeId。对象句柄与后端 ID 同时保留，后续读取不必再次 resolveNode。
  await sendToFrameHandle(cdp, selected.handle, "DOM.getDocument", { depth: 0 });
  const requested = await sendToFrameHandle<{ nodeId: number }>(
    cdp,
    selected.handle,
    "DOM.requestNode",
    { objectId: evaluated.result.objectId },
  );
  const described = await sendToFrameHandle<{ node: { backendNodeId: number } }>(
    cdp,
    selected.handle,
    "DOM.describeNode",
    { nodeId: requested.nodeId },
  );
  return {
    frame: selected,
    target: selected.handle,
    nodeId: requested.nodeId,
    backendNodeId: described.node.backendNodeId,
    objectId: evaluated.result.objectId,
  };
}

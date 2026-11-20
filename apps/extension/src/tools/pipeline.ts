import type { CdpTarget } from "@/browser-driver/frame-graph";
import { captureSelection } from "@/lib/recording/selection-evidence";
import type { SessionManager } from "@/session-manager/manager";
import {
  handleBlur,
  handleClick,
  handleFill,
  handleHover,
  handlePress,
  handleSelect,
  type InteractionDeps,
} from "./interaction";
import { type FrameScope, resolvePipelineDocument } from "./pipeline-frames";
import { fitReplayViewport, restoreReplayViewport, type ZoomApi } from "./replay-viewport";
import {
  enforceAgentWindow,
  isRpcError,
  lookupSession,
  resolveTargetTab,
  sendToCdpTarget,
} from "./shared";

type Scalar = string | number | boolean;
interface SelectedSource {
  kind: "text" | "value" | "tags";
  selector: string;
  itemSelector?: string;
  separator?: string;
  emptyText?: string;
}
interface Target {
  prepare?: boolean;
  selector?: string;
  role?: string;
  name?: string;
  within?: string;
  frame?: FrameScope[];
  identity: { property: string; attribute?: string; expected: Scalar }[];
  selectionOpenExpected?: boolean;
  selectionGuard?: {
    source?: SelectedSource;
    label?: string;
    selectedAttribute?: "aria-selected" | "aria-checked" | "checked";
    selectedClass?: string;
    expected: boolean;
  };
  /** 固定适配器只补充当前 DOM 状态来源，不接收模型代码或任意页面探测。 */
  selectionProbe?: { adapter: "bk-select"; container: string; option: string };
  selection?: {
    discovery?: {
      mode: "scroll" | "search";
      target: string;
      maxSteps: number;
      modelFallback?: boolean;
    };
    selectedSource?: SelectedSource;
    container: string;
    option: string;
    selectedAttribute?: "aria-selected" | "aria-checked" | "checked";
    selectedClass?: string;
  };
}
export interface PipelineParams {
  session_id: string;
  tab_id?: number;
  request: {
    version: 1;
    op: string;
    /** 缩放清理归属：新版为整轮请求 ID，兼容旧运行 ID；不是业务动作/幂等 ID。 */
    runId?: string;
    /** 普通 Agent 页面探测请求同时建立最终输入的文档守卫；旧调用缺省不改变行为。 */
    guard?: boolean;
    requestId?: string;
    value?: Scalar;
    button?: "left" | "right";
    clickCount?: number;
    checked?: boolean;
    commit?: "blur";
    page?: { origin: string; pathPrefix: string };
    target?: Target;
    documentEpoch?: number;
    frameId?: string;
    frameEpoch?: number;
  };
}
interface Facts {
  matches: boolean;
  connected: boolean;
  visible: boolean;
  enabled: boolean;
  editable: boolean;
  text: string;
  value: string | null;
  checked: boolean;
  checkable?: boolean;
  hit: boolean;
  rect: { x: number; y: number; width: number; height: number };
  textTruncated: boolean;
  valueTruncated: boolean;
  selection?: string[] | null;
  selectionOptions?: { label: string; selected: boolean }[] | null;
  selectionOpen?: boolean;
  selectionError?: string;
  selectionComplete?: boolean;
  selectionScroll?: { top: number; height: number; viewport: number };
  selectionQuery?: string;
  selectionConfig?: Target["selection"];
  scrollTop?: number;
}
// Only this fixed reader is evaluated. User configuration supplies data arguments, never JS.
export function facts(
  this: Element,
  target: Target,
  point?: { x: number; y: number },
  readSelection: typeof captureSelection = captureSelection,
): Facts {
  const scopes = target.within ? document.querySelectorAll(target.within) : null;
  const scoped = !scopes || (scopes.length === 1 && scopes[0]?.contains(this));
  const input = this as HTMLInputElement;
  const value = input.type === "password" ? null : "value" in this ? String(input.value) : "";
  const text = (this.textContent ?? "").trim();
  const rect = this.getBoundingClientRect();
  const style = getComputedStyle(this);
  const visible =
    rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  const inView = center.x >= 0 && center.y >= 0 && center.x < innerWidth && center.y < innerHeight;
  // Off-screen targets are scrolled by the interaction driver; dispatch rechecks the actual hit.
  const hit = point
    ? document.elementFromPoint(point.x, point.y)
    : inView && visible
      ? document.elementFromPoint(center.x, center.y)
      : this;
  const readSource = (source: SelectedSource): string[] => {
    const roots = document.querySelectorAll(source.selector);
    if (roots.length !== 1) throw new Error("已选集合来源不唯一");
    const root = roots[0]!;
    if (root instanceof HTMLInputElement && root.type === "password")
      throw new Error("不能读取密码为集合");
    const raw =
      source.kind === "value"
        ? "value" in root
          ? String((root as HTMLInputElement).value)
          : null
        : (root.textContent ?? "").trim();
    if (raw === null || raw.length > 16000) throw new Error("集合值不可读或被截断");
    const items =
      source.kind === "tags"
        ? [...root.querySelectorAll(source.itemSelector!)].map((n) => (n.textContent ?? "").trim())
        : raw === "" || raw === source.emptyText
          ? []
          : raw.split(source.separator ?? ",").map((s) => s.trim());
    if (
      items.length > 100 ||
      items.some((s) => !s || s.length > 1000) ||
      new Set(items).size !== items.length
    )
      throw new Error("集合标签为空、重复或过长");
    return items;
  };
  let selectionFields: Partial<Facts> = {};
  if (target.selection || target.selectionProbe) {
    selectionFields = { selection: null, selectionOptions: null, selectionOpen: false };
    try {
      // 适配器读取在已解析且唯一的目标文档内进行；不执行点击，也不把缺失读数当成空集合。
      const captured = target.selectionProbe
        ? readSelection(this, target.selectionProbe)
        : undefined;
      const config: Target["selection"] = target.selection ?? captured?.config;
      if (!config || (target.selectionProbe && !captured?.complete))
        throw new Error("当前控件无法读取完整已选集合；尚未改变选择，请检查控件结构");
      if (target.selectionProbe) {
        // fallback 只能挑选程序已观察到的搜索/滚动动作，且仍受 Runner 的次数和总时限控制。
        if (config.discovery) config.discovery.modelFallback = true;
        selectionFields.selectionConfig = config;
      }
      const selectedValues = config.selectedSource ? readSource(config.selectedSource) : undefined;
      if (selectedValues) selectionFields.selection = selectedValues;
      // 发现模式中已选集合来自独立完整来源；当前可见选项只代表一个窗口。
      if (config.discovery) {
        const targets = document.querySelectorAll(config.discovery.target);
        if (targets.length > 1) throw new Error("多选发现目标不唯一");
        const discover = targets[0]!;
        if (discover && config.discovery.mode === "scroll")
          selectionFields.selectionScroll = {
            top: discover.scrollTop,
            height: discover.scrollHeight,
            viewport: discover.clientHeight,
          };
        else if (discover instanceof HTMLInputElement && discover.type !== "password")
          selectionFields.selectionQuery = discover.value;
        else if (discover) throw new Error("多选搜索目标不是可读输入框");
      }
      const containers = document.querySelectorAll(config.container);
      if (containers.length > 1) throw new Error("多选容器不唯一");
      const container = containers[0];
      if (
        container &&
        container.getBoundingClientRect().width > 0 &&
        container.getBoundingClientRect().height > 0 &&
        getComputedStyle(container).display !== "none" &&
        getComputedStyle(container).visibility !== "hidden"
      ) {
        const nodes = [...container.querySelectorAll(config.option)];
        if ((!nodes.length && !config.discovery) || nodes.length > 500)
          throw new Error("多选选项为空或超过 500 个");
        const options = nodes.map((node) => {
          const label = (node.textContent ?? "").trim();
          if (!label || label.length > 1000) throw new Error("选项文字为空或过长");
          const total = Number(
            node.getAttribute("aria-setsize") ??
              container.getAttribute("aria-setsize") ??
              nodes.length,
          );
          if (total !== nodes.length && !config.discovery)
            throw new Error("选项集合不完整，需要搜索或滚动发现策略");
          let selected: boolean;
          if (selectedValues) selected = selectedValues.includes(label);
          else if (config.selectedClass) selected = node.classList.contains(config.selectedClass);
          else if (config.selectedAttribute === "checked") {
            if (!(node instanceof HTMLInputElement) || node.type !== "checkbox")
              throw new Error("选项不是 checkbox");
            selected = node.checked;
          } else {
            const value = node.getAttribute(config.selectedAttribute!);
            if (value !== "true" && value !== "false") throw new Error("选项缺少明确选中状态");
            selected = value === "true";
          }
          return { label, selected };
        });
        if (new Set(options.map((o) => o.label)).size !== options.length)
          throw new Error("选项文字不唯一");
        if (
          !config.discovery &&
          selectedValues?.some((label) => !options.some((o) => o.label === label))
        )
          throw new Error("已选值不在完整选项列表中");
        selectionFields = {
          ...selectionFields,
          selectionComplete: !config.discovery,
          selectionOpen: true,
          selectionOptions: options,
          selection: selectedValues ?? options.filter((o) => o.selected).map((o) => o.label),
        };
      }
    } catch (error) {
      selectionFields.selectionError = error instanceof Error ? error.message : "读取多选状态失败";
    }
  }
  return {
    ...selectionFields,
    scrollTop: this.scrollTop,
    matches:
      this.ownerDocument === document &&
      Boolean(scoped) &&
      (target.selectionOpenExpected === undefined ||
        (!selectionFields.selectionError &&
          selectionFields.selectionOpen === target.selectionOpenExpected)) &&
      (!target.selectionGuard ||
        (() => {
          const guard = target.selectionGuard;
          if (guard.source) {
            try {
              return readSource(guard.source).includes(guard.label!) === guard.expected;
            } catch {
              return false;
            }
          }
          const raw = guard.selectedClass
            ? this.classList.contains(guard.selectedClass)
            : guard.selectedAttribute === "checked"
              ? this instanceof HTMLInputElement && this.type === "checkbox"
                ? this.checked
                : null
              : this.getAttribute(guard.selectedAttribute!);
          return (
            (typeof raw === "boolean"
              ? raw
              : raw === "true"
                ? true
                : raw === "false"
                  ? false
                  : null) === guard.expected
          );
        })()) &&
      target.identity.every((p) => {
        const actual =
          p.property === "text"
            ? text
            : p.property === "value"
              ? value
              : p.property === "checked"
                ? Boolean(input.checked)
                : this.getAttribute(p.attribute ?? "");
        return actual === p.expected;
      }),
    connected: this.isConnected,
    visible,
    enabled: !input.disabled && this.getAttribute("aria-disabled") !== "true",
    editable:
      !input.readOnly &&
      (this.matches("input:not([type=password]),textarea") ||
        (this as HTMLElement).isContentEditable),
    text: text.slice(0, 4000),
    value: value?.slice(0, 4000) ?? null,
    checked: Boolean(input.checked),
    checkable: this instanceof HTMLInputElement && ["checkbox", "radio"].includes(input.type),
    textTruncated: text.length > 4000,
    valueTruncated: (value?.length ?? 0) > 4000,
    hit: Boolean(hit && (hit === this || this.contains(hit))),
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
  };
}
function validRequest(p: PipelineParams, read: boolean): boolean {
  const r = p?.request;
  if (!r || r.version !== 1) return false;
  if (
    !(
      read
        ? ["capabilities", "page", "read", "prepare_upload"]
        : [
            "click",
            "fill",
            "select",
            "press",
            "hover",
            "scroll",
            "fit_viewport",
            "restore_viewport",
          ]
    ).includes(r.op)
  )
    return false;
  if (r.op === "capabilities" || r.op === "page") return read;
  // 视口操作只走写通道：不能用 --read 绕过用户中断，也不接受模型指定缩放脚本。
  if (r.op === "fit_viewport" || r.op === "restore_viewport") {
    if (typeof r.runId !== "string" || !/^[a-zA-Z0-9_-]{1,150}$/.test(r.runId)) return false;
    if (r.op === "restore_viewport") return true;
    try {
      return (
        !!r.page &&
        ["http:", "https:"].includes(new URL(r.page.origin).protocol) &&
        new URL(r.page.origin).origin === r.page.origin &&
        typeof r.page.pathPrefix === "string" &&
        r.page.pathPrefix.startsWith("/") &&
        Number.isSafeInteger(r.documentEpoch)
      );
    } catch {
      return false;
    }
  }
  // 固定滚动动作只接受非负绝对位置；不能携带任意脚本或无界滚动表达式。
  if (
    r.op === "scroll" &&
    (typeof r.value !== "number" || !Number.isFinite(r.value) || r.value < 0 || r.value > 1e8)
  )
    return false;
  if (r.commit !== undefined && (r.op !== "fill" || r.commit !== "blur")) return false;
  if (
    (r.button !== undefined && !["left", "right"].includes(r.button)) ||
    (r.clickCount !== undefined && ![1, 2].includes(r.clickCount)) ||
    (r.checked !== undefined && typeof r.checked !== "boolean") ||
    (r.op !== "click" &&
      (r.button !== undefined || r.clickCount !== undefined || r.checked !== undefined)) ||
    (r.checked !== undefined && ((r.button ?? "left") !== "left" || (r.clickCount ?? 1) !== 1))
  )
    return false;
  if (!r.page || typeof r.page.origin !== "string" || typeof r.page.pathPrefix !== "string")
    return false;
  const t = r.target;
  if (
    !t ||
    (t.prepare !== undefined && typeof t.prepare !== "boolean") ||
    Boolean(t.selector) === Boolean(t.role) ||
    !Array.isArray(t.identity) ||
    t.identity.length > 10
  )
    return false;
  if (t.role && typeof t.name !== "string") return false;
  if (
    t.selectionOpenExpected !== undefined &&
    (typeof t.selectionOpenExpected !== "boolean" || (!t.selection && !t.selectionProbe))
  )
    return false;
  const validSource = (s: SelectedSource | undefined) =>
    !s ||
    (["text", "value", "tags"].includes(s.kind) &&
      typeof s.selector === "string" &&
      !!s.selector &&
      s.selector.length <= 2000 &&
      (s.kind !== "tags" ||
        (typeof s.itemSelector === "string" &&
          !!s.itemSelector &&
          s.itemSelector.length <= 2000)) &&
      (s.separator === undefined ||
        (typeof s.separator === "string" && s.separator.length > 0 && s.separator.length <= 10)) &&
      (s.emptyText === undefined ||
        (typeof s.emptyText === "string" && s.emptyText.length <= 1000)));
  if (t.selectionGuard) {
    const g = t.selectionGuard;
    if (
      typeof g.expected !== "boolean" ||
      [g.selectedAttribute, g.selectedClass, g.source].filter(Boolean).length !== 1 ||
      !validSource(g.source) ||
      (g.source && (typeof g.label !== "string" || g.label.length > 1000)) ||
      (g.selectedAttribute &&
        !["aria-selected", "aria-checked", "checked"].includes(g.selectedAttribute)) ||
      (g.selectedClass && !/^[a-zA-Z_-][a-zA-Z0-9_-]{0,99}$/.test(g.selectedClass))
    )
      return false;
  }
  if (
    t.selectionProbe &&
    (t.selection ||
      !t.selector ||
      t.selectionProbe.adapter !== "bk-select" ||
      [t.selectionProbe.container, t.selectionProbe.option].some(
        (v) => typeof v !== "string" || !v || v.length > 2000,
      ))
  )
    return false;
  if (t.selection) {
    const s = t.selection;
    if (
      s.discovery &&
      (!s.selectedSource ||
        !["scroll", "search"].includes(s.discovery.mode) ||
        typeof s.discovery.target !== "string" ||
        !s.discovery.target ||
        s.discovery.target.length > 2000 ||
        !Number.isInteger(s.discovery.maxSteps) ||
        s.discovery.maxSteps < 1 ||
        s.discovery.maxSteps > 100)
    )
      return false;
    if (
      typeof s.container !== "string" ||
      !s.container ||
      s.container.length > 2000 ||
      typeof s.option !== "string" ||
      !s.option ||
      s.option.length > 2000 ||
      [s.selectedAttribute, s.selectedClass, s.selectedSource].filter(Boolean).length !== 1 ||
      !validSource(s.selectedSource) ||
      (s.selectedAttribute &&
        !["aria-selected", "aria-checked", "checked"].includes(s.selectedAttribute)) ||
      (s.selectedClass && !/^[a-zA-Z_-][a-zA-Z0-9_-]{0,99}$/.test(s.selectedClass))
    )
      return false;
  }
  if (
    t.frame !== undefined &&
    (!Array.isArray(t.frame) ||
      t.frame.length > 8 ||
      t.frame.some((f) => {
        try {
          const u = new URL(f.origin);
          return (
            !["http:", "https:"].includes(u.protocol) ||
            u.origin !== f.origin ||
            typeof f.pathPrefix !== "string" ||
            !f.pathPrefix.startsWith("/")
          );
        } catch {
          return true;
        }
      }))
  )
    return false;
  if (
    [t.selector, t.role, t.name, t.within].some(
      (v) => v !== undefined && (typeof v !== "string" || v.length > 2000),
    )
  )
    return false;
  if (
    t.identity.some(
      (v) =>
        !["text", "value", "checked", "attribute"].includes(v.property) ||
        !["string", "boolean", "number"].includes(typeof v.expected),
    )
  )
    return false;
  return (
    read ||
    (typeof r.requestId === "string" &&
      r.requestId.length <= 150 &&
      (!["fill", "select", "press"].includes(r.op) || typeof r.value === "string"))
  );
}
export async function handlePipeline(
  manager: SessionManager,
  params: PipelineParams,
  read: boolean,
  deps: InteractionDeps & { zoomApi?: ZoomApi },
): Promise<Record<string, unknown>> {
  let phase = "not_started";
  const fail = (message: string) => ({
    ok: false,
    phase,
    error: message,
    requestId: params?.request?.requestId,
  });
  if (!validRequest(params, read)) return fail("Invalid or unsupported pipeline request");
  if (params.request.op === "capabilities")
    return {
      ok: true,
      version: 1,
      actions: ["click", "fill", "select", "press", "hover"],
      targets: ["css", "role"],
      frames: ["main", "path", "oopif"],
      phases: true,
      selection: true,
      selectionSources: true,
      selectionDiscovery: 1,
      selectionProbe: 1,
      recordedActions: 1,
      replayViewport: 1,
    };
  const ctx = lookupSession(manager, params, "pipeline");
  if (isRpcError(ctx)) return fail(ctx.message);
  const tab = await resolveTargetTab(manager, ctx, params.tab_id, deps.tabsApi);
  if (isRpcError(tab)) return fail(tab.message);
  const denied = enforceAgentWindow(ctx, tab, "pipeline");
  if (denied) return fail(denied.message);
  const { cdp } = deps;
  const tid = tab.tabId;
  const r = params.request;
  const group = "pipeline-" + crypto.randomUUID();
  let frameTarget: CdpTarget | undefined;
  try {
    deps.signal?.throwIfAborted();
    cdp.trackSessionTab?.(ctx.sessionId, tid);
    if (r.op === "restore_viewport") {
      phase = "may_have_executed";
      return {
        ok: true,
        ...(await restoreReplayViewport(ctx, r.runId!, tid, {
          cdp,
          signal: deps.signal,
          zoomApi: deps.zoomApi ?? chrome.tabs,
        })),
      };
    }
    const document = await cdp.send<{ root: { nodeId: number; backendNodeId: number } }>(
      tid,
      "DOM.getDocument",
      { depth: 0 },
    );
    const epoch = document.root.backendNodeId;
    const currentTab = await deps.tabsApi.get(tid);
    const page = {
      tabId: tid,
      url: currentTab.url ?? "",
      documentEpoch: epoch,
      observedAt: Date.now(),
    };
    if (r.op === "page") {
      if (r.guard === true) {
        ctx.browserGuard = {
          tabId: tid,
          documentEpoch: epoch,
          attachmentId: cdp.getAttachmentId?.(tid),
        };
        // Chrome 原生 documentId 与 DOM backendNodeId 是不同身份，不得互相冒充。
        const frame = await globalThis.chrome?.webNavigation?.getFrame({ tabId: tid, frameId: 0 });
        return { ok: true, ...page, guarded: true, documentId: frame?.documentId };
      }
      return { ok: true, ...page };
    }
    const url = new URL(page.url);
    if (url.origin !== r.page?.origin || !url.pathname.startsWith(r.page.pathPrefix))
      return fail(
        "Page identity mismatch: expected " +
          r.page?.origin +
          r.page?.pathPrefix +
          "; actual " +
          page.url,
      );
    if (r.documentEpoch !== undefined && epoch !== r.documentEpoch)
      return fail("Document changed; observe again");
    if (r.op === "fit_viewport") {
      // 环境准备独立于业务输入；即使缩放回执丢失，也不能推导点击已经派发。
      phase = "may_have_executed";
      return {
        ok: true,
        ...page,
        ...(await fitReplayViewport(ctx, r.runId!, page, {
          cdp,
          signal: deps.signal,
          zoomApi: deps.zoomApi ?? chrome.tabs,
        })),
      };
    }
    const target = r.target as Target;
    const scope = target.frame?.length
      ? await resolvePipelineDocument(cdp, tid, target.frame, group)
      : { target: { tabId: tid }, ...document.root, frame: undefined };
    frameTarget = scope.target;
    const scopedSend = <T = unknown>(method: string, args?: object) =>
      sendToCdpTarget<T>(cdp, scope.target, method, args);
    if (
      scope.frame &&
      (!read || r.op === "prepare_upload") &&
      (r.frameId !== scope.frame.frameId || r.frameEpoch !== scope.backendNodeId)
    )
      return fail("Frame document changed; observe again");
    const frameEvidence = scope.frame
      ? { frameId: scope.frame.frameId, frameEpoch: scope.backendNodeId }
      : {};
    let backendIds: number[];
    if (target.selector) {
      const nodes = await scopedSend<{ nodeIds: number[] }>("DOM.querySelectorAll", {
        nodeId: scope.nodeId,
        selector: target.selector,
      });
      if (nodes.nodeIds.length > 200) return fail("Too many candidates");
      backendIds = [];
      for (const nodeId of nodes.nodeIds) {
        const node = await scopedSend<{ node: { backendNodeId: number } }>("DOM.describeNode", {
          nodeId,
        });
        backendIds.push(node.node.backendNodeId);
      }
    } else {
      // 只用 accessibleName 让 CDP 收窄候选，role 留给下面自己比对。
      //
      // `Accessibility.queryAXTree` 的 role 过滤是区分大小写的精确匹配，而 Chrome
      // 计算出的 role 并不都是小写 ARIA 名：iframe 的 role 值是 "Iframe"。契约里写
      // role:"iframe" 时，把它原样透给 CDP 会直接过滤成 0 个节点，调用方只看到
      // count:0，和"目标还没出现"无法区分——表现就是一路轮询到断言超时。
      // 校验已保证语义定位必须带 name（见上方 target 校验），所以只按 name 查询
      // 仍然足够收窄，候选数上限也照旧生效。
      const ax = await scopedSend<{
        nodes: {
          backendDOMNodeId?: number;
          ignored?: boolean;
          role?: { value: string };
          name?: { value: string };
        }[];
      }>("Accessibility.queryAXTree", {
        nodeId: scope.nodeId,
        accessibleName: target.name,
      });
      const wantedRole = target.role?.toLowerCase();
      backendIds = [
        ...new Set(
          ax.nodes
            .filter(
              (n) =>
                !n.ignored &&
                n.role?.value?.toLowerCase() === wantedRole &&
                n.name?.value === target.name &&
                n.backendDOMNodeId,
            )
            .map((n) => n.backendDOMNodeId as number),
        ),
      ];
      if (backendIds.length > 200) return fail("Too many candidates");
    }
    const inspect = async (objectId: string, point?: { x: number; y: number }): Promise<Facts> => {
      const reply = await scopedSend<{ result?: { value?: Facts }; exceptionDetails?: unknown }>(
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: pipelineFactsSource(),
          arguments: [{ value: target }, ...(point ? [{ value: point }] : [])],
          returnByValue: true,
        },
      );
      if (reply.exceptionDetails || !reply.result?.value) throw new Error("Cannot inspect target");
      return reply.result.value;
    };
    const matches: { backendId: number; objectId: string; facts: Facts }[] = [];
    for (const backendId of backendIds) {
      deps.signal?.throwIfAborted();
      const node = await scopedSend<{ object: { objectId?: string } }>("DOM.resolveNode", {
        backendNodeId: backendId,
        objectGroup: group,
      });
      if (!node.object.objectId) continue;
      const f = await inspect(node.object.objectId);
      if (f.connected && f.matches)
        matches.push({ backendId, objectId: node.object.objectId, facts: f });
    }
    if (read && target.prepare && matches.length === 1) {
      const candidate = matches[0]!;
      if (candidate.facts.visible) {
        await scopedSend("DOM.scrollIntoViewIfNeeded", { backendNodeId: candidate.backendId });
        // Scrolling can trigger lazy rendering; read the same target again before readiness checks.
        candidate.facts = await inspect(candidate.objectId);
        if (!candidate.facts.connected || !candidate.facts.matches) matches.length = 0;
      }
    }
    if (read && r.op === "prepare_upload") {
      if (matches.length !== 1) return fail("Upload target must match exactly once");
      const candidate = matches[0]!;
      if (!candidate.facts.visible || !candidate.facts.enabled)
        return fail("Upload target is not actionable");
      // 复用 refStore 的页签/frame 绑定，文件 staging 与 chooser 生命周期仍由 bsk upload 管理。
      const ref = "pipeline-" + crypto.randomUUID();
      ctx.refStore.set(ref, candidate.backendId, {
        tabId: tid,
        ...(scope.frame ? { frameId: scope.frame.frameId } : {}),
        ...(scope.target.sessionId ? { cdpSessionId: scope.target.sessionId } : {}),
      });
      return { ok: true, ref, ...page, ...frameEvidence };
    }
    if (read)
      return {
        ok: true,
        ...page,
        ...frameEvidence,
        prepared: target.prepare === true,
        count: matches.length,
        facts: matches.length === 1 ? matches[0]?.facts : null,
      };
    if (matches.length !== 1)
      return fail("Target must match exactly once; matched " + matches.length);
    const selected = matches[0];
    if (
      !selected ||
      !selected.facts.visible ||
      !selected.facts.enabled ||
      (r.op === "fill" && !selected.facts.editable)
    )
      return fail("Target is not actionable");
    const ref = "pipeline-" + crypto.randomUUID();
    if (r.checked !== undefined) {
      if (!selected.facts.checkable) return fail("checked requires a native checkbox or radio");
      // 设置期望状态具有幂等性：已选中时不再点击，否则重放会把控件取消选中。
      if (selected.facts.checked === r.checked)
        return { ok: true, phase: "input_acknowledged", requestId: r.requestId, ...page };
    }
    ctx.refStore.set(ref, selected.backendId, {
      tabId: tid,
      ...(scope.frame ? { frameId: scope.frame.frameId } : {}),
      ...(scope.target.sessionId ? { cdpSessionId: scope.target.sessionId } : {}),
    });
    const dispatch = async <T = unknown>(
      address: CdpTarget,
      method: string,
      args?: object,
    ): Promise<T> => {
      deps.signal?.throwIfAborted();
      if (
        method.startsWith("Input.") ||
        method === "DOM.focus" ||
        method === "Runtime.callFunctionOn"
      ) {
        const doc = await cdp.send<{ root: { backendNodeId: number } }>(tid, "DOM.getDocument", {
          depth: 0,
        });
        const current = await deps.tabsApi.get(tid);
        if (doc.root.backendNodeId !== epoch || current.url !== page.url)
          throw new Error("Page changed before dispatch");
        if (scope.frame) {
          const liveScope = await resolvePipelineDocument(cdp, tid, target.frame!, group);
          if (
            liveScope.frame?.frameId !== scope.frame.frameId ||
            liveScope.backendNodeId !== scope.backendNodeId ||
            liveScope.target.sessionId !== scope.target.sessionId
          )
            throw new Error("Frame changed before dispatch");
        }
        const pointArgs = args as { x?: number; y?: number } | undefined;
        const point =
          typeof pointArgs?.x === "number" && typeof pointArgs.y === "number"
            ? { x: pointArgs.x, y: pointArgs.y }
            : undefined;
        const live = await inspect(selected.objectId, scope.frame ? undefined : point);
        if (!live.connected || !live.matches || !live.enabled || !live.visible || !live.hit)
          throw new Error("Target changed or became blocked before dispatch");
        if (scope.frame && point) {
          const hit = await sendToCdpTarget<{ backendNodeId: number; frameId?: string }>(
            cdp,
            address,
            "DOM.getNodeForLocation",
            { x: Math.round(point.x), y: Math.round(point.y) },
          );
          if (hit.frameId !== scope.frame.frameId) throw new Error("Frame target is occluded");
          const node = await scopedSend<{ object: { objectId?: string } }>("DOM.resolveNode", {
            backendNodeId: hit.backendNodeId,
            objectGroup: group,
          });
          if (!node.object.objectId) throw new Error("Cannot inspect pointer hit");
          const contains = await scopedSend<{ result: { value?: boolean } }>(
            "Runtime.callFunctionOn",
            {
              objectId: selected.objectId,
              functionDeclaration:
                "function(other) { return this === other || this.contains(other); }",
              arguments: [{ objectId: node.object.objectId }],
              returnByValue: true,
            },
          );
          if (contains.result.value !== true) throw new Error("Frame target is occluded");
        }
      }
      if (
        method.startsWith("Input.") ||
        method === "DOM.focus" ||
        method === "Runtime.callFunctionOn" ||
        method === "DOM.scrollIntoViewIfNeeded"
      )
        phase = "may_have_executed";
      return sendToCdpTarget<T>(cdp, address, method, args);
    };
    const guardedCdp = {
      ...cdp,
      trackSessionTab: cdp.trackSessionTab?.bind(cdp),
      getFrameGraph: cdp.getFrameGraph?.bind(cdp),
      send: <T = unknown>(tabId: number, method: string, args?: object) =>
        dispatch<T>({ tabId }, method, args),
      sendToTarget: dispatch,
    };
    const actionDeps = { ...deps, cdp: guardedCdp };
    const p = { session_id: params.session_id, tab_id: tid, ref };
    // 控件内部滚动使用固定实现，经过与原生点击相同的文档/遮挡/取消检查。
    // 输入派发之前 phase 才切换；回执丢失后调用方先读取 scrollTop 核对，不盲目重放。
    if (r.op === "scroll") {
      const scrolled = await dispatch<{ exceptionDetails?: unknown }>(
        scope.target,
        "Runtime.callFunctionOn",
        {
          objectId: selected.objectId,
          functionDeclaration: "function(top) { this.scrollTop = top; }",
          arguments: [{ value: r.value }],
          returnByValue: true,
        },
      );
      if (scrolled.exceptionDetails) return fail("滚动派发后页面执行异常，需要核对位置");
      return { ok: true, phase: "input_acknowledged", requestId: r.requestId, ...page };
    }
    const result =
      r.op === "click"
        ? await handleClick(
            manager,
            { ...p, button: r.button, click_count: r.clickCount },
            actionDeps,
          )
        : r.op === "fill"
          ? await handleFill(manager, { ...p, value: String(r.value) }, actionDeps)
          : r.op === "select"
            ? await handleSelect(manager, { ...p, values: [String(r.value)] }, actionDeps)
            : r.op === "press"
              ? await handlePress(manager, { ...p, key: String(r.value) }, actionDeps)
              : await handleHover(manager, p, actionDeps);
    if (isRpcError(result)) return fail(result.message);
    if (r.op === "fill" && r.commit === "blur") {
      // 填写和失焦属于同一次录制输入的两个阶段，第二阶段失败时保留 may_have_executed。
      // 复用 bsk 的原生 blur 和页面保护，不用注入业务脚本模拟 change/submit。
      const blurred = await handleBlur(manager, p, actionDeps);
      if (isRpcError(blurred)) return fail(blurred.message);
    }
    if (r.checked !== undefined && (await inspect(selected.objectId)).checked !== r.checked)
      return fail("Checkbox state did not reach the requested value");
    return { ok: true, phase: "input_acknowledged", requestId: r.requestId, ...page };
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Pipeline failed");
  } finally {
    await cdp.send(tid, "Runtime.releaseObjectGroup", { objectGroup: group }).catch(() => {});
    if (frameTarget?.sessionId)
      await sendToCdpTarget(cdp, frameTarget, "Runtime.releaseObjectGroup", {
        objectGroup: group,
      }).catch(() => {});
  }
}

/**
 * CDP 不共享模块闭包。把两个固定函数作为显式参数注入，避免生产构建压缩/改名后
 * facts.toString() 引用不存在的 import；target 始终通过 CDP arguments 传入。
 */
export function pipelineFactsSource(): string {
  return `function(target, point) { return (${facts.toString()}).call(this, target, point, (${captureSelection.toString()})); }`;
}

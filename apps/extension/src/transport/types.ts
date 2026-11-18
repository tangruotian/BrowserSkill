// Public protocol payloads are generated from bsk-protocol.
// Transport envelopes deliberately admit unknown method/event names for versioned peers.
import type {
  ErrorCode,
  HandshakeRequest,
  NavigateBackResult,
  RpcErrorReason,
  SessionStopOutcome,
  TabScope,
} from "./generated/types";

export type { EventName } from "./generated/methods";
export { TRACE_VERSION_V2, TRACE_VERSION_V3, VOM_FORMAT_VERSION } from "./generated/methods";
export type * from "./generated/types";
export type HandshakeParams = HandshakeRequest;
export type HandshakeResult = import("./generated/input").HandshakeResponse;
export type SessionStopResult = SessionStopOutcome;
export type RpcId = string;
export type NavigateHistoryResult = NavigateBackResult;
export type TabScopeFilter = TabScope;
export type ConnectionState = "disconnected" | "connecting" | "connected" | "version_skew";

/**
 * 本项目录制证据结构。bsk-protocol 有意把 Trace v3 的 `evidence` 定义为不透明 JSON，
 * 使 CLI 导出原样保留扩展字段；这里只在扩展内部细化其形状，不改变协议契约。
 * complete 仅证明已选集合完整；after 的各状态都不授权重放用户动作。
 */
export interface RecordedSelectionV3 {
  trigger: string;
  complete: boolean;
  selected: string[];
  config: {
    container: string;
    option: string;
    selectedSource: {
      kind: "text" | "value" | "tags";
      selector: string;
      separator?: string;
      itemSelector?: string;
      emptyText?: string;
    };
    discovery?: { mode: "scroll" | "search"; target: string; maxSteps: number };
  };
}
export interface TargetEvidenceV3 {
  selection?: RecordedSelectionV3;
  observedAt?: number;
  after?: {
    selection?: RecordedSelectionV3;
    status: "observed" | "unavailable";
    observedAt: number;
    url?: string;
    text?: string;
    textTruncated?: boolean;
    value?: string | null;
    checked?: boolean;
    ancestors?: { selector: string; classes: string[]; attributes: Record<string, string> }[];
    reason?: string;
    /** 明确区分可重试观察与证据歧义；这些状态不授权重放用户动作。 */
    code?:
      | "target-detached"
      | "document-changed"
      | "frame-navigated"
      | "ambiguous-target"
      | "capture-timeout"
      | "capture-failed";
  };

  ancestors?: { selector: string; classes: string[]; attributes: Record<string, string> }[];
  frame?: { origin: string; pathPrefix: string }[];
  selector?: string;
  tag?: string;
  text?: string;
  context?: string;
  checked?: boolean;
}
/** 录制草稿中的目标描述：协议字段不变，evidence 使用上面的扩展内部形状。 */
export type RecordedTargetDescriptorV3 = Omit<
  import("./generated/types").TargetDescriptorV3,
  "evidence"
> & { evidence?: TargetEvidenceV3 };

export type TransferEffectState = "none" | "committed" | "unknown";
export type TransferCleanupState = "complete" | "failed";

export interface RpcErrorData {
  reason?: RpcErrorReason;
  effect_state?: TransferEffectState;
  phase?: string;
  cleanup_state?: TransferCleanupState;
  [key: string]: unknown;
}

export interface RpcError {
  code: ErrorCode;
  message: string;
  data?: RpcErrorData;
}

export interface RequestFrame {
  id: RpcId;
  method: string;
  params?: unknown;
}

export interface OkResponseFrame {
  id: RpcId;
  result: unknown;
}

export interface ErrResponseFrame {
  id: RpcId;
  error: RpcError;
}

export type ResponseFrame = OkResponseFrame | ErrResponseFrame;

export interface EventFrame {
  event: string;
  payload?: unknown;
}

/** Terminal user action: pages stay open, but the session cannot resume. */
export interface SessionEndedEvent extends EventFrame {
  event: "session.ended";
  payload: {
    session_id: string;
    reason: "user_moved_tab";
    tab_id: number;
  };
}

export type ProtocolFrame = RequestFrame | ResponseFrame | EventFrame;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isRequestFrame(f: unknown): f is RequestFrame {
  return (
    isObject(f) &&
    typeof f.id === "string" &&
    typeof f.method === "string" &&
    !("result" in f) &&
    !("error" in f) &&
    !("event" in f)
  );
}

export function isResponseFrame(f: unknown): f is ResponseFrame {
  if (!isObject(f) || typeof f.id !== "string" || "method" in f || "event" in f) return false;
  if ("result" in f) return !("error" in f);
  return (
    isObject(f.error) &&
    typeof f.error.code === "string" &&
    typeof f.error.message === "string" &&
    (f.error.data === undefined || isObject(f.error.data))
  );
}

export function isEventFrame(f: unknown): f is EventFrame {
  return (
    isObject(f) &&
    typeof f.event === "string" &&
    !("id" in f) &&
    !("method" in f) &&
    !("result" in f) &&
    !("error" in f)
  );
}

export function isProtocolFrame(f: unknown): f is ProtocolFrame {
  return isRequestFrame(f) || isResponseFrame(f) || isEventFrame(f);
}

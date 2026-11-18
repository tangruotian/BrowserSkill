import { type ControllerInfo, controllerColor } from "@/lib/controller-info";
import {
  AGENT_WINDOW_HOME,
  type AgentWindowApi,
  CURRENT_TAB_WORK_HOME,
  type CurrentTabApi,
  type CurrentTabTarget,
  cdpBlockedUrlReason,
  chromeAgentWindowApi,
  chromeCurrentTabApi,
} from "./agent-window";
import { RefStore } from "./ref-store";

export type SessionMode = "agent_window" | "current_tab";

export interface SessionContext {
  /** 普通 Agent 当前观察建立的输入边界；连接、页签、文档任一变化都拒绝旧动作。 */
  browserGuard?: { tabId: number; documentEpoch: number; attachmentId?: string };
  controller?: ControllerInfo;
  /** Incognito sessions cannot borrow user tabs. Absent means a normal window. */
  incognito?: boolean;
  /** Remote connections retain dedicated windows, with explicit page ownership. */
  remote?: boolean;
  sessionId: string;
  mode: SessionMode;
  /** Controlled window id. Kept under the legacy name for existing Agent Window tools. */
  agentWindowId: number;
  /** Fixed target for current-tab sessions; absent for Agent Window sessions. */
  attachedTabId?: number;
  /** Whether startup replaced a restricted active tab with a new work tab. */
  fallbackCreated: boolean;
  refStore: RefStore;
  /** Negotiated once per session; omitted clients retain strict observations. */
  controlPolicy?: "strict" | "target";
  borrowedTabs: Map<number, BorrowedTab>;
  /**
   * Tabs explicitly claimed by the agent because it created them. This
   * includes the Agent Window's home tab and tabs created by `tool.tab_create`.
   * Tabs opened through Chrome UI never enter this set.
   */
  agentCreatedTabs: Set<number>;
  /** Observed same-window popups: controllable, but preserved by session stop. */
  observedTabs?: Set<number>;
  /** Unclassified arrivals and failed external moves must not become implicit tool targets. */
  pendingRoutingTabs?: Set<number>;
  createdAtMs: number;
}

/** Whether this session has explicitly claimed control of `tabId`. */
export function isAgentControlledTab(ctx: SessionContext, tabId: number): boolean {
  // 当前页签模式仅控制绑定目标；Agent Window 另保留上游弹窗归属。
  if (ctx.mode === "current_tab") return ctx.attachedTabId === tabId;
  return (
    ctx.agentCreatedTabs.has(tabId) ||
    ctx.borrowedTabs.has(tabId) ||
    (ctx.observedTabs?.has(tabId) ?? false)
  );
}

export interface BorrowedTabGroupMetadata {
  title?: string;
  color?: chrome.tabGroups.ColorEnum;
  collapsed?: boolean;
}

export interface BorrowedTab {
  tabId: number;
  originalWindowId: number;
  originalIndex: number;
  /** Left-hand neighbor tab ID in the original window at borrow time. */
  leftNeighborTabId?: number;
  /** Right-hand neighbor tab ID in the original window at borrow time. */
  rightNeighborTabId?: number;
  /** Ordered left-hand neighbor tab IDs (closest to farthest) in the original window. */
  leftNeighborTabIds?: number[];
  /** Ordered right-hand neighbor tab IDs (closest to farthest) in the original window. */
  rightNeighborTabIds?: number[];
  /** Original Chrome Tab Group ID (>= 0 when grouped). */
  originalGroupId?: number;
  /** Snapshot of the original Tab Group's properties for recreating single-tab groups. */
  originalGroup?: BorrowedTabGroupMetadata;
  /** Whether the tab was pinned in the original window before borrowing. */
  originalPinned?: boolean;
}

export interface BorrowReservation {
  release(): void;
  commit(entry: BorrowedTab): void;
}

export interface SessionManagerOptions {
  remote?: () => boolean;
  agentWindow?: AgentWindowApi;
  currentTab?: CurrentTabApi;
  now?: () => number;
}

/** Options for starting a session's Agent Window. */
export interface SessionStartOptions {
  /** 明确请求新页签时只借用已有窗口，不附着或检查原活动页的控制权。 */
  newTab?: boolean;
  /** 指定时只能绑定该页签，不能回退活动页或受限页面替代页。 */
  attachTabId?: number;
  /** Defaults to the isolated Agent Window mode for backward compatibility. */
  mode?: SessionMode;
  controller?: ControllerInfo;
  /** Use Chrome's shared incognito browsing session. */
  incognito?: boolean;
  /** Optional Agent Window outer size in CSS pixels. */
  size?: { width: number; height: number };
  /** Background by default; true explicitly opens the window in front. */
  focused?: boolean;
  /** Cancellation for the transactional Agent Window startup sequence. */
  signal?: AbortSignal;
}

export class SessionStartCleanupError extends Error {
  readonly windowId: number;
  readonly startupError: unknown;
  readonly cleanupError: unknown;

  constructor(windowId: number, startupError: unknown, cleanupError: unknown) {
    const startupMessage =
      startupError instanceof Error ? startupError.message : String(startupError);
    const cleanupMessage =
      cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
    super(
      `session_start failed (${startupMessage}) and cleanup of Agent Window ${windowId} failed: ${cleanupMessage}`,
    );
    this.name = "SessionStartCleanupError";
    this.windowId = windowId;
    this.startupError = startupError;
    this.cleanupError = cleanupError;
  }
}

function sessionStartAbortError(): Error {
  const error = new Error("session_start aborted");
  error.name = "AbortError";
  return error;
}

function throwIfSessionStartAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw sessionStartAbortError();
}

/**
 * Owner of all live agent sessions inside the extension.
 *
 * The daemon side has its own `SessionRegistry`; this class is the
 * extension-side mirror that holds the per-session Agent Window id,
 * ref-store, and borrowed-tab table. Tool implementations (M6+) read
 * from here to map a `session_id` back to "which Chrome window /
 * which ref / which borrowed tab".
 *
 * Designed to be unit-testable: chrome.* is injected via `AgentWindowApi`
 * so vitest never touches a real `chrome.windows` object.
 */
export class SessionManager {
  private readonly remote: () => boolean;
  private readonly sessions = new Map<string, SessionContext>();
  /** Contains Agent Windows only; attached user windows must never be treated as isolated. */
  private readonly windowIndex = new Map<number, string>();
  private readonly attachedTabIndex = new Map<number, string>();
  private readonly borrowReservations = new Map<number, string>();
  private readonly expectedWindowClosures = new WeakSet<SessionContext>();
  private readonly agentWindow: AgentWindowApi;
  private readonly currentTab: CurrentTabApi;
  private readonly now: () => number;

  constructor(options: SessionManagerOptions = {}) {
    this.remote = options.remote ?? (() => false);
    this.agentWindow = options.agentWindow ?? chromeAgentWindowApi;
    this.currentTab = options.currentTab ?? chromeCurrentTabApi;
    this.now = options.now ?? Date.now;
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  get(sessionId: string): SessionContext | null {
    return this.sessions.get(sessionId) ?? null;
  }

  isWindowCloseExpected(ctx: SessionContext): boolean {
    return this.expectedWindowClosures.has(ctx);
  }

  /** Mark only the committed window/tab removal stage of session.stop. */
  async withExpectedWindowClose<T>(ctx: SessionContext, close: () => Promise<T>): Promise<T> {
    this.expectedWindowClosures.add(ctx);
    try {
      return await close();
    } finally {
      // Failed teardown must not hide a later user-initiated close.
      this.expectedWindowClosures.delete(ctx);
    }
  }

  findByWindowId(windowId: number): SessionContext | null {
    const id = this.windowIndex.get(windowId);
    return id ? (this.sessions.get(id) ?? null) : null;
  }

  findByTabId(tabId: number): SessionContext | null {
    const id = this.attachedTabIndex.get(tabId);
    return id ? (this.sessions.get(id) ?? null) : null;
  }

  list(): SessionContext[] {
    return Array.from(this.sessions.values());
  }

  /** 改绑/附着共用占用校验；调用方必须在真正改绑时再次检查，不能把预检当预留锁。 */
  assertCurrentTabAvailable(target: CurrentTabTarget, sessionId: string): void {
    const attachedBy = this.attachedTabIndex.get(target.tabId);
    if (attachedBy && attachedBy !== sessionId) {
      throw new Error(`[bh] tab ${target.tabId} is already attached by session ${attachedBy}`);
    }
    const borrowedBy = this.findBorrowingSession(target.tabId, sessionId);
    if (borrowedBy) {
      throw new Error(`[bh] tab ${target.tabId} is borrowed by session ${borrowedBy}`);
    }
    const agentOwner = this.windowIndex.get(target.windowId);
    if (agentOwner) {
      throw new Error(`[bh] current tab belongs to Agent Window owned by session ${agentOwner}`);
    }
  }

  /** Rebind a current-tab session to one newly created tab in the same user window. */
  rebindCurrentTab(sessionId: string, target: CurrentTabTarget): number {
    const ctx = this.sessions.get(sessionId);
    if (!ctx) throw new Error(`[bh] session ${sessionId} does not exist`);
    if (ctx.mode !== "current_tab" || ctx.attachedTabId === undefined) {
      throw new Error(`[bh] session ${sessionId} is not a current-tab session`);
    }
    if (target.windowId !== ctx.agentWindowId) {
      throw new Error(
        `[bh] work tab ${target.tabId} must stay in current window ${ctx.agentWindowId}`,
      );
    }
    this.assertCurrentTabAvailable(target, sessionId);
    const previousTabId = ctx.attachedTabId;
    if (previousTabId === target.tabId) return previousTabId;
    this.attachedTabIndex.delete(previousTabId);
    this.attachedTabIndex.set(target.tabId, sessionId);
    ctx.attachedTabId = target.tabId;
    ctx.refStore.clear();
    return previousTabId;
  }
  invalidateTabRefs(tabId: number): void {
    for (const ctx of this.sessions.values()) ctx.refStore.invalidateTab(tabId);
  }

  remapTabChildFrames(tabId: number, remapped: ReadonlyMap<string, string>): void {
    for (const ctx of this.sessions.values()) {
      ctx.refStore.remapChildFrameSessions(tabId, remapped);
    }
  }

  invalidateTabChildFrames(
    tabId: number,
    stale: { sessionIds: ReadonlySet<string>; frameIds: ReadonlySet<string> },
  ): void {
    for (const ctx of this.sessions.values()) {
      const ownsTab = isAgentControlledTab(ctx, tabId) || Boolean(ctx.observedTabs?.has(tabId));
      ctx.refStore.invalidateChildFrames(tabId, stale, ownsTab);
    }
  }

  /**
   * Forget a tab Chrome has removed, including any uncommitted borrow.
   * Whole-window closures keep committed borrows until the window-removed
   * handler reports which user tabs could not be returned.
   */
  forgetClosedTab(tabId: number, { isWindowClosing = false } = {}): void {
    this.borrowReservations.delete(tabId);
    this.invalidateTabRefs(tabId);
    for (const ctx of this.sessions.values()) {
      ctx.agentCreatedTabs.delete(tabId);
      ctx.observedTabs?.delete(tabId);
      if (!isWindowClosing) ctx.borrowedTabs.delete(tabId);
    }
  }

  /** All kinds of committed control, not just borrowed tabs. */
  findControllingSession(tabId: number): string | null {
    return this.list().find((ctx) => isAgentControlledTab(ctx, tabId))?.sessionId ?? null;
  }

  /** Observation does not follow a page moved out by the browser user. */
  releaseObservedTab(tabId: number): string[] {
    const released: string[] = [];
    for (const ctx of this.sessions.values()) {
      if (ctx.observedTabs?.delete(tabId)) {
        ctx.refStore.invalidateTab(tabId);
        released.push(ctx.sessionId);
      }
    }
    return released;
  }

  /**
   * Look up whether `tabId` is currently borrowed by some *other*
   * session than the one calling. Used by M8 `tab_borrow` to refuse
   * a second borrow on the same Chrome tab, and by `tab_close` to
   * tell apart "user tab" from "another session's borrowed tab"
   * (which we must not allow direct access to).
   *
   * Returns the borrowing session id when applicable, otherwise null.
   */
  findBorrowingSession(tabId: number, currentSessionId: string | null): string | null {
    const attachedBy = this.attachedTabIndex.get(tabId);
    if (attachedBy && attachedBy !== currentSessionId) return attachedBy;
    for (const ctx of this.sessions.values()) {
      if (ctx.sessionId === currentSessionId) continue;
      if (ctx.borrowedTabs.has(tabId)) return ctx.sessionId;
    }
    const reservedBy = this.borrowReservations.get(tabId);
    if (reservedBy && reservedBy !== currentSessionId) return reservedBy;
    return null;
  }

  /**
   * Reserve a tab for `tool.tab_borrow` before the handler performs any
   * awaited Chrome work. This closes the cross-session race between the
   * "is anyone borrowing this tab?" check and the eventual borrowedTabs
   * write after `chrome.tabs.move`.
   */
  tryReserveBorrow(tabId: number, sessionId: string): BorrowReservation | { borrowedBy: string } {
    const borrowedBy =
      this.borrowReservations.get(tabId) ??
      this.findControllingSession(tabId) ??
      this.findBorrowingSession(tabId, sessionId);
    if (borrowedBy) return { borrowedBy };
    this.borrowReservations.set(tabId, sessionId);
    let closed = false;
    const release = () => {
      if (closed) return;
      closed = true;
      if (this.borrowReservations.get(tabId) === sessionId) {
        this.borrowReservations.delete(tabId);
      }
    };
    return {
      release,
      commit: (entry) => {
        if (closed) return;
        const ctx = this.sessions.get(sessionId);
        if (!ctx) {
          release();
          throw new Error(`session ${sessionId} disappeared during tab_borrow`);
        }
        if (this.borrowReservations.get(tabId) !== sessionId) {
          throw new Error(`tab ${tabId} borrow reservation disappeared before commit`);
        }
        ctx.borrowedTabs.set(tabId, entry);
        release();
      },
    };
  }

  /**
   * Spin up a fresh session: open a new Agent Window with an
   * `about:blank` tab and register the context.
   *
   * Returns the created window id so callers can echo it back to the
   * daemon in the `tool.session_start` reply.
   */
  async start(sessionId: string, opts: SessionStartOptions = {}): Promise<SessionContext> {
    if (this.sessions.has(sessionId)) {
      throw new Error(`[bh] session ${sessionId} already exists`);
    }
    throwIfSessionStartAborted(opts.signal);

    // 防止绕过 RPC 校验的内部调用同时携带两种互斥的目标意图。
    if (opts.newTab && (opts.mode !== "current_tab" || opts.attachTabId !== undefined))
      throw new Error("newTab requires current_tab without attachTabId");

    // 远程任务必须经独立窗口和显式借用授权，不能用本地快捷模式接管当前用户页签。
    if (opts.mode === "current_tab" && this.remote()) {
      throw new Error("[bh] remote sessions cannot attach the current user tab; use tab_borrow");
    }

    if (opts.mode === "current_tab") {
      // 附着模式不会创建无痕窗口，不能声称兑现 incognito 隔离。
      if (opts.incognito) throw new Error("incognito is unavailable for current_tab sessions");
      if (opts.attachTabId !== undefined && !this.currentTab.getTab)
        throw new Error("当前执行器不支持精确页签附着");
      const originalTarget =
        opts.attachTabId === undefined
          ? await this.currentTab.getLastFocusedActiveTab()
          : await this.currentTab.getTab!(opts.attachTabId);
      throwIfSessionStartAborted(opts.signal);
      if (!opts.newTab) this.assertCurrentTabAvailable(originalTarget, sessionId);
      let target = originalTarget;
      let fallbackCreated = false;
      let createdTabId: number | null = null;
      try {
        // 显式新建与受限页回退共用事务：只创建一个页签，取消时仅清理本次新建资源。
        // 即使活动页属于其他会话也能新建；绝不抢占它的绑定或启动替代浏览器。
        if (opts.newTab || cdpBlockedUrlReason(originalTarget.url)) {
          if (opts.attachTabId !== undefined)
            throw new Error("明确指定的页签不允许自动化；未创建替代页面");
          if (!this.currentTab.createWorkTab) {
            throw new Error("[bh] current-tab API cannot create a fallback work tab");
          }
          target = await this.currentTab.createWorkTab(
            originalTarget.windowId,
            CURRENT_TAB_WORK_HOME,
          );
          createdTabId = target.tabId;
          fallbackCreated = true;
          throwIfSessionStartAborted(opts.signal);
          if (target.windowId !== originalTarget.windowId) {
            throw new Error(
              `[bh] fallback work tab ${target.tabId} was created outside window ${originalTarget.windowId}`,
            );
          }
          this.assertCurrentTabAvailable(target, sessionId);
        }
        const ctx: SessionContext = {
          sessionId,
          mode: "current_tab",
          controller: this.controllerFor(sessionId, opts.controller),
          agentWindowId: target.windowId,
          attachedTabId: target.tabId,
          fallbackCreated,
          refStore: new RefStore(),
          borrowedTabs: new Map(),
          agentCreatedTabs: new Set(),
          createdAtMs: this.now(),
        };
        this.sessions.set(sessionId, ctx);
        this.attachedTabIndex.set(target.tabId, sessionId);
        return ctx;
      } catch (startupError) {
        if (createdTabId !== null && this.currentTab.removeWorkTab) {
          try {
            await this.currentTab.removeWorkTab(createdTabId);
          } catch (cleanupError) {
            console.warn(`[bh] cleanup of fallback work tab ${createdTabId} failed`, cleanupError);
          }
        }
        throw startupError;
      }
    }

    let windowId: number | null = null;
    const agentCreatedTabs = new Set<number>();
    try {
      const {
        signal: _signal,
        controller: _controller,
        mode: _mode,
        attachTabId: _attachTabId,
        newTab: _newTab,
        ...createOptions
      } = opts;
      const created = await this.agentWindow.create(AGENT_WINDOW_HOME, createOptions);
      windowId = created.windowId;
      for (const tabId of created.initialTabIds) agentCreatedTabs.add(tabId);
      if (opts.incognito && !created.incognito) {
        throw new Error(
          "The browser did not create an incognito Agent Window; session start refused.",
        );
      }
      throwIfSessionStartAborted(opts.signal);
      const homeTabId = await this.agentWindow.ensureActiveTab(
        windowId,
        AGENT_WINDOW_HOME,
        agentCreatedTabs,
      );
      agentCreatedTabs.add(homeTabId);
      throwIfSessionStartAborted(opts.signal);

      const ctx: SessionContext = {
        controller: this.controllerFor(sessionId, opts.controller),
        incognito: created.incognito ?? false,
        ...(this.remote() ? { remote: true } : {}),
        sessionId,
        mode: "agent_window",
        agentWindowId: windowId,
        fallbackCreated: false,
        refStore: new RefStore(),
        borrowedTabs: new Map(),
        // Capture ownership at creation, before initialization can fail.
        // Later tabs remain free until `tab_create` or `tab_borrow` identifies
        // them by their concrete Chrome tab id.
        agentCreatedTabs,
        createdAtMs: this.now(),
      };
      this.sessions.set(sessionId, ctx);
      this.windowIndex.set(windowId, sessionId);
      return ctx;
    } catch (startupError) {
      if (windowId !== null) {
        try {
          await this.agentWindow.remove(windowId);
        } catch (cleanupError) {
          // The daemon may retry stop after a failed startup rollback. Retain
          // the exact window handle until closure is confirmed.
          const pending: SessionContext = {
            controller: this.controllerFor(sessionId, opts.controller),
            incognito: opts.incognito ?? false,
            ...(this.remote() ? { remote: true } : {}),
            sessionId,
            // 启动回滚失败仍属于独立窗口；重试 stop 必须真正关闭它，
            // 不能因模式缺失误当成需要保留用户窗口的 current_tab 会话。
            mode: "agent_window",
            fallbackCreated: false,
            agentWindowId: windowId,
            refStore: new RefStore(),
            borrowedTabs: new Map(),
            agentCreatedTabs,
            createdAtMs: this.now(),
          };
          this.sessions.set(sessionId, pending);
          this.windowIndex.set(windowId, sessionId);
          throw new SessionStartCleanupError(windowId, startupError, cleanupError);
        }
      }
      throw startupError;
    }
  }

  private controllerFor(
    sessionId: string,
    controller?: ControllerInfo,
  ): ControllerInfo | undefined {
    if (!controller) return undefined;
    return {
      ...controller,
      color: controllerColor(
        sessionId,
        controller,
        Array.from(this.sessions.values(), (ctx) => ctx.controller?.color),
      ),
    };
  }

  /**
   * Tear down a session: close its Agent Window and drop the context.
   *
   * `dropOnly = true` skips closing the window — used when the user
   * already closed it manually (M5.4 path) so we don't accidentally
   * close a window that has been re-purposed.
   */
  async stop(
    sessionId: string,
    options: { dropOnly?: boolean } = {},
  ): Promise<SessionContext | null> {
    const ctx = this.sessions.get(sessionId);
    if (!ctx) return null;
    if (ctx.mode === "agent_window" && !options.dropOnly) {
      await this.agentWindow.remove(ctx.agentWindowId);
    }
    if (this.sessions.get(sessionId) === ctx) this.release(sessionId);
    return ctx;
  }

  /** End ownership synchronously, without moving or closing any browser page. */
  release(sessionId: string): SessionContext | null {
    const ctx = this.sessions.get(sessionId);
    if (!ctx) return null;
    this.sessions.delete(sessionId);
    if (ctx.mode === "agent_window") this.windowIndex.delete(ctx.agentWindowId);
    if (ctx.attachedTabId !== undefined) this.attachedTabIndex.delete(ctx.attachedTabId);
    for (const [tabId, owner] of this.borrowReservations) {
      if (owner === sessionId) this.borrowReservations.delete(tabId);
    }
    return ctx;
  }

  /**
   * Best-effort cleanup of every live session (emergency brake / SW
   * shutdown). Returns the set of `session_id`s that were removed.
   */
  async stopAll(options: { dropOnly?: boolean } = {}): Promise<string[]> {
    const ids = Array.from(this.sessions.keys());
    for (const id of ids) {
      await this.stop(id, options);
    }
    return ids;
  }
}

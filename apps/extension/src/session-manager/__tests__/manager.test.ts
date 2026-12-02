import { describe, expect, it, vi } from "vitest";
import type {
  AgentWindowApi,
  AgentWindowCreateOptions,
  AgentWindowCreation,
} from "../agent-window";
import { isAgentControlledTab, SessionManager } from "../manager";

function fakeAgentWindow(): AgentWindowApi & {
  createMock: ReturnType<typeof vi.fn>;
  removeMock: ReturnType<typeof vi.fn>;
  ensureActiveTabMock: ReturnType<typeof vi.fn>;
} {
  let nextId = 100;
  const createMock = vi.fn(async (_url: string, _opts?: AgentWindowCreateOptions) => {
    const id = nextId++;
    return { windowId: id, initialTabIds: [] };
  });
  const removeMock = vi.fn(async (_id: number) => {});
  const ensureActiveTabMock = vi.fn(async (_windowId: number, _url: string) => 0);
  return {
    create: createMock,
    remove: removeMock,
    ensureActiveTab: ensureActiveTabMock,
    createMock,
    removeMock,
    ensureActiveTabMock,
  };
}

describe("SessionManager", () => {
  // 无痕窗口创建与已有页附着是不同目标语义，组合必须在接触用户页签之前拒绝。
  it("rejects current-tab with incognito before reading tabs", async () => {
    const active = vi.fn();
    const sm = new SessionManager({ currentTab: { getLastFocusedActiveTab: active } });
    await expect(sm.start("mixed", { mode: "current_tab", incognito: true })).rejects.toThrow(
      /incognito/,
    );
    expect(active).not.toHaveBeenCalled();
    expect(sm.list()).toEqual([]);
  });

  // 发送消息后活动页已变，精确附着仍必须读取指定页，且不能创建替代页。
  it("attaches the explicit tab without consulting the active tab", async () => {
    const active = vi.fn(async () => ({ tabId: 2, windowId: 1, url: "https://other.test" }));
    const exact = vi.fn(async (tabId: number) => ({
      tabId,
      windowId: 1,
      url: "https://target.test",
    }));
    const sm = new SessionManager({
      currentTab: { getLastFocusedActiveTab: active, getTab: exact },
    });
    expect((await sm.start("exact", { mode: "current_tab", attachTabId: 7 })).attachedTabId).toBe(
      7,
    );
    expect(active).not.toHaveBeenCalled();
    expect(exact).toHaveBeenCalledWith(7);
  });
  it("does not replace an explicitly selected restricted tab", async () => {
    const create = vi.fn();
    const sm = new SessionManager({
      currentTab: {
        getLastFocusedActiveTab: vi.fn(),
        getTab: async (tabId) => ({ tabId, windowId: 1, url: "chrome://settings" }),
        createWorkTab: create,
      },
    });
    await expect(sm.start("restricted", { mode: "current_tab", attachTabId: 7 })).rejects.toThrow(
      "未创建替代",
    );
    expect(create).not.toHaveBeenCalled();
    expect(sm.list()).toHaveLength(0);
  });
  // 保护新增远程连接与本地固定页签模式的交界：拒绝前不得读取或创建用户页签。
  it("rejects remote current-tab attachment before touching user tabs", async () => {
    const aw = fakeAgentWindow();
    const getLastFocusedActiveTab = vi.fn(async () => ({
      tabId: 7,
      windowId: 8,
      url: "https://example.com",
    }));
    const sm = new SessionManager({
      remote: () => true,
      agentWindow: aw,
      currentTab: { getLastFocusedActiveTab },
    });
    await expect(sm.start("remote", { mode: "current_tab" })).rejects.toThrow(
      /remote sessions cannot attach/,
    );
    expect(getLastFocusedActiveTab).not.toHaveBeenCalled();
    expect(aw.createMock).not.toHaveBeenCalled();
    expect(sm.list()).toEqual([]);
  });
  it("records the actual incognito mode on the session", async () => {
    const aw = fakeAgentWindow();
    aw.createMock.mockResolvedValueOnce({ windowId: 100, initialTabIds: [7], incognito: true });
    const sm = new SessionManager({ agentWindow: aw });
    expect((await sm.start("private", { incognito: true })).incognito).toBe(true);
    expect(aw.createMock).toHaveBeenCalledWith("about:blank", {
      incognito: true,
      excludeWindowIds: expect.any(Set),
    });
  });

  it("rolls back a normal window returned for an incognito request before initializing tabs", async () => {
    const aw = fakeAgentWindow();
    const sm = new SessionManager({ agentWindow: aw });
    await expect(sm.start("private", { incognito: true })).rejects.toThrow(
      /did not create an incognito/,
    );
    expect(aw.removeMock).toHaveBeenCalledWith(100);
    expect(aw.ensureActiveTabMock).not.toHaveBeenCalled();
    expect(sm.has("private")).toBe(false);
  });

  it("creates an Agent Window when starting a session", async () => {
    const aw = fakeAgentWindow();
    const sm = new SessionManager({ agentWindow: aw, now: () => 1700000000000 });
    const ctx = await sm.start("aa11");
    expect(aw.createMock).toHaveBeenCalledOnce();
    expect(aw.createMock).toHaveBeenCalledWith("about:blank", {
      excludeWindowIds: expect.any(Set),
    });
    expect(aw.ensureActiveTabMock).toHaveBeenCalledOnce();
    expect(aw.ensureActiveTabMock).toHaveBeenCalledWith(100, "about:blank", expect.any(Set));
    expect(ctx.sessionId).toBe("aa11");
    expect(ctx.mode).toBe("agent_window");
    expect(ctx.agentWindowId).toBe(100);
    expect(ctx.createdAtMs).toBe(1700000000000);
    expect(ctx.refStore.isEmpty()).toBe(true);
    expect(ctx.borrowedTabs.size).toBe(0);
  });
  it("forwards an optional window size when starting a session", async () => {
    const aw = fakeAgentWindow();
    const sm = new SessionManager({ agentWindow: aw });
    const ctx = await sm.start("aa11", { size: { width: 1280, height: 800 } });
    expect(aw.createMock).toHaveBeenCalledWith("about:blank", {
      size: { width: 1280, height: 800 },
      excludeWindowIds: expect.any(Set),
    });
    expect(ctx.agentWindowId).toBe(100);
  });

  it("forwards an explicit unfocused start to the Agent Window", async () => {
    const aw = fakeAgentWindow();
    const sm = new SessionManager({ agentWindow: aw });

    await sm.start("aa11", { focused: false });

    expect(aw.createMock).toHaveBeenCalledWith("about:blank", {
      focused: false,
      excludeWindowIds: expect.any(Set),
    });
  });

  it("indexes the session by sessionId and agent window id", async () => {
    const aw = fakeAgentWindow();
    const sm = new SessionManager({ agentWindow: aw });
    const ctx = await sm.start("aa11");
    expect(sm.has("aa11")).toBe(true);
    expect(sm.get("aa11")).toBe(ctx);
    expect(sm.findByWindowId(ctx.agentWindowId)).toBe(ctx);
    expect(sm.findByWindowId(99999)).toBeNull();
    expect(sm.list().length).toBe(1);
  });

  it("rejects starting the same session twice", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow() });
    await sm.start("aa11");
    await expect(sm.start("aa11")).rejects.toThrow(/already exists/);
  });

  it("removes a newly created Agent Window when startup is aborted", async () => {
    const aw = fakeAgentWindow();
    let resolveCreate: (result: AgentWindowCreation) => void = () => {};
    aw.createMock.mockImplementationOnce(
      () =>
        new Promise<AgentWindowCreation>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const sm = new SessionManager({ agentWindow: aw });
    const controller = new AbortController();
    const pending = sm.start("aa11", { signal: controller.signal });

    controller.abort();
    resolveCreate({ windowId: 777, initialTabIds: [7] });

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(aw.removeMock).toHaveBeenCalledWith(777);
    expect(sm.has("aa11")).toBe(false);
  });

  it("removes an incomplete Agent Window when active-tab setup fails", async () => {
    const aw = fakeAgentWindow();
    aw.ensureActiveTabMock.mockRejectedValueOnce(new Error("tab setup failed"));
    const sm = new SessionManager({ agentWindow: aw });

    await expect(sm.start("aa11")).rejects.toThrow("tab setup failed");

    expect(aw.removeMock).toHaveBeenCalledWith(100);
    expect(sm.has("aa11")).toBe(false);
  });

  it("retains a failed startup window so stop can retry cleanup", async () => {
    const aw = fakeAgentWindow();
    aw.ensureActiveTabMock.mockRejectedValueOnce(new Error("tab setup failed"));
    aw.removeMock.mockRejectedValueOnce(new Error("window removal denied"));
    const sm = new SessionManager({ agentWindow: aw });

    await expect(sm.start("aa11")).rejects.toMatchObject({
      name: "SessionStartCleanupError",
      windowId: 100,
      message: expect.stringMatching(/cleanup of Agent Window 100 failed.*window removal denied/),
    });
    expect(sm.has("aa11")).toBe(true);
    expect(sm.findByWindowId(100)?.sessionId).toBe("aa11");
    await sm.stop("aa11");
    expect(aw.removeMock).toHaveBeenCalledTimes(2);
    expect(sm.has("aa11")).toBe(false);
    expect(sm.findByWindowId(100)).toBeNull();
  });

  it("stop() closes the Agent Window and forgets the session", async () => {
    const aw = fakeAgentWindow();
    const sm = new SessionManager({ agentWindow: aw });
    const ctx = await sm.start("aa11");
    const removed = await sm.stop("aa11");
    expect(removed).toBe(ctx);
    expect(aw.removeMock).toHaveBeenCalledWith(ctx.agentWindowId);
    expect(sm.has("aa11")).toBe(false);
    expect(sm.findByWindowId(ctx.agentWindowId)).toBeNull();
  });

  it("stop({ dropOnly: true }) skips the chrome.windows.remove call", async () => {
    const aw = fakeAgentWindow();
    const sm = new SessionManager({ agentWindow: aw });
    await sm.start("aa11");
    await sm.stop("aa11", { dropOnly: true });
    expect(aw.removeMock).not.toHaveBeenCalled();
    expect(sm.has("aa11")).toBe(false);
  });

  it("attaches the last-focused active tab without creating a window", async () => {
    const aw = fakeAgentWindow();
    const currentTab = {
      getLastFocusedActiveTab: vi.fn(async () => ({ windowId: 55, tabId: 77 })),
    };
    const sm = new SessionManager({ agentWindow: aw, currentTab, now: () => 1700000000000 });

    const ctx = await sm.start("aa11", { mode: "current_tab" });

    expect(currentTab.getLastFocusedActiveTab).toHaveBeenCalledOnce();
    expect(aw.createMock).not.toHaveBeenCalled();
    expect(ctx).toMatchObject({
      sessionId: "aa11",
      mode: "current_tab",
      agentWindowId: 55,
      attachedTabId: 77,
      createdAtMs: 1700000000000,
    });
    expect(sm.findByWindowId(55)).toBeNull();
    expect(sm.findByTabId(77)).toBe(ctx);
  });

  it("creates and binds a work tab when the current tab has a restricted URL", async () => {
    const aw = fakeAgentWindow();
    const currentTab = {
      getLastFocusedActiveTab: vi.fn(async () => ({
        windowId: 55,
        tabId: 77,
        url: "chrome://extensions/",
      })),
      createWorkTab: vi.fn(async () => ({
        windowId: 55,
        tabId: 88,
        url: "about:blank",
      })),
      removeWorkTab: vi.fn(async () => {}),
    };
    const sm = new SessionManager({ agentWindow: aw, currentTab });

    const ctx = await sm.start("aa11", { mode: "current_tab" });

    expect(currentTab.createWorkTab).toHaveBeenCalledWith(55, "about:blank");
    expect(currentTab.removeWorkTab).not.toHaveBeenCalled();
    expect(ctx).toMatchObject({
      mode: "current_tab",
      agentWindowId: 55,
      attachedTabId: 88,
      fallbackCreated: true,
    });
    expect(sm.findByTabId(77)).toBeNull();
    expect(sm.findByTabId(88)).toBe(ctx);
  });

  it("claims only the current target after rebinding and forgetting unrelated tabs", async () => {
    const sm = new SessionManager({
      agentWindow: fakeAgentWindow(),
      currentTab: { getLastFocusedActiveTab: async () => ({ windowId: 55, tabId: 77 }) },
    });
    const ctx = await sm.start("aa11", { mode: "current_tab" });
    expect(isAgentControlledTab(ctx, 77)).toBe(true);
    expect(isAgentControlledTab(ctx, 78)).toBe(false);
    ctx.agentCreatedTabs.add(78);
    sm.rebindCurrentTab("aa11", { windowId: 55, tabId: 78 });
    expect(isAgentControlledTab(ctx, 77)).toBe(false);
    expect(isAgentControlledTab(ctx, 78)).toBe(true);
    sm.forgetClosedTab(77);
    expect(sm.get("aa11")).toBe(ctx);
  });

  it("stopping an attached session preserves the user's tab and window", async () => {
    const aw = fakeAgentWindow();
    const sm = new SessionManager({
      agentWindow: aw,
      currentTab: { getLastFocusedActiveTab: async () => ({ windowId: 55, tabId: 77 }) },
    });
    await sm.start("aa11", { mode: "current_tab" });

    await sm.stop("aa11");

    expect(aw.removeMock).not.toHaveBeenCalled();
    expect(sm.findByTabId(77)).toBeNull();
  });

  it("rejects attaching a tab already controlled by another session", async () => {
    const currentTab = { getLastFocusedActiveTab: async () => ({ windowId: 55, tabId: 77 }) };
    const sm = new SessionManager({ agentWindow: fakeAgentWindow(), currentTab });
    await sm.start("aa11", { mode: "current_tab" });

    await expect(sm.start("bb22", { mode: "current_tab" })).rejects.toThrow(
      /already attached by session aa11/,
    );
  });

  it("treats an attached tab as reserved from other sessions", async () => {
    const sm = new SessionManager({
      agentWindow: fakeAgentWindow(),
      currentTab: { getLastFocusedActiveTab: async () => ({ windowId: 55, tabId: 77 }) },
    });
    await sm.start("aa11", { mode: "current_tab" });

    expect(sm.findBorrowingSession(77, "bb22")).toBe("aa11");
    expect(sm.findBorrowingSession(77, "aa11")).toBeNull();
  });

  it("stopAll() drops every session and returns their ids", async () => {
    const aw = fakeAgentWindow();
    const sm = new SessionManager({ agentWindow: aw });
    await sm.start("aa11");
    await sm.start("bb22");
    const dropped = await sm.stopAll();
    expect(dropped.sort()).toEqual(["aa11", "bb22"]);
    expect(sm.list()).toEqual([]);
  });

  describe("explicit tab claims", () => {
    it("claims the exact home tab returned by AgentWindowApi", async () => {
      const sm = new SessionManager({ agentWindow: fakeAgentWindow() });
      const ctx = await sm.start("aa11");
      expect(ctx.agentCreatedTabs).toEqual(new Set([0]));
      expect(isAgentControlledTab(ctx, 0)).toBe(true);
    });

    it("keeps every other tab free without classification state", async () => {
      const sm = new SessionManager({ agentWindow: fakeAgentWindow() });
      const ctx = await sm.start("aa11");
      expect(isAgentControlledTab(ctx, 99)).toBe(false);
      expect(ctx).not.toHaveProperty("userTabs");
      expect(ctx).not.toHaveProperty("pendingAgentTabCount");
    });

    it("treats a committed borrow as an explicit claim", async () => {
      const sm = new SessionManager({ agentWindow: fakeAgentWindow() });
      const ctx = await sm.start("aa11");
      const reservation = sm.tryReserveBorrow(42, ctx.sessionId);
      if ("borrowedBy" in reservation) throw new Error("unexpected borrow conflict");
      reservation.commit({ tabId: 42, originalWindowId: 7, originalIndex: 3 });
      expect(isAgentControlledTab(ctx, 42)).toBe(true);
    });

    it("forgets an agent-created tab after Chrome removes it", async () => {
      const sm = new SessionManager({ agentWindow: fakeAgentWindow() });
      const ctx = await sm.start("aa11");
      ctx.agentCreatedTabs.add(42);
      (ctx.temporaryInputTabs ??= new Set()).add(42);
      sm.forgetClosedTab(42);
      expect(ctx.agentCreatedTabs.has(42)).toBe(false);
      expect(ctx.temporaryInputTabs?.has(42)).toBe(false);
      expect(isAgentControlledTab(ctx, 0)).toBe(true);
    });

    it("forgets closed borrows idempotently without affecting other tabs or sessions", async () => {
      const sm = new SessionManager({ agentWindow: fakeAgentWindow() });
      const a = await sm.start("aa11");
      const b = await sm.start("bb22");
      a.borrowedTabs.set(42, { tabId: 42, originalWindowId: 7, originalIndex: 0 });
      a.borrowedTabs.set(43, { tabId: 43, originalWindowId: 7, originalIndex: 1 });
      b.borrowedTabs.set(44, { tabId: 44, originalWindowId: 8, originalIndex: 0 });

      sm.forgetClosedTab(42);
      sm.forgetClosedTab(42);
      sm.forgetClosedTab(999);

      expect(isAgentControlledTab(a, 42)).toBe(false);
      expect(sm.findBorrowingSession(42, null)).toBeNull();
      expect([...a.borrowedTabs.keys()]).toEqual([43]);
      expect([...b.borrowedTabs.keys()]).toEqual([44]);
      expect(sm.list()).toHaveLength(2);
    });

    it("prevents an in-flight borrow from reclaiming a closed tab", async () => {
      const sm = new SessionManager({ agentWindow: fakeAgentWindow() });
      const ctx = await sm.start("aa11");
      const reservation = sm.tryReserveBorrow(42, ctx.sessionId);
      if ("borrowedBy" in reservation) throw new Error("unexpected borrow conflict");

      sm.forgetClosedTab(42);

      expect(() =>
        reservation.commit({ tabId: 42, originalWindowId: 7, originalIndex: 0 }),
      ).toThrow(/reservation disappeared/);
      reservation.release();
      expect(sm.findBorrowingSession(42, null)).toBeNull();
      expect(ctx.borrowedTabs.has(42)).toBe(false);
    });
  });

  describe("findBorrowingSession", () => {
    it("returns null when no session has borrowed the tab", async () => {
      const sm = new SessionManager({ agentWindow: fakeAgentWindow() });
      await sm.start("aa11");
      expect(sm.findBorrowingSession(42, "aa11")).toBeNull();
      expect(sm.findBorrowingSession(42, null)).toBeNull();
    });

    it("ignores borrows held by the calling session itself", async () => {
      const sm = new SessionManager({ agentWindow: fakeAgentWindow() });
      const ctx = await sm.start("aa11");
      ctx.borrowedTabs.set(42, { tabId: 42, originalWindowId: 7, originalIndex: 3 });
      expect(sm.findBorrowingSession(42, "aa11")).toBeNull();
    });

    it("reports the borrowing session id when a different session holds the tab", async () => {
      const sm = new SessionManager({ agentWindow: fakeAgentWindow() });
      const a = await sm.start("aa11");
      await sm.start("bb22");
      a.borrowedTabs.set(42, { tabId: 42, originalWindowId: 7, originalIndex: 3 });
      expect(sm.findBorrowingSession(42, "bb22")).toBe("aa11");
      // currentSessionId=null asks "is anyone borrowing this tab?"
      expect(sm.findBorrowingSession(42, null)).toBe("aa11");
    });
  });
});

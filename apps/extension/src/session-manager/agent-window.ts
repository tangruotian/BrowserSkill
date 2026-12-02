/**
 * Wrapper around `chrome.windows.*` for creating / closing the
 * dedicated Agent Window each session owns.
 *
 * Kept behind an interface so the SessionManager can be unit-tested
 * with a fake chrome.windows implementation (see
 * `__tests__/manager.test.ts`).
 */

export interface AgentWindowApi {
  create(url: string, opts?: AgentWindowCreateOptions): Promise<AgentWindowCreation>;
  remove(windowId: number): Promise<void>;
  /**
   * Guarantee the Agent Window has an active, CDP-navigable tab.
   * `chrome://` pages (including the New Tab page) reject `Page.navigate`,
   * so sessions bootstrap with `about:blank` instead.
   *
   * Resolves with the id of the activated (or newly created) tab, so callers
   * can track the session's home tab without re-querying Chrome.
   */
  ensureActiveTab(windowId: number, url: string, ownedTabIds: ReadonlySet<number>): Promise<number>;
}

/** Resource identities captured from the creation result, before initialization. */
export interface AgentWindowCreation {
  windowId: number;
  initialTabIds: number[];
  incognito?: boolean;
}

/** Fixed browser tab selected when a session attaches to the current tab. */
export interface CurrentTabTarget {
  windowId: number;
  tabId: number;
  url?: string;
}

/** Browser lookup kept injectable so current-tab startup is unit-testable. */
export interface CurrentTabApi {
  /** 按浏览器真实 ID 读取页签，不激活、不导航、不创建替代页。旧测试替身可缺省。 */
  getTab?(tabId: number): Promise<CurrentTabTarget>;
  getLastFocusedActiveTab(): Promise<CurrentTabTarget>;
  createWorkTab?(windowId: number, url: string): Promise<CurrentTabTarget>;
  removeWorkTab?(tabId: number): Promise<void>;
}

/** Creation hints for a new Agent Window. */
export interface AgentWindowCreateOptions {
  /** Optional outer size in CSS pixels. */
  size?: { width: number; height: number };
  /** Background by default; explicit viewing and human help may take focus. */
  focused?: boolean;
  /** Start background Agent Windows minimized so they never paint a normal frame. */
  minimized?: boolean;
  /** Use Chrome's shared incognito browsing session. */
  incognito?: boolean;
  /** Live or initializing Agent Windows that must never donate a seed tab. */
  excludeWindowIds?: ReadonlySet<number>;
}

/** Initial tab URL for every new session's Agent Window. */
export const AGENT_WINDOW_HOME = "about:blank";
/** CDP-accessible bootstrap page used when a current tab is restricted. */
export const CURRENT_TAB_WORK_HOME = "about:blank";

const CDP_BLOCKED_PROTOCOLS = new Set([
  "chrome:",
  "chrome-extension:",
  "chrome-search:",
  "chrome-untrusted:",
  "devtools:",
  "file:",
  "view-source:",
  "edge:",
  "brave:",
  "vivaldi:",
  "opera:",
]);

/** Return the blocked URL scheme, or null when page CDP may attach. */
export function cdpBlockedUrlReason(url: string | undefined): string | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (CDP_BLOCKED_PROTOCOLS.has(parsed.protocol)) return parsed.protocol;
  if (parsed.protocol === "about:" && parsed.pathname !== "blank") return "about:";
  if (
    parsed.protocol === "https:" &&
    (parsed.hostname === "chromewebstore.google.com" ||
      (parsed.hostname === "chrome.google.com" && parsed.pathname.startsWith("/webstore")))
  ) {
    return "chrome_web_store";
  }
  return null;
}

async function isLinuxPlatform(): Promise<boolean> {
  if (typeof chrome === "undefined" || typeof chrome.runtime?.getPlatformInfo !== "function") {
    return false;
  }
  const info = await chrome.runtime.getPlatformInfo().catch(() => undefined);
  return info?.os === "linux";
}

export const chromeAgentWindowApi: AgentWindowApi = {
  async create(url: string, opts: AgentWindowCreateOptions = {}): Promise<AgentWindowCreation> {
    if (opts.incognito && !(await chrome.extension.isAllowedIncognitoAccess())) {
      throw new Error(
        "Incognito access is disabled. Open chrome://extensions → BrowserSkill → Details → Allow in incognito, then retry.",
      );
    }
    const focused = opts.focused ?? false;
    const minimized = !focused && Boolean(opts.minimized);
    const incognito = opts.incognito ?? false;
    const size = opts.size ? { width: opts.size.width, height: opts.size.height } : {};
    // On Linux/X11, `chrome.windows.create({ focused: false, url })` runs `Navigate()`
    // on an empty window (`kShowWindow` -> `X11Window::Show(false)`) before reaching
    // `ShowInactive()`, stealing X11 focus. Moving a pre-created inactive tab via
    // `tabId` skips `Navigate()` so `ShowInactive()` maps with `_NET_WM_USER_TIME=0`.
    let seedTabId: number | undefined;
    if (
      !focused &&
      typeof chrome.windows.getAll === "function" &&
      typeof chrome.tabs?.create === "function" &&
      (await isLinuxPlatform())
    ) {
      const windows = await chrome.windows.getAll({ windowTypes: ["normal"] }).catch(() => []);
      const candidates = windows.filter(
        (w) =>
          typeof w.id === "number" &&
          Boolean(w.incognito) === incognito &&
          !opts.excludeWindowIds?.has(w.id),
      );
      const donor = candidates.find((w) => w.focused) ?? candidates[0];
      if (typeof donor?.id === "number") {
        const seeded = await chrome.tabs
          .create({ windowId: donor.id, url, active: false })
          .catch(() => undefined);
        if (typeof seeded?.id === "number") seedTabId = seeded.id;
      }
    }
    let win: chrome.windows.Window | undefined;
    try {
      // Chromium rejects combining `state: "minimized"` with `width`/`height` on
      // `windows.create`. Create unsized background windows directly minimized, and
      // transition sized background windows immediately after creation.
      win = await chrome.windows.create({
        type: "normal",
        focused,
        ...(minimized && !opts.size ? { state: "minimized" } : {}),
        incognito,
        ...(seedTabId !== undefined ? { tabId: seedTabId } : { url }),
        ...size,
      });
      if (typeof win?.id !== "number") {
        throw new Error("[bh] chrome.windows.create returned no window id");
      }
    } catch (err) {
      if (seedTabId !== undefined) {
        await chrome.tabs?.remove?.(seedTabId).catch(() => {});
      }
      throw err;
    }
    if (minimized && opts.size && typeof chrome.windows.update === "function") {
      try {
        await chrome.windows.update(win.id, { state: "minimized" });
      } catch (err) {
        await chrome.windows.remove?.(win.id).catch(() => {});
        throw err;
      }
    }
    const tabIds = (win.tabs ?? []).flatMap((tab) => (typeof tab.id === "number" ? [tab.id] : []));
    return {
      windowId: win.id,
      incognito: win.incognito,
      initialTabIds: tabIds.length > 0 || seedTabId === undefined ? tabIds : [seedTabId],
    };
  },
  async remove(windowId: number): Promise<void> {
    // Callers decide whether a missing/failed removal is benign. In
    // particular, transactional session-start cleanup must be able to
    // surface a window it could not remove instead of reporting a false
    // cancellation success while the Agent Window remains open.
    await chrome.windows.remove(windowId);
  },
  async ensureActiveTab(
    windowId: number,
    url: string,
    ownedTabIds: ReadonlySet<number>,
  ): Promise<number> {
    const tabs = await chrome.tabs.query({ windowId });
    // A user may have opened a tab while window initialization was pending.
    // Reuse only a tab whose identity came from our creation result.
    const first = tabs.find((t) => t.id !== undefined && ownedTabIds.has(t.id));
    if (first?.id !== undefined) {
      if (!first.active) {
        await chrome.tabs.update(first.id, { active: true });
      }
      return first.id;
    }
    // Creating an active tab directly in a background window steals OS window focus on macOS Chromium.
    const created = await chrome.tabs.create({ windowId, url, active: false });
    if (typeof created?.id !== "number") {
      throw new Error("[bh] chrome.tabs.create returned no tab id");
    }
    try {
      await chrome.tabs.update(created.id, { active: true });
    } catch (err) {
      await chrome.tabs.remove(created.id).catch(() => {});
      throw err;
    }
    return created.id;
  },
};

export const chromeCurrentTabApi: CurrentTabApi = {
  async getTab(tabId: number): Promise<CurrentTabTarget> {
    const tab = await chrome.tabs.get(tabId);
    if (tab.id !== tabId || typeof tab.windowId !== "number") throw new Error("目标页签已失效");
    return { tabId, windowId: tab.windowId, url: tab.url ?? tab.pendingUrl };
  },
  async getLastFocusedActiveTab(): Promise<CurrentTabTarget> {
    const win = await chrome.windows.getLastFocused({
      populate: true,
      windowTypes: ["normal"],
    });
    if (typeof win.id !== "number") {
      throw new Error("[bh] chrome.windows.getLastFocused returned no window id");
    }
    const tab = win.tabs?.find((candidate) => candidate.active && typeof candidate.id === "number");
    if (!tab || typeof tab.id !== "number") {
      throw new Error(`[bh] no active tab in last-focused window ${win.id}`);
    }
    return { windowId: win.id, tabId: tab.id, url: tab.url ?? tab.pendingUrl };
  },
  async createWorkTab(windowId: number, url: string): Promise<CurrentTabTarget> {
    const tab = await chrome.tabs.create({ windowId, url, active: true });
    if (typeof tab.id !== "number") {
      throw new Error("[bh] chrome.tabs.create returned no tab id");
    }
    return {
      windowId: typeof tab.windowId === "number" ? tab.windowId : windowId,
      tabId: tab.id,
      url: tab.url ?? tab.pendingUrl ?? url,
    };
  },
  async removeWorkTab(tabId: number): Promise<void> {
    await chrome.tabs.remove(tabId);
  },
};

/* 历史条目在新标签打开
 *
 * 作用：点「历史」菜单、历史侧栏、库（历史）里的条目时，在新标签打开，
 *       不再替换当前标签页。
 *
 * 原理：上述三类界面最终都走 PlacesUIUtils.openNodeWithEvent -> _openNodeIn，
 *       这里在 openNodeWithEvent 执行期间把 _openNodeIn 的 where 从 current 升为 tab。
 *       书签节点不处理（原本由 browser.tabs.loadBookmarksInTabs 负责），
 *       文件夹、javascript: 条目、最近关闭的标签页也都不动。
 *
 * 例外：当前标签是空白标签（tab.isEmpty：空白页 URL 且没有前进/后退记录，
 *       含 about:blank、新标签页）时，就地打开替换它，不再多开一个标签。
 *       这条和 Firefox 给书签用的规则一致。
 */
(function () {
  "use strict";

  const RESULT_TYPE_URI = 0; // Ci.nsINavHistoryResultNode.RESULT_TYPE_URI

  // 取 PlacesUIUtils 单例：优先用浏览器窗口上已挂好的全局（不同版本模块 URI 不一样，
  // 160 是 moz-src:///browser/…，老版本是 resource:///modules/…，直接读全局最稳）。
  function findPUIU() {
    try {
      if (window.PlacesUIUtils) {
        return window.PlacesUIUtils;
      }
    } catch (e) {
      // 忽略
    }
    try {
      for (const win of Services.wm.getEnumerator("navigator:browser")) {
        if (win.PlacesUIUtils) {
          return win.PlacesUIUtils;
        }
      }
    } catch (e) {
      // 忽略
    }
    for (const uri of [
      "moz-src:///browser/components/places/PlacesUIUtils.sys.mjs",
      "resource:///modules/PlacesUIUtils.sys.mjs",
      "resource:///modules/PlacesUIUtils.jsm",
    ]) {
      try {
        const mod = ChromeUtils.importESModule(uri);
        if (mod && mod.PlacesUIUtils) {
          return mod.PlacesUIUtils;
        }
      } catch (e) {
        // 换下一个路径
      }
    }
    return null;
  }

  const PUIU = findPUIU();
  if (!PUIU) {
    console.error("[历史新标签] 未找到 PlacesUIUtils，脚本未生效");
    return;
  }
  if (PUIU.__historyOpenInNewTab) {
    return;
  }
  PUIU.__historyOpenInNewTab = true;

  // 只认「纯历史条目」：URI 类型、非书签、非 javascript:
  function isPlainHistoryNode(node) {
    try {
      if (!node || node.type !== RESULT_TYPE_URI) {
        return false;
      }
      if (node.itemId !== -1 && node.itemId != null) {
        return false;
      }
      if (node.bookmarkGuid) {
        return false;
      }
      if (!node.uri || String(node.uri).startsWith("javascript:")) {
        return false;
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  const origOpenNodeWithEvent = PUIU.openNodeWithEvent;

  PUIU.openNodeWithEvent = function (aNode, aEvent) {
    const self = this;
    const origOpenNodeIn = self._openNodeIn;
    self._openNodeIn = function (node, where, win, opts) {
      if (where === "current" && isPlainHistoryNode(node)) {
        where = "tab";
        // 只有当前是空白标签时才就地替换，其余一律新标签
        try {
          const tab = win && win.gBrowser && win.gBrowser.selectedTab;
          if (tab && tab.isEmpty) {
            where = "current";
          }
        } catch (e) {
          // 判断不了就按新标签处理
        }
      }
      return origOpenNodeIn.call(this, node, where, win, opts);
    };
    try {
      return origOpenNodeWithEvent.apply(self, arguments);
    } finally {
      self._openNodeIn = origOpenNodeIn;
    }
  };

  /* ============ 新版侧栏「历史」页 ============
   * 侧栏历史页不复用 Places 的点击逻辑，它自己走
   * navigateToLink(e, url, { forceNewTab: false }) -> openTrustedLinkIn(url, "current")，
   * 所以上面的补丁管不到它。这里改写该页面的 handleNavigateToLink：
   * 当前标签不是空白时，把这一轮的 openTrustedLinkIn("current") 提升为 "tab"。
   */
  function patchSidebarHistory(win) {
    const sb = win.document && win.document.getElementById("sidebar");
    if (!sb) {
      return;
    }

    const attempt = () => {
      let docWin = null;
      try {
        docWin = sb.contentWindow;
      } catch (e) {
        return false;
      }
      let ctor = null;
      try {
        ctor = docWin && docWin.customElements && docWin.customElements.get("sidebar-history");
      } catch (e) {
        return false;
      }
      if (!ctor || !ctor.prototype || !ctor.prototype.handleNavigateToLink) {
        return false;
      }
      if (ctor.prototype.__historyNewTabPatched) {
        return true;
      }

      const origNav = ctor.prototype.handleNavigateToLink;
      ctor.prototype.handleNavigateToLink = function (event) {
        let url = null;
        let blankTab = true;
        try {
          const row = (event.detail && event.detail.item) || event.originalTarget;
          url = row && row.url;
          const tab = win.gBrowser && win.gBrowser.selectedTab;
          blankTab = !!(tab && tab.isEmpty);
        } catch (e) {
          blankTab = true;
        }
        if (!url || blankTab) {
          return origNav.apply(this, arguments);
        }
        const origOpen = win.openTrustedLinkIn;
        win.openTrustedLinkIn = function (u, where, opts) {
          if (where === "current") {
            where = "tab";
          }
          return origOpen.call(this, u, where, opts);
        };
        try {
          return origNav.apply(this, arguments);
        } finally {
          win.openTrustedLinkIn = origOpen;
        }
      };
      ctor.prototype.__historyNewTabPatched = true;
      return true;
    };

    if (!sb.__historyNewTabHooked) {
      sb.__historyNewTabHooked = true;
      sb.addEventListener("load", attempt, true);
    }
    if (attempt()) {
      return;
    }
    let tries = 0;
    const timer = win.setInterval(() => {
      if (attempt() || ++tries > 40) {
        win.clearInterval(timer);
      }
    }, 500);
  }

  /* ============ 菜单栏「历史」菜单 ============
   * 这个菜单的条目走 HistoryMenu._onCommand（browser-places.js）：
   * 它不碰 Places，直接 openUILink(uri, event)，而 openUILink 内部用的是
   * 模块作用域的 openLinkIn，window 上的同名属性改不动它。
   * 所以直接改写 HistoryMenu.prototype._onCommand：
   * 当前标签不是空白时用 openLinkIn(uri, "tab") 打开，其余交回原实现。
   */
  function patchHistoryMenu(win) {
    let HM = null;
    try {
      HM = typeof HistoryMenu === "function" ? HistoryMenu : null;
    } catch (e) {
      HM = null;
    }
    if (!HM || !HM.prototype || typeof HM.prototype._onCommand !== "function") {
      return;
    }
    if (HM.prototype.__historyNewTabPatched) {
      return;
    }

    const origCommand = HM.prototype._onCommand;
    HM.prototype._onCommand = function (aEvent) {
      try {
        const node = aEvent && aEvent.target && aEvent.target._placesNode;
        const tab = win.gBrowser && win.gBrowser.selectedTab;
        if (node && node.type === RESULT_TYPE_URI && !(tab && tab.isEmpty)) {
          try {
            if (!win.PrivateBrowsingUtils.isWindowPrivate(win)) {
              win.PlacesUIUtils.markPageAsTyped(node.uri);
            }
          } catch (e) {
            // 忽略
          }
          win.openLinkIn(node.uri, "tab", {
            ignoreAlt: true,
            triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
          });
          return undefined;
        }
      } catch (e) {
        // 出错就走原逻辑
      }
      return origCommand.apply(this, arguments);
    };
    HM.prototype.__historyNewTabPatched = true;
  }

  patchSidebarHistory(window);
  patchHistoryMenu(window);
  try {
    for (const w of Services.wm.getEnumerator("navigator:browser")) {
      patchSidebarHistory(w);
      patchHistoryMenu(w);
    }
  } catch (e) {
    // 忽略
  }
  try {
    Services.obs.addObserver(
      {
        observe(subject, topic) {
          if (topic !== "domwindowopened") {
            return;
          }
          const w = subject;
          w.addEventListener(
            "load",
            () => {
              patchSidebarHistory(w);
              patchHistoryMenu(w);
            },
            { once: true }
          );
        },
      },
      "domwindowopened"
    );
  } catch (e) {
    // 忽略
  }
})();

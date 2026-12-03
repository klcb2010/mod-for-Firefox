// ==UserScript==
// @name           标签页快捷右键
// @namespace      userChromeJS
// @version        1.3.0
// @description    标签页右键五项平铺 + 双击锁定/保护标签 + 悬停切换标签页 + 链接右键复制地址/文本（TMP 精简移植）
// ==/UserScript==

/*
 * 移植自 Tab Mix Plus 的三项行为 + 三个旧扩展的菜单项：
 *   1. 标签页右键五项平铺（复制地址 / 复制标题 / 关闭左侧 / 关闭右侧 / 关闭其他）
 *   2. 双击标签页 = 锁定/解锁（锁定后无法关闭，等同 TMP dblClickTab 动作）
 *   3. 鼠标悬停标签页 = 切换（TMP mouseOverSelect，默认延迟 250ms）
 *
 * 已按 Firefox 160 源码核对：
 *   - #tabContextMenu 末尾是 layout 的 open 区，外来菜单项尾插不会触发校验报错；
 *   - TabClose 事件已不可取消，故锁定改用拦截 gBrowser.removeTab（所有关闭入口都走这里）；
 *   - 锁定状态用 SessionStore.setCustomTabValue 跟随会话保存。
 */

/*  ⚠ 已知行为与潜在问题（动手改之前先读这一段，都是刻意为之或有坑的地方）
 *
 *  1. 锁定后没有任何强制关闭入口 —— 这是刻意设计。
 *     gBrowser.removeTab 被打补丁拦截，Ctrl+W / 中键 / 关闭按钮 / 右键关闭全部
 *     都会让标签闪红并拒绝关闭。要解除只能双击该标签解锁。
 *     （代码里 options.tabquickForce 分支目前没有调用方，留给"Alt+点击强制关闭"这类扩展用。）
 *
 *  2. 会写 pref：browser.tabs.hoverPreview.enabled = false
 *     （见 applyHoverPreviewPref，只在脚本加载时执行一次，不还原）。
 *     哪天删掉本脚本，Firefox 自带的标签悬停预览不会自动回来，要去 about:config 手动改。
 *
 *  3. CONFIG.hideOtherTabMenuItems = true 会隐藏 tabContextMenu 里【所有】非本脚本的项。
 *     除了 Firefox 原生项，还包括任何扩展 / 其它 userChrome 脚本往标签页右键加的项。
 *     以后装了"标签页右键增强"类扩展，那些菜单不会出现 —— 不要以为扩展坏了。
 *
 *  4. 锁定依赖 patch gBrowser.removeTab 这个实例方法。
 *     Firefox 大版本升级若改了关闭调用链（例如内部改成直调、或换 API），
 *     锁定会【静默失效】：不报错，但标签能正常关掉。
 *     升级后自查：锁住一个标签 → Ctrl+W，应该闪红不关。
 *
 *  5. 会话持久化走 SessionStore.setCustomTabValue（自定义键 tabquick-locked）。
 *     tab 还没进会话（linkedBrowser.permanentKey 为空）时，该调用静默失败且不抛异常，
 *     所以 persistLock 用"写失败就重试"（最多 10 次 × 150ms）实现。
 *     历史上"锁了重启就丢"多半是这里，不是徽章的问题。
 *
 *  6. importESModule("moz-src:///browser/...") 是 Firefox 133+ 的新路径。
 *     回退到 128 等旧版会 import 失败 → SessionStore 为 null → persistLock 变空操作
 *     （锁定仍生效，只是不跨重启保存）。
 *
 *  7. 悬停切换 / 右键菜单都活在浏览器 UI 主线程上。
 *     热路径（mouseover，每秒几十次）已把 findTab 的全表遍历换成 element.closest。
 *     以后往里加逻辑时，不要在 mouseover 里遍历 gBrowser.tabs，那会随标签数线性变慢。
 *
 *  8. 徽章（小锁）插在 .tab-content 里；标签 DOM 尚未就绪时 addBadge 会返回 false，
 *     由 ensureBadge 定时重试。若某天锁生效但看不见锁，先查这里。
 *
 *  9. 样式：徽章 / 闪红注册在 AGENT_SHEET，覆盖菜单 260px 宽度上限的那条注册在 USER_SHEET。
 *     如果 userChrome.css 里有 .tab-label 的 !important 颜色，会压过闪红的 #e5484d；
 *     把 CSS 常量里那条挪到 USER_SHEET 可解。
 *
 * 10. CONFIG.menuPosition 三档：top / beforeClose / bottom。
 *     改动后若菜单第一次弹出时位置发飘，是 placeMenu 在 popupshowing 阶段搬 DOM 所致，
 *     关掉再开一次即正常，不影响功能。
 */

(function () {
  "use strict";

  /* ================= 可调配置 ================= */
  const CONFIG = {
    menuPosition: "top",        // "top" 菜单最上方 / "beforeClose" 关闭标签页之前 / "bottom" 菜单末尾
    dblclickLock: true,         // 双击标签页 → 锁定/解锁
    hoverSwitch: true,          // 悬停切换标签页
    hoverDelay: 250,            // 悬停多少毫秒后切换（TMP 原值 250）
    persistLock: true,          // 锁定状态随会话恢复
    disableHoverPreview: true,  // 关闭 Firefox 自带悬停预览，避免与悬停切换互相干扰
    showLockBadge: true,        // 锁定标签显示小锁标记
    hideNativeDuplicates: false, // true = 隐藏 Firefox 自带的关闭左/右/其他（位于“关闭多个标签页”子菜单）
    hideOtherTabMenuItems: true, // true = 标签页右键菜单只留本脚本的 5 项，Firefox 自带项与分隔线一并隐藏

    linkMenuItems: true,        // 网页链接右键：加入「复制链接地址」「复制链接文本」两项
    linkMenuAnchor: "context-copylink", // 插到该原生项之后；可改成 "context-openlinkinsplitview"、"context-savelink" 等
    hideSplitViewLink: true,    // 隐藏链接右键里的「分屏打开链接」（原生 id: context-openlinkinsplitview）
    linkMenuIcon: 'url("chrome://global/skin/icons/edit-copy.svg")', // 复制类小图标，见截图
    stripMenuEllipsis: true,    // 去掉页面右键菜单项里的省略号（… / ...）
    fitSearchLabel: true,       // 实在放不下时按宽度削字（自适应宽度开了以后基本用不到）
    adaptiveMenuWidth: true,    // 右键菜单宽度按内容自适应（覆盖 userChrome 里的 260px 上限）
    menuMaxWidth: "min(92vw, 640px)" // 自适应上限，超过才回到削字
  };

  /* ================= 常量 ================= */
  const LOCK_ATTR = "tabquick-locked";
  const DENIED_ATTR = "tabquick-denied";

  const ITEMS = [
    { id: "tabquick-copy-url", label: "复制标签页地址", cmd: "copyUrl" },
    { id: "tabquick-copy-title", label: "复制标签页标题", cmd: "copyTitle" },
    { id: "tabquick-close-left", label: "关闭左侧标签页", cmd: "closeLeft" },
    { id: "tabquick-close-right", label: "关闭右侧标签页", cmd: "closeRight" },
    { id: "tabquick-close-other", label: "关闭其他标签页", cmd: "closeOther" }
  ];

  // 小锁图标：直接构造 SVG 节点（不走 data URI，避免 CSP / 解析问题）
  const SVG_NS = "http://www.w3.org/2000/svg";
  const LOCK_BODY = { x: 3, y: 7, width: 10, height: 8.5, rx: 1.5 };
  const LOCK_SHACKLE_D = "M5 7V6a3 3 0 0 1 6 0v1";

  const CSS = `
    .tabquick-lock-badge {
      width: 12px;
      height: 12px;
      min-width: 12px;
      margin-inline-end: 3px;
      opacity: .75;
      fill: currentColor;
      stroke: currentColor;
    }
    .tabbrowser-tab[${DENIED_ATTR}] .tab-label {
      color: #e5484d !important;
    }
  `;

  /* ================= 基础环境 ================= */
  // uc.js 作用域里 Components / Cc / Ci / Services 不一定都暴露，逐一兜底
  const gComponents =
    typeof Components !== "undefined" ? Components : null;
  const gCc =
    typeof Cc !== "undefined" ? Cc : gComponents && gComponents.classes;
  const gCi =
    typeof Ci !== "undefined" ? Ci : gComponents && gComponents.interfaces;
  const gServices =
    typeof Services !== "undefined" ? Services : null;
  const gChromeUtils =
    typeof ChromeUtils !== "undefined" ? ChromeUtils : null;

  if (!gCc || !gCi) {
    console.error("[标签页快捷右键] 缺少 Components/Cc/Ci，无法初始化");
    return;
  }

  let gSSS = null;
  try {
    gSSS = gCc["@mozilla.org/content/style-sheet-service;1"].getService(
      gCi.nsIStyleSheetService
    );
  } catch (e) {
    gSSS = null;
  }

  let gClipboard = null;
  try {
    gClipboard = gCc["@mozilla.org/widget/clipboardhelper;1"].getService(
      gCi.nsIClipboardHelper
    );
  } catch (e) {
    gClipboard = null;
  }

  let SessionStore = null;
  try {
    if (gChromeUtils) {
      ({ SessionStore } = gChromeUtils.importESModule(
        "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs"
      ));
    }
  } catch (e) {
    SessionStore = null;
  }

  /* ================= 样式 ================= */
  const registeredSheets = new Set();

  /* 关键：userChrome.css 属于 user 来源的样式表，其 !important 会压过 AGENT_SHEET（author 来源）。
   * 所以要盖掉 css/menu.css 里的
   *   #contentAreaContextMenu { max-width: 260px !important; }
   * 必须也注册到 USER_SHEET，并用两个 id 提高特异性（不比注册顺序时靠它取胜）。 */
  function registerSheet(css, level) {
    if (!gSSS || !gServices || !level) {
      return;
    }
    const key = level + "|" + css;
    if (registeredSheets.has(key)) {
      return;
    }
    try {
      const uri = gServices.io.newURI(
        "data:text/css;charset=utf-8," + encodeURIComponent(css),
        null,
        null
      );
      if (!gSSS.sheetRegistered(uri, level)) {
        gSSS.loadAndRegisterSheet(uri, level);
      }
      registeredSheets.add(key);
    } catch (e) {
      console.error("[标签页快捷右键] 样式注册失败", e);
    }
  }

  function injectCSS() {
    if (!gSSS) {
      return;
    }
    registerSheet(CSS, gSSS.AGENT_SHEET);
    if (CONFIG.adaptiveMenuWidth) {
      registerSheet(
        `#main-window #contentAreaContextMenu { max-width: ${CONFIG.menuMaxWidth} !important; }`,
        gSSS.USER_SHEET
      );
    }
  }

  /* ================= 通用工具 ================= */
  function findTab(win, node) {
    if (!node) {
      return null;
    }
    const tabs = win.gBrowser.tabs;
    for (const tab of tabs) {
      if (tab === node || tab.contains(node)) {
        return tab;
      }
    }
    return null;
  }

  function isLocked(tab) {
    return !!tab && tab.hasAttribute(LOCK_ATTR);
  }

  function closable(tab) {
    return !!tab && !tab.pinned && !isLocked(tab) && !tab.closing;
  }

  function copyText(text) {
    if (!text || !gClipboard) {
      return;
    }
    try {
      gClipboard.copyString(text);
    } catch (e) {
      console.error("[标签页快捷右键] 复制失败", e);
    }
  }

  function tabURL(tab) {
    try {
      return tab.linkedBrowser?.currentURI?.spec || "";
    } catch (e) {
      return "";
    }
  }

  function tabTitle(tab) {
    return tab.label || tab.getAttribute("label") || "";
  }

  /* ================= 锁定状态 ================= */
  /* 返回 true = 徽章已在位（或本就不需要徽章）；false = DOM 未就绪，调用方可重试 */
  function addBadge(win, tab) {
    if (!CONFIG.showLockBadge || !tab) {
      return true;
    }
    if (tab.querySelector(".tabquick-lock-badge")) {
      return true;
    }
    const content = tab.querySelector(".tab-content");
    if (!content) {
      return false;
    }
    const anchor =
      content.querySelector(".tab-label-container") || content.firstElementChild;
    if (!anchor || !anchor.parentNode) {
      return false;
    }

    const doc = win.document;
    const svg = doc.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "tabquick-lock-badge");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("width", "12");
    svg.setAttribute("height", "12");
    svg.setAttribute("aria-hidden", "true");
    svg.style.cssText =
      "width:12px;height:12px;min-width:12px;margin-inline-end:3px;opacity:.75;flex:none;";

    const body = doc.createElementNS(SVG_NS, "rect");
    body.setAttribute("x", LOCK_BODY.x);
    body.setAttribute("y", LOCK_BODY.y);
    body.setAttribute("width", LOCK_BODY.width);
    body.setAttribute("height", LOCK_BODY.height);
    body.setAttribute("rx", LOCK_BODY.rx);
    body.setAttribute("fill", "currentColor");

    const shackle = doc.createElementNS(SVG_NS, "path");
    shackle.setAttribute("d", LOCK_SHACKLE_D);
    shackle.setAttribute("fill", "none");
    shackle.setAttribute("stroke", "currentColor");
    shackle.setAttribute("stroke-width", "1.6");

    svg.appendChild(body);
    svg.appendChild(shackle);
    anchor.parentNode.insertBefore(svg, anchor);
    return true;
  }

  /* DOM 没就绪就隔 60ms 重试，最多 8 次。
   * 会话恢复（SSTabRestored）和冷启动时 .tab-content 常常还没建好，
   * 原来这里直接 return 会导致「锁生效但看不见徽章」。 */
  function ensureBadge(win, tab, tries = 8) {
    if (addBadge(win, tab)) {
      return;
    }
    if (tries <= 0 || !tab || !tab.isConnected) {
      return;
    }
    win.setTimeout(() => ensureBadge(win, tab, tries - 1), 60);
  }

  /* 会话写入带重试。
   * linkedBrowser.permanentKey 为空时 SessionStore.setCustomTabValue 是【静默失败】，
   * 不抛异常，所以外面的 try/catch 抓不到 —— 这是「锁了重启就丢」的真正原因。 */
  function persistLock(tab, locked) {
    if (!CONFIG.persistLock || !SessionStore || !tab) {
      return;
    }
    const write = () => {
      try {
        const browser = tab.linkedBrowser;
        if (!browser || !browser.permanentKey) {
          return false;
        }
        SessionStore.setCustomTabValue(tab, LOCK_ATTR, locked ? "true" : "");
        return true;
      } catch (e) {
        return false;
      }
    };
    if (write()) {
      return;
    }
    let n = 0;
    const retry = () => {
      if (++n > 10 || !tab.isConnected) {
        return;
      }
      if (!write()) {
        tab.ownerGlobal.setTimeout(retry, 150);
      }
    };
    tab.ownerGlobal.setTimeout(retry, 150);
  }

  function removeBadge(tab) {
    const badge = tab.querySelector(".tabquick-lock-badge");
    if (badge) {
      badge.remove();
    }
  }

  function flashDenied(win, tab) {
    if (!tab) {
      return;
    }
    tab.setAttribute(DENIED_ATTR, "true");
    win.setTimeout(() => tab.removeAttribute(DENIED_ATTR), 600);
  }

  function setLock(win, tab, locked) {
    if (!tab) {
      return;
    }
    if (locked) {
      tab.setAttribute(LOCK_ATTR, "true");
      ensureBadge(win, tab);
    } else {
      tab.removeAttribute(LOCK_ATTR);
      removeBadge(tab);
    }
    persistLock(tab, locked);
  }

  function toggleLock(win, tab) {
    setLock(win, tab, !isLocked(tab));
  }

  function restoreLock(win, tab) {
    if (!CONFIG.persistLock || !SessionStore) {
      return;
    }
    try {
      if (SessionStore.getCustomTabValue(tab, LOCK_ATTR) === "true") {
        tab.setAttribute(LOCK_ATTR, "true");
        ensureBadge(win, tab);
      }
    } catch (e) {
      // 忽略
    }
  }

  /* ================= 关闭拦截 ================= */
  function hookRemoveTab(win) {
    const gb = win.gBrowser;
    if (!gb || gb.__tabQuickCloseHooked) {
      return;
    }
    const original = gb.removeTab;
    if (typeof original !== "function") {
      return;
    }
    const patched = function (tab, options = {}) {
      if (tab && tab.hasAttribute(LOCK_ATTR) && !options.tabquickForce) {
        flashDenied(win, tab);
        return;
      }
      return original.call(this, tab, options);
    };
    try {
      gb.removeTab = patched;
      gb.__tabQuickCloseHooked = gb.removeTab === patched;
    } catch (e) {
      console.error("[标签页快捷右键] 关闭拦截安装失败", e);
    }
  }

  /* ================= 右键菜单 ================= */
  function buildMenu(win) {
    const doc = win.document;
    const popup = doc.getElementById("tabContextMenu");
    if (!popup || popup.querySelector("#" + ITEMS[0].id)) {
      return;
    }

    const menuItems = ITEMS.map(item => {
      const mi = doc.createXULElement("menuitem");
      mi.id = item.id;
      mi.setAttribute("label", item.label);
      return mi;
    });
    const sep = doc.createXULElement("menuseparator");
    sep.id = "tabquick-separator";

    // 先尾插到 open 区（不会触发 Firefox 的菜单布局校验），显示时再挪到目标位置
    for (const node of [...menuItems, sep]) {
      popup.appendChild(node);
    }

    win.__tabQuick = { popup, items: menuItems, sep };

    popup.addEventListener("popupshowing", event => {
      if (event.target === popup) {
        placeMenu(win);
        updateMenuState(win);
      }
    });

    popup.addEventListener("command", event => {
      onMenuCommand(win, event);
    });
  }

  function placeMenu(win) {
    const state = win.__tabQuick;
    if (!state || !state.sep.isConnected) {
      return;
    }
    const { popup, items, sep } = state;
    const pos = CONFIG.menuPosition;

    if (pos === "bottom") {
      popup.appendChild(sep);
      for (const item of items) {
        popup.appendChild(item);
      }
      return;
    }

    let anchor = null;
    if (pos === "beforeClose") {
      anchor = win.document.getElementById("context_closeTab");
      if (anchor && anchor.previousElementSibling === sep) {
        return;
      }
    }
    if (!anchor) {
      anchor = popup.firstElementChild;
      if (anchor === items[0]) {
        return;
      }
    }
    if (!anchor) {
      return;
    }
    for (const node of [...items, sep]) {
      popup.insertBefore(node, anchor);
    }
  }

  function updateMenuState(win) {
    const state = win.__tabQuick;
    if (!state) {
      return;
    }
    const ctx = getContextTab(win);
    if (!ctx) {
      return;
    }
    const tabs = win.gBrowser.tabs;
    const left = tabs.filter(t => t.index < ctx.index && closable(t)).length;
    const right = tabs.filter(t => t.index > ctx.index && closable(t)).length;
    const other = tabs.filter(t => t !== ctx && closable(t)).length;

    const byId = id => state.items.find(item => item.id === id);
    if (byId("tabquick-close-left")) {
      byId("tabquick-close-left").disabled = left === 0;
    }
    if (byId("tabquick-close-right")) {
      byId("tabquick-close-right").disabled = right === 0;
    }
    if (byId("tabquick-close-other")) {
      byId("tabquick-close-other").disabled = other === 0;
    }
    if (byId("tabquick-copy-url")) {
      byId("tabquick-copy-url").disabled = !tabURL(ctx);
    }

    if (CONFIG.hideNativeDuplicates) {
      for (const id of [
        "context_closeTabsToTheStart",
        "context_closeTabsToTheEnd",
        "context_closeOtherTabs"
      ]) {
        const el = win.document.getElementById(id);
        if (el) {
          el.hidden = true;
        }
      }
    }

    // 只保留本脚本的 5 项：其余原生项、扩展项、分隔线全部收起
    if (CONFIG.hideOtherTabMenuItems) {
      const keep = new Set(state.items);
      for (const child of Array.from(state.popup.children)) {
        child.hidden = !keep.has(child);
      }
      state.sep.hidden = true;
    } else {
      state.sep.hidden = false;
    }
  }

  function getContextTab(win) {
    try {
      if (win.TabContextMenu && win.TabContextMenu.contextTab) {
        return win.TabContextMenu.contextTab;
      }
    } catch (e) {
      // 忽略
    }
    try {
      const popup = win.document.getElementById("tabContextMenu");
      const tab = popup && popup.triggerNode && findTab(win, popup.triggerNode);
      if (tab) {
        return tab;
      }
    } catch (e) {
      // 忽略
    }
    return win.gBrowser.selectedTab;
  }

  function closeTabs(win, tabs) {
    if (!tabs.length) {
      return;
    }
    if (tabs.length === 1) {
      win.gBrowser.removeTab(tabs[0], { animate: tabs[0].visible });
      return;
    }
    win.gBrowser.removeTabs(tabs);
  }

  function onMenuCommand(win, event) {
    const id = event.target && event.target.id;
    const item = ITEMS.find(it => it.id === id);
    if (!item) {
      return;
    }
    const ctx = getContextTab(win);
    if (!ctx) {
      return;
    }
    const tabs = win.gBrowser.tabs;

    switch (item.cmd) {
      case "copyUrl":
        copyText(tabURL(ctx));
        break;
      case "copyTitle":
        copyText(tabTitle(ctx));
        break;
      case "closeLeft":
        closeTabs(win, tabs.filter(t => t.index < ctx.index && closable(t)));
        break;
      case "closeRight":
        closeTabs(win, tabs.filter(t => t.index > ctx.index && closable(t)));
        break;
      case "closeOther":
        closeTabs(win, tabs.filter(t => t !== ctx && closable(t)));
        break;
    }
  }

  /* ================= 双击锁定 ================= */
  function hookDblclick(win) {
    if (!CONFIG.dblclickLock) {
      return;
    }
    const gb = win.gBrowser;
    gb.tabContainer.addEventListener(
      "dblclick",
      event => {
        if (event.button !== 0) {
          return;
        }
        const tab = findTab(win, event.target);
        if (!tab) {
          return;
        }
        toggleLock(win, tab);
        event.preventDefault();
        event.stopPropagation();
      },
      true
    );
  }

  /* ================= 悬停切换 ================= */
  function hookHover(win) {
    if (!CONFIG.hoverSwitch) {
      return;
    }
    const gb = win.gBrowser;
    const tc = gb.tabContainer;
    let timer = null;
    let pending = null;
    let dragging = false;
    let dragWatchdog = null;

    const clear = () => {
      if (timer) {
        win.clearTimeout(timer);
        timer = null;
      }
      pending = null;
    };

    const stopDrag = () => {
      dragging = false;
      if (dragWatchdog) {
        win.clearTimeout(dragWatchdog);
        dragWatchdog = null;
      }
    };

    const startDrag = () => {
      dragging = true;
      clear();
      // 兜底：拖拽脱离窗口 / 被中断导致 dragend、drop 漏发时，dragging 不会永久卡死；
      // 2 秒后自动解除，避免悬停切换整个会话失效。
      if (dragWatchdog) {
        win.clearTimeout(dragWatchdog);
      }
      dragWatchdog = win.setTimeout(() => {
        dragging = false;
        dragWatchdog = null;
      }, 2000);
    };

    /* 热路径工具：mouseover/mouseout 每秒几十次，
     * 不能在这里用 findTab 遍历 gBrowser.tabs（O(n)，随标签数线性变慢）。
     * element.closest 只走 3~4 层祖先，等价且便宜。 */
    const pick = el => (el && el.closest ? el.closest(".tabbrowser-tab") : null);

    tc.addEventListener(
      "mouseover",
      event => {
        if (dragging) {
          return;
        }
        const tab = pick(event.target);
        if (!tab || tab.closing || tab === gb.selectedTab) {
          clear();
          return;
        }
        if (tab === pending) {
          return;
        }
        clear();
        pending = tab;
        timer = win.setTimeout(() => {
          timer = null;
          if (pending !== tab) {
            return;
          }
          pending = null;
          if (tab.closing || !tab.isConnected || tab === gb.selectedTab) {
            return;
          }
          try {
            gb.selectedTab = tab;
          } catch (e) {
            // 切换失败不影响后续悬停
          }
        }, CONFIG.hoverDelay);
      },
      true
    );

    tc.addEventListener(
      "mouseout",
      event => {
        const tab = pick(event.target);
        if (!tab) {
          return;
        }
        const to = event.relatedTarget;
        if (to && tab.contains(to)) {
          return;
        }
        clear();
      },
      true
    );

    tc.addEventListener("dragstart", startDrag, true);
    tc.addEventListener("dragend", stopDrag, true);
    tc.addEventListener("drop", stopDrag, true);
    // 鼠标抬起 / 指针抬起作为额外兜底，拖拽结束必然触发
    win.addEventListener("mouseup", stopDrag, true);
    win.addEventListener("pointerup", stopDrag, true);
    gb.addEventListener("TabSelect", clear);
  }

  /* ================= 悬停预览开关 ================= */
  function applyHoverPreviewPref() {
    if (!CONFIG.hoverSwitch || !CONFIG.disableHoverPreview || !gServices) {
      return;
    }
    try {
      if (
        gServices.prefs.getBoolPref("browser.tabs.hoverPreview.enabled", false)
      ) {
        gServices.prefs.setBoolPref("browser.tabs.hoverPreview.enabled", false);
      }
    } catch (e) {
      // 忽略
    }
  }

  /* ================= 网页链接右键：复制链接地址 / 复制链接文本 ================= */
  // #contentAreaContextMenu 的 popupshowing 里（browser-context.js）才 new nsContextMenu 并赋给
  // window.gContextMenu，我们后注册的监听在同一事件里更晚执行，因此能读到本次右键的 linkURL/linkTextStr。
  function buildContentMenu(win) {
    const doc = win.document;
    const popup = doc.getElementById("contentAreaContextMenu");
    if (!popup || popup.__tabquickContentMenu) {
      return;
    }
    popup.__tabquickContentMenu = true;

    const linkItems = CONFIG.linkMenuItems ? createLinkMenuItems(win) : null;

    popup.addEventListener("popupshowing", event => {
      if (event.target !== popup) {
        return;
      }
      stripMenuEllipsis(popup);
      if (linkItems) {
        updateLinkMenu(win, linkItems);
      }
    });
    popup.addEventListener("popupshown", event => {
      // 兜底：万一别的监听器在显示后再改 label，这里再清一次，并按实际宽度削字
      if (event.target === popup) {
        stripMenuEllipsis(popup);
        fitSearchLabels(win);
      }
    });
    popup.addEventListener("command", event => {
      onLinkCommand(win, event);
    });
  }

  function createLinkMenuItems(win) {
    const doc = win.document;
    const popup = doc.getElementById("contentAreaContextMenu");
    if (!popup || popup.querySelector("#tabquick-link-copy-url")) {
      return null;
    }

    const createItem = (id, label) => {
      const item = doc.createXULElement("menuitem");
      item.id = id;
      item.setAttribute("label", label);
      item.setAttribute("hidden", "true");
      // 图标：Firefox 160 用 class="menuitem-iconic" + --menuitem-icon（与原生 #context-back 同一套机制）
      item.setAttribute("class", "menuitem-iconic");
      item.style.setProperty("--menuitem-icon", CONFIG.linkMenuIcon);
      return item;
    };

    const urlItem = createItem("tabquick-link-copy-url", "复制链接地址");
    const textItem = createItem("tabquick-link-copy-text", "复制链接文本");

    const anchor = doc.getElementById(CONFIG.linkMenuAnchor);
    if (anchor && anchor.parentNode) {
      anchor.parentNode.insertBefore(textItem, anchor.nextSibling);
      anchor.parentNode.insertBefore(urlItem, textItem);
    } else {
      popup.appendChild(urlItem);
      popup.appendChild(textItem);
    }

    return { urlItem, textItem };
  }

  /* 去掉菜单项里的省略号（… 或 ...）
   * 来源一：zh-CN 语言包自带，如“从链接另存文件为…”（结尾）
   * 来源二：nsContextMenu 把“用 XX 搜索”后的文字截到 15 字并拼上 …，
   *         再套进 用 %1$S 搜索“%2$S” 模板 —— 于是省略号落在右引号前面：
   *         用 Google 搜索“360安全浏览器16、…”   ← 结尾是 ” 不是 …
   * 所以引号前和结尾两处都要清。 */
  function stripMenuEllipsis(popup) {
    if (!CONFIG.stripMenuEllipsis) {
      return;
    }
    for (const item of popup.querySelectorAll("menuitem, menu")) {
      if (item.hidden || (item.id || "").startsWith("tabquick-")) {
        continue;
      }
      const label = item.getAttribute("label");
      if (!label) {
        continue;
      }
      const trimmed = label
        .replace(/[.…]+\s*(?=[”"’」』])/gu, "") // 右引号前
        .replace(/[.…]+\s*$/u, "")              // 结尾
        .trim();
      if (trimmed && trimmed !== label) {
        item.setAttribute("label", trimmed);
      }
    }
  }

  /* 文字还是被裁出省略号的真正原因：
   * 菜单项里的 .menu-text 带 crop="end"，toolkit 的 xul.css 对
   * :is(label,description)[value][crop] 设了 overflow:hidden + text-overflow:ellipsis，
   * 而你的 css/menu.css 第 1599 行给 #contentAreaContextMenu 限了 max-width:260px。
   * 于是“用 XX 搜索“…””这类偏长的标签放不下时，CSS 又自己补了一个 …，
   * 跟 label 里有没有字面 … 无关。
   * 办法：按实际像素宽度把引号里的文字削到放得下为止（不补省略号）。 */
  function fitSearchLabels(win) {
    if (!CONFIG.fitSearchLabel) {
      return;
    }
    const doc = win.document;
    const ids = [
      "context-searchselect",
      "context-searchselect-private",
      "context-visual-search"
    ];
    for (const id of ids) {
      const item = doc.getElementById(id);
      if (!item || item.hidden) {
        continue;
      }
      const textEl =
        item.querySelector(".menu-text") ||
        item.querySelector(".menu-highlightable-text");
      if (!textEl || !textEl.clientWidth) {
        continue;
      }
      let label = item.getAttribute("label") || "";
      for (let guard = 0; guard < 30; guard++) {
        if (textEl.scrollWidth <= textEl.clientWidth) {
          break;
        }
        const m = label.match(/^(.*?[“"])([\s\S]+)([”"])\s*/u);
        if (!m) {
          break;
        }
        const inner = m[2].replace(/[、，,。.·\s]+$/u, "");
        if (inner.length <= 1) {
          item.setAttribute("label", m[1] + inner + m[3]);
          break;
        }
        label = m[1] + inner.slice(0, -1) + m[3];
        item.setAttribute("label", label);
      }
    }
  }

  function updateLinkMenu(win, linkItems) {
    if (CONFIG.hideSplitViewLink) {
      // 该构建里的真实 id 是 context-openlinkinsplitview（连字符），两种写法都兜一遍
      for (const id of [
        "context-openlinkinsplitview",
        "context_openlinkinsplitview"
      ]) {
        const split = win.document.getElementById(id);
        if (split) {
          split.hidden = true;
          split.setAttribute("hidden", "true");
        }
      }
    }
    const ctx = win.gContextMenu;
    const isLink = !!(ctx && ctx.onLink && ctx.linkURL);
    linkItems.urlItem.hidden = !isLink;
    linkItems.textItem.hidden = !isLink;
  }

  function onLinkCommand(win, event) {
    const id = event.target && event.target.id;
    if (id !== "tabquick-link-copy-url" && id !== "tabquick-link-copy-text") {
      return;
    }
    const ctx = win.gContextMenu;
    if (!ctx) {
      return;
    }
    if (id === "tabquick-link-copy-url") {
      copyText(ctx.linkURL);
    } else {
      copyText((ctx.linkTextStr || "").trim() || ctx.linkURL);
    }
  }

  /* ================= 窗口初始化 ================= */
  function initWindow(win) {
    if (!win || win.closed) {
      return;
    }
    try {
      if (!win.gBrowser || !win.document) {
        return;
      }
      const root = win.document.documentElement;
      if (!root || root.getAttribute("windowtype") !== "navigator:browser") {
        return;
      }
      if (win.__tabQuickInit) {
        return;
      }
      win.__tabQuickInit = true;

      // 各钩子独立 try/catch：前一步在启动竞态中抛异常时，不能拖垮后面的悬停挂载
      const safe = (fn, name) => {
        try {
          fn();
        } catch (e) {
          console.error("[标签页快捷右键] " + name + " 挂载失败", e);
        }
      };
      safe(injectCSS, "injectCSS");
      safe(() => buildMenu(win), "buildMenu");
      safe(() => buildContentMenu(win), "buildContentMenu");
      safe(() => hookRemoveTab(win), "hookRemoveTab");
      safe(() => hookDblclick(win), "hookDblclick");
      safe(() => hookHover(win), "hookHover");

      for (const tab of win.gBrowser.tabs) {
        restoreLock(win, tab);
      }
      win.gBrowser.tabContainer.addEventListener("SSTabRestored", event => {
        const tab = event.target;
        // 会话恢复时 .tab-content 往往还没建好，等一帧再补徽章（否则锁生效但不显示）
        win.requestAnimationFrame(() => restoreLock(win, tab));
      });
    } catch (e) {
      console.error("[标签页快捷右键] 初始化失败", e);
    }
  }

  /* ================= 入口 ================= */
  applyHoverPreviewPref();

  // 当前窗口（loader 通常只在首个浏览器窗口执行）
  initWindow(window);

  // 其余浏览器窗口
  try {
    const wm = gCc["@mozilla.org/appshell/window-mediator;1"].getService(
      gCi.nsIWindowMediator
    );
    for (let win of wm.getEnumerator("navigator:browser")) {
      initWindow(win);
    }
  } catch (e) {
    console.error("[标签页快捷右键] 遍历窗口失败", e);
  }

  // 之后新开的窗口
  try {
    if (!gServices) {
      throw new Error("Services 不可用");
    }
    const observer = {
      observe(subject, topic) {
        if (topic === "domwindowopened") {
          const win = subject;
          win.addEventListener(
            "load",
            () => initWindow(win),
            { once: true }
          );
        }
      }
    };
    gServices.obs.addObserver(observer, "domwindowopened");
  } catch (e) {
    console.error("[标签页快捷右键] 窗口监听失败", e);
  }
})();

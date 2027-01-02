/* SPDX-FileCopyrightText: Atlas Engineer LLC
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * The bridge between Nyxt and Firefox. It runs in the parent process.
 *
 * Nyxt listens on a Unix socket. The bridge connects to it. Both sides then
 * send one JSON object per line:
 *
 * - {"id": N, "op": NAME, ...} is a request. The answer is
 *   {"reply": N, "value": V} or {"reply": N, "error": MESSAGE}.
 * - {"event": NAME, ...} is an event. Events are not answered.
 *
 * The requests sent by Nyxt to the bridge are used to:
 *
 * - make windows and buffers,
 * - load URLs,
 * - evaluate JavaScript.
 *
 * The requests sent by the bridge to Nyxt are used to:
 *
 * - pass keys and button presses to Nyxt. The answer is true if Nyxt
 *   consumed the input.
 * - get the content of the Nyxt URL schemes.
 *
 * Nyxt windows are Firefox windows. Page buffers are Firefox tabs. The
 * status, message and prompt buffers are extra browser elements at the
 * bottom of their window.
 */

import { setTimeout } from "resource://gre/modules/Timer.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  Downloads: "resource://gre/modules/Downloads.sys.mjs",
  E10SUtils: "resource://gre/modules/E10SUtils.sys.mjs",
  NyxtSchemes: "resource://nyxt-gecko/Schemes.sys.mjs",
});

/**
 * The number of milliseconds that the bridge waits for the answer of Nyxt to
 * a key or a button press.
 */
const INPUT_TIMEOUT_MS = 500;

/**
 * The number of milliseconds that the bridge waits for the document of a
 * buffer before an evaluation fails.
 */
const DOCUMENT_TIMEOUT_MS = 10000;

/**
 * The system fonts of Firefox that are set to the font of the Nyxt theme.
 * Pages use the menu font as system-ui and the other fonts in form controls,
 * so these fonts are left out. The font of menus is set in the window style
 * sheet.
 */
const THEME_FONTS = ["caption", "icon", "message-box", "small-caption", "status-bar"];

/**
 * Return the number of CSS pixels of LENGTH, a CSS length in px or pt. Return
 * null for other units.
 */
function cssPixels(length) {
  const match = /^\s*([0-9.]+)\s*(px|pt)\s*$/.exec(length ?? "");
  if (!match) {
    return null;
  }
  return parseFloat(match[1]) * (match[2] === "pt" ? 4 / 3 : 1);
}

/**
 * Return the Nyxt theme in the environment variable NYXT_GECKO_THEME, or null.
 * The theme is a JSON object with these fields:
 *
 * - dark: true if the background of the theme is dark.
 * - square-corners: true if all corners are square.
 * - font-family and font-size: the font of the interface. They are set as the
 *   CSS variables --nyxt-font-family and --nyxt-font-size on the root of the
 *   Nyxt windows.
 * - colors: an object that maps names to CSS colors. Each color is set as the
 *   CSS variable --nyxt-NAME on the root of the Nyxt windows.
 */
function readTheme() {
  if (!Services.env.exists("NYXT_GECKO_THEME")) {
    return null;
  }
  try {
    return JSON.parse(Services.env.get("NYXT_GECKO_THEME"));
  } catch (error) {
    console.error("nyxt-gecko: cannot parse the theme", error);
    return null;
  }
}

/**
 * Return the product token of Nyxt in the environment variable
 * NYXT_GECKO_USER_AGENT_PRODUCT, such as "Nyxt/5.4.0", or null.
 */
function readUserAgentProduct() {
  if (!Services.env.exists("NYXT_GECKO_USER_AGENT_PRODUCT")) {
    return null;
  }
  return Services.env.get("NYXT_GECKO_USER_AGENT_PRODUCT") || null;
}

const MODIFIER_KEYS = new Set([
  "Alt", "AltGraph", "CapsLock", "Control", "Fn", "FnLock", "Hyper", "Meta",
  "NumLock", "OS", "ScrollLock", "Shift", "Super", "Symbol", "SymbolLock",
  "Dead", "Unidentified", "Process",
]);

/**
 * The commands of the Firefox keys that stay active in Nyxt windows. These
 * keys only act on the page or on the element that has the focus. The other
 * keys of the main key set of Firefox are disabled, because they open, close
 * or select tabs and windows, or show parts of the Firefox interface that Nyxt
 * hides. Keys marked as internal only label menu items, so they are left as
 * they are.
 */
const KEPT_KEY_COMMANDS = new Set([
  "cmd_delete", "cmd_handleBackspace", "cmd_handleShiftBackspace",
  "cmd_find", "cmd_findAgain", "cmd_findPrevious", "cmd_findSelection",
  "Browser:Stop", "Browser:Reload", "Browser:ReloadSkipCache",
  "Browser:Back", "Browser:Forward",
  "cmd_fullZoomEnlarge", "cmd_fullZoomReduce", "cmd_fullZoomReset",
  "View:FullScreen", "View:PictureInPicture", "View:ReaderView", "View:PageInfo",
  "Browser:SavePage", "cmd_print", "cmd_toggleMute", "cmd_switchTextDirection",
]);

/**
 * A map from the DOM mouse button numbers to the X11 button numbers. Nyxt
 * uses the X11 numbers in key names such as button1.
 */
const BUTTONS = { 0: 1, 1: 2, 2: 3, 3: 8, 4: 9 };

const NS_BINDING_ABORTED = 0x804b0002;

function systemPrincipal() {
  return Services.scriptSecurityManager.getSystemPrincipal();
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Return BYTES, an array of UTF-8 bytes, as a binary string. The conversion is
 * done in chunks so that the arguments of String.fromCharCode fit on the stack.
 */
function binaryString(bytes) {
  let result = "";
  for (let start = 0; start < bytes.length; start += 0x8000) {
    result += String.fromCharCode.apply(
      null, bytes.subarray(start, start + 0x8000));
  }
  return result;
}

/**
 * A connection to the Unix socket of Nyxt. RECEIVE is called with every
 * decoded message. CLOSED is called once, when the connection is closed.
 */
class Connection {
  constructor(path, receive, closed) {
    this.receive = receive;
    this.closed = closed;
    this.decoder = new TextDecoder();
    this.encoder = new TextEncoder();
    this.text = "";
    this.open = true;
    const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
    file.initWithPath(path);
    const sts = Cc["@mozilla.org/network/socket-transport-service;1"]
          .getService(Ci.nsISocketTransportService);
    this.transport = sts.createUnixDomainTransport(file);
    this.output = Cc["@mozilla.org/binaryoutputstream;1"]
      .createInstance(Ci.nsIBinaryOutputStream);
    this.output.setOutputStream(
      this.transport.openOutputStream(Ci.nsITransport.OPEN_BLOCKING, 0, 0));
    this.input = this.transport.openInputStream(0, 0, 0)
      .QueryInterface(Ci.nsIAsyncInputStream);
    this.binaryInput = Cc["@mozilla.org/binaryinputstream;1"]
      .createInstance(Ci.nsIBinaryInputStream);
    this.binaryInput.setInputStream(this.input);
    this.input.asyncWait(this, 0, 0, Services.tm.mainThread);
  }

  onInputStreamReady() {
    let count;
    try {
      count = this.input.available();
    } catch (error) {
      this.close();
      return;
    }
    if (count === 0) {
      // If the stream is readable but has no data, the stream is at the end.
      this.close();
      return;
    }
    const bytes = new Uint8Array(count);
    this.binaryInput.readArrayBuffer(count, bytes.buffer);
    // Start the wait for more data before the messages are handled. Handlers
    // can spin the event loop. The answers must still arrive during the spin.
    this.input.asyncWait(this, 0, 0, Services.tm.mainThread);
    this.text += this.decoder.decode(bytes, { stream: true });
    let newline;
    while ((newline = this.text.indexOf("\n")) >= 0) {
      const line = this.text.slice(0, newline);
      this.text = this.text.slice(newline + 1);
      if (line.length) {
        let message;
        try {
          message = JSON.parse(line);
        } catch (error) {
          console.error("nyxt-gecko: cannot parse a message", line, error);
          continue;
        }
        this.receive(message);
      }
    }
  }

  send(message) {
    if (!this.open) {
      return;
    }
    const bytes = this.encoder.encode(JSON.stringify(message) + "\n");
    try {
      this.output.writeBytes(binaryString(bytes), bytes.length);
      this.output.flush();
    } catch (error) {
      this.close();
    }
  }

  close() {
    if (!this.open) {
      return;
    }
    this.open = false;
    try {
      this.transport.close(Cr.NS_OK);
    } catch (error) {}
    this.closed();
  }
}

/** Return the window that contains NODE, or null. */
function windowOf(node) {
  return node?.ownerDocument?.defaultView ?? null;
}

export const NyxtBridge = {
  connection: null,
  socketPath: null,
  nextId: 1,
  nextHandle: 1,
  /**
   * A map from ids to the resolve and reject functions of the requests that
   * wait for an answer from Nyxt.
   */
  pending: new Map(),
  /** A map from handles to Nyxt windows. */
  windows: new Map(),
  windowHandles: new WeakMap(),
  /**
   * A map from the windows opened by window-make to the resolve functions of
   * the requests. The requests are resolved when the windows have started.
   */
  windowWaiters: new Map(),
  /**
   * The handle of the first Firefox window, or null. This window is used by
   * the first window-make request. The value is then set to null.
   */
  initialWindow: null,
  /**
   * A map from handles to the entries of buffers. The entries have the form
   * {handle, kind, browser, tab, window, ready}.
   */
  buffers: new Map(),
  browserHandles: new WeakMap(),
  /** A counter that is non-zero while the bridge itself opens, moves, selects or closes tabs. */
  internal: 0,
  /** True while makeTab opens a tab for Nyxt. */
  expectTab: false,

  /** The queue of held keys that wait to be sent to Nyxt, in the order of arrival. */
  keyQueue: [],

  /** True while the bridge waits for the answer of Nyxt to a key. */
  keyBusy: false,

  /** True while a held key is dispatched again. */
  replaying: false,

  /** A map from windows to the text input processors used to dispatch held keys. */
  inputProcessors: new WeakMap(),

  /**
   * A map from windows to true if the Control key is down in the window, as
   * given by the last key event.
   */
  controlDown: new WeakMap(),

  /** The Nyxt theme, or null. See readTheme. */
  theme: null,

  /** The product token of Nyxt, or null. See readUserAgentProduct. */
  userAgentProduct: null,

  startup(socketPath) {
    this.socketPath = socketPath;
    this.theme = readTheme();
    if (this.theme) {
      this.setThemePreferences(this.theme);
    }
    // The user agent is set at profile-after-change, because the HTTP
    // handler must not start before the profile is ready. No window is open
    // at that time.
    this.userAgentProduct = readUserAgentProduct();
    if (this.userAgentProduct) {
      Services.obs.addObserver(this, "profile-after-change");
    }
    Services.obs.addObserver(this, "browser-window-before-show");
    ChromeUtils.registerWindowActor("Nyxt", {
      parent: { esModuleURI: "resource://nyxt-gecko/NyxtParent.sys.mjs" },
      child: { esModuleURI: "resource://nyxt-gecko/NyxtChild.sys.mjs" },
      allFrames: false,
    });
    Services.obs.addObserver(this, "browser-delayed-startup-finished");
    Services.ppmm.addMessageListener("NyxtGecko:Scheme", this);
  },

  observe(subject, topic) {
    if (topic === "profile-after-change") {
      Services.obs.removeObserver(this, "profile-after-change");
      this.setUserAgent(this.userAgentProduct);
    } else if (topic === "browser-window-before-show") {
      this.styleWindow(subject);
    } else if (topic === "browser-delayed-startup-finished") {
      this.windowStarted(subject);
    }
  },

  /* User agent. */

  /**
   * Set the default value of general.useragent.override to the user agent of
   * Firefox followed by PRODUCT, such as "Nyxt/5.4.0". The user agent is sent
   * in the HTTP requests and is the value of navigator.userAgent. A value of
   * the preference in the profile takes precedence. Default values are not
   * saved in the profile. Therefore the product is not added twice after a
   * restart.
   */
  setUserAgent(product) {
    const name = "general.useragent.override";
    if (Services.prefs.prefHasUserValue(name)) {
      return;
    }
    const http = Cc["@mozilla.org/network/protocol;1?name=http"]
          .getService(Ci.nsIHttpProtocolHandler);
    Services.prefs.getDefaultBranch("")
      .setStringPref(name, `${http.userAgent} ${product}`);
  },

  /* Theme. */

  /**
   * Set the default values of the Firefox preferences that follow THEME. The
   * preferences are the color scheme of Firefox and of pages, the system
   * colors of menus, selections and tooltips, and the system fonts. Values in
   * the profile take precedence over these defaults.
   */
  setThemePreferences(theme) {
    const prefs = Services.prefs.getDefaultBranch("");
    const colors = theme.colors ?? {};
    const systemColors = {
      "ui.-moz_menuhover": colors.accent,
      "ui.-moz_menuhovertext": colors["on-accent"],
      "ui.highlight": colors.accent,
      "ui.highlighttext": colors["on-accent"],
      "ui.selecteditem": colors.accent,
      "ui.selecteditemtext": colors["on-accent"],
      "ui.infobackground": colors.background,
      "ui.infotext": colors.text,
    };
    for (const [name, value] of Object.entries(systemColors)) {
      if (value) {
        prefs.setStringPref(name, value);
      }
    }
    prefs.setIntPref("ui.systemUsesDarkTheme", theme.dark ? 1 : 0);
    // 0 is dark and 1 is light.
    prefs.setIntPref("layout.css.prefers-color-scheme.content-override",
                     theme.dark ? 0 : 1);
    if (theme["font-family"]) {
      const size = cssPixels(theme["font-size"]);
      for (const font of THEME_FONTS) {
        prefs.setStringPref(`ui.font.${font}`, theme["font-family"]);
        if (size) {
          // Firefox reads the sizes of system fonts as strings.
          prefs.setStringPref(`ui.font.${font}.size`, String(size));
        }
      }
    }
  },

  /**
   * Load the style sheet of the Nyxt windows into WIN and set the colors and
   * the font of the theme on the root of WIN. Do nothing if WIN is already
   * styled.
   */
  styleWindow(win) {
    const root = win.document.documentElement;
    if (root.hasAttribute("nyxt-styled")) {
      return;
    }
    root.setAttribute("nyxt-styled", "true");
    win.windowUtils.loadSheetUsingURIString(
      "resource://nyxt-gecko/nyxt-window.css", win.windowUtils.AUTHOR_SHEET);
    if (!this.theme) {
      return;
    }
    root.setAttribute("nyxt-theme", this.theme.dark ? "dark" : "light");
    root.toggleAttribute("nyxt-square-corners", this.theme["square-corners"] === true);
    for (const [name, value] of Object.entries(this.theme.colors ?? {})) {
      root.style.setProperty(`--nyxt-${name}`, value);
    }
    for (const name of ["font-family", "font-size"]) {
      if (this.theme[name]) {
        root.style.setProperty(`--nyxt-${name}`, this.theme[name]);
      }
    }
  },

  /* Connection. */

  connect() {
    if (this.connection) {
      return;
    }
    this.connection = new Connection(
      this.socketPath,
      message => this.receive(message),
      () => this.disconnected());
  },

  disconnected() {
    // Nyxt quit or crashed. Firefox quits as well.
    Services.startup.quit(Ci.nsIAppStartup.eForceQuit);
  },

  sendEvent(name, data = {}) {
    this.connection?.send({ event: name, ...data });
  },

  /** Send MESSAGE as a request to Nyxt. Return a promise of the answer. */
  request(message) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.connection.send({ id, ...message });
    });
  },

  /**
   * Send MESSAGE as a request to Nyxt. Spin the event loop until the answer
   * arrives or until TIMEOUT milliseconds have passed. Return the answer.
   * Return null if the connection is closed, if Nyxt answers with an error or
   * if the time runs out.
   */
  requestSync(message, timeout) {
    if (!this.connection?.open) {
      return null;
    }
    let done = false;
    let value = null;
    const id = this.nextId++;
    this.pending.set(id, {
      resolve: result => {
        done = true;
        value = result;
      },
      reject: () => {
        done = true;
      },
    });
    this.connection.send({ id, ...message });
    const timer = Cc["@mozilla.org/timer;1"].createInstance(Ci.nsITimer);
    let expired = false;
    timer.initWithCallback(() => {
      expired = true;
    }, timeout, Ci.nsITimer.TYPE_ONE_SHOT);
    Services.tm.spinEventLoopUntil("nyxt-gecko:input", () => done || expired);
    timer.cancel();
    this.pending.delete(id);
    return value;
  },

  receive(message) {
    if ("reply" in message) {
      const waiter = this.pending.get(message.reply);
      if (waiter) {
        this.pending.delete(message.reply);
        if ("error" in message) {
          waiter.reject(new Error(message.error));
        } else {
          waiter.resolve(message.value);
        }
      }
      return;
    }
    const handler = this.ops[message.op];
    if (!handler) {
      this.connection.send({ reply: message.id, error: `Unknown op ${message.op}` });
      return;
    }
    let result;
    try {
      result = handler.call(this, message);
    } catch (error) {
      this.answerError(message, error);
      return;
    }
    if (result && typeof result.then === "function") {
      result.then(value => this.answer(message, value),
                  error => this.answerError(message, error));
    } else {
      this.answer(message, result);
    }
  },

  answer(message, value) {
    if (message.id !== undefined) {
      this.connection?.send({ reply: message.id, value: value ?? null });
    }
  },

  answerError(message, error) {
    if (message.id !== undefined) {
      this.connection?.send({ reply: message.id, error: String(error?.message ?? error) });
    }
  },

  /* Windows. */

  windowStarted(win) {
    if (this.windowHandles.has(win)) {
      return;
    }
    const handle = this.setupWindow(win);
    const waiter = this.windowWaiters.get(win);
    if (waiter) {
      this.windowWaiters.delete(win);
      waiter(handle);
    } else if (!this.connection) {
      this.initialWindow = handle;
      this.connect();
      this.sendEvent("hello", { window: handle });
    } else {
      // This window was opened by a page or an extension. The tabs of the
      // window become Nyxt buffers.
      const buffers = [];
      for (const tab of win.gBrowser.tabs) {
        tab.removeAttribute("nyxt-unowned");
        buffers.push({
          buffer: this.register({
            kind: "page", tab, browser: tab.linkedBrowser, window: win,
          }),
          url: tab.linkedBrowser.currentURI?.spec ?? "about:blank",
        });
      }
      this.sendEvent("window-open", { window: handle, buffers });
    }
  },

  setupWindow(win) {
    const handle = `w${this.nextHandle++}`;
    this.windows.set(handle, win);
    this.windowHandles.set(win, handle);
    const doc = win.document;
    this.styleWindow(win);
    doc.documentElement.setAttribute("nyxt", "true");
    const bottom = doc.createXULElement("vbox");
    bottom.id = "nyxt-bottom";
    doc.getElementById("browser").after(bottom);
    // The tabs of a new window are marked as unowned. They are removed when
    // Nyxt shows a buffer in the window.
    for (const tab of win.gBrowser.tabs) {
      tab.setAttribute("nyxt-unowned", "true");
    }
    win.addEventListener("keydown", event => this.noteControl(win, event), true);
    win.addEventListener("keyup", event => this.noteControl(win, event), true);
    win.addEventListener("deactivate", () => this.controlDown.delete(win));
    win.addEventListener("keydown", event => this.onKeyDown(win, event), true);
    win.addEventListener("mousedown", event => this.onMouseDown(win, event), true);
    win.addEventListener("wheel", event => this.onWheel(win, event),
                         { capture: true, passive: false });
    win.addEventListener("focus", event => this.onFocus(win, event), true);
    win.addEventListener("pagetitlechanged", event => this.onTitle(event), true);
    win.addEventListener("close", event => this.onClose(win, event), true);
    win.addEventListener("unload", () => this.windowClosed(win, handle));
    win.gBrowser.tabContainer.addEventListener(
      "TabOpen", event => this.onTabOpen(win, event));
    win.gBrowser.tabContainer.addEventListener(
      "TabClose", event => this.onTabClose(win, event));
    win.gBrowser.tabContainer.addEventListener(
      "TabSelect", event => this.onTabSelect(win, event));
    win.gBrowser.addTabsProgressListener(this.progressListener);
    // Nyxt sets the window title.
    win.gBrowser.updateTitlebar = function () {};
    // After a tab switch, the tab browser moves the keyboard focus to the page
    // of the new tab. The focus is kept in a Nyxt view such as the prompt if
    // that view has it. Nyxt focuses the page itself if the page must have the
    // keyboard.
    for (const name of ["_adjustFocusBeforeTabSwitch", "_adjustFocusAfterTabSwitch"]) {
      const adjust = win.gBrowser[name];
      win.gBrowser[name] = function (...args) {
        if (win.document.activeElement?.hasAttribute?.("nyxt-kind")) {
          return undefined;
        }
        return adjust.apply(this, args);
      };
    }
    // Nyxt shows the link under the pointer in the message buffer.
    win.XULBrowserWindow.setOverLink = url => this.onOverLink(win, url);
    this.disableFirefoxKeys(win);
    return handle;
  },

  /** Disable the keys of the main key set of WIN that are not kept. */
  disableFirefoxKeys(win) {
    for (const key of win.document.querySelectorAll("#mainKeyset > key")) {
      if (key.getAttribute("internal") !== "true"
          && !KEPT_KEY_COMMANDS.has(key.getAttribute("command"))) {
        key.setAttribute("disabled", "true");
      }
    }
  },

  windowClosed(win, handle) {
    this.windows.delete(handle);
    if (this.initialWindow === handle) {
      this.initialWindow = null;
    }
    for (const entry of this.buffers.values()) {
      if (entry.window === win && entry.kind !== "page") {
        this.buffers.delete(entry.handle);
      }
    }
    this.sendEvent("window-closed", { window: handle });
  },

  window(handle) {
    const win = this.windows.get(handle);
    if (!win || win.closed) {
      throw new Error(`No window ${handle}`);
    }
    return win;
  },

  /** Return an open Nyxt window other than WIN, or null. */
  otherWindow(win) {
    for (const other of this.windows.values()) {
      if (other !== win && !other.closed) {
        return other;
      }
    }
    return null;
  },

  /* Buffers. */

  buffer(handle) {
    const entry = this.buffers.get(handle);
    if (!entry) {
      throw new Error(`No buffer ${handle}`);
    }
    return entry;
  },

  register(entry) {
    entry.handle ??= `b${this.nextHandle++}`;
    this.buffers.set(entry.handle, entry);
    if (entry.browser) {
      this.browserHandles.set(entry.browser, entry.handle);
    }
    return entry.handle;
  },

  selectedHandle(win) {
    return this.browserHandles.get(win.gBrowser.selectedBrowser) ?? null;
  },

  makeTab(win, url, background = true) {
    this.expectTab = true;
    let tab;
    try {
      tab = win.gBrowser.addTrustedTab(url || "about:blank", {
        inBackground: background,
        skipAnimation: true,
      });
    } finally {
      this.expectTab = false;
    }
    tab.removeAttribute("nyxt-unowned");
    return tab;
  },

  /**
   * Make a browser element in WIN for a status, message, prompt or panel
   * buffer. KIND is the kind of the buffer. SIDE is "left" or "right" for a
   * panel. Return the browser element.
   */
  makeViewBrowser(win, kind, side) {
    const doc = win.document;
    const browser = doc.createXULElement("browser");
    browser.setAttribute("type", "content");
    browser.setAttribute("remote", "true");
    browser.setAttribute("remoteType", lazy.E10SUtils.DEFAULT_REMOTE_TYPE);
    browser.setAttribute("maychangeremoteness", "true");
    browser.setAttribute("disableglobalhistory", "true");
    browser.setAttribute("nodefaultsrc", "true");
    browser.setAttribute("messagemanagergroup", "nyxt-views");
    browser.setAttribute("nyxt-kind", kind);
    // The Tab key does not move the focus into a Nyxt view. The views take
    // the focus if they are clicked or focused by Nyxt.
    browser.setAttribute("tabindex", "-1");
    // If the document is transparent, the background of the browser element
    // is visible.
    browser.setAttribute("transparent", "true");
    if (kind === "panel") {
      this.placePanel(win, browser, side);
      return browser;
    }
    browser.style.height = "0px";
    const bottom = doc.getElementById("nyxt-bottom");
    // The prompt is above the status buffer. The message buffer is at the
    // bottom.
    const order = { prompt: 0, status: 1, message: 2 };
    const before = [...bottom.children].find(
      child => order[child.getAttribute("nyxt-kind")] > order[kind]);
    bottom.insertBefore(browser, before ?? null);
    return browser;
  },

  /**
   * Put the new panel BROWSER on SIDE of the page in WIN, next to the page.
   * The command panels-arrange puts the panels in their order.
   *
   * Firefox sets the CSS order of the children of the box of the page. A
   * panel gets the order of the page, so the panels and the page are shown in
   * the order of the document.
   */
  placePanel(win, browser, side) {
    const content = win.document.getElementById("tabbrowser-tabbox");
    browser.setAttribute("nyxt-side", side === "right" ? "right" : "left");
    browser.style.order = win.getComputedStyle(content).order;
    content.parentNode.insertBefore(
      browser, side === "right" ? content.nextSibling : content);
  },

  /**
   * Send the load events of the view in ENTRY to Nyxt, as for the browsers of
   * tabs.
   */
  watchView(entry) {
    const browser = entry.browser;
    const tabs = this.progressListener;
    const listener = {
      QueryInterface: ChromeUtils.generateQI([
        "nsIWebProgressListener", "nsISupportsWeakReference",
      ]),
      onStateChange(webProgress, request, flags, status) {
        tabs.onStateChange(browser, webProgress, request, flags, status);
      },
      onLocationChange(webProgress, request, location, flags) {
        tabs.onLocationChange(browser, webProgress, request, location, flags);
      },
      onProgressChange() {},
      onStatusChange() {},
      onSecurityChange() {},
      onContentBlockingEvent() {},
    };
    // The web progress holds a weak reference to the listener. The entry
    // holds the strong reference.
    entry.progressListener = listener;
    browser.webProgress.addProgressListener(
      listener,
      Ci.nsIWebProgress.NOTIFY_STATE_WINDOW | Ci.nsIWebProgress.NOTIFY_LOCATION);
  },

  /**
   * Load about:blank in BROWSER. Return a promise that is resolved when the
   * load ends.
   */
  loadBlank(browser) {
    return new Promise(resolve => {
      const listener = {
        QueryInterface: ChromeUtils.generateQI([
          "nsIWebProgressListener", "nsISupportsWeakReference",
        ]),
        onStateChange(webProgress, request, flags) {
          const stop = Ci.nsIWebProgressListener.STATE_STOP
                | Ci.nsIWebProgressListener.STATE_IS_WINDOW;
          if (webProgress.isTopLevel && (flags & stop) === stop) {
            browser.webProgress.removeProgressListener(listener);
            resolve();
          }
        },
        onProgressChange() {},
        onLocationChange() {},
        onStatusChange() {},
        onSecurityChange() {},
        onContentBlockingEvent() {},
      };
      browser.webProgress.addProgressListener(
        listener, Ci.nsIWebProgress.NOTIFY_STATE_WINDOW);
      browser.loadURI(Services.io.newURI("about:blank"), {
        triggeringPrincipal: systemPrincipal(),
      });
    });
  },

  /**
   * Return a promise of the Nyxt actor of the current document in the browser
   * of ENTRY. Wait up to DOCUMENT_TIMEOUT_MS for the document, then throw an
   * error.
   */
  async actor(entry) {
    if (entry.ready) {
      await entry.ready;
    }
    const deadline = Date.now() + DOCUMENT_TIMEOUT_MS;
    for (;;) {
      const browser = entry.browser;
      const global = browser?.browsingContext?.currentWindowGlobal;
      if (global) {
        try {
          return global.getActor("Nyxt");
        } catch (error) {
          // The document is not ready for actors yet.
        }
      }
      if (Date.now() > deadline) {
        throw new Error(`Buffer ${entry.handle} has no document`);
      }
      await sleep(20);
    }
  },

  async evaluate(entry, code) {
    const actor = await this.actor(entry);
    const result = await actor.sendQuery("eval", { code });
    if (result.error) {
      throw new Error(result.error);
    }
    return result.value;
  },

  /* Input. */

  /**
   * Return the handle of the buffer that is the target of EVENT in WIN.
   * Return null if the target is a chrome element.
   */
  targetBuffer(win, event) {
    const target = event.originalTarget ?? event.target;
    if (target?.localName === "browser") {
      return this.browserHandles.get(target) ?? null;
    }
    const doc = win.document;
    if (target === win || target === doc || target === doc.documentElement
        || target === doc.body) {
      return this.selectedHandle(win);
    }
    return null;
  },

  modifiers(event) {
    return {
      shift: event.shiftKey,
      control: event.ctrlKey,
      alt: event.altKey,
      meta: event.metaKey,
    };
  },

  /**
   * Handle EVENT, a key press in WIN. Send the key to Nyxt. Prevent the
   * default action of the key if Nyxt consumes it.
   *
   * Keys that arrive while the bridge waits for the answer to another key are
   * held back. They are dispatched again later. The wait spins a nested event
   * loop. Without the hold, keys that arrive inside that loop would take
   * effect before the earlier key.
   */
  onKeyDown(win, event) {
    if (this.replaying || !event.isTrusted || event.defaultPrevented
        || event.isComposing || MODIFIER_KEYS.has(event.key)) {
      return;
    }
    const handle = this.targetBuffer(win, event);
    if (!handle) {
      return;
    }
    const key = {
      key: event.key,
      code: event.code,
      keyCode: event.keyCode,
      repeat: event.repeat,
      ...this.modifiers(event),
    };
    if (this.keyBusy || this.keyQueue.length) {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.keyQueue.push({ win, key });
      return;
    }
    if (this.requestKey(win, handle, key)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    if (this.keyQueue.length) {
      Services.tm.dispatchToMainThread(() => this.releaseKeys());
    }
  },

  /** Send KEY to Nyxt for the buffer HANDLE. Return true if Nyxt consumed the key. */
  requestKey(win, handle, key) {
    this.keyBusy = true;
    try {
      return !!this.requestSync({
        op: "key",
        buffer: handle,
        window: this.windowHandles.get(win),
        key: key.key,
        code: key.code,
        repeat: key.repeat,
        shift: key.shift,
        control: key.control,
        alt: key.alt,
        meta: key.meta,
      }, INPUT_TIMEOUT_MS);
    } finally {
      this.keyBusy = false;
    }
  },

  /**
   * Send the held keys to Nyxt in order. If Nyxt does not consume a key,
   * dispatch the key again to the element that has the focus now.
   */
  releaseKeys() {
    if (this.keyBusy) {
      return;
    }
    while (this.keyQueue.length) {
      const { win, key } = this.keyQueue[0];
      let consumed = true;
      if (!win.closed) {
        const handle = this.focusedHandle(win);
        consumed = handle ? this.requestKey(win, handle, key) : false;
      }
      this.keyQueue.shift();
      if (!consumed) {
        try {
          this.dispatchKey(win, key);
        } catch (e) {
          console.error("nyxt-gecko: cannot dispatch a held key", e);
        }
      }
    }
  },

  /** Return the handle of the buffer that has the focus in WIN. */
  focusedHandle(win) {
    const active = win.document.activeElement;
    return (active && this.browserHandles.get(active)) ?? this.selectedHandle(win);
  },

  /**
   * Press and release KEY in the focused element of WIN. The modifier keys of
   * KEY are held down around the key.
   */
  dispatchKey(win, key) {
    let processor = this.inputProcessors.get(win);
    if (!processor) {
      processor = Cc["@mozilla.org/text-input-processor;1"]
        .createInstance(Ci.nsITextInputProcessor);
      this.inputProcessors.set(win, processor);
    }
    if (!processor.beginInputTransactionForTests(win)) {
      return;
    }
    const modifiers = [
      [key.control, "Control", "ControlLeft"],
      [key.alt, "Alt", "AltLeft"],
      [key.shift, "Shift", "ShiftLeft"],
      [key.meta, "Meta", "MetaLeft"],
    ].filter(([pressed]) => pressed);
    const keyEvent = (name, code, keyCode = 0) =>
      new win.KeyboardEvent("", { key: name, code, keyCode });
    const flags = Ci.nsITextInputProcessor.KEY_NON_PRINTABLE_KEY;
    this.replaying = true;
    try {
      for (const [, name, code] of modifiers) {
        processor.keydown(keyEvent(name, code), flags);
      }
      const event = keyEvent(key.key, key.code, key.keyCode);
      processor.keydown(event);
      processor.keyup(event);
      for (const [, name, code] of modifiers.reverse()) {
        processor.keyup(keyEvent(name, code), flags);
      }
    } finally {
      this.replaying = false;
    }
  },

  onMouseDown(win, event) {
    if (!event.isTrusted) {
      return;
    }
    const target = event.originalTarget;
    if (target?.localName !== "browser") {
      return;
    }
    const handle = this.browserHandles.get(target);
    if (!handle) {
      return;
    }
    const button = BUTTONS[event.button] ?? event.button + 1;
    if (button === 1 && !(event.shiftKey || event.ctrlKey || event.altKey
                          || event.metaKey)) {
      // Plain left presses are not bound by default. They are sent to Nyxt
      // without a wait. Otherwise, the release of a fast click would arrive
      // inside the wait and reach the page before the press.
      this.button(win, event, handle, button, "button", false);
      return;
    }
    this.button(win, event, handle, button);
  },

  /**
   * Record in controlDown whether the Control key is down in WIN after the key
   * event EVENT. Held keys that are dispatched again are skipped, because
   * their modifiers are from the time of the original key.
   */
  noteControl(win, event) {
    if (event.isTrusted && !this.replaying) {
      this.controlDown.set(win, event.ctrlKey);
    }
  },

  onWheel(win, event) {
    // Wheel events that have no modifier scroll the page. Only wheel events
    // that have a modifier can match Nyxt bindings, such as C-button4.
    if (!event.isTrusted || !(event.ctrlKey || event.altKey || event.metaKey)) {
      return;
    }
    // Gecko sends a touchpad pinch as wheel events that have the Control
    // modifier, although the Control key is up. These events are left to
    // Gecko, which zooms the page as in Firefox.
    if (event.ctrlKey && !this.controlDown.get(win)) {
      return;
    }
    const target = event.originalTarget;
    const handle = target?.localName === "browser"
          ? this.browserHandles.get(target) : null;
    if (!handle) {
      return;
    }
    let button;
    if (event.deltaY < 0) {
      button = 4;
    } else if (event.deltaY > 0) {
      button = 5;
    } else if (event.deltaX < 0) {
      button = 6;
    } else if (event.deltaX > 0) {
      button = 7;
    } else {
      return;
    }
    this.button(win, event, handle, button, "scroll");
  },

  /**
   * Send BUTTON, the button of EVENT, to Nyxt as the request OP for the buffer
   * HANDLE. If WAIT is true, wait for the answer and prevent the default
   * action of EVENT if Nyxt consumed the press.
   */
  button(win, event, handle, button, op = "button", wait = true) {
    const rect = event.originalTarget.getBoundingClientRect();
    const message = {
      op,
      buffer: handle,
      window: this.windowHandles.get(win),
      button,
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
      ...this.modifiers(event),
    };
    if (!wait) {
      if (this.connection?.open) {
        this.connection.send({ id: this.nextId++, ...message });
      }
      return;
    }
    const consumed = this.requestSync(message, INPUT_TIMEOUT_MS);
    if (consumed) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  },

  onFocus(win, event) {
    const target = event.originalTarget;
    if (target?.localName === "browser") {
      const handle = this.browserHandles.get(target);
      if (handle) {
        this.sendEvent("focus", { buffer: handle, window: this.windowHandles.get(win) });
      }
    }
  },

  onOverLink(win, url) {
    const handle = this.selectedHandle(win);
    if (handle) {
      this.sendEvent("hover", { buffer: handle, url: url ?? "" });
    }
  },

  onClose(win, event) {
    if (win.nyxtClosing || !this.connection?.open) {
      return;
    }
    // The compositor requested to close the window. Prevent the close and
    // send the request to Nyxt. Nyxt deletes the window.
    event.preventDefault();
    event.stopImmediatePropagation();
    this.sendEvent("window-close-request", { window: this.windowHandles.get(win) });
  },

  /* Tabs. */

  onTabOpen(win, event) {
    const tab = event.target;
    if (this.expectTab || event.detail?.adoptedTab) {
      return;
    }
    if (this.internal > 0) {
      tab.setAttribute("nyxt-unowned", "true");
      return;
    }
    // This tab was opened by a page, an extension or a Firefox command.
    const handle = this.register({
      kind: "page",
      tab,
      browser: tab.linkedBrowser,
      window: win,
    });
    const opener = tab.openerTab?.linkedBrowser;
    this.sendEvent("tab-open", {
      buffer: handle,
      window: this.windowHandles.get(win),
      opener: opener ? this.browserHandles.get(opener) ?? null : null,
      url: tab.linkedBrowser.currentURI?.spec ?? "about:blank",
      background: !tab.selected,
    });
  },

  /**
   * Report a tab selected by Firefox, such as the tab of a link opened in a
   * new tab. The tabs selected by the bridge are not reported. A tab selected
   * because the selected tab is closed is not reported either, because Nyxt
   * chooses the next buffer itself.
   */
  onTabSelect(win, event) {
    if (this.internal > 0 || this.expectTab || event.detail?.previousTab?.closing) {
      return;
    }
    const handle = this.browserHandles.get(event.target.linkedBrowser);
    if (handle) {
      this.sendEvent("tab-selected", { buffer: handle, window: this.windowHandles.get(win) });
    }
  },

  onTabClose(win, event) {
    const tab = event.target;
    const handle = this.browserHandles.get(tab.linkedBrowser);
    if (!handle || this.internal > 0 || event.detail?.adoptedBy) {
      return;
    }
    const entry = this.buffers.get(handle);
    if (entry?.tab === tab) {
      this.buffers.delete(handle);
      this.sendEvent("tab-closed", { buffer: handle });
    }
  },

  onTitle(event) {
    const browser = event.target;
    const handle = this.browserHandles.get(browser);
    if (handle) {
      this.sendEvent("title-changed", { buffer: handle, title: browser.contentTitle ?? "" });
    }
  },

  progressListener: {
    onStateChange(browser, webProgress, request, flags, status) {
      if (!webProgress.isTopLevel) {
        return;
      }
      const bridge = NyxtBridge;
      const handle = bridge.browserHandles.get(browser);
      if (!handle) {
        return;
      }
      const L = Ci.nsIWebProgressListener;
      if (!(flags & L.STATE_IS_NETWORK)) {
        return;
      }
      if (flags & L.STATE_START) {
        let url = browser.currentURI?.spec ?? "";
        try {
          url = request.QueryInterface(Ci.nsIChannel).URI.spec;
        } catch (error) {}
        bridge.sendEvent("load-started", { buffer: handle, url });
      } else if (flags & L.STATE_STOP) {
        const url = browser.currentURI?.spec ?? "";
        if (Components.isSuccessCode(status)) {
          bridge.sendEvent("load-finished", {
            buffer: handle, url, title: browser.contentTitle ?? "",
          });
        } else if (status !== NS_BINDING_ABORTED) {
          bridge.sendEvent("load-failed", { buffer: handle, url });
        }
      }
    },

    onLocationChange(browser, webProgress, request, location, flags) {
      if (!webProgress.isTopLevel) {
        return;
      }
      const bridge = NyxtBridge;
      const handle = bridge.browserHandles.get(browser);
      if (!handle) {
        return;
      }
      const sameDocument = flags & Ci.nsIWebProgressListener.LOCATION_CHANGE_SAME_DOCUMENT;
      bridge.sendEvent("url-changed", {
        buffer: handle,
        url: location.spec,
        committed: !sameDocument,
      });
    },
  },

  /* Schemes. */

  /** Answer MESSAGE, a scheme request from a content process. */
  receiveMessage(message) {
    if (message.name !== "NyxtGecko:Scheme") {
      return;
    }
    const { id, url } = message.data;
    const target = message.target;
    this.schemeContent(url).then(
      result => target.sendAsyncMessage("NyxtGecko:SchemeReply", { id, ...result }),
      error => target.sendAsyncMessage("NyxtGecko:SchemeReply", {
        id, error: String(error),
      }));
  },

  /** Request the content of URL from Nyxt. Return a promise of the answer. */
  schemeContent(url) {
    return this.request({ op: "scheme", url });
  },

  /* Downloads. */

  async watchDownloads() {
    if (this.downloadView) {
      return;
    }
    const list = await lazy.Downloads.getList(lazy.Downloads.ALL);
    this.downloadIds = new WeakMap();
    this.downloadObjects = new Map();
    this.nextDownload = 1;
    const report = download => {
      let id = this.downloadIds.get(download);
      if (!id) {
        id = this.nextDownload++;
        this.downloadIds.set(download, id);
        this.downloadObjects.set(id, download);
      }
      let state = "progressing";
      if (download.succeeded) {
        state = "completed";
      } else if (download.canceled) {
        state = "cancelled";
      } else if (download.error) {
        state = "interrupted";
      }
      this.sendEvent("download", {
        id,
        url: download.source.url,
        state,
        received: download.currentBytes,
        total: download.totalBytes,
        percent: download.hasProgress ? download.progress : 0,
        path: download.target.path,
      });
    };
    this.downloadView = {
      onDownloadAdded: report,
      onDownloadChanged: report,
    };
    await list.addView(this.downloadView);
  },

  /* Requests from Nyxt. */

  ops: {
    "window-make"() {
      if (this.initialWindow && this.windows.has(this.initialWindow)) {
        const handle = this.initialWindow;
        this.initialWindow = null;
        return handle;
      }
      const win = lazy.BrowserWindowTracker.openWindow({});
      return new Promise(resolve => this.windowWaiters.set(win, resolve));
    },

    "window-delete"({ window }) {
      const win = this.windows.get(window);
      if (!win || win.closed) {
        return null;
      }
      if (this.initialWindow === window) {
        this.initialWindow = null;
      }
      // In Nyxt, buffers are not deleted with their window. Move the tabs of
      // these buffers to another window.
      const other = this.otherWindow(win);
      if (other) {
        for (const entry of [...this.buffers.values()]) {
          if (entry.kind === "page" && windowOf(entry.tab) === win) {
            this.moveTab(entry, other, false);
          }
        }
      }
      win.nyxtClosing = true;
      this.internal++;
      try {
        win.close();
      } finally {
        this.internal--;
      }
      return null;
    },

    "window-set-buffer"({ window, buffer, focus }) {
      const win = this.window(window);
      const entry = this.buffer(buffer);
      if (entry.kind !== "page") {
        return null;
      }
      if (windowOf(entry.tab) !== win) {
        this.moveTab(entry, win, true);
      }
      this.internal++;
      try {
        win.gBrowser.selectedTab = entry.tab;
        // Remove the tabs of this window that are not Nyxt buffers.
        for (const tab of [...win.gBrowser.tabs]) {
          if (tab.hasAttribute("nyxt-unowned") && tab !== entry.tab) {
            win.gBrowser.removeTab(tab, { animate: false, skipPermitUnload: true });
          }
        }
      } finally {
        this.internal--;
      }
      if (focus) {
        entry.browser.focus();
      }
      return null;
    },

    "window-title"({ window }) {
      return this.window(window).document.title;
    },

    "window-set-title"({ window, title }) {
      this.window(window).document.title = title;
      return null;
    },

    "window-size"({ window }) {
      const win = this.window(window);
      return { width: win.innerWidth, height: win.innerHeight };
    },

    "window-fullscreen"({ window, value }) {
      this.window(window).fullScreen = !!value;
      return null;
    },

    "window-maximize"({ window, value }) {
      const win = this.window(window);
      if (value) {
        win.maximize();
      } else {
        win.restore();
      }
      return null;
    },

    "window-raise"({ window }) {
      this.window(window).focus();
      return null;
    },

    "window-active"() {
      const win = Services.focus.activeWindow;
      return (win && this.windowHandles.get(win)) ?? null;
    },

    "buffer-make"({ kind, window, url, background, handle, side, width }) {
      if (handle && this.buffers.has(handle)) {
        throw new Error(`Buffer ${handle} exists`);
      }
      if (kind === "page") {
        let win = window ? this.windows.get(window) : null;
        if (!win || win.closed) {
          win = this.windows.get(this.initialWindow) ?? lazy.BrowserWindowTracker.getTopWindow();
        }
        const tab = this.makeTab(win, url, background ?? true);
        return this.register({ handle, kind, tab, browser: tab.linkedBrowser, window: win });
      }
      const win = this.window(window);
      const browser = this.makeViewBrowser(win, kind, side);
      const entry = { handle, kind, browser, window: win };
      if (kind === "panel") {
        // Nyxt can load the page of a panel before about:blank is loaded,
        // so the load events are sent from the start.
        browser.style.width = `${Math.max(0, width | 0)}px`;
        this.watchView(entry);
      }
      entry.ready = this.loadBlank(browser);
      return this.register(entry);
    },

    "buffer-delete"({ buffer }) {
      const entry = this.buffers.get(buffer);
      if (!entry) {
        return null;
      }
      this.buffers.delete(buffer);
      this.internal++;
      try {
        if (entry.kind === "page") {
          const win = windowOf(entry.tab);
          if (win && !win.closed && entry.tab.isConnected) {
            win.gBrowser.removeTab(entry.tab, { animate: false, skipPermitUnload: true });
          }
        } else {
          entry.browser.remove();
        }
      } finally {
        this.internal--;
      }
      return null;
    },

    "buffer-load"({ buffer, url }) {
      const entry = this.buffer(buffer);
      entry.browser.fixupAndLoadURIString(url, {
        triggeringPrincipal: systemPrincipal(),
      });
      return null;
    },

    "buffer-load-html"({ buffer, html }) {
      const entry = this.buffer(buffer);
      const url = "data:text/html;charset=utf-8," + encodeURIComponent(html);
      entry.browser.loadURI(Services.io.newURI(url), {
        triggeringPrincipal: systemPrincipal(),
      });
      return null;
    },

    "buffer-reload"({ buffer }) {
      this.buffer(buffer).browser.reload();
      return null;
    },

    "buffer-stop"({ buffer }) {
      this.buffer(buffer).browser.stop();
      return null;
    },

    "buffer-back"({ buffer }) {
      const browser = this.buffer(buffer).browser;
      if (browser.canGoBack) {
        browser.goBack();
      }
      return null;
    },

    "buffer-forward"({ buffer }) {
      const browser = this.buffer(buffer).browser;
      if (browser.canGoForward) {
        browser.goForward();
      }
      return null;
    },

    "buffer-eval"({ buffer, code }) {
      return this.evaluate(this.buffer(buffer), code);
    },

    "buffer-url"({ buffer }) {
      return this.buffer(buffer).browser.currentURI?.spec ?? "";
    },

    "buffer-title"({ buffer }) {
      return this.buffer(buffer).browser.contentTitle ?? "";
    },

    "buffer-focus"({ buffer }) {
      const entry = this.buffer(buffer);
      const win = windowOf(entry.browser);
      if (entry.kind === "page" && win.gBrowser.selectedTab !== entry.tab) {
        this.internal++;
        try {
          win.gBrowser.selectedTab = entry.tab;
        } finally {
          this.internal--;
        }
      }
      entry.browser.focus();
      return null;
    },

    "buffer-focused-p"({ buffer }) {
      const entry = this.buffer(buffer);
      const win = windowOf(entry.browser);
      return Services.focus.activeWindow === win
        && win.document.activeElement === entry.browser;
    },

    "buffer-set-height"({ buffer, height }) {
      const entry = this.buffer(buffer);
      entry.browser.style.height = `${Math.max(0, height | 0)}px`;
      return null;
    },

    "panel-show"({ buffer, width }) {
      const browser = this.buffer(buffer).browser;
      browser.style.width = `${Math.max(0, width | 0)}px`;
      browser.hidden = false;
      return null;
    },

    /**
     * Put the panels of WINDOW in order. LEFT is the list of the panels on
     * the left, from the edge of the window to the page. RIGHT is the list
     * of the panels on the right, from the page to the edge of the window.
     */
    "panels-arrange"({ window, left, right }) {
      const win = this.window(window);
      const content = win.document.getElementById("tabbrowser-tabbox");
      const parent = content.parentNode;
      // The panels on the left go before the page. The loop starts with the
      // panel next to the page.
      let next = content;
      for (const handle of [...left].reverse()) {
        const browser = this.buffer(handle).browser;
        browser.setAttribute("nyxt-side", "left");
        if (browser.nextSibling !== next) {
          parent.moveBefore(browser, next);
        }
        next = browser;
      }
      // The panels on the right go after the page.
      let previous = content;
      for (const handle of right) {
        const browser = this.buffer(handle).browser;
        browser.setAttribute("nyxt-side", "right");
        if (previous.nextSibling !== browser) {
          parent.moveBefore(browser, previous.nextSibling);
        }
        previous = browser;
      }
      return null;
    },

    "panel-hide"({ buffer }) {
      this.buffer(buffer).browser.hidden = true;
      return null;
    },

    "buffer-set-background-color"({ buffer, color }) {
      this.buffer(buffer).browser.style.backgroundColor = color;
      return null;
    },

    "buffer-geometry"({ buffer }) {
      const rect = this.buffer(buffer).browser.getBoundingClientRect();
      return [Math.round(rect.x), Math.round(rect.y),
              Math.round(rect.width), Math.round(rect.height)];
    },

    "buffer-zoom"({ buffer }) {
      return this.buffer(buffer).browser.fullZoom;
    },

    "buffer-set-zoom"({ buffer, ratio }) {
      const entry = this.buffer(buffer);
      const win = windowOf(entry.browser);
      if (entry.kind === "page" && win.FullZoom) {
        win.FullZoom.setZoom(ratio, entry.browser);
      } else {
        entry.browser.fullZoom = ratio;
      }
      return null;
    },

    "buffer-command"({ buffer, command }) {
      const entry = this.buffer(buffer);
      const win = windowOf(entry.browser);
      if (win.document.activeElement !== entry.browser) {
        entry.browser.focus();
      }
      win.goDoCommand(command);
      return null;
    },

    "buffer-muted"({ buffer }) {
      return this.buffer(buffer).browser.audioMuted;
    },

    "buffer-set-muted"({ buffer, value }) {
      const browser = this.buffer(buffer).browser;
      if (value) {
        browser.mute();
      } else {
        browser.unmute();
      }
      return null;
    },

    async "buffer-download"({ url }) {
      await this.watchDownloads();
      const download = await lazy.Downloads.createDownload({
        source: url,
        target: await lazy.Downloads.getPreferredDownloadsDirectory()
          .then(dir => PathUtils.join(dir, decodeURIComponent(
            new URL(url).pathname.split("/").pop() || "download"))),
      });
      const list = await lazy.Downloads.getList(lazy.Downloads.ALL);
      await list.add(download);
      download.start().catch(() => {});
      return null;
    },

    "download-cancel"({ id }) {
      this.downloadObjects?.get(id)?.cancel();
      return null;
    },

    "buffer-inspector"({ buffer }) {
      const entry = this.buffer(buffer);
      if (entry.kind !== "page") {
        return null;
      }
      const { gDevTools } = ChromeUtils.importESModule(
        "resource://devtools/client/framework/devtools.sys.mjs");
      gDevTools.showToolboxForTab(entry.tab);
      return null;
    },

    "register-schemes"({ schemes }) {
      lazy.NyxtSchemes.registerParent(schemes, url => this.schemeContent(url));
      Services.ppmm.sharedData.set("nyxt-gecko:schemes", schemes);
      Services.ppmm.sharedData.flush();
      Services.ppmm.loadProcessScript("resource://nyxt-gecko/scheme-process.js", true);
      return null;
    },

    "watch-downloads"() {
      return this.watchDownloads().then(() => null);
    },

    "clear-cache"() {
      Services.cache2.clear();
      return null;
    },

    "quit"() {
      Services.tm.dispatchToMainThread(() => {
        Services.startup.quit(Ci.nsIAppStartup.eForceQuit);
      });
      return null;
    },

    "ping"() {
      return "pong";
    },

    /**
     * Return a description of the windows, the tabs and the focus. It is used
     * for debugging.
     */
    "state"() {
      const windows = [];
      for (const [handle, win] of this.windows) {
        const active = win.document.activeElement;
        windows.push({
          window: handle,
          active: Services.focus.activeWindow === win,
          focusedElement: active?.localName ?? null,
          focusedBuffer: (active && this.browserHandles.get(active)) ?? null,
          views: [...win.document.getElementById("nyxt-bottom").children].map(
            browser => ({
              buffer: this.browserHandles.get(browser) ?? null,
              height: browser.style.height,
              transparent: browser.getAttribute("transparent"),
              background: win.getComputedStyle(browser).backgroundColor,
            })),
          panels: [...win.document.querySelectorAll('browser[nyxt-kind="panel"]')].map(
            browser => ({
              buffer: this.browserHandles.get(browser) ?? null,
              side: browser.getAttribute("nyxt-side"),
              hidden: browser.hidden,
              url: browser.currentURI?.spec ?? "",
              rect: (r => [r.x, r.y, r.width, r.height])(browser.getBoundingClientRect()),
            })),
          // The children of the box that holds the page and the panels.
          layout: [...win.document.getElementById("browser").children].map(child => ({
            element: child.id || child.localName,
            kind: child.getAttribute("nyxt-kind"),
            order: win.getComputedStyle(child).order,
            display: win.getComputedStyle(child).display,
            rect: (r => [r.x, r.width])(child.getBoundingClientRect()),
          })),
          theme: win.document.documentElement.getAttribute("nyxt-theme"),
          bottomBackground: win.getComputedStyle(
            win.document.getElementById("nyxt-bottom")).backgroundColor,
          tabs: [...win.gBrowser.tabs].map(tab => ({
            buffer: this.browserHandles.get(tab.linkedBrowser) ?? null,
            selected: tab.selected,
            unowned: tab.hasAttribute("nyxt-unowned"),
            url: tab.linkedBrowser.currentURI?.spec ?? "",
            docShellActive: tab.linkedBrowser.docShellIsActive,
            rect: (r => [r.x, r.y, r.width, r.height])(
              tab.linkedBrowser.getBoundingClientRect()),
          })),
        });
      }
      const buffers = [...this.buffers.values()].map(entry => ({
        buffer: entry.handle,
        kind: entry.kind,
        tab: entry.tab ? String(entry.tab) : null,
        tabConnected: entry.tab?.isConnected ?? null,
        window: (entry.window && this.windowHandles.get(entry.window)) ?? null,
      }));
      return { windows, buffers, heldKeys: this.keyQueue.length, theme: this.theme };
    },
  },

  /** Move the tab of ENTRY to WIN. Select the tab if SELECT is true. */
  moveTab(entry, win, select) {
    const source = windowOf(entry.tab);
    this.internal++;
    let tab;
    try {
      // Firefox closes a window if the last tab of the window is moved away.
      // The source window is still a Nyxt window, so a blank tab is added to
      // it. The blank tab is removed when Nyxt shows another buffer in the
      // window.
      if (source !== win && !source.nyxtClosing && source.gBrowser.tabs.length === 1) {
        source.gBrowser.addTrustedTab("about:blank", {
          inBackground: true,
          skipAnimation: true,
        });
      }
      tab = win.gBrowser.adoptTab(entry.tab, { selectTab: select });
    } finally {
      this.internal--;
    }
    if (!tab) {
      throw new Error(`Cannot move buffer ${entry.handle}`);
    }
    tab.removeAttribute("nyxt-unowned");
    entry.tab = tab;
    entry.browser = tab.linkedBrowser;
    entry.window = win;
    this.browserHandles.set(entry.browser, entry.handle);
  },
};

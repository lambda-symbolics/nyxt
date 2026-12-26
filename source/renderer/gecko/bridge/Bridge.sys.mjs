/* SPDX-FileCopyrightText: Atlas Engineer LLC
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * The bridge between Nyxt and Firefox. It runs in the parent process.
 *
 * Nyxt listens on a Unix socket. The bridge connects to it and both sides
 * exchange one JSON object per line:
 *
 * - {"id": N, "op": NAME, ...} is a request. The answer is
 *   {"reply": N, "value": V} or {"reply": N, "error": MESSAGE}.
 * - {"event": NAME, ...} is an event. It has no answer.
 *
 * Nyxt asks the bridge to make windows and buffers, to load URLs and to
 * evaluate JavaScript. The bridge asks Nyxt whether a key or a button is
 * bound and asks for the content of the Nyxt URL schemes.
 *
 * A Nyxt window is a Firefox window. A page buffer is a Firefox tab. The
 * status, message and prompt buffers are extra browsers at the bottom of
 * the window.
 */

import { setTimeout } from "resource://gre/modules/Timer.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  Downloads: "resource://gre/modules/Downloads.sys.mjs",
  E10SUtils: "resource://gre/modules/E10SUtils.sys.mjs",
  NyxtSchemes: "resource://nyxt-gecko/Schemes.sys.mjs",
});

/** The time in milliseconds that a key waits for the answer of Nyxt. */
const INPUT_TIMEOUT_MS = 500;

/** The time in milliseconds that an evaluation waits for a document. */
const DOCUMENT_TIMEOUT_MS = 10000;

const MODIFIER_KEYS = new Set([
  "Alt", "AltGraph", "CapsLock", "Control", "Fn", "FnLock", "Hyper", "Meta",
  "NumLock", "OS", "ScrollLock", "Shift", "Super", "Symbol", "SymbolLock",
  "Dead", "Unidentified", "Process",
]);

/** The X11 button numbers of the DOM mouse buttons, as Nyxt names them. */
const BUTTONS = { 0: 1, 1: 2, 2: 3, 3: 8, 4: 9 };

const NS_BINDING_ABORTED = 0x804b0002;

function systemPrincipal() {
  return Services.scriptSecurityManager.getSystemPrincipal();
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Convert UTF-8 bytes to a binary string, in chunks that fit the stack. */
function binaryString(bytes) {
  let result = "";
  for (let start = 0; start < bytes.length; start += 0x8000) {
    result += String.fromCharCode.apply(
      null, bytes.subarray(start, start + 0x8000));
  }
  return result;
}

/**
 * A connection to the Unix socket of Nyxt. RECEIVE is called with each
 * message. CLOSED is called once when Nyxt closes the socket.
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
      // A readable stream without data is at its end.
      this.close();
      return;
    }
    const bytes = new Uint8Array(count);
    this.binaryInput.readArrayBuffer(count, bytes.buffer);
    // Wait for more data before the messages are handled. A handler can
    // spin the event loop, and the answers must still arrive during the spin.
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
          console.error("nyxt-gecko: unreadable message", line, error);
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
  /** Requests sent to Nyxt that wait for an answer, by id. */
  pending: new Map(),
  /** Nyxt windows by handle. */
  windows: new Map(),
  windowHandles: new WeakMap(),
  /** Windows opened by window-make, which wait for their startup. */
  windowWaiters: new Map(),
  /** The first Firefox window, until Nyxt asks for a window. */
  initialWindow: null,
  /** Buffers by handle: {handle, kind, browser, tab, window, ready}. */
  buffers: new Map(),
  browserHandles: new WeakMap(),
  /** Non-zero while the bridge itself opens, moves or closes tabs. */
  internal: 0,
  /** The tab that addTab is about to open for Nyxt. */
  expectTab: false,

  /** The held keys that wait for Nyxt, in the order of arrival. */
  keyQueue: [],

  /** True while a key waits for the answer of Nyxt. */
  keyBusy: false,

  /** True while a held key is dispatched again. */
  replaying: false,

  /** The text input processors of the windows, used to dispatch held keys. */
  inputProcessors: new WeakMap(),

  startup(socketPath) {
    this.socketPath = socketPath;
    ChromeUtils.registerWindowActor("Nyxt", {
      parent: { esModuleURI: "resource://nyxt-gecko/NyxtParent.sys.mjs" },
      child: { esModuleURI: "resource://nyxt-gecko/NyxtChild.sys.mjs" },
      allFrames: false,
    });
    Services.obs.addObserver(this, "browser-delayed-startup-finished");
    Services.ppmm.addMessageListener("NyxtGecko:Scheme", this);
  },

  observe(subject, topic) {
    if (topic === "browser-delayed-startup-finished") {
      this.windowStarted(subject);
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
    // Nyxt quit or crashed. Firefox does not outlive it.
    Services.startup.quit(Ci.nsIAppStartup.eForceQuit);
  },

  sendEvent(name, data = {}) {
    this.connection?.send({ event: name, ...data });
  },

  /** Send a request to Nyxt. Return a promise of the answer. */
  request(message) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.connection.send({ id, ...message });
    });
  },

  /**
   * Send a request to Nyxt and spin the event loop until the answer arrives
   * or TIMEOUT milliseconds pass. Return the answer, or null on a timeout.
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
      // A page or an extension opened this window. Its tabs are buffers.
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
    doc.documentElement.setAttribute("nyxt", "true");
    win.windowUtils.loadSheetUsingURIString(
      "resource://nyxt-gecko/nyxt-window.css", win.windowUtils.AUTHOR_SHEET);
    const bottom = doc.createXULElement("vbox");
    bottom.id = "nyxt-bottom";
    doc.getElementById("browser").after(bottom);
    // The tabs of a new window belong to Firefox until Nyxt shows a buffer.
    for (const tab of win.gBrowser.tabs) {
      tab.setAttribute("nyxt-unowned", "true");
    }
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
    win.gBrowser.addTabsProgressListener(this.progressListener);
    // Nyxt sets the window title.
    win.gBrowser.updateTitlebar = function () {};
    // Nyxt shows the link under the pointer in its message buffer.
    win.XULBrowserWindow.setOverLink = url => this.onOverLink(win, url);
    return handle;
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

  /** Return another open Nyxt window than WIN, or null. */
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

  /** Make a browser for a status, message, prompt or panel buffer. */
  makeViewBrowser(win, kind) {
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
    browser.style.height = "0px";
    const bottom = doc.getElementById("nyxt-bottom");
    // The prompt is above the status bar, and the message bar is last.
    const order = { prompt: 0, status: 1, message: 2 };
    const before = [...bottom.children].find(
      child => order[child.getAttribute("nyxt-kind")] > order[kind]);
    bottom.insertBefore(browser, before ?? null);
    return browser;
  },

  /** Load about:blank in BROWSER. Return a promise of the end of the load. */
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

  /** Return the Nyxt actor of the current document of BROWSER. */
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

  /** Return the buffer that receives EVENT, or null for chrome elements. */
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
   * Handle a key press. The key is sent to Nyxt, and the default action of
   * the key is prevented if Nyxt consumes it.
   *
   * A key that arrives while another key waits for Nyxt is held back and
   * dispatched again later. The wait spins a nested event loop, and the key
   * that arrives inside it would otherwise act before the key that waits.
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

  /** Send KEY to Nyxt for the buffer HANDLE. Return true if Nyxt consumed it. */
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
   * Send the held keys to Nyxt in order. Dispatch each key that Nyxt does
   * not consume again, to the element that has the focus now.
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

  /** Dispatch KEY with the modifiers of KEY to the focused element of WIN. */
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
      // A plain left press is not bound by default. It is sent to Nyxt
      // without a wait, because the release of a fast click would arrive
      // inside the wait and reach the page before the press.
      this.button(win, event, handle, button, "button", false);
      return;
    }
    this.button(win, event, handle, button);
  },

  onWheel(win, event) {
    // A plain wheel scrolls the page. Only a wheel with a modifier can be
    // a Nyxt binding, such as C-button4.
    if (!event.isTrusted || !(event.ctrlKey || event.altKey || event.metaKey)) {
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
   * Send a button press to Nyxt. If WAIT is true, prevent the default action
   * of EVENT if Nyxt consumes the press.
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
    // The compositor asks to close the window. Nyxt decides.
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
    // A page, an extension or a Firefox command opened this tab.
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

  /** Answer a scheme request of a content process. */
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

  /** Ask Nyxt for the content of URL. */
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

  /* Requests of Nyxt. */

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
      // Buffers outlive their window in Nyxt. Move their tabs away.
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
      win.gBrowser.selectedTab = entry.tab;
      // Firefox tabs of this window are not Nyxt buffers.
      this.internal++;
      try {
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

    "buffer-make"({ kind, window, url, background, handle }) {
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
      const browser = this.makeViewBrowser(win, kind);
      const entry = { handle, kind, browser, window: win };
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
        win.gBrowser.selectedTab = entry.tab;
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

    /** Describe the windows, tabs and focus, for debugging. */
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
            })),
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
      return { windows, buffers, heldKeys: this.keyQueue.length };
    },
  },

  /** Move the tab of ENTRY to WIN. */
  moveTab(entry, win, select) {
    const source = windowOf(entry.tab);
    this.internal++;
    let tab;
    try {
      // Firefox closes a window when its last tab moves away. The Nyxt
      // window stays, so it keeps a blank tab until it shows another buffer.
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

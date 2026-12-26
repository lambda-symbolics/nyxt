/* SPDX-FileCopyrightText: Atlas Engineer LLC
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * A module that defines the protocol handlers for the URL schemes of Nyxt,
 * such as nyxt, nyxt-resource and lisp. The content is produced by Nyxt. The
 * parent process requests the content from Nyxt over the socket. Content
 * processes request the content from the parent process.
 */

const FLAGS =
  Ci.nsIProtocolHandler.URI_LOADABLE_BY_ANYONE |
  Ci.nsIProtocolHandler.URI_IS_POTENTIALLY_TRUSTWORTHY |
  Ci.nsIProtocolHandler.URI_NOAUTH;

const EXTENSION_TYPES = {
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  css: "text/css",
  js: "text/javascript",
  json: "application/json",
};

const EMPTY_DOCUMENT = "<html><head></head><body></body></html>";

/**
 * Return the content type of a channel for URI. The type is set before the
 * answer of Nyxt arrives, so it is derived from URI:
 *
 * - lisp URLs get application/json.
 * - URLs that end in a known file extension get the type of that extension.
 * - All other URLs get text/html.
 */
function contentType(uri) {
  if (uri.scheme === "lisp") {
    return "application/json";
  }
  const match = /\.([a-z0-9]+)\/?(?:[?#].*)?$/i.exec(uri.spec);
  return (match && EXTENSION_TYPES[match[1].toLowerCase()]) || "text/html";
}

class SchemeHandler {
  constructor(scheme, fetch) {
    this.scheme = scheme;
    this.fetch = fetch;
  }

  get defaultPort() {
    return -1;
  }

  get protocolFlags() {
    return FLAGS;
  }

  allowPort() {
    return false;
  }

  newChannel(uri, loadInfo) {
    const pipe = Cc["@mozilla.org/pipe;1"].createInstance(Ci.nsIPipe);
    // Writes to the output do not block. The input is read asynchronously,
    // so the channel can wait for the answer of Nyxt.
    pipe.init(true, true, 0, 0xffffffff);
    const inner = Cc["@mozilla.org/network/input-stream-channel;1"]
          .createInstance(Ci.nsIInputStreamChannel);
    inner.setURI(uri);
    inner.contentStream = pipe.inputStream;
    const channel = inner.QueryInterface(Ci.nsIChannel);
    channel.loadInfo = loadInfo;
    const type = contentType(uri);
    channel.contentType = type;
    if (type.startsWith("text/") || type === "application/json") {
      channel.contentCharset = "UTF-8";
    }
    const output = Cc["@mozilla.org/binaryoutputstream;1"]
          .createInstance(Ci.nsIBinaryOutputStream);
    output.setOutputStream(pipe.outputStream);
    this.fetch(uri.spec).then(
      result => {
        let body = result?.body ? atob(result.body) : "";
        if (!body && type === "text/html") {
          body = EMPTY_DOCUMENT;
        }
        try {
          if (body) {
            output.writeBytes(body, body.length);
          }
        } finally {
          pipe.outputStream.close();
        }
      },
      error => {
        console.error("nyxt-gecko: scheme request failed", uri.spec, error);
        pipe.outputStream.close();
      });
    return channel;
  }

  QueryInterface = ChromeUtils.generateQI(["nsIProtocolHandler"]);
}

export const NyxtSchemes = {
  registered: new Set(),

  /**
   * Register protocol handlers for SCHEMES in this process. FETCH is a
   * function that takes a URL and returns a promise of the content.
   */
  register(schemes, fetch) {
    for (const scheme of schemes) {
      if (this.registered.has(scheme)) {
        continue;
      }
      try {
        Services.io.registerProtocolHandler(
          scheme, new SchemeHandler(scheme, fetch), FLAGS, -1);
        this.registered.add(scheme);
      } catch (error) {
        console.error("nyxt-gecko: cannot register scheme", scheme, error);
      }
    }
  },

  registerParent(schemes, fetch) {
    this.register(schemes, fetch);
  },

  /**
   * Register the schemes of Nyxt in this content process. The content of the
   * URLs is requested from the parent process.
   */
  registerContent() {
    const schemes = Services.cpmm.sharedData.get("nyxt-gecko:schemes") ?? [];
    let nextId = 1;
    const waiting = new Map();
    Services.cpmm.addMessageListener("NyxtGecko:SchemeReply", message => {
      const waiter = waiting.get(message.data.id);
      if (waiter) {
        waiting.delete(message.data.id);
        if (message.data.error) {
          waiter.reject(new Error(message.data.error));
        } else {
          waiter.resolve(message.data);
        }
      }
    });
    this.register(schemes, url => new Promise((resolve, reject) => {
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      Services.cpmm.sendAsyncMessage("NyxtGecko:Scheme", { id, url });
    }));
  },
};

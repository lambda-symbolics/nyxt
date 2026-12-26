/* SPDX-FileCopyrightText: Atlas Engineer LLC
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * The content side of the Nyxt window actor. It evaluates the JavaScript of
 * Nyxt in the page.
 */

export class NyxtChild extends JSWindowActorChild {
  receiveMessage(message) {
    if (message.name === "eval") {
      return this.evaluate(message.data.code);
    }
    return null;
  }

  /**
   * Evaluate CODE in a sandbox of the page and return {value: JSON} or
   * {error: MESSAGE}.
   *
   * The sandbox has the principal of the page and sees the page objects
   * without Xray wrappers. The page Content-Security-Policy does not apply
   * to it, so Nyxt scripts also work on pages that forbid eval.
   */
  evaluate(code) {
    const win = this.contentWindow;
    if (!win) {
      return { error: "The buffer has no document." };
    }
    // An actor belongs to one document. Its sandbox keeps the globals of
    // the Nyxt scripts for that document.
    let sandbox = this.sandbox;
    if (!sandbox) {
      sandbox = Cu.Sandbox(win, {
        sandboxPrototype: win,
        sameZoneAs: win,
        wantXrays: false,
        sandboxName: "Nyxt",
      });
      this.sandbox = sandbox;
    }
    try {
      sandbox.__nyxtCode = code;
      // The indirect eval runs in the global scope of the sandbox, so
      // declarations of a script stay for the next script.
      const json = Cu.evalInSandbox(
        "(function () { var result = (0, eval)(__nyxtCode); " +
          "var json = JSON.stringify(result); " +
          "return json === undefined ? 'null' : json; })()",
        sandbox, null, "nyxt-eval", 1);
      return { value: json };
    } catch (error) {
      return { error: String(error) };
    } finally {
      try {
        delete sandbox.__nyxtCode;
      } catch (error) {}
    }
  }
}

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
   * Evaluate CODE in a sandbox of the page. Return {value: JSON} or
   * {error: MESSAGE}.
   *
   * The sandbox has the principal of the page. The page objects are visible in
   * the sandbox without Xray wrappers. The Content-Security-Policy of the page
   * does not apply to the sandbox. Because of that, Nyxt scripts also work on
   * pages where eval is forbidden.
   */
  evaluate(code) {
    const win = this.contentWindow;
    if (!win) {
      return { error: "The buffer has no document." };
    }
    // An actor is made for each document. The globals that Nyxt scripts
    // define for that document are kept in the sandbox of the actor.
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
      // The indirect eval runs in the global scope of the sandbox. Because of
      // that, the declarations of a script are visible to the next scripts.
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

/* SPDX-FileCopyrightText: Atlas Engineer LLC
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * A process script that registers the URL schemes of Nyxt in content
 * processes. The schemes are registered in the parent process by the bridge.
 */

if (Services.appinfo.processType !== Services.appinfo.PROCESS_TYPE_DEFAULT) {
  ChromeUtils.importESModule("resource://nyxt-gecko/Schemes.sys.mjs")
    .NyxtSchemes.registerContent();
}

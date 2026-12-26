/* SPDX-FileCopyrightText: Atlas Engineer LLC
 * SPDX-License-Identifier: BSD-3-Clause
 *
 * A process script. It registers the URL schemes of Nyxt in each content
 * process. The parent process registers them itself.
 */

if (Services.appinfo.processType !== Services.appinfo.PROCESS_TYPE_DEFAULT) {
  ChromeUtils.importESModule("resource://nyxt-gecko/Schemes.sys.mjs")
    .NyxtSchemes.registerContent();
}

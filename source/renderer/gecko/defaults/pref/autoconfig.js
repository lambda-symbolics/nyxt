// Firefox loads nyxt-gecko.cfg from the installation directory at startup.
// The sandbox is turned off, so the configuration runs with chrome privileges.
pref("general.config.filename", "nyxt-gecko.cfg");
pref("general.config.obscure_value", 0);
pref("general.config.sandbox_enabled", false);

import assert from "node:assert/strict";
import test from "node:test";

import { isCodingApp } from "@shared/coding-apps";

test("isCodingApp 识别 T3 Code 在 macOS 与 Linux 下的标识及各发布渠道名", () => {
  const cases: Array<[string | null, string | null, boolean, string]> = [
    ["com.t3tools.t3code", "T3 Code", true, "macOS stable bundle id"],
    ["com.t3tools.t3code", "T3 Code (Nightly)", true, "macOS Nightly"],
    ["com.t3tools.t3code.dev", "T3 Code (Dev)", true, "macOS dev bundle id"],
    ["com.t3tools.t3code-nightly", "T3 Code (Nightly)", true, "hyphen channel bundle id"],
    ["com.t3tools.T3Code", "T3 Code (Nightly)", true, "Linux Wayland/Hyprland class"],
    ["com.t3tools.T3Code.Development", "T3 Code", true, "Linux dev class"],
    ["t3code", null, true, "Linux StartupWMClass / binary"],
    ["t3-code", null, true, "hyphenated app id"],
    [null, "T3 Code", true, "name fallback stable"],
    [null, "T3 Code (Nightly)", true, "name fallback Nightly"],
    [null, "T3 Code (Beta)", true, "name fallback Beta"],
    [null, "T3 Code (Alpha)", true, "name fallback Alpha"],
    [null, "t3code", true, "name fallback lowercase"],
    [null, "T3-Code", true, "name fallback hyphen"],
    ["com.t3tools.t3chat", "T3 Chat", false, "T3 Chat must not match"],
    ["com.t3tools.SnapShot", "SnapShot", false, "other t3tools app must not match"],
    [null, "T3", false, "bare T3 must not match"],
    ["com.apple.Safari", "Safari", false, "browser is not coding"],
    ["com.google.Chrome", "Google Chrome", false, "Chrome is not coding"],
    ["com.todesktop.230313mzl4w4u92", "Cursor", true, "existing Cursor still matches"],
  ];

  for (const [bundleId, appName, expected, label] of cases) {
    assert.equal(isCodingApp(bundleId, appName), expected, label);
  }
});

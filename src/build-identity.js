"use strict";

// Packaged custom builds carry an identity that is independent of SemVer.
// Keeping the policy in a file shipped inside the app makes an upstream
// release lookup opt-in rather than an accidental consequence of a version
// comparison or an auto-update preference.
const packageJson = require("../package.json");

const packageBuild = packageJson && packageJson.clawdBuild && typeof packageJson.clawdBuild === "object"
  ? packageJson.clawdBuild
  : {};

const BUILD_IDENTITY = Object.freeze({
  id: String(packageBuild.id || "clawd-on-desk-codex"),
  channel: String(packageBuild.channel || "codex"),
  version: String(packageJson && packageJson.version || "0.15.0-codex.1"),
  // "protected" means no official feed, updater, installer prompt, or
  // scheduler is allowed to run. A future personal-fork feed must explicitly
  // opt into a different policy and provide its own endpoint.
  updatePolicy: String(packageBuild.updatePolicy || "protected"),
  updateFeed: typeof packageBuild.updateFeed === "string" && packageBuild.updateFeed.trim()
    ? packageBuild.updateFeed.trim()
    : null,
});

// A fork feed is deliberately narrow: the updater currently understands the
// GitHub release contract emitted by electron-builder, so accepting an
// arbitrary URL here would make a future opt-in look configured while still
// falling back to the official feed. Keep the official repository excluded as
// well; a custom build must opt into a genuinely different release owner/repo.
function getConfiguredForkFeed(identity = BUILD_IDENTITY) {
  if (!identity || identity.id === "official" || identity.updatePolicy !== "fork") return null;
  const raw = typeof identity.updateFeed === "string" ? identity.updateFeed.trim() : "";
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com") return null;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length < 2 || parts.length > 4) return null;
    const owner = parts[0];
    const repo = parts[1].replace(/\.git$/i, "");
    if (!owner || !repo
        || owner.toLowerCase() === "rullerzhou-afk"
        && repo.toLowerCase() === "clawd-on-desk") return null;
    const latestUrl = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`;
    return Object.freeze({ owner, repo, latestUrl });
  } catch {
    return null;
  }
}

function isCustomBuildProtected(identity = BUILD_IDENTITY) {
  return !!identity && identity.id !== "official" && !getConfiguredForkFeed(identity);
}

module.exports = {
  BUILD_IDENTITY,
  getConfiguredForkFeed,
  isCustomBuildProtected,
};

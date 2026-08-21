"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  BUILD_IDENTITY,
  getConfiguredForkFeed,
  isCustomBuildProtected,
} = require("../src/build-identity");

test("the packaged Codex identity is durable and protected by default", () => {
  assert.equal(BUILD_IDENTITY.id, "clawd-on-desk-codex");
  assert.equal(BUILD_IDENTITY.channel, "codex");
  assert.equal(BUILD_IDENTITY.version, "0.15.0-codex.1");
  assert.equal(BUILD_IDENTITY.updatePolicy, "protected");
  assert.equal(BUILD_IDENTITY.updateFeed, null);
  assert.equal(getConfiguredForkFeed(BUILD_IDENTITY), null);
  assert.equal(isCustomBuildProtected(BUILD_IDENTITY), true);
});

test("official and absent identities do not enable custom-build protection", () => {
  assert.equal(isCustomBuildProtected(null), false);
  assert.equal(isCustomBuildProtected({ id: "official", updatePolicy: "protected" }), false);
  assert.equal(getConfiguredForkFeed({
    id: "official",
    updatePolicy: "fork",
    updateFeed: "https://github.com/Jadeson87/clawd-on-desk",
  }), null);
});

test("accepts a deliberate HTTPS personal fork feed", () => {
  const feed = getConfiguredForkFeed({
    id: "clawd-on-desk-codex",
    updatePolicy: "fork",
    updateFeed: "https://github.com/Jadeson87/clawd-on-desk",
  });
  assert.deepEqual(feed, {
    owner: "Jadeson87",
    repo: "clawd-on-desk",
    latestUrl: "https://github.com/Jadeson87/clawd-on-desk/releases/latest",
  });
  assert.equal(isCustomBuildProtected({
    id: "clawd-on-desk-codex",
    updatePolicy: "fork",
    updateFeed: "https://github.com/Jadeson87/clawd-on-desk",
  }), false);
});

test("rejects the official feed, non-HTTPS URLs, and malformed feed URLs", () => {
  const identities = [
    {
      id: "clawd-on-desk-codex",
      updatePolicy: "fork",
      updateFeed: "https://github.com/rullerzhou-afk/clawd-on-desk",
    },
    {
      id: "clawd-on-desk-codex",
      updatePolicy: "fork",
      updateFeed: "http://github.com/Jadeson87/clawd-on-desk",
    },
    {
      id: "clawd-on-desk-codex",
      updatePolicy: "fork",
      updateFeed: "https://gitlab.com/Jadeson87/clawd-on-desk",
    },
    {
      id: "clawd-on-desk-codex",
      updatePolicy: "fork",
      updateFeed: "https://github.com/Jadeson87",
    },
    {
      id: "clawd-on-desk-codex",
      updatePolicy: "fork",
      updateFeed: "not a URL",
    },
  ];

  for (const identity of identities) {
    assert.equal(getConfiguredForkFeed(identity), null, identity.updateFeed);
    assert.equal(isCustomBuildProtected(identity), true, identity.updateFeed);
  }
});

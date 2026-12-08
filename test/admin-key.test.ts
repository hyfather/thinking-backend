// The owner's key (IA_ADMIN_TOKEN) as pasted: whitespace, line ends and quotes around it, from an
// env file or a secrets form, aren't part of it, on the backend's side or the page's.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cleanKey } from "../src/config.ts";

describe("cleanKey", () => {
  it("keeps a plain key as it is", () => assert.equal(cleanKey("3f9a0c1d"), "3f9a0c1d"));
  it("drops whitespace and line ends around it", () => {
    assert.equal(cleanKey("  3f9a0c1d\n"), "3f9a0c1d");
    assert.equal(cleanKey("3f9a0c1d\r\n"), "3f9a0c1d");
  });
  it("drops quotes around it", () => {
    assert.equal(cleanKey('"3f9a0c1d"'), "3f9a0c1d");
    assert.equal(cleanKey("'3f9a0c1d'\n"), "3f9a0c1d");
  });
  it("keeps quotes that don't surround it", () => assert.equal(cleanKey('ab"cd'), 'ab"cd'));
  it("is empty for nothing", () => {
    assert.equal(cleanKey(undefined), "");
    assert.equal(cleanKey("  "), "");
    assert.equal(cleanKey('""'), "");
  });
});

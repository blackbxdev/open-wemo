import { describe, expect, test } from "bun:test";
import { isCompiledBinary } from "../static";

describe("isCompiledBinary", () => {
  test.each([
    "/$bunfs/root/packages/bridge/src/server",
    "$bunfs/root/packages/bridge/src/server",
    "/$bunfs",
    "B:/~BUN/root/packages/bridge/src/server",
    "B:\\~BUN\\root\\packages\\bridge\\src\\server",
    "b:/~bun/root/packages/bridge/src/server",
    "b:\\~bun\\root\\packages\\bridge\\src\\server",
    "B:/~BUN",
  ])("recognizes embedded directory %s", (dir) => {
    expect(isCompiledBinary(dir)).toBe(true);
  });

  test.each([
    "/home/dev/open-wemo/packages/bridge/src/server",
    "C:\\Users\\dev\\open-wemo\\packages\\bridge\\src\\server",
    "C:/dev/~BUN/open-wemo/packages/bridge/src/server",
    "B:/~bundle/open-wemo/packages/bridge/src/server",
    "/home/dev/$bunfs-project/packages/bridge/src/server",
  ])("recognizes filesystem directory %s", (dir) => {
    expect(isCompiledBinary(dir)).toBe(false);
  });
});

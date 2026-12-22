import { it, expect } from "vitest";
import { modCopy } from "./mod-metadata";

it("resolves custom mod metadata by locale and falls back to its original copy", () => {
  const base = { name: "Original", description: "Default description" };
  const mod = { ...base, locales: {
    zh: { name: "名称", description: "简介" },
    "zh-TW": { name: "名稱", description: "簡介" },
  } };
  expect(modCopy(mod, "zh_TW")).toEqual(mod.locales["zh-TW"]);
  expect(modCopy(mod, "zh-CN")).toEqual(mod.locales.zh);
  expect(modCopy(mod, "ja")).toEqual(base);
  expect(modCopy(base, "zh")).toEqual(base);
});

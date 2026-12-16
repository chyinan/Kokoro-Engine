// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { sep } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";
import { readDir, readFile } from "@tauri-apps/plugin-fs";
import { isBackgroundImage, pickBackgroundImages } from "./background-images";

vi.mock("@tauri-apps/api/path", () => ({ sep: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-fs", () => ({ readDir: vi.fn(), readFile: vi.fn() }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(readFile).mockResolvedValue(new Uint8Array([1]));
});

it.each([["/art/", "/"], ["D:\\art", "\\"]] as const)("reads nested backgrounds under %s", async (root, separator) => {
  vi.mocked(sep).mockReturnValue(separator);
  vi.mocked(open).mockResolvedValue(root);
  vi.mocked(readDir).mockResolvedValueOnce([
    { name: "day", isDirectory: true, isFile: false, isSymlink: false },
    { name: "loop", isDirectory: true, isFile: false, isSymlink: true },
    { name: "skip.txt", isDirectory: false, isFile: true, isSymlink: false },
  ]).mockResolvedValueOnce([
    { name: "晴天.JPG", isDirectory: false, isFile: true, isSymlink: false },
  ]);
  const files = await pickBackgroundImages("folder");
  expect(readDir).toHaveBeenCalledTimes(2);
  expect(readFile).toHaveBeenCalledExactlyOnceWith([root.replace(/[\\/]$/, ""), "day", "晴天.JPG"].join(separator));
  expect(files).toMatchObject([{ name: "晴天.JPG", type: "image/jpeg" }]);
  expect(files.every(isBackgroundImage)).toBe(true);
});

it("preserves the order of selected files and accepts a browser MIME type without a suffix", async () => {
  vi.mocked(sep).mockReturnValue("/");
  vi.mocked(open).mockResolvedValue(["/images/b.gif", "/images/a.WeBP"]);
  const files = await pickBackgroundImages("files");
  expect(files.map(file => file.name)).toEqual(["b.gif", "a.WeBP"]);
  expect(isBackgroundImage(new File([], "unnamed", { type: "image/png" }))).toBe(true);
  expect(isBackgroundImage(new File([], "not-an-image.txt"))).toBe(false);
});

import { sep } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";
import { readDir, readFile } from "@tauri-apps/plugin-fs";

const imageTypes = new Map([
  ["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"],
  ["webp", "image/webp"], ["gif", "image/gif"], ["bmp", "image/bmp"],
]);
const acceptedTypes = new Set(imageTypes.values());

function imageType(name: string) {
  const extension = name.match(/\.([^.]+)$/)?.[1];
  return extension && imageTypes.get(extension.toLowerCase());
}

export function isBackgroundImage(file: File): boolean {
  return Boolean(imageType(file.name)) || acceptedTypes.has(file.type);
}

/** Both mod import actions feed the same image library as the settings file input. */
export async function pickBackgroundImages(source: "files" | "folder"): Promise<File[]> {
  const files: File[] = [];

  async function addFile(path: string, name: string) {
    const type = imageType(name);
    if (!type) return;
    try {
      files.push(new File([await readFile(path)], name, { type }));
    } catch (error) {
      console.error("[Background] Failed to read image:", path, error);
    }
  }

  async function visit(directory: string) {
    const prefix = directory.endsWith(sep()) ? directory : directory + sep();
    for (const entry of await readDir(directory)) {
      const path = prefix + entry.name;
      if (entry.isDirectory && !entry.isSymlink) await visit(path);
      else if (entry.isFile) await addFile(path, entry.name);
    }
  }

  if (source === "folder") {
    const directory = await open({ directory: true, multiple: false });
    if (directory) await visit(directory);
  } else {
    const paths = await open({
      multiple: true,
      filters: [{ name: "Images", extensions: [...imageTypes.keys()] }],
    });
    for (const path of paths ?? []) await addFile(path, path.slice(path.lastIndexOf(sep()) + 1));
  }
  return files;
}

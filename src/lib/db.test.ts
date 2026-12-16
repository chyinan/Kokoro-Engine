import { afterEach, expect, it, vi } from "vitest";
import { characterDb, db } from "./db";

function stubDatabase() {
  const request = {
    result: 42,
    error: null as DOMException | null,
    onsuccess: null as (() => void) | null,
    onerror: null as (() => void) | null,
  };
  const store = { add: vi.fn(() => request), delete: vi.fn(() => request) };
  const transaction = {
    objectStore: vi.fn(() => store),
    error: null as DOMException | null,
    oncomplete: null as (() => void) | null,
    onabort: null as (() => void) | null,
  };
  const connection = { close: vi.fn(), transaction: vi.fn(() => transaction) };
  const openRequest = { result: connection, onsuccess: null as (() => void) | null };
  vi.stubGlobal("indexedDB", { open: () => openRequest });
  return {
    connection, transaction, request, store,
    async open() { openRequest.onsuccess!(); },
  };
}

afterEach(() => { vi.unstubAllGlobals(); });

it("returns the generated image key only after commit and closes the connection", async () => {
  const { open, connection, transaction, request } = stubDatabase();
  const committed = vi.fn();
  const adding = db.addImage(new Blob()).then(committed);
  await open();
  expect(connection.transaction).toHaveBeenCalledWith("background_images", "readwrite");
  request.onsuccess?.();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(committed).not.toHaveBeenCalled();
  transaction.oncomplete!();
  await adding;
  expect(committed).toHaveBeenCalledWith(42);
  expect(connection.close).toHaveBeenCalledOnce();
});

it("rejects a character deletion rolled back after request success", async () => {
  const { open, connection, transaction, request } = stubDatabase();
  const removing = characterDb.remove(7);
  await open();
  expect(connection.transaction).toHaveBeenCalledWith("characters", "readwrite");
  request.onsuccess?.();
  transaction.error = new DOMException("Commit failed", "QuotaExceededError");
  transaction.onabort!();
  await expect(removing).rejects.toBe(transaction.error);
  expect(connection.close).toHaveBeenCalledOnce();
});

it("keeps the original request error when the transaction also aborts", async () => {
  const { open, connection, transaction, request } = stubDatabase();
  const removing = db.deleteImage(1);
  await open();
  request.error = new DOMException("Request failed", "UnknownError");
  request.onerror!();
  transaction.onabort!();
  await expect(removing).rejects.toBe(request.error);
  expect(connection.close).toHaveBeenCalledOnce();
});

it("closes the connection if creating the request throws synchronously", async () => {
  const { open, connection, store } = stubDatabase();
  const error = new DOMException("Invalid key", "DataError");
  store.delete.mockImplementation(() => { throw error; });
  const removing = characterDb.remove(NaN);
  await open();
  await expect(removing).rejects.toBe(error);
  expect(connection.close).toHaveBeenCalledOnce();
});

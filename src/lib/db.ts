
const DB_NAME = "KokoroDB";
const STORE_NAME = "background_images";
const CHAR_STORE = "characters";
const DB_VERSION = 3;

export interface StoredImage {
    id: number;
    blob: Blob;
    created: number;
}

export interface CharacterProfile {
    id?: number;
    stableId: string;  // stable UUID — used as character_id in SQLite, survives IndexedDB resets
    name: string;
    persona: string;
    userNickname: string;
    avatarBlob?: Blob;
    sourceFormat?: "manual" | "tavern-v2" | "tavern-v3";
    createdAt: number;
    updatedAt: number;
}

function openDB(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);

        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);

        request.onupgradeneeded = (event) => {
            const db = (event.target as IDBOpenDBRequest).result;
            const oldVersion = event.oldVersion;
            const transaction = (event.target as IDBOpenDBRequest).transaction!;

            // v1: background_images
            if (oldVersion < 1) {
                db.createObjectStore(STORE_NAME, { keyPath: "id", autoIncrement: true });
            }

            // v2: characters
            if (oldVersion < 2) {
                const charStore = db.createObjectStore(CHAR_STORE, { keyPath: "id", autoIncrement: true });
                charStore.createIndex("name", "name", { unique: false });
                charStore.createIndex("updatedAt", "updatedAt", { unique: false });
            }

            // v3: add stableId (UUID) to all existing character records
            if (oldVersion < 3 && oldVersion >= 2) {
                const charStore = transaction.objectStore(CHAR_STORE);
                const req = charStore.openCursor();
                req.onsuccess = (e) => {
                    const cursor = (e.target as IDBRequest<IDBCursorWithValue>).result;
                    if (cursor) {
                        const record = cursor.value;
                        if (!record.stableId) {
                            record.stableId = crypto.randomUUID();
                            cursor.update(record);
                        }
                        cursor.continue();
                    }
                };
            }
        };
    });
}

// A successful request can still be rolled back when IndexedDB commits the transaction.
async function runRequest<T>(
    storeName: string,
    mode: IDBTransactionMode,
    issue: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
    const connection = await openDB();
    try {
        return await new Promise<T>((resolve, reject) => {
            const transaction = connection.transaction(storeName, mode);
            const request = issue(transaction.objectStore(storeName));
            request.onerror = () => reject(request.error);
            transaction.onabort = () => reject(transaction.error ?? new DOMException("Transaction aborted", "AbortError"));
            transaction.oncomplete = () => resolve(request.result);
        });
    } finally {
        connection.close();
    }
}

// ── Background Images ──────────────────────────────

export const db = {
    async addImage(blob: Blob): Promise<number> {
        const id = await runRequest(STORE_NAME, "readwrite", store => store.add({ blob, created: Date.now() }));
        return id as number;
    },

    getAllImages(): Promise<StoredImage[]> {
        return runRequest(STORE_NAME, "readonly", store => store.getAll());
    },

    async deleteImage(id: number): Promise<void> {
        await runRequest(STORE_NAME, "readwrite", store => store.delete(id));
    },

    async clearAll(): Promise<void> {
        await runRequest(STORE_NAME, "readwrite", store => store.clear());
    },
};

// ── Character Profiles ─────────────────────────────

export const characterDb = {
    async add(profile: Omit<CharacterProfile, "id">): Promise<number> {
        const record = { ...profile, stableId: profile.stableId || crypto.randomUUID() };
        const id = await runRequest(CHAR_STORE, "readwrite", store => store.add(record));
        return id as number;
    },

    getAll(): Promise<CharacterProfile[]> {
        return runRequest(CHAR_STORE, "readonly", store => store.getAll());
    },

    get(id: number): Promise<CharacterProfile | undefined> {
        return runRequest(CHAR_STORE, "readonly", store => store.get(id));
    },

    async update(profile: CharacterProfile): Promise<void> {
        await runRequest(CHAR_STORE, "readwrite", store => store.put({ ...profile, updatedAt: Date.now() }));
    },

    async remove(id: number): Promise<void> {
        await runRequest(CHAR_STORE, "readwrite", store => store.delete(id));
    },
};

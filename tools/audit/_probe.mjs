// scratch probe — an existing v2 DB carrying the OLD meta.migrate shape
// (status/cursor) opened by the new code (phase/perTableCursors).
import "fake-indexeddb/auto";
import Dexie from "dexie";

const OLD_V2 = {
  profiles: "id",
  locations: "id, profileId",
  items: "id, locationId, profileId",
  ops: "opId, &[roomId+deviceId+authorSeq], [roomId+table+rowId], roomId",
  outbox: "opId, state, [roomId+state]",
  pending: "[roomId+deviceId+authorSeq]",
  quarantine: "[roomId+deviceId+authorSeq]",
  migrateStaging: "id, table",
  files: "[roomId+hash]",
  meta: "key",
};

class OldDB extends Dexie {
  constructor() {
    super("owlshelf-db");
    this.version(1).stores({ profiles: "id", locations: "id, profileId", items: "id, locationId" });
    this.version(2).stores(OLD_V2);
  }
}

const old = new OldDB();
await old.open();
await old.meta.put({
  key: "migrate",
  status: "promoted",
  cursor: {},
  legacyCounts: { profiles: 1, locations: 1, items: 1 },
  inventoryDB: null,
  orphans: 0,
  startedAt: 1,
  promotedAt: 2,
});
await old.profiles.put({ id: "p1", name: "Personal", type: "personal", avatarEmoji: "🦉" });
old.close();

const { profilesDB } = await import("/tmp/facade-run3/database.js");
try {
  const p = await profilesDB.create({ name: "Probe", type: "personal", avatarEmoji: "🦉" });
  console.log("created:", JSON.stringify(p));
  const all = await profilesDB.getAll();
  console.log("profiles:", all.length, JSON.stringify(all.map((x) => x.name)));
} catch (e) {
  console.error("CREATE FAILED:", e && e.name, "|", e && e.message);
  process.exitCode = 1;
}

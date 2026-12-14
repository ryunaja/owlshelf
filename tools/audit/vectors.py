#!/usr/bin/env python3
"""vectors.py — known-answer vectors for the §15.1 canonical encoding.

Spec-gaps G1 says the only way to prove two implementations agree is a test
vector per consumer: a known input and its expected hex digest. This file is
the SECOND implementation, written from the spec text rather than from
`canonical.ts`, so the vectors it prints are independent evidence.

Run it, paste the output into `harness/suites/canonical.test.mjs`, and the
TypeScript implementation is then checked against something that is not itself.

    python3 tools/audit/vectors.py

The encoding, restated from §15.1:

    u8(n)      = one byte
    u32be(n)   = four bytes, big-endian
    u64be(n)   = eight bytes, big-endian
    lp(s)      = u32be(len(utf8(s))) || utf8(s)

    AD         = "owlshelf/v1" || 0x00 || lp(roomId) || 0x00 || u32be(keyGen)
                 || 0x00 || utf8(kind)

    endDigest  = sha256( lp(opId_0) || lp(opId_1) || ... )   in SERVED order

    auditDigest = sha256( row* || author* )
      row    = lp(table) || lp(rowId)
               || u64be(ts) || u32be(counter) || u8(rank)
               || ( 0x00 | 0x01 || u64be(deletedAt) )
      author = lp(deviceId) || u64be(count)
      rows sorted by (table rank, rowId bytes); authors by deviceId bytes.

    Every string is LENGTH-PREFIXED. A 0x00 separator would not be injective:
    a rowId containing a NUL byte would let two different row sets produce the
    same byte string.
"""

import hashlib

PROTOCOL_TAG = "owlshelf/v1"
TABLE_ORDER = {"profiles": 0, "locations": 1, "items": 2}


def u8(n):
    return bytes([n])


def u32be(n):
    return n.to_bytes(4, "big")


def u64be(n):
    return n.to_bytes(8, "big")


def lp(s):
    raw = s.encode("utf-8")
    return u32be(len(raw)) + raw


def sha256_hex(data):
    return hashlib.sha256(data).hexdigest()


def associated_data(room_id, key_gen, kind):
    return (
        PROTOCOL_TAG.encode("utf-8")
        + b"\x00"
        + lp(room_id)
        + b"\x00"
        + u32be(key_gen)
        + b"\x00"
        + kind.encode("utf-8")
    )


def end_digest(op_ids):
    return sha256_hex(b"".join(lp(op_id) for op_id in op_ids))


def parse_winner(key):
    ts, counter, rank, _device, _op = key.split(":", 4)
    return int(ts), int(counter), int(rank)


def audit_digest(rows, counts):
    ordered = sorted(rows, key=lambda r: (TABLE_ORDER[r["table"]], r["rowId"].encode("utf-8")))
    parts = []
    for row in ordered:
        ts, counter, rank = parse_winner(row["winner"])
        parts.append(
            lp(row["table"])
            + lp(row["rowId"])
            + u64be(ts)
            + u32be(counter)
            + u8(rank)
        )
        if row["deletedAt"] is None:
            parts.append(b"\x00")
        else:
            parts.append(b"\x01" + u64be(row["deletedAt"]))
    for device_id in sorted(counts, key=lambda d: d.encode("utf-8")):
        parts.append(lp(device_id) + u64be(counts[device_id]))
    return sha256_hex(b"".join(parts))


ROWS = [
    {
        "table": "items",
        "rowId": "item-1",
        "winner": "1000:0:0:dev-a:op-1",
        "deletedAt": None,
    },
    {
        "table": "profiles",
        "rowId": "prof-1",
        "winner": "900:2:1:dev-b:op-2",
        "deletedAt": 1234,
    },
]
COUNTS = {"dev-a": 3, "dev-b": 1}


def main():
    print("AD(\"room-a\", 1, \"op\")")
    print("  ", sha256_hex(associated_data("room-a", 1, "op")))
    print("  bytes:", associated_data("room-a", 1, "op").hex())
    print()
    print("AD(\"room-a\", 1, \"audit\")")
    print("  bytes:", associated_data("room-a", 1, "audit").hex())
    print()
    print("endDigest([\"op-1\", \"op-2\"])")
    print("  ", end_digest(["op-1", "op-2"]))
    print("endDigest([\"op-2\", \"op-1\"])")
    print("  ", end_digest(["op-2", "op-1"]))
    print("endDigest([])")
    print("  ", end_digest([]))
    print()
    print("auditDigest(ROWS, COUNTS)")
    print("  ", audit_digest(ROWS, COUNTS))
    print("auditDigest(reversed(ROWS), COUNTS)")
    print("  ", audit_digest(list(reversed(ROWS)), COUNTS))
    print("auditDigest(ROWS, {\"dev-a\": 4, \"dev-b\": 1})")
    print("  ", audit_digest(ROWS, {"dev-a": 4, "dev-b": 1}))


if __name__ == "__main__":
    main()

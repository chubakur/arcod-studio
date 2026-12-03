# Operation bodies

Write one file per operation here, e.g. ping.mjs:

    export async function ping(input, io) {
      return "pong";
    }

Run "arcod build --impl" to generate bodies with a local model, or hand-write
them. A body sees the io adapter; its imports must be relative modules inside
impl/ (no packages, no raw network/fs/exec).

A module with several services files each body under impl/<Service>/<op>.mjs.

With a kv store the adapter carries io.get(key) and io.set(key, value): the
value goes in and comes back whole, and a missing key is null. The record
shape is the runtime business — the key is "msg:<key>" and the stored JSON
is { b: <value>, h: <hash|null> } — but io.load/io.save expose that envelope
if you need it (save expects { b }, so save(k, {value: 7}) stores b: null).
A counter is not a record: io.counter(key, by) is one INCRBY at the raw
key — the same key a Go body moves with io.KV.Incr — so a number two
languages share does not need the envelope.

Also: io.del, io.has, io.seen, io.takeIf, io.scan, io.new (uuid), and
io.queuePublish when the service binds a queue.

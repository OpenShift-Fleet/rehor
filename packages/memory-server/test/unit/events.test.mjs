import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import fastify from "fastify";
import { createEventBus, mountEvents } from "../../dist/events.js";

test("event bus publishes Unix seconds and stops delivery after unsubscribe", (t) => {
  t.mock.method(Date, "now", () => 1470000000123);
  const bus = createEventBus();
  const a = [];
  const b = [];
  const stop = bus.subscribe((event) => a.push(event));
  bus.subscribe((event) => b.push(event));
  bus.publish("first", { value: 1 });
  stop();
  bus.publish("second", null);
  assert.deepEqual(a, [{ type: "first", data: { value: 1 }, timestamp: 1470000000.123 }]);
  assert.deepEqual(b, [...a, { type: "second", data: null, timestamp: 1470000000.123 }]);
});

test("/ws forwards bus events as text and disconnects on shutdown", {
  timeout: 5000,
}, async (t) => {
  const app = fastify();
  const bus = createEventBus();
  mountEvents(app, bus);
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  const socket = new WebSocket(`${address.replace(/^http/, "ws")}/ws`);
  await once(socket, "open");
  const message = once(socket, "message");
  const now = Date.now() / 1000;
  bus.publish("fixture", { value: 1 });
  const [{ data }] = await message;
  assert.equal(typeof data, "string");
  const event = JSON.parse(data);
  assert.ok(event.timestamp >= now && event.timestamp <= Date.now() / 1000);
  assert.deepEqual(event, { type: "fixture", data: { value: 1 }, timestamp: event.timestamp });
  const disconnected = once(socket, "close");
  await app.close();
  await disconnected;
});

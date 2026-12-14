import websocket from "@fastify/websocket";
import type { FastifyInstance } from "fastify";

type Event = { type: string; data: unknown; timestamp: number };
type Subscriber = (event: Event) => void;

export type EventBus = ReturnType<typeof createEventBus>;

export function createEventBus() {
  const subscribers = new Set<Subscriber>();
  return {
    publish(type: string, data: unknown): void {
      const event = { type, data, timestamp: Date.now() / 1000 };
      for (const subscriber of subscribers) subscriber(event);
    },
    subscribe(subscriber: Subscriber): () => void {
      subscribers.add(subscriber);
      return () => subscribers.delete(subscriber);
    },
  };
}

export function mountEvents(app: FastifyInstance, bus: EventBus): void {
  app.register(websocket, {
    preClose(done) {
      for (const socket of this.websocketServer.clients) socket.terminate();
      this.websocketServer.close(done);
    },
  });
  app.register(async (routes) => {
    routes.get("/ws", { websocket: true }, (socket) => {
      const unsubscribe = bus.subscribe((event) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(event));
      });
      socket.once("close", unsubscribe);
      socket.on("error", () => socket.terminate());
    });
  });
}

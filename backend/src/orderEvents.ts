import { EventEmitter } from "node:events";

const orderEvents = new EventEmitter();
orderEvents.setMaxListeners(0);

export function publishOrderUpdate(userId: string, orderId: string) {
  orderEvents.emit(`${userId}:${orderId}`);
}

export function subscribeToOrder(userId: string, orderId: string, listener: () => void) {
  const eventName = `${userId}:${orderId}`;
  orderEvents.on(eventName, listener);
  return () => orderEvents.off(eventName, listener);
}

import { OrderStatus } from "@prisma/client";
import { prisma } from "./db";
import { applyOrderStatusUpdate } from "./services";

const MINUTE = 60_000;

function nextMilestone(order: {
  status: OrderStatus;
  createdAt: Date;
  estimatedDeliveryAt: Date | null;
  preparationMinutes: number;
  travelMinutes: number;
}) {
  const eta = order.estimatedDeliveryAt;
  if (!eta) return null;
  const preparationStartedAt = new Date(
    order.createdAt.getTime() + Math.max(2, Math.ceil(order.preparationMinutes * 0.2)) * MINUTE,
  );
  switch (order.status) {
    case OrderStatus.PLACED:
      return { status: OrderStatus.ACCEPTED, dueAt: new Date(order.createdAt.getTime() + MINUTE) };
    case OrderStatus.ACCEPTED:
    case OrderStatus.CONFIRMED:
      return { status: OrderStatus.PREPARING, dueAt: preparationStartedAt };
    case OrderStatus.PREPARING:
      return {
        status: OrderStatus.OUT_FOR_DELIVERY,
        dueAt: new Date(eta.getTime() - order.travelMinutes * MINUTE),
      };
    case OrderStatus.OUT_FOR_DELIVERY:
      return { status: OrderStatus.DELIVERED, dueAt: eta };
    default:
      return null;
  }
}

export async function processDueOrderLifecycle(now = new Date()) {
  const activeOrders = await prisma.order.findMany({
    where: {
      paymentStatus: "SUCCEEDED",
      status: { in: ["PLACED", "ACCEPTED", "CONFIRMED", "PREPARING", "OUT_FOR_DELIVERY"] },
      estimatedDeliveryAt: { not: null },
    },
    select: {
      id: true,
      status: true,
      createdAt: true,
      estimatedDeliveryAt: true,
      preparationMinutes: true,
      travelMinutes: true,
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  let transitions = 0;
  for (const order of activeOrders) {
    let status = order.status;
    for (let step = 0; step < 4; step++) {
      const milestone = nextMilestone({ ...order, status });
      if (!milestone || now < milestone.dueAt) break;
      await applyOrderStatusUpdate(order.id, milestone.status);
      status = milestone.status;
      transitions++;
    }
  }
  return transitions;
}

export function startOrderLifecycleWorker(intervalMs = 15_000) {
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    void processDueOrderLifecycle()
      .catch((error: unknown) => console.error("Order lifecycle simulator failed.", error))
      .finally(() => { running = false; });
  };
  run();
  const timer = setInterval(run, intervalMs);
  return () => clearInterval(timer);
}

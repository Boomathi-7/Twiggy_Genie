import { DeliveryReminderStatus, NotificationType, OrderStatus } from "@prisma/client";
import { prisma } from "./db";
import { publishOrderUpdate } from "./orderEvents";

export async function processDueDeliveryReminders(now = new Date()): Promise<number> {
  const due = await prisma.deliveryReminder.findMany({
    where: { status: DeliveryReminderStatus.SCHEDULED, scheduledAt: { lte: now } },
    select: { id: true },
  });
  let sent = 0;

  for (const candidate of due) {
    const didSend = await prisma.$transaction(async (tx) => {
      const reminder = await tx.deliveryReminder.findUnique({
        where: { id: candidate.id },
        include: {
          order: {
            select: {
              id: true,
              userId: true,
              status: true,
              estimatedDeliveryAt: true,
            },
          },
        },
      });
      if (!reminder || reminder.status !== DeliveryReminderStatus.SCHEDULED) return false;

      if (
        reminder.order.status === OrderStatus.CANCELLED ||
        reminder.order.status === OrderStatus.DELIVERED ||
        !reminder.order.estimatedDeliveryAt
      ) {
        await tx.deliveryReminder.update({
          where: { id: reminder.id },
          data: { status: DeliveryReminderStatus.SKIPPED },
        });
        return false;
      }

      const claim = await tx.deliveryReminder.updateMany({
        where: { id: reminder.id, status: DeliveryReminderStatus.SCHEDULED },
        data: { status: DeliveryReminderStatus.SENT, sentAt: now },
      });
      if (claim.count !== 1) return false;

      const remainingMinutes = Math.max(
        0,
        Math.ceil((reminder.order.estimatedDeliveryAt.getTime() - now.getTime()) / 60_000),
      );
      const message = remainingMinutes === 2
        ? "Your Twiggy order is almost there! Just 2 minutes left. Get ready to enjoy your food!"
        : `Your Twiggy order is almost there! Approximately ${remainingMinutes} minutes left. Get ready to enjoy your food!`;
      await tx.notification.create({
        data: {
          userId: reminder.order.userId,
          orderId: reminder.order.id,
          title: "Your order is almost there",
          message,
          type: NotificationType.DELIVERY_REMINDER,
        },
      });
      return true;
    });

    if (didSend) {
      sent++;
      const reminder = await prisma.deliveryReminder.findUnique({
        where: { id: candidate.id },
        select: { order: { select: { userId: true, id: true } } },
      });
      if (reminder) publishOrderUpdate(reminder.order.userId, reminder.order.id);
    }
  }

  return sent;
}

export function startDeliveryReminderWorker(intervalMs = 5_000): () => void {
  const run = () => {
    void processDueDeliveryReminders().catch((error: unknown) => {
      console.error("Delivery reminder worker failed.", error);
    });
  };
  run();
  const timer = setInterval(run, intervalMs);
  return () => clearInterval(timer);
}

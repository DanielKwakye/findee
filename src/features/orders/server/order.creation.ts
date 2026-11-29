import 'server-only';

import { getCheckoutPlans } from '@/features/checkout/server/get.checkout.plans.action';
import {
    validateCheckoutValues,
    validateCheckoutAllocation,
} from '@/features/checkout/utils/checkout.validations';
import type { CheckoutPlan, CheckoutValues } from '@/features/checkout/utils/checkout.types';
import { db } from '@/lib/db';
import { Prisma } from '@/generated/client';
import { generateReferenceCode } from '@/components/platform/utils/reference.code.utils';
import { checkoutOrderPlans } from '@/features/checkout/data/checkout.order.plans';
import { scheduleCelebrationEmail } from '@/features/notifications/server/schedule.celebration.email';
import { assignOrderConfirmationProducts } from '@/features/orders/utils/order.confirmation.utils';

/** Validates purchase details and creates an order for the supplied customer. */
export async function createOrder(
    customerId: string,
    values: CheckoutValues,
    orderNumber?: string,
    paidPlan?: CheckoutPlan,
    paymentAt: Date | null = new Date(),
    includeShipping = true,
    activationCode?: string,
): Promise<string> {
    validateCheckoutValues(values, paidPlan !== undefined && !activationCode);
    const plans = paidPlan ? [paidPlan] : await getCheckoutPlans(true);
    const plan = validateCheckoutAllocation(values, plans, includeShipping);

    const name = values.name.trim();
    const phone = values.phone.trim();
    for (let attempt = 0; attempt < 5; attempt++) {
        try {
            const order = await db.$transaction(async (transaction) => {
                // Touch the active customer record so account closure cannot race a new order.
                await transaction.user.update({
                    where: {
                        id: customerId,
                        OR: [{ closedAt: null }, { closedAt: { isSet: false } }],
                    },
                    data: {
                        updatedAt: new Date(),
                        ...(name ? { name } : {}),
                        ...(phone ? { phone } : {}),
                    },
                    select: { id: true },
                });
                const order = await transaction.order.create({
                    data: {
                        number: orderNumber ?? generateReferenceCode(),
                        customerId: customerId,
                        paymentAt,
                        status: activationCode
                            ? 'DELIVERED'
                            : paymentAt
                              ? 'PENDING'
                              : 'AWAITING_PAYMENT',
                        ...(activationCode ? { autoAssign: false } : {}),
                        planDetail: {
                            plan: checkoutOrderPlans[plan.id],
                            quantity: plan.quantity,
                            price: plan.price,
                            shippingCost: plan.shippingCost,
                            discountAmount: plan.discountAmount,
                            currency: plan.currency,
                            maxRecoveryProfiles: plan.maxRecoveryProfiles,
                            allocations: values.variants.map((variant) => ({
                                variant,
                                quantity: Number(values.allocation[variant]),
                            })),
                        },
                        defaultReachoutModes: {
                            email: values.contactByEmail,
                            phone: values.contactByPhone,
                            chat: false,
                        },
                        showOwnerName: values.showName,
                        shippingAddress: values.shippingAddress.trim() || null,
                        deliveryInstructions: values.deliveryInstructions.trim() || null,
                        cancelledAt: null,
                        cancellationReason: null,
                        completedAt: activationCode ? paymentAt : null,
                    },
                    select: { id: true, number: true, defaultReachoutModes: true },
                });
                if (activationCode) {
                    const product = await transaction.product.findUniqueOrThrow({
                        where: { code: activationCode, variant: values.variants[0] },
                        select: { id: true },
                    });
                    await assignOrderConfirmationProducts(transaction, { ...order, customerId }, [
                        product.id,
                    ]);
                }
                return order;
            });
            if (paymentAt && !activationCode)
                scheduleCelebrationEmail({ type: 'payment', orderNumber: order.number });
            return order.number;
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034')
                continue;
            if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002')
                throw error;
            if (orderNumber) {
                const existing = await db.order.findUnique({
                    where: {
                        number: orderNumber,
                        ...(activationCode ? { products: { some: { code: activationCode } } } : {}),
                    },
                    select: { number: true, customerId: true },
                });
                if (existing?.customerId === customerId) return existing.number;
                throw error;
            }
        }
    }
    throw new Error('Unable to generate a unique order number. Please try again.');
}

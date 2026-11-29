import 'server-only';

import { getStripeCheckout } from '@/features/checkout/utils/checkout.stripe';
import { getCheckoutPlans } from '@/features/checkout/server/get.checkout.plans.action';
import {
    validateCheckoutValues,
    validateCheckoutAllocation,
} from '@/features/checkout/utils/checkout.validations';
import type { CheckoutPlan, CheckoutValues } from '@/features/checkout/utils/checkout.types';
import { createOrder } from '@/features/orders/server/order.creation';
import { scheduleCelebrationEmail } from '@/features/notifications/server/schedule.celebration.email';
import { sendRecoveryActivationConfirmation } from '@/features/recovery/server/send.recovery.activation.confirmation';
import { normalizeProductCode } from '@/features/products/utils/product.code';
import { db } from '@/lib/db';

/** Verifies a paid Stripe checkout and records its order independently of a browser session. */
export async function fulfillCheckoutOrder(
    sessionId: string,
    expectedCustomerId?: string,
): Promise<{ number: string; activationCode?: string } | null> {
    if (typeof sessionId !== 'string' || !sessionId.startsWith('cs_')) {
        throw new Error('A Stripe checkout session is required');
    }
    const session = await getStripeCheckout(sessionId);
    const metadata = session.metadata;
    if (
        session.mode !== 'payment' ||
        !metadata?.customerId ||
        !metadata.orderNumber ||
        !/^[a-f\d]{24}$/i.test(metadata.customerId) ||
        (expectedCustomerId && metadata.customerId !== expectedCustomerId)
    ) {
        throw new Error('Unable to verify checkout customer');
    }
    const customer = await db.user.findUnique({
        where: { id: metadata.customerId },
        select: { role: true, email: true, stripeCustomerId: true },
    });
    const stripeCustomerId =
        typeof session.customer === 'string' ? session.customer : session.customer?.id;
    if (
        !customer ||
        customer.role !== 'CUSTOMER' ||
        !customer.stripeCustomerId ||
        customer.stripeCustomerId !== stripeCustomerId
    ) {
        throw new Error('Checkout does not belong to this customer');
    }
    if (
        session.status !== 'complete' ||
        (session.payment_status !== 'paid' &&
            !(session.payment_status === 'no_payment_required' && session.amount_total === 0))
    )
        return null;

    const checkout = Object.fromEntries(
        Object.entries(metadata)
            .filter(
                ([key]) => key !== 'customerId' && key !== 'orderNumber' && key !== 'checkoutPlan',
            )
            .map(([key, value]) => [key, JSON.parse(value)]),
    ) as CheckoutValues & {
        activationCode?: string;
        activationVariant?: CheckoutValues['variants'][number];
    };
    const { activationCode, activationVariant, ...details } = checkout;
    const isActivation = metadata.activationCode !== undefined;
    if (
        isActivation &&
        (typeof activationCode !== 'string' ||
            !activationCode ||
            activationCode.length > 255 ||
            activationCode !== normalizeProductCode(activationCode) ||
            !activationVariant ||
            !metadata.checkoutPlan)
    ) {
        throw new Error('Invalid sticker activation checkout');
    }
    const values: CheckoutValues =
        isActivation && activationVariant
            ? {
                  ...details,
                  plan: 'custom',
                  variants: [activationVariant],
                  customQuantity: 1,
                  allocation: { [activationVariant]: 1 },
                  shippingAddress: '',
                  state: '',
                  country: '',
                  deliveryInstructions: '',
              }
            : details;
    validateCheckoutValues(values, !isActivation);
    if (values.email !== customer.email)
        throw new Error('Checkout email does not match its customer');
    const plans: CheckoutPlan[] = metadata.checkoutPlan
        ? [JSON.parse(metadata.checkoutPlan)]
        : await getCheckoutPlans();
    const plan = validateCheckoutAllocation(values, plans, !isActivation);
    const expectedAmount = Math.round(plan.price * 100);
    const discount = session.total_details?.amount_discount ?? 0;
    if (
        !Number.isSafeInteger(expectedAmount) ||
        expectedAmount <= 0 ||
        !Number.isSafeInteger(discount) ||
        discount < 0 ||
        discount > expectedAmount ||
        (discount > 0 &&
            (isActivation ||
                !session.allow_promotion_codes ||
                session.amount_subtotal !== expectedAmount)) ||
        session.amount_total !== expectedAmount - discount ||
        session.currency !== plan.currency.toLowerCase()
    ) {
        throw new Error('Checkout payment does not match the order total');
    }
    if (isActivation && activationCode) {
        const number = await createOrder(
            metadata.customerId,
            values,
            metadata.orderNumber,
            plan,
            new Date(),
            false,
            activationCode,
        );
        if (!expectedCustomerId)
            await sendRecoveryActivationConfirmation(number, activationCode, customer.email);
        return { number, activationCode };
    }
    const paidPlan = discount
        ? { ...plan, price: (expectedAmount - discount) / 100, discountAmount: discount / 100 }
        : plan;
    const shippingCost = metadata.checkoutPlan ? paidPlan.shippingCost : undefined;
    const existing = await db.order.findUnique({
        where: { number: metadata.orderNumber },
        select: {
            customerId: true,
            paymentAt: true,
            planDetail: { select: { price: true, shippingCost: true } },
        },
    });
    if (existing) {
        if (existing.customerId !== metadata.customerId)
            throw new Error('Order does not belong to this customer');
        if (existing.paymentAt) {
            if (
                shippingCost != null &&
                existing.planDetail.shippingCost == null &&
                existing.planDetail.price === paidPlan.price
            ) {
                await db.order.updateMany({
                    where: {
                        number: metadata.orderNumber,
                        planDetail: {
                            is: {
                                price: paidPlan.price,
                                OR: [{ shippingCost: null }, { shippingCost: { isSet: false } }],
                            },
                        },
                    },
                    data: { planDetail: { update: { shippingCost } } },
                });
            }
            return { number: metadata.orderNumber };
        }
        const paid = await db.order.updateMany({
            where: {
                number: metadata.orderNumber,
                OR: [{ paymentAt: null }, { paymentAt: { isSet: false } }],
            },
            data: {
                paymentAt: new Date(),
                status: 'PENDING',
                ...(paidPlan.discountAmount || shippingCost != null
                    ? {
                          planDetail: {
                              update: {
                                  price: paidPlan.discountAmount ? paidPlan.price : undefined,
                                  shippingCost,
                                  discountAmount: paidPlan.discountAmount,
                              },
                          },
                      }
                    : {}),
            },
        });
        if (paid.count === 1)
            scheduleCelebrationEmail({ type: 'payment', orderNumber: metadata.orderNumber });
        return { number: metadata.orderNumber };
    }
    const number = await createOrder(metadata.customerId, values, metadata.orderNumber, paidPlan);
    return { number };
}

import 'server-only';

import Stripe from 'stripe';
import type {
    CheckoutContactValues,
    CheckoutPlan,
    CheckoutValues,
} from '@/features/checkout/utils/checkout.types';
import type { CheckoutVariant } from '@/features/checkout/data/checkout.variants';
import { generateReferenceCode } from '@/components/platform/utils/reference.code.utils';
import { getTranslations } from 'next-intl/server';
import { db } from '@/lib/db';

let stripe: Stripe | undefined;

type ActivationCheckoutValues = CheckoutContactValues & {
    activationCode: string;
    activationVariant: CheckoutVariant;
};

/** Provides the shared Stripe client using runtime server credentials. */
export function getStripe() {
    if (!stripe) {
        const secret = process.env.STRIPE_SECRET_KEY;
        if (!secret) throw new Error('Stripe API key is not configured');
        stripe = new Stripe(secret);
    }
    return stripe;
}

/** Resolves the Stripe customer associated with a Findee account. */
export async function getStripeCustomerId(customerId: string): Promise<string> {
    const user = await db.user.findUniqueOrThrow({
        where: { id: customerId },
        select: { stripeCustomerId: true, email: true },
    });
    if (user.stripeCustomerId) return user.stripeCustomerId;

    const customer = await getStripe().customers.create(
        {
            email: user.email,
            metadata: { customerId },
        },
        { idempotencyKey: `findee-customer-${customerId}` },
    );
    await db.user.update({
        where: { id: customerId },
        data: { stripeCustomerId: customer.id },
        select: { id: true },
    });
    return customer.id;
}

/** Creates a hosted payment session containing the customer's checkout details. */
export async function createStripeCheckout(
    customer: { id: string; email: string },
    values: CheckoutValues | ActivationCheckoutValues,
    plan: CheckoutPlan,
): Promise<string> {
    const metadata: Record<string, string> = {};
    for (const [key, value] of Object.entries(values)) {
        const encoded = JSON.stringify(value);
        if (encoded.length > 500)
            throw new Error("Checkout field exceeds the payment provider's length limit");
        metadata[key] = encoded;
    }
    metadata.customerId = customer.id;
    metadata.orderNumber = generateReferenceCode();
    metadata.email = JSON.stringify(customer.email);
    metadata.checkoutPlan = JSON.stringify({
        id: plan.id,
        title: plan.title,
        price: plan.price,
        shippingCost: plan.shippingCost,
        currency: plan.currency,
        quantity: plan.quantity,
        quantityIsMinimum: plan.quantityIsMinimum,
        minimumQuantity: plan.minimumQuantity,
        maxRecoveryProfiles: plan.maxRecoveryProfiles,
    });
    const stripeCustomerId = await getStripeCustomerId(customer.id);
    const t = await getTranslations('Checkout');
    const recoveryPath =
        'activationCode' in values
            ? `/recovery/${encodeURIComponent(values.activationCode)}`
            : null;
    const shippingCents = recoveryPath ? 0 : Math.round((plan.shippingCost ?? 0) * 100);
    const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = [
        {
            price_data: {
                currency: plan.currency.toLowerCase(),
                unit_amount: Math.round(plan.price * 100) - shippingCents,
                product_data: { name: t('plans.productName', { quantity: plan.quantity }) },
            },
            quantity: 1,
        },
    ];
    if (!recoveryPath) {
        lineItems.push({
            price_data: {
                currency: plan.currency.toLowerCase(),
                unit_amount: shippingCents,
                product_data: { name: t('preview.shipping') },
            },
            quantity: 1,
        });
    }
    const session = await getStripe().checkout.sessions.create({
        ui_mode: 'hosted_page',
        mode: 'payment',
        customer: stripeCustomerId,
        billing_address_collection: 'auto',
        phone_number_collection: { enabled: false },
        automatic_tax: { enabled: false },
        allow_promotion_codes: !recoveryPath,
        submit_type: 'auto',
        saved_payment_method_options: { payment_method_save: 'enabled' },
        integration_identifier: 'hosted_web_0001',
        origin_context: 'web',
        success_url: `${process.env.APP_URL}/checkout/order-received?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${process.env.APP_URL}${recoveryPath ?? '/checkout'}`,
        line_items: lineItems,
        metadata,
    });
    if (!session.url) throw new Error('Stripe did not return a checkout URL');
    return session.url;
}

/** Retrieves a checkout session for server-side payment verification. */
export async function getStripeCheckout(sessionId: string) {
    return getStripe().checkout.sessions.retrieve(sessionId);
}

/** Authenticates Stripe event deliveries using the endpoint's signing secret. */
export function verifyStripeWebhook(payload: string, signature: string) {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) throw new Error('Stripe webhook signing secret is not configured');
    return getStripe().webhooks.constructEvent(payload, signature, secret);
}

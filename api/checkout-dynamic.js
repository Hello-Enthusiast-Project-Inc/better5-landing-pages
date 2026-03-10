// api/checkout-dynamic.js — Dynamic Better5 Checkout
// All product data passed via POST body (title, price, variantId, bump*)
// No hardcoded bundles — works for any Better5 product forever

import Stripe from 'stripe';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const {
      firstName, lastName, email, paymentMethodId,
      // Main product
      title, price, variantId,
      // Optional order bump
      bump, bumpTitle, bumpPrice, bumpVariantId,
    } = req.body;

    if (!firstName || !lastName || !email || !paymentMethodId) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    if (!price || !variantId) {
      return res.status(400).json({ error: 'Missing product data (price, variantId)' });
    }

    const productTitle = title || 'Better5 Digital Class';
    const productPrice = parseInt(price, 10); // cents

    // 1. Find or create Stripe customer
    const existing = await stripe.customers.list({ email, limit: 1 });
    let customer = existing.data[0];
    if (!customer) {
      customer = await stripe.customers.create({
        email,
        name: `${firstName} ${lastName}`,
        payment_method: paymentMethodId,
        invoice_settings: { default_payment_method: paymentMethodId },
      });
    } else {
      await stripe.paymentMethods.attach(paymentMethodId, { customer: customer.id });
      await stripe.customers.update(customer.id, {
        invoice_settings: { default_payment_method: paymentMethodId },
      });
    }

    // 2. Charge main product
    const paymentIntent = await stripe.paymentIntents.create({
      amount: productPrice,
      currency: 'cad',
      customer: customer.id,
      payment_method: paymentMethodId,
      confirm: true,
      description: productTitle,
      metadata: { title: productTitle, variantId, email },
      automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
    });

    if (paymentIntent.status !== 'succeeded') {
      const msg = paymentIntent.last_payment_error?.message || 'Payment failed';
      return res.status(402).json({ error: msg });
    }

    // 3. Create Shopify order for main product
    await createShopifyOrder({
      firstName, lastName, email,
      name: productTitle,
      price: productPrice,
      variantId,
      paymentIntentId: paymentIntent.id,
    });

    // 4. Optional order bump
    if (bump && bumpPrice && bumpVariantId) {
      try {
        const bumpIntent = await stripe.paymentIntents.create({
          amount: parseInt(bumpPrice, 10),
          currency: 'cad',
          customer: customer.id,
          payment_method: paymentMethodId,
          confirm: true,
          description: bumpTitle || 'Order Bump',
          automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
        });
        if (bumpIntent.status === 'succeeded') {
          await createShopifyOrder({
            firstName, lastName, email,
            name: bumpTitle || 'Order Bump',
            price: parseInt(bumpPrice, 10),
            variantId: bumpVariantId,
            paymentIntentId: bumpIntent.id,
          });
        }
      } catch (e) {
        console.error('Bump charge failed:', e.message);
        // Don't fail the whole order if bump fails
      }
    }

    return res.status(200).json({ success: true });

  } catch (err) {
    console.error('Checkout error:', err);
    return res.status(500).json({ error: err.message || 'Something went wrong' });
  }
}

async function createShopifyOrder({ firstName, lastName, email, name, price, variantId, paymentIntentId }) {
  const shopifyUrl = `https://${process.env.SHOPIFY_STORE}/admin/api/2024-01/orders.json`;
  const order = {
    email,
    financial_status: 'paid',
    fulfillment_status: null,
    send_receipt: true,
    send_fulfillment_receipt: true,
    note: `One-time purchase. Stripe payment: ${paymentIntentId}`,
    tags: 'paid,dynamic-checkout',
    line_items: [{
      variant_id: variantId,
      quantity: 1,
      price: (price / 100).toFixed(2),
      name,
      requires_shipping: false,
    }],
    customer: { first_name: firstName, last_name: lastName, email },
    billing_address: { first_name: firstName, last_name: lastName, email },
  };

  const response = await fetch(shopifyUrl, {
    method: 'POST',
    headers: {
      'X-Shopify-Access-Token': process.env.SHOPIFY_ACCESS_TOKEN,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ order }),
  });

  if (!response.ok) {
    const err = await response.text();
    console.error('Shopify order failed:', err);
    throw new Error(`Shopify order failed: ${response.status}`);
  }

  const data = await response.json();
  console.log('Shopify order created:', data.order?.id);
  return data.order;
}

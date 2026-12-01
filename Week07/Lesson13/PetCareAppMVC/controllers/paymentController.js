const Stripe = require('stripe');
const serviceBookingModel = require('../models/serviceBookingModel');

const paymentStatusByBooking = {
  APPROVED: 'CONFIRMED',
  PENDING: 'AWAITING_PAYMENT',
  DECLINED: 'PAYMENT_FAILED'
};

let stripeClient;

function getStripeClient() {
  if (!process.env.STRIPE_SECRET_KEY) {
    throw new Error('STRIPE_SECRET_KEY is not configured.');
  }
  if (!stripeClient) stripeClient = new Stripe(process.env.STRIPE_SECRET_KEY);
  return stripeClient;
}

function getBookingForPayment(bookingId, ownerId) {
  return new Promise((resolve, reject) => {
    serviceBookingModel.getBookingForPayment(bookingId, ownerId, (error, booking) => {
      if (error) return reject(error);
      resolve(booking);
    });
  });
}

function attachCheckoutSession(ownerId, bookingId, sessionId) {
  return new Promise((resolve, reject) => {
    serviceBookingModel.attachCheckoutSession(ownerId, bookingId, sessionId, (error, result) => {
      if (error) return reject(error);
      resolve(result);
    });
  });
}

exports.createCheckoutSession = async (req, res) => {
  const bookingId = Number(req.params.bookingId);
  if (!Number.isInteger(bookingId) || bookingId < 1) {
    return res.status(400).send('Invalid booking ID.');
  }

  const ownerId = req.session.user.id;

  try {
    const booking = await getBookingForPayment(bookingId, ownerId);
    if (!booking) return res.status(404).send('Booking not found.');
    if (booking.booking_status !== 'pending') {
      return res.status(409).send('This booking is not awaiting payment.');
    }

    const amountCents = Math.round(Number(booking.booked_price) * 100);
    if (!Number.isSafeInteger(amountCents) || amountCents < 1) {
      return res.status(400).send('Booking has an invalid payment amount.');
    }

    const stripe = getStripeClient();
    if (booking.payment_reference && booking.payment_reference.startsWith('cs_')) {
      try {
        const existingSession = await stripe.checkout.sessions.retrieve(booking.payment_reference);
        if (existingSession.status === 'open' && existingSession.url) {
          return res.redirect(303, existingSession.url);
        }
        if (existingSession.status === 'complete') {
          return res.redirect(`/payments/success?session_id=${encodeURIComponent(existingSession.id)}`);
        }
      } catch (error) {
        if (error.code !== 'resource_missing') throw error;
      }
    }

    const baseUrl = (process.env.APP_BASE_URL || `http://localhost:${process.env.PORT || 3000}`)
      .replace(/\/$/, '');
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{
        price_data: {
          currency: 'sgd',
          product_data: { name: booking.service_name },
          unit_amount: amountCents
        },
        quantity: 1
      }],
      metadata: {
        bookingId: String(booking.id),
        ownerId: String(ownerId)
      },
      payment_intent_data: {
        metadata: {
          bookingId: String(booking.id),
          ownerId: String(ownerId)
        }
      },
      success_url: `${baseUrl}/payments/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${baseUrl}/payments/cancel?booking_id=${booking.id}`
    });

    const saved = await attachCheckoutSession(ownerId, bookingId, session.id);
    if (!saved) {
      await stripe.checkout.sessions.expire(session.id).catch(() => {});
      return res.status(409).send('This booking is no longer awaiting payment.');
    }

    return res.redirect(303, session.url);
  } catch (error) {
    console.error('Error creating Stripe Checkout session:', error);
    if (error.message === 'STRIPE_SECRET_KEY is not configured.') {
      return res.status(503).send('Stripe is not configured. Set STRIPE_SECRET_KEY and try again.');
    }
    return res.status(500).send('Unable to start Stripe Checkout.');
  }
};

exports.paymentSuccess = async (req, res) => {
  const sessionId = req.query.session_id;
  if (typeof sessionId !== 'string' || !sessionId.startsWith('cs_')) {
    return res.status(400).send('Invalid Checkout Session.');
  }

  try {
    const stripeSession = await getStripeClient().checkout.sessions.retrieve(sessionId);
    const ownerId = req.session.user.id;
    if (!stripeSession.metadata || stripeSession.metadata.ownerId !== String(ownerId)) {
      return res.status(404).send('Checkout Session not found.');
    }

    const booking = await getBookingForPayment(Number(stripeSession.metadata.bookingId), ownerId);
    if (!booking) return res.status(404).send('Booking not found.');

    return res.render('paymentResult', {
      bookingId: booking.id,
      serviceName: booking.service_name,
      amount: Number(booking.booked_price),
      paymentStatus: booking.payment_status || 'PENDING',
      bookingStatus: booking.booking_status,
      paymentReference: stripeSession.id,
      session: req.session
    });
  } catch (error) {
    console.error('Error retrieving Stripe Checkout result:', error);
    return res.status(500).send('Unable to retrieve payment result.');
  }
};

exports.paymentCancelled = async (req, res) => {
  const bookingId = Number(req.query.booking_id);
  if (!Number.isInteger(bookingId) || bookingId < 1) {
    return res.status(400).send('Invalid booking ID.');
  }

  try {
    const booking = await getBookingForPayment(bookingId, req.session.user.id);
    if (!booking) return res.status(404).send('Booking not found.');
    req.flash('success', 'Checkout was cancelled. The booking is still awaiting payment.');
    return res.redirect('/bookings');
  } catch (error) {
    console.error('Error retrieving cancelled booking:', error);
    return res.status(500).send('Unable to retrieve booking.');
  }
};

exports.handleStripeWebhook = (req, res) => {
  const signature = req.headers['stripe-signature'];
  if (!process.env.STRIPE_WEBHOOK_SECRET) {
    console.error('STRIPE_WEBHOOK_SECRET is not configured.');
    return res.sendStatus(503);
  }

  let event;
  try {
    event = getStripeClient().webhooks.constructEvent(
      req.body,
      signature,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (error) {
    console.error('Stripe webhook signature verification failed:', error.message);
    return res.sendStatus(400);
  }

  const checkoutSession = event.data.object;
  let paymentStatus;
  if (event.type === 'checkout.session.completed') {
    paymentStatus = checkoutSession.payment_status === 'paid' ? 'APPROVED' : 'PENDING';
  } else if (event.type === 'checkout.session.async_payment_succeeded') {
    paymentStatus = 'APPROVED';
  } else if (event.type === 'checkout.session.async_payment_failed' || event.type === 'checkout.session.expired') {
    paymentStatus = 'DECLINED';
  } else {
    return res.json({ received: true, ignored: true });
  }

  const bookingId = Number(checkoutSession.metadata?.bookingId);
  const ownerId = Number(checkoutSession.metadata?.ownerId);
  if (!Number.isInteger(bookingId) || !Number.isInteger(ownerId)) {
    console.error('Stripe Checkout Session is missing valid booking metadata.');
    return res.json({ received: true, ignored: true });
  }

  serviceBookingModel.recordStripePaymentResult(
    ownerId,
    bookingId,
    checkoutSession.id,
    paymentStatus,
    paymentStatusByBooking[paymentStatus],
    checkoutSession.amount_total,
    (error, result) => {
      if (error) {
        console.error('Error saving Stripe webhook result:', error);
        return res.sendStatus(500);
      }
      return res.json({ received: true, updated: Boolean(result && result.updated) });
    }
  );
};

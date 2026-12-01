const express = require('express');
const router = express.Router();
const { isLoggedIn } = require('../middleware/auth');
const paymentController = require('../controllers/paymentController');

// Allow checkout to be started from the booking form submission and direct visits.
router.get('/payments/checkout/:bookingId', isLoggedIn, paymentController.createCheckoutSession);
router.post('/payments/checkout/:bookingId', isLoggedIn, paymentController.createCheckoutSession);
router.get('/payments/success', isLoggedIn, paymentController.paymentSuccess);
router.get('/payments/cancel', isLoggedIn, paymentController.paymentCancelled);

module.exports = router;
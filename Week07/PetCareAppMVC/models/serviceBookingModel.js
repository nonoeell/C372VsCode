const connection = require('../config/db');

function getBookingsByOwner(ownerId, callback) {
  const sql = `
    SELECT
      sb.id AS booking_id,
      p.name AS pet_name,
      s.name AS service_name,
      DATE_FORMAT(sb.booking_date, '%Y-%m-%d') AS booking_date,
      sb.booked_price,
      sb.booking_status,
      pay.payment_status,
      pay.payment_reference,
      sb.created_at
    FROM service_bookings AS sb
    JOIN pets AS p ON p.id = sb.pet_id
    JOIN services AS s ON s.id = sb.service_id
    LEFT JOIN payments AS pay ON pay.booking_id = sb.id
    WHERE p.owner_id = ?
    ORDER BY sb.created_at DESC, sb.id DESC
  `;

  connection.query(sql, [ownerId], callback);
}

function getBookingForPayment(bookingId, ownerId, callback) {
  const sql = `
    SELECT
      sb.id,
      sb.booked_price,
      sb.booking_status,
      s.name AS service_name,
      pay.payment_status,
      pay.payment_reference
    FROM service_bookings AS sb
    JOIN pets AS p ON p.id = sb.pet_id
    JOIN services AS s ON s.id = sb.service_id
    LEFT JOIN payments AS pay ON pay.booking_id = sb.id
    WHERE sb.id = ? AND p.owner_id = ?
    ORDER BY pay.id DESC
    LIMIT 1
  `;

  connection.query(sql, [bookingId, ownerId], (error, rows) => {
    if (error) return callback(error);
    callback(null, rows[0] || null);
  });
}

function attachCheckoutSession(ownerId, bookingId, sessionId, callback) {
  connection.getConnection((connectionError, dbConnection) => {
    if (connectionError) return callback(connectionError);

    dbConnection.beginTransaction(transactionError => {
      if (transactionError) {
        dbConnection.release();
        return callback(transactionError);
      }

      const rollback = (error, result) => {
        dbConnection.rollback(() => {
          dbConnection.release();
          callback(error, result);
        });
      };

      const bookingSql = `
        SELECT sb.id, sb.booked_price, sb.booking_status
        FROM service_bookings AS sb
        JOIN pets AS p ON p.id = sb.pet_id
        WHERE sb.id = ? AND p.owner_id = ?
        FOR UPDATE
      `;

      dbConnection.query(bookingSql, [bookingId, ownerId], (bookingError, bookingRows) => {
        if (bookingError) return rollback(bookingError);
        if (!bookingRows.length || bookingRows[0].booking_status !== 'pending') {
          return rollback(null, null);
        }

        const booking = bookingRows[0];
        const existingPaymentSql = `
          SELECT id, payment_status
          FROM payments
          WHERE booking_id = ?
          ORDER BY id DESC
          LIMIT 1
          FOR UPDATE
        `;

        dbConnection.query(existingPaymentSql, [bookingId], (paymentLookupError, paymentRows) => {
          if (paymentLookupError) return rollback(paymentLookupError);
          if (paymentRows.length && !['PENDING'].includes(String(paymentRows[0].payment_status).toUpperCase())) {
            return rollback(null, null);
          }

          const savePayment = paymentRows.length
            ? dbConnection.query.bind(dbConnection,
              'UPDATE payments SET amount = ?, payment_status = ?, payment_reference = ? WHERE id = ?',
              [booking.booked_price, 'PENDING', sessionId, paymentRows[0].id])
            : dbConnection.query.bind(dbConnection,
              'INSERT INTO payments (booking_id, amount, payment_status, payment_reference) VALUES (?, ?, ?, ?)',
              [bookingId, booking.booked_price, 'PENDING', sessionId]);

          savePayment((saveError, paymentResult) => {
            if (saveError) return rollback(saveError);
            dbConnection.commit(commitError => {
              if (commitError) return rollback(commitError);
              dbConnection.release();
              callback(null, {
                paymentId: paymentRows.length ? paymentRows[0].id : paymentResult.insertId,
                amount: booking.booked_price
              });
            });
          });
        });
      });
    });
  });
}

function recordStripePaymentResult(ownerId, bookingId, sessionId, paymentStatus, bookingStatus, amountCents, callback) {
  connection.getConnection((connectionError, dbConnection) => {
    if (connectionError) return callback(connectionError);

    dbConnection.beginTransaction(transactionError => {
      if (transactionError) {
        dbConnection.release();
        return callback(transactionError);
      }

      const rollback = (error, result) => {
        dbConnection.rollback(() => {
          dbConnection.release();
          callback(error, result);
        });
      };

      const bookingSql = `
        SELECT sb.id, sb.booked_price, sb.booking_status
        FROM service_bookings AS sb
        JOIN pets AS p ON p.id = sb.pet_id
        WHERE sb.id = ? AND p.owner_id = ?
        FOR UPDATE
      `;

      dbConnection.query(bookingSql, [bookingId, ownerId], (bookingError, bookingRows) => {
        if (bookingError) return rollback(bookingError);
        if (!bookingRows.length) return rollback(null, null);

        const booking = bookingRows[0];
        const paymentSql = `
          SELECT id, amount, payment_status
          FROM payments
          WHERE booking_id = ? AND payment_reference = ?
          LIMIT 1
          FOR UPDATE
        `;

        dbConnection.query(paymentSql, [bookingId, sessionId], (paymentError, paymentRows) => {
          if (paymentError) return rollback(paymentError);
          if (!paymentRows.length) return rollback(null, null);

          const payment = paymentRows[0];
          const currentPaymentStatus = String(payment.payment_status).toUpperCase();
          const currentBookingStatus = String(booking.booking_status).toUpperCase();
          if (currentPaymentStatus === paymentStatus && currentBookingStatus === bookingStatus) {
            return rollback(null, { updated: false, duplicate: true });
          }

          const bookingCanChange = ['PENDING', 'AWAITING_PAYMENT'].includes(currentBookingStatus);
          if (!bookingCanChange || currentPaymentStatus !== 'PENDING') {
            return rollback(null, { updated: false, ignored: true });
          }

          const expectedAmountCents = Math.round(Number(booking.booked_price) * 100);
          if (amountCents !== null && amountCents !== undefined && amountCents !== expectedAmountCents) {
            return rollback(new Error('Stripe amount does not match the booking price.'));
          }

          dbConnection.query(
            'UPDATE payments SET payment_status = ? WHERE id = ?',
            [paymentStatus, payment.id],
            updatePaymentError => {
              if (updatePaymentError) return rollback(updatePaymentError);

              dbConnection.query(
                'UPDATE service_bookings SET booking_status = ? WHERE id = ?',
                [bookingStatus, bookingId],
                updateBookingError => {
                  if (updateBookingError) return rollback(updateBookingError);

                  dbConnection.commit(commitError => {
                    if (commitError) return rollback(commitError);
                    dbConnection.release();
                    callback(null, { updated: true });
                  });
                }
              );
            }
          );
        });
      });
    });
  });
}

function createPendingBooking(ownerId, petId, serviceId, bookingDate, callback) {
  connection.getConnection((connectionError, dbConnection) => {
    if (connectionError) return callback(connectionError);

    dbConnection.beginTransaction((transactionError) => {
      if (transactionError) {
        dbConnection.release();
        return callback(transactionError);
      }

      const rollback = (error, result) => {
        dbConnection.rollback(() => {
          dbConnection.release();
          callback(error, result);
        });
      };

      const bookingSql = `
        INSERT INTO service_bookings
          (pet_id, service_id, booking_status, booked_price, booking_date)
        SELECT p.id, s.id, 'pending', s.price, ?
        FROM pets AS p
        JOIN services AS s ON s.id = ?
        WHERE p.id = ? AND p.owner_id = ? AND s.is_active = 1
      `;

      dbConnection.query(bookingSql, [bookingDate, serviceId, petId, ownerId], (bookingError, bookingResult) => {
        if (bookingError) return rollback(bookingError);
        if (bookingResult.affectedRows !== 1) return rollback(null, null);

        const bookingId = bookingResult.insertId;
        const paymentSql = `
          INSERT INTO payments (booking_id, amount, payment_status)
          SELECT id, booked_price, 'pending'
          FROM service_bookings
          WHERE id = ?
        `;

        dbConnection.query(paymentSql, [bookingId], (paymentError, paymentResult) => {
          if (paymentError) return rollback(paymentError);

          dbConnection.commit((commitError) => {
            if (commitError) return rollback(commitError);

            dbConnection.release();
            callback(null, {
              bookingId,
              paymentId: paymentResult.insertId
            });
          });
        });
      });
    });
  });
}

module.exports = {
  getBookingsByOwner,
  getBookingForPayment,
  attachCheckoutSession,
  recordStripePaymentResult,
  createPendingBooking
};
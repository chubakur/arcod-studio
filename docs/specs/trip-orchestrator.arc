module trip_orchestrator @0.1.0 {
  meta {
    owner: "@genry"
    status: "draft"
    since: "2026-11-30"
  }
}

use capability arcod.std.sql @1
use capability arcod.std.queue @1
use capability arcod.std.blob @1
use capability arcod.std.mail @1
use capability arcod.std.identity @1
use capability arcod.std.ids @1

// A travel package booking desk. A customer picks an offer; the edge reserves
// seats and publishes the trip id. A Node saga then holds the flight at the
// airline supplier, holds the room at the hotel supplier, charges the payment
// gateway, writes the voucher to S3 and confirms the trip. Any step that fails
// after a hold releases the holds in reverse order, so a declined card never
// leaves a held seat or a phantom room. A Go consumer keeps the settled-money
// counters in Redis, a Python service prices the package, and a Node consumer
// sends the confirmation letter.

type Offer = {
  id: string,
  destination: string,
  hotelName: string,
  nights: int,
  flightPriceCents: int,
  hotelPriceCents: int,
  seatsLeft: int,
  currency: string
}

// status: pending | flight_held | hotel_held | charged | confirmed | failed.
type Trip = {
  id: string,
  customerId: string,
  customerEmail: email,
  offerId: string,
  destination: string,
  guests: int,
  amountCents: int,
  currency: string,
  status: string,
  flightRef: string?,
  hotelRef: string?,
  paymentRef: string?,
  voucherKey: string?,
  failReason: string?,
  createdAt: datetime,
  updatedAt: datetime,
  confirmedAt: datetime?,
  notifiedAt: datetime?
}

type Quote = {
  flightCents: int,
  hotelCents: int,
  feeCents: int,
  discountCents: int,
  amountCents: int
}

type TripStats = {
  trips: int,
  confirmed: int,
  failed: int,
  revenueCents: int,
  settledPayments: int,
  settledCents: int
}

type SupplierHold = {
  ref: string,
  expiresAt: string
}

type PaymentResult = {
  ref: string,
  status: string,
  amountCents: int
}

type Ack = { ok: bool }

type LedgerDay = {
  day: string,
  payments: int,
  amountCents: int
}

error Unauthorized
error Invalid
error NotFound
error Forbidden
error Conflict
error Unavailable

// Airline inventory vendor. Hold and release are keyed by our trip id, so a
// retried step and its compensation are both idempotent on the vendor side.
external service FlightApi : http {
  contract {
    op hold(reference: string, offerId: string, guests: int) -> SupplierHold {
      route: "POST /flight/hold"
    }
    op release(reference: string) -> Ack {
      route: "POST /flight/release"
    }
  }
}

external service HotelApi : http {
  contract {
    op hold(reference: string, offerId: string, guests: int, nights: int) -> SupplierHold {
      route: "POST /hotel/hold"
    }
    op release(reference: string) -> Ack {
      route: "POST /hotel/release"
    }
  }
}

// The card processor. A charge above the card limit comes back "declined"
// with HTTP 200, a business answer rather than a transport error.
external service PaymentsApi : http {
  contract {
    op charge(reference: string, amountCents: int, currency: string) -> PaymentResult {
      route: "POST /pay/charge"
    }
    op refund(reference: string) -> Ack {
      route: "POST /pay/refund"
    }
  }
}

// The Python pricing service. It owns the fee and group-discount rules, so the
// edge never re-implements money arithmetic.
external service PricingApi : http {
  contract {
    op quote(flightCents: int, hotelCents: int, guests: int) -> Quote {
      route: "POST /v1/quote"
    }
  }
}

// The Go settlement ledger. Counters live in Redis, one pair of keys per day.
external service LedgerApi : http {
  contract {
    op ledger(day: string) -> LedgerDay {
      route: "GET /v1/ledger/:day"
    }
  }
}

service Trips : http {
  uses store: sql
  uses events: queue
  uses files: blob
  uses mail: mail
  uses auth: identity
  uses uuid: ids

  roles: admin

  effects {
    allow store.insert, store.fetch, store.find, store.update, store.updateWhere,
          store.count, store.aggregate,
          events.publish, events.dead,
          files.putBytes, files.getBytes, files.del,
          mail.send, auth.actor, uuid.new,
          FlightApi.hold, FlightApi.release, HotelApi.hold, HotelApi.release,
          PaymentsApi.charge, PaymentsApi.refund,
          PricingApi.quote, LedgerApi.ledger
    deny net, fs, exec
  }

  rules {
    unique Offer.(destination, hotelName)
  }

  contract {
    public op offers() -> list<Offer> {
      route: "GET /v1/offers"
      effects: store.find
      errors: none
      post: result != null
    }

    // Catalogue maintenance: only an administrator opens an offer.
    auth op createOffer(destination: string, hotelName: string, nights: int, flightPriceCents: int, hotelPriceCents: int, seats: int, currency: string = "EUR") -> Offer {
      route: "POST /v1/offers"
      roles: admin
      effects: store.insert, auth.actor, uuid.new
      errors: Unauthorized, Invalid, Forbidden, Conflict
      post: result.id != null
      on error Unauthorized: destination != null
      on error Invalid: destination != null
      on error Forbidden: destination != null
      on error Conflict: destination != null
    }

    // Pricing is a cross-runtime call: Python computes the fee and the
    // three-person discount, the edge only stores the answer.
    auth op priceTrip(offerId: string, guests: int = 2) -> Quote {
      route: "POST /v1/quote"
      effects: store.fetch, auth.actor, PricingApi.quote
      errors: Unauthorized, Invalid, NotFound, Unavailable
      post: result.amountCents > 0
      on error Unauthorized: offerId != null
      on error Invalid: guests > 0
      on error NotFound: offerId != null
      on error Unavailable: offerId != null
    }

    // The customer edge. The seats are reserved later, inside the first saga
    // step, because only that step can bind a seat to a real flight hold.
    auth op createTrip(offerId: string, customerEmail: email, guests: int = 2) -> Trip {
      route: "POST /v1/trips"
      effects: store.fetch, store.insert, events.publish,
              auth.actor, uuid.new, PricingApi.quote
      errors: Unauthorized, Invalid, NotFound, Conflict, Unavailable
      post: result.id != null
      on error Unauthorized: offerId != null
      on error Invalid: customerEmail != null
      on error NotFound: offerId != null
      on error Conflict: offerId != null
      on error Unavailable: offerId != null
    }

    auth op myTrips() -> list<Trip> {
      route: "GET /v1/trips"
      effects: store.find, auth.actor
      errors: Unauthorized
      post: result != null
      on error Unauthorized: result != null
    }

    auth op trip(tripId: string) -> Trip {
      route: "GET /v1/trips/:tripId"
      effects: store.fetch, auth.actor
      errors: Unauthorized, NotFound, Forbidden
      post: result.id != null
      on error Unauthorized: tripId != null
      on error NotFound: tripId != null
      on error Forbidden: tripId != null
    }

    // The voucher is the exact text object from S3, not a JSON wrapper.
    auth op voucher(tripId: string) -> bytes {
      route: "GET /v1/trips/:tripId/voucher"
      file: "text/plain", "voucher.txt"
      effects: store.fetch, files.getBytes, auth.actor
      errors: Unauthorized, NotFound, Forbidden, Conflict
      post: result != null
      on error Unauthorized: tripId != null
      on error NotFound: tripId != null
      on error Forbidden: tripId != null
      on error Conflict: tripId != null
    }

    auth op stats() -> TripStats {
      route: "GET /v1/stats"
      roles: admin
      effects: store.count, store.aggregate, auth.actor, LedgerApi.ledger
      errors: Unauthorized, Forbidden
      post: result.trips >= 0
      on error Unauthorized: result != null
      on error Forbidden: result != null
    }

    public op dead() -> list<string> {
      route: "GET /v1/dead"
      effects: events.dead
      errors: none
      post: result != null
    }

    // ---- saga steps: internal drivers, an HTTP caller must be an admin ----

    auth op holdFlight(tripId: string) -> Trip {
      route: "POST /v1/internal/trips/:tripId/hold-flight"
      status: 200
      roles: admin
      effects: store.fetch, store.update, store.updateWhere,
              auth.actor, FlightApi.hold
      errors: Unauthorized, Forbidden, NotFound, Conflict, Unavailable
      post: result.id != null
      on error Unauthorized: tripId != null
      on error Forbidden: tripId != null
      on error NotFound: tripId != null
      on error Conflict: tripId != null
      on error Unavailable: tripId != null
    }

    auth op dropFlight(tripId: string) -> Trip {
      route: "POST /v1/internal/trips/:tripId/drop-flight"
      status: 200
      roles: admin
      effects: store.fetch, store.update, store.updateWhere,
              auth.actor, FlightApi.release
      errors: Unauthorized, Forbidden, NotFound
      post: result.id != null
      on error Unauthorized: tripId != null
      on error Forbidden: tripId != null
      on error NotFound: tripId != null
    }

    auth op holdHotel(tripId: string) -> Trip {
      route: "POST /v1/internal/trips/:tripId/hold-hotel"
      status: 200
      roles: admin
      effects: store.fetch, store.update, auth.actor, HotelApi.hold
      errors: Unauthorized, Forbidden, NotFound, Conflict, Unavailable
      post: result.id != null
      on error Unauthorized: tripId != null
      on error Forbidden: tripId != null
      on error NotFound: tripId != null
      on error Conflict: tripId != null
      on error Unavailable: tripId != null
    }

    auth op dropHotel(tripId: string) -> Trip {
      route: "POST /v1/internal/trips/:tripId/drop-hotel"
      status: 200
      roles: admin
      effects: store.fetch, store.update, auth.actor, HotelApi.release
      errors: Unauthorized, Forbidden, NotFound
      post: result.id != null
      on error Unauthorized: tripId != null
      on error Forbidden: tripId != null
      on error NotFound: tripId != null
    }

    auth op charge(tripId: string) -> Trip {
      route: "POST /v1/internal/trips/:tripId/charge"
      status: 200
      roles: admin
      effects: store.fetch, store.update, auth.actor, PaymentsApi.charge
      errors: Unauthorized, Forbidden, NotFound, Conflict
      post: result.id != null
      on error Unauthorized: tripId != null
      on error Forbidden: tripId != null
      on error NotFound: tripId != null
      on error Conflict: tripId != null
    }

    auth op refund(tripId: string) -> Trip {
      route: "POST /v1/internal/trips/:tripId/refund"
      status: 200
      roles: admin
      effects: store.fetch, store.update, auth.actor, PaymentsApi.refund
      errors: Unauthorized, Forbidden, NotFound
      post: result.id != null
      on error Unauthorized: tripId != null
      on error Forbidden: tripId != null
      on error NotFound: tripId != null
    }

    // The last step writes the voucher object and flips the row; a failure
    // before the flip compensates the money and the holds.
    auth op confirm(tripId: string) -> Trip {
      route: "POST /v1/internal/trips/:tripId/confirm"
      status: 200
      roles: admin
      effects: store.fetch, store.update, files.putBytes,
              events.publish, auth.actor
      errors: Unauthorized, Forbidden, NotFound, Conflict
      post: result.id != null
      on error Unauthorized: tripId != null
      on error Forbidden: tripId != null
      on error NotFound: tripId != null
      on error Conflict: tripId != null
    }

    auth op voidVoucher(tripId: string) -> Trip {
      route: "POST /v1/internal/trips/:tripId/void-voucher"
      status: 200
      roles: admin
      effects: store.fetch, store.update, files.del, auth.actor
      errors: Unauthorized, Forbidden, NotFound
      post: result.id != null
      on error Unauthorized: tripId != null
      on error Forbidden: tripId != null
      on error NotFound: tripId != null
    }

    // The saga driver. One message per trip; the runner owns retries and the
    // reverse-order compensation, so this job has no body and no impl file.
    job run_booking(tripId: string) {
      on: events.bookings
      saga: book_trip
    }

    // The confirmation letter is a separate consumer: a mail outage must not
    // roll back a paid trip.
    job sendConfirmation(tripId: string) {
      on: events.notifications
      retry: 3
      effects: store.fetch, store.update, mail.send
      errors: none
    }
  }

  saga book_trip {
    step holdFlight {
      call: holdFlight
      compensate: dropFlight
      retry: 2
    }
    step holdHotel {
      call: holdHotel
      compensate: dropHotel
      retry: 2
    }
    step charge {
      call: charge
      compensate: refund
      retry: 2
    }
    step confirm {
      call: confirm
      compensate: voidVoucher
    }
  }
}

// Go settlement ledger: consumes payments confirmed by the edge and keeps one
// counter pair per day in Redis. The edge reads it for the money tile.
service Ledger : http {
  language: go
  uses calcs: kv
  uses events: queue

  effects {
    allow calcs.get, calcs.incr
  }

  contract {
    public op ledger(day: string) -> LedgerDay {
      route: "GET /v1/ledger/:day"
      effects: calcs.get
      errors: none
      post: result.payments >= 0
    }

    job record(tripId: string, amountCents: int, day: string) {
      on: events.payments
      retry: 3
      effects: calcs.incr
      errors: none
    }
  }
}

// Python pricing: fee and group discount live here, not in the edge.
service Pricing : http {
  language: python

  contract {
    public op quote(flightCents: int, hotelCents: int, guests: int) -> Quote {
      route: "POST /v1/quote"
      status: 200
      errors: Invalid
      post: result.amountCents > 0
      on error Invalid: guests > 0
    }
  }
}

environment dev {
  bind store -> postgres(host: "db", port: 5432)
  bind events -> redis(host: "queue", port: 6379)
  bind files -> s3(host: "s3", port: 9000)
  bind mail -> mailpit
  bind auth -> keycloak(host: "idp", port: 8080, import: "realm.json")
  bind uuid -> local
  bind calcs -> redis(host: "queue", port: 6379)
  bind FlightApi -> endpoint(url: "http://localhost:8099")
  bind HotelApi -> endpoint(url: "http://localhost:8099")
  bind PaymentsApi -> endpoint(url: "http://localhost:8099")
  bind PricingApi -> endpoint(url: "http://service-pricing:3000")
  bind LedgerApi -> endpoint(url: "http://service-ledger:3000")
  deploy docker
}

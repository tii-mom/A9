import {isolatedCheckout} from '../../backend/tests/helpers/checkout-worker.mjs';
import {registerCheckoutSuite} from './transactions-checkout.fixture.mjs';

registerCheckoutSuite({checkout: isolatedCheckout, directSuite: false});

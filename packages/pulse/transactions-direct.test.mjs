import {guardedCheckout} from '../../backend/tests/helpers/direct-checkout.mjs';
import {registerCheckoutSuite} from './transactions-checkout.fixture.mjs';

registerCheckoutSuite({checkout: guardedCheckout, directSuite: true});

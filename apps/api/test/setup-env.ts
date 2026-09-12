import { loadRootEnv } from "../src/lib/load-env.js";

loadRootEnv();
process.env.NODE_ENV ??= "test";
process.env.PORT ??= "3001";
process.env.LOG_LEVEL ??= "silent";
process.env.SESSION_SECRET ??= "test-session-secret-must-be-32-chars-min";
process.env.DEVICE_KEY_ENCRYPTION_KEY ??=
  "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
process.env.DEVICE_KEY_VERSION ??= "v1";
process.env.DATABASE_URL ??= "postgresql://tokensystem_app:tokensystem@localhost:5433/tokensystem";
process.env.MIGRATE_DATABASE_URL ??= "postgresql://postgres:postgres@localhost:5433/tokensystem";
process.env.MOCK_PAYMENT_TEST_ENDPOINTS ??= "true";
process.env.MOCK_WHSEC_A ??= "mock-webhook-secret-a";
process.env.MOCK_WHSEC_B ??= "mock-webhook-secret-b";
process.env.RAZORPAY_KEY_ID ??= "rzp_test_phase7key";
process.env.RAZORPAY_KEY_SECRET ??= "razorpay-test-key-secret";
process.env.RAZORPAY_WEBHOOK_SECRET ??= "razorpay-test-webhook-secret";
process.env.RAZORPAY_WEBHOOK_SECRET_B ??= "razorpay-test-webhook-secret-b";
process.env.RAZORPAY_LIVE_KEY_ID ??= "rzp_live_phase7key";

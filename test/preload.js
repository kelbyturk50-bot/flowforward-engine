// Loaded before every test file. Refuses a non-local DATABASE_URL and arms
// the network guard before application code (and dotenv) can run.
//
// Children started with spawn/exec inherit NODE_OPTIONS. A Worker with
// execArgv: [] and a child that scrubs its environment do not, and are out of scope.

// Pin proxy variables to an empty string before any library reads them.
// dotenv does not override a variable that is already set, so src/db/client.js
// cannot refill these from .env. Both cases: Node on Linux treats HTTP_PROXY
// and http_proxy as different names.
for (const key of [
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
]) {
  process.env[key] = '';
}

const path = require('path');
const { assertSafeDatabaseEnv, blankLiveCredentials, installNetworkGuard } = require('./guard');

const preloadPath = path.resolve(__dirname, 'preload.js');
const requireFlag = `--require "${preloadPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const nodeOptions = process.env.NODE_OPTIONS || '';
if (!nodeOptions.includes(preloadPath)) {
  process.env.NODE_OPTIONS = nodeOptions ? `${nodeOptions} ${requireFlag}` : requireFlag;
}

blankLiveCredentials();
// A fixture mailbox, not a credential. Empty string would let dotenv refill a
// real GMAIL_USER; this value blocks that and gives tests a sender. A test
// that deletes GMAIL_USER and has no gmail_oauth row has no sending address.
process.env.GMAIL_USER = 'sender@example.com';
process.env.NODE_ENV = 'test';
process.env.DISABLE_CRON = '1';
if (!process.env.PUBLIC_BASE_URL || !/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(process.env.PUBLIC_BASE_URL)) {
  process.env.PUBLIC_BASE_URL = 'http://127.0.0.1:3000';
}
if (!process.env.SENDER_ADDRESS) {
  process.env.SENDER_ADDRESS = '1 Test Street, Saratoga Springs, UT 84045';
}

assertSafeDatabaseEnv();
installNetworkGuard();
